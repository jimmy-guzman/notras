use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, RwLock};

use crate::bindings::IndexStatus;
use notras_core::{CommandError, ImageList, Library, ReadView, Scan, ScanFailure};

type Completion = Arc<OnceLock<Result<(), CommandError>>>;

/// When whoever runs a scan tells the window what it found.
enum Announces {
    Always,
    OnSuccess,
    Never,
}

struct ActiveScan {
    completion: Completion,
    view: Option<Arc<Mutex<ReadView>>>,
    changed: Vec<String>,
    announces: Announces,
}

/// A replacement announced but not installed, holding what its watcher saw so far.
struct Pending {
    generation: u64,
    observed: Vec<PathBuf>,
}

struct OwnedLibrary {
    library: Library,
    generation: u64,
    initialized: bool,
    active: Option<ActiveScan>,
    pending: Option<Pending>,
    status: IndexStatus,
    status_revision: u64,
}

/// The generation a replacement will take, kept until it is installed or given up.
///
/// Dropping it before `replace_scanned` drops the observations queued for it.
pub struct Preparation<'a> {
    owner: &'a LibraryOwner,
    pub generation: u64,
}

impl Drop for Preparation<'_> {
    fn drop(&mut self) {
        // A poisoned owner is fatal everywhere else; panicking here as well would
        // turn an unwinding switch into an abort.
        let Ok(mut state) = self.owner.state.lock() else {
            return;
        };
        if state
            .pending
            .as_ref()
            .is_some_and(|pending| pending.generation == self.generation)
        {
            state.pending = None;
        }
    }
}

struct StatusChange {
    revision: u64,
    status: IndexStatus,
}

fn set_status(state: &mut OwnedLibrary, next: IndexStatus) -> Option<StatusChange> {
    if state.status == next {
        return None;
    }
    state.status = next.clone();
    state.status_revision += 1;
    Some(StatusChange {
        revision: state.status_revision,
        status: next,
    })
}

enum ScanKind {
    Refresh,
    Rebuild,
    Recovery,
    Observed(Vec<PathBuf>),
}

struct NotifyOnDrop<'a>(&'a Condvar);

impl Drop for NotifyOnDrop<'_> {
    fn drop(&mut self) {
        self.0.notify_all();
    }
}

pub struct ScanChanges {
    pub generation: u64,
    pub paths: Vec<String>,
}

pub struct LibraryGuard<'a> {
    state: MutexGuard<'a, OwnedLibrary>,
    changed: &'a Condvar,
}

impl LibraryGuard<'_> {
    pub fn generation(&self) -> u64 {
        self.state.generation
    }

    fn record_changes(&mut self, paths: &[String]) {
        if let Some(scan) = &mut self.state.active {
            scan.changed.extend_from_slice(paths);
        }
    }
}

impl Deref for LibraryGuard<'_> {
    type Target = Library;
    fn deref(&self) -> &Library {
        &self.state.library
    }
}

impl Drop for LibraryGuard<'_> {
    fn drop(&mut self) {
        self.changed.notify_all();
    }
}

/// What the library does that no caller is there to tell the window about.
pub enum LibraryEvent {
    Status(IndexStatus),
    Found(ScanChanges),
}

/// Serializes native operations, letting queued foreground work precede the
/// next scan step. Indexed reads share recovery instead of rebuilding under a guard.
pub struct LibraryOwner {
    state: Mutex<OwnedLibrary>,
    changed: Condvar,
    waiting: AtomicUsize,
    publication: RwLock<()>,
    on_event: Box<dyn Fn(LibraryEvent) + Send + Sync>,
    reported: Mutex<u64>,
    closing: AtomicBool,
}

impl LibraryOwner {
    pub fn new(library: Library, on_event: impl Fn(LibraryEvent) + Send + Sync + 'static) -> Self {
        Self {
            state: Mutex::new(OwnedLibrary {
                library,
                generation: 0,
                initialized: false,
                active: None,
                pending: None,
                status: IndexStatus::Scanning,
                status_revision: 0,
            }),
            changed: Condvar::new(),
            waiting: AtomicUsize::new(0),
            publication: RwLock::new(()),
            on_event: Box::new(on_event),
            reported: Mutex::new(0),
            closing: AtomicBool::new(false),
        }
    }

    pub fn closing(&self) -> bool {
        self.closing.load(Ordering::SeqCst)
    }

    fn closing_error() -> CommandError {
        std::io::Error::other("The library is closing").into()
    }

    pub fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let mut state = self.foreground();
        while state.active.is_some() {
            state = self
                .changed
                .wait(state)
                .expect("library state was poisoned");
        }
    }

    fn report(&self, change: Option<StatusChange>) {
        let Some(change) = change else {
            return;
        };
        let mut reported = self
            .reported
            .lock()
            .expect("status publication was poisoned");
        if change.revision <= *reported {
            return;
        }
        *reported = change.revision;
        (self.on_event)(LibraryEvent::Status(change.status));
    }

    pub fn status(&self) -> IndexStatus {
        self.foreground().status.clone()
    }

    fn foreground(&self) -> MutexGuard<'_, OwnedLibrary> {
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let state = self.state.lock().expect("library state was poisoned");
        self.waiting.fetch_sub(1, Ordering::SeqCst);
        self.changed.notify_all();
        state
    }

    fn background(&self) -> MutexGuard<'_, OwnedLibrary> {
        let mut state = self.state.lock().expect("library state was poisoned");
        while self.waiting.load(Ordering::SeqCst) > 0 {
            state = self
                .changed
                .wait(state)
                .expect("library state was poisoned");
        }
        state
    }

    pub fn read(&self) -> LibraryGuard<'_> {
        LibraryGuard {
            state: self.foreground(),
            changed: &self.changed,
        }
    }

    /// Take `chosen` as the spelling of the library already open. Waits out a
    /// scan, since the view it serves keeps the spelling it started with.
    pub fn respell(&self, chosen: &Path) -> Result<(), CommandError> {
        let mut state = self.foreground();
        while state.active.is_some() {
            state = self
                .changed
                .wait(state)
                .expect("library state was poisoned");
        }
        state.library.respell(chosen)
    }

    /// Commit a mutation and record its paths before a scan can advance. The
    /// returned changes can be published after releasing the operation guard.
    pub fn mutate<T>(
        &self,
        operation: impl FnOnce(&Library) -> Result<(T, Vec<String>), CommandError>,
    ) -> Result<(T, ScanChanges), CommandError> {
        let mut library = self.read();
        let (result, paths) = operation(&library)?;
        library.record_changes(&paths);
        Ok((
            result,
            ScanChanges {
                generation: library.generation(),
                paths,
            },
        ))
    }

    #[cfg(test)]
    pub fn queued_observations(&self) -> usize {
        self.foreground()
            .pending
            .as_ref()
            .map_or(0, |pending| pending.observed.len())
    }

    #[cfg(test)]
    pub fn try_read(&self) -> Option<LibraryGuard<'_>> {
        self.state.try_lock().ok().map(|state| LibraryGuard {
            state,
            changed: &self.changed,
        })
    }

    fn read_index(&self) -> Result<(u64, Arc<Mutex<ReadView>>), CommandError> {
        loop {
            let mut state = self.foreground();
            let generation = state.generation;
            if let Some(scan) = &state.active {
                if !state.library.index_needs_rebuild() {
                    if let Some(view) = &scan.view {
                        return Ok((generation, view.clone()));
                    }
                }
                let completion = scan.completion.clone();
                while generation == state.generation && completion.get().is_none() {
                    state = self
                        .changed
                        .wait(state)
                        .expect("library state was poisoned");
                }
                if generation == state.generation {
                    completion
                        .get()
                        .expect("scan completed before waking readers")
                        .clone()?;
                }
                continue;
            }
            if state.initialized && !state.library.index_needs_rebuild() {
                return Ok((generation, Arc::new(Mutex::new(state.library.read_view()?))));
            }
            drop(state);
            self.run_scan(ScanKind::Recovery, Some(generation))
                .map_err(|failure| failure.error)?;
        }
    }

    /// Run an indexed query without the operation guard. Reject a result if its
    /// library was replaced while the query was running.
    pub fn query<T>(
        &self,
        operation: impl FnOnce(&ReadView) -> Result<T, CommandError>,
    ) -> Result<T, CommandError> {
        let (generation, view) = self.read_index()?;
        let result = operation(&view.lock().expect("index reader was poisoned"));
        if self.read().generation() != generation {
            return Err(std::io::Error::other("The selected library changed").into());
        }
        result
    }

    /// List the library's images without the operation guard, so a large library
    /// cannot hold up a save. Reject a result if its library was replaced meanwhile.
    pub fn list_images(&self) -> Result<ImageList, CommandError> {
        let (generation, walk) = {
            let library = self.read();
            (library.generation(), library.image_walk()?)
        };
        let images = walk.list()?;
        if self.read().generation() != generation {
            return Err(std::io::Error::other("The selected library changed").into());
        }
        Ok(images)
    }

    fn run_scan(&self, kind: ScanKind, expected: Option<u64>) -> Result<ScanChanges, ScanFailure> {
        let mut state = self.foreground();
        let generation = expected.unwrap_or(state.generation);
        while state.active.is_some() && generation == state.generation {
            state = self
                .changed
                .wait(state)
                .expect("library state was poisoned");
        }
        if generation != state.generation {
            if matches!(kind, ScanKind::Refresh | ScanKind::Rebuild) {
                return Err(CommandError::from(std::io::Error::other(
                    "The selected library changed",
                ))
                .into());
            }
            return Ok(ScanChanges {
                generation,
                paths: Vec::new(),
            });
        }
        if self.closing() {
            return Err(Self::closing_error().into());
        }
        if matches!(kind, ScanKind::Recovery)
            && state.initialized
            && !state.library.index_needs_rebuild()
        {
            return Ok(ScanChanges {
                generation,
                paths: Vec::new(),
            });
        }
        let dirty = state.library.index_needs_rebuild();
        let view = if state.initialized && !dirty {
            Some(Arc::new(Mutex::new(state.library.read_view()?)))
        } else {
            None
        };
        let announces = match &kind {
            ScanKind::Observed(_) => Announces::Always,
            ScanKind::Refresh | ScanKind::Rebuild => Announces::OnSuccess,
            ScanKind::Recovery => Announces::Never,
        };
        let scan = match kind {
            ScanKind::Observed(paths) if state.initialized && !dirty => {
                state.library.begin_observations(paths)
            }
            ScanKind::Observed(paths) => state.library.begin_full_observations(paths),
            _ => state.library.begin_scan(matches!(kind, ScanKind::Rebuild)),
        };
        let completion = Arc::new(OnceLock::new());
        let waiting = view.is_none();
        state.active = Some(ActiveScan {
            completion: completion.clone(),
            view,
            changed: Vec::new(),
            announces,
        });
        let change = waiting.then(|| set_status(&mut state, IndexStatus::Scanning));
        drop(state);
        self.report(change.flatten());
        self.run_steps(generation, completion, scan)
    }

    fn run_steps(
        &self,
        generation: u64,
        completion: Completion,
        mut scan: Scan,
    ) -> Result<ScanChanges, ScanFailure> {
        // A panicking step poisons state; sleepers must wake to observe it.
        let _notify = NotifyOnDrop(&self.changed);
        loop {
            let mut state = self.background();
            if generation != state.generation {
                return Err(CommandError::from(std::io::Error::other(
                    "The selected library changed",
                ))
                .into());
            }
            if self.closing() {
                state.library.abandon_scan(scan);
                let error = Self::closing_error();
                completion
                    .set(Err(error.clone()))
                    .expect("a scan completes once");
                state.active.take();
                let change = set_status(
                    &mut state,
                    IndexStatus::Failed {
                        reason: error.message.clone(),
                    },
                );
                self.changed.notify_all();
                drop(state);
                self.report(change);
                return Err(error.into());
            }
            let (mut paths, failure) = match state.library.advance_scan(&mut scan) {
                Ok(false) => continue,
                Ok(true) => match state.library.finish_scan(scan) {
                    Ok(changed) => (changed, None),
                    Err(failure) => (failure.changed, Some(failure.error)),
                },
                Err(error) => (scan.into_changed(), Some(error)),
            };
            if failure.is_none() {
                state.initialized = true;
            }
            completion
                .set(failure.clone().map_or(Ok(()), Err))
                .expect("a scan completes once");
            let active = state.active.take().expect("a running scan has an owner");
            paths.extend(active.changed);
            paths.sort();
            paths.dedup();
            let change = set_status(
                &mut state,
                match &failure {
                    None => IndexStatus::Ready,
                    Some(error) => IndexStatus::Failed {
                        reason: error.message.clone(),
                    },
                },
            );
            self.changed.notify_all();
            drop(state);
            self.report(change);
            let announced = match active.announces {
                Announces::Always => true,
                Announces::OnSuccess => failure.is_none(),
                Announces::Never => false,
            };
            if !announced && !paths.is_empty() {
                (self.on_event)(LibraryEvent::Found(ScanChanges {
                    generation,
                    paths: std::mem::take(&mut paths),
                }));
            }
            return match failure {
                None => Ok(ScanChanges { generation, paths }),
                Some(error) => Err(ScanFailure {
                    error,
                    changed: paths,
                }),
            };
        }
    }

    pub fn scan(&self) -> Result<ScanChanges, CommandError> {
        self.run_scan(ScanKind::Refresh, None)
            .map_err(|failure| failure.error)
    }

    pub fn rebuild(&self) -> Result<ScanChanges, CommandError> {
        self.run_scan(ScanKind::Rebuild, None)
            .map_err(|failure| failure.error)
    }

    /// Reconcile paths a watcher saw, or hold them for a replacement still being prepared.
    pub fn observe(
        &self,
        generation: u64,
        paths: Vec<PathBuf>,
    ) -> Result<ScanChanges, ScanFailure> {
        {
            let mut state = self.foreground();
            if let Some(pending) = state
                .pending
                .as_mut()
                .filter(|pending| pending.generation == generation)
            {
                pending.observed.extend(paths);
                return Ok(ScanChanges {
                    generation,
                    paths: Vec::new(),
                });
            }
        }
        self.run_scan(ScanKind::Observed(paths), Some(generation))
    }

    /// Announce a replacement, so its watcher can start before its scan does.
    pub fn begin_replacement(&self) -> Preparation<'_> {
        let mut state = self.foreground();
        let generation = state.generation + 1;
        if let Some(previous) = state.pending.replace(Pending {
            generation,
            observed: Vec::new(),
        }) {
            log::warn!(
                "a replacement for generation {} was announced over one still pending",
                previous.generation
            );
        }
        Preparation {
            owner: self,
            generation,
        }
    }

    pub fn prepare(&self, library: &Library) -> Result<(), CommandError> {
        let mut scan = library.begin_scan(false);
        loop {
            if self.closing() {
                return Err(Self::closing_error());
            }
            if library.advance_scan(&mut scan)? {
                break;
            }
        }
        library
            .finish_scan(scan)
            .map(|_| ())
            .map_err(|failure| failure.error)
    }

    /// Install a fully scanned replacement.
    ///
    /// Returns what its watcher saw while it was being prepared.
    pub fn replace_scanned(&self, library: Library) -> Vec<PathBuf> {
        let (change, observed) = {
            let _publication = self
                .publication
                .write()
                .expect("library publication was poisoned");
            let mut state = self.foreground();
            if let Some(scan) = state.active.take() {
                scan.completion
                    .set(Err(
                        std::io::Error::other("The selected library changed").into()
                    ))
                    .expect("a scan completes once");
            }
            state.library = library;
            state.generation += 1;
            state.initialized = true;
            let observed = match state.pending.take() {
                Some(pending) if pending.generation == state.generation => pending.observed,
                Some(pending) => {
                    log::warn!(
                        "dropped observations queued for generation {} while installing {}",
                        pending.generation,
                        state.generation
                    );
                    Vec::new()
                }
                None => Vec::new(),
            };
            self.changed.notify_all();
            (set_status(&mut state, IndexStatus::Ready), observed)
        };
        self.report(change);
        observed
    }

    /// Emit after releasing the operation guard, without crossing a library switch.
    pub fn publish(&self, generation: u64, operation: impl FnOnce()) {
        let _publication = self
            .publication
            .read()
            .expect("library publication was poisoned");
        let current = self.read().generation();
        if current == generation {
            operation();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};
    use std::{fs, thread};

    /// Save at the revision the file carries now, the way a session that just read it would.
    fn save_current(library: &Library, path: &str, content: &str) -> Result<String, CommandError> {
        let expected = library.read_note(path.into())?.revision;
        match library.save_note(path, content, None, &expected)? {
            notras_core::SaveOutcome::Committed { receipt } => Ok(receipt.path),
            notras_core::SaveOutcome::Conflict { .. } => Err("the file changed underneath".into()),
        }
    }

    #[test]
    fn should_serve_a_waiting_save_before_the_next_scan_step() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let owner = Arc::new(LibraryOwner::new(library, |_| {}));
        let paused = owner.read();
        let mut paused_scan = paused.begin_scan(true);
        let writer = owner.clone();
        let save = thread::spawn(move || {
            save_current(&writer.read(), "note.md", "# After").unwrap();
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while owner.waiting.load(Ordering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "save did not enter the queue");
            thread::yield_now();
        }
        let scanner = owner.clone();
        let next_step = thread::spawn(move || {
            let state = scanner.background();
            assert_eq!(
                state.library.read_note("note.md".into()).unwrap().content,
                "# After"
            );
            state.library.advance_scan(&mut paused_scan).unwrap();
            drop(state);
            loop {
                let polled = scanner.background();
                if polled.library.advance_scan(&mut paused_scan).unwrap() {
                    polled.library.finish_scan(paused_scan).unwrap();
                    assert_eq!(
                        polled
                            .library
                            .read_view()
                            .unwrap()
                            .list_notes(&Default::default())
                            .unwrap()[0]
                            .title,
                        "After"
                    );
                    break;
                }
            }
        });
        drop(paused);
        save.join().unwrap();
        next_step.join().unwrap();
    }

    #[test]
    fn should_index_the_whole_library_when_an_observation_arrives_before_startup() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("observed.md"), "# Observed").unwrap();
        fs::write(directory.path().join("untouched.md"), "# Untouched").unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        let observed = owner.read().directory().as_std_path().join("observed.md");

        owner.observe(0, vec![observed]).unwrap();

        let notes = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap();
        assert_eq!(notes.len(), 2);
        assert!(notes.iter().any(|note| note.path == "observed.md"));
        assert!(notes.iter().any(|note| note.path == "untouched.md"));
    }

    #[test]
    fn should_repeat_a_save_invalidation_when_the_scan_fails() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        fs::write(directory.path().join("bad.md"), [0xff]).unwrap();
        let completion = Arc::new(OnceLock::new());
        let scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: None,
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_scan(false)
        };
        owner
            .mutate(|library| {
                let path = save_current(library, "note.md", "# After")?;
                Ok(((), vec![path]))
            })
            .unwrap();

        let Err(failure) = owner.run_steps(0, completion, scan) else {
            panic!("a scan must not finish past an unreadable note");
        };

        assert_eq!(failure.changed, ["note.md"]);
    }

    #[test]
    fn should_keep_the_paths_a_scan_found_before_the_index_refused_it() {
        let directory = tempfile::tempdir().unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        let root = owner.read().directory().as_std_path().to_owned();
        rusqlite::Connection::open(owner.read().index_path())
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER refuse_note BEFORE INSERT ON note
                 BEGIN SELECT RAISE(FAIL, 'unavailable'); END;",
            )
            .unwrap();
        fs::write(root.join("data.csv"), "city").unwrap();
        fs::write(root.join("note.md"), "# Note").unwrap();

        let Err(failure) = owner.observe(0, vec![root.join("data.csv"), root.join("note.md")])
        else {
            panic!("an index that refuses a note must fail the scan");
        };

        assert_eq!(failure.changed, ["data.csv"]);
    }

    #[test]
    fn should_repeat_a_save_invalidation_when_the_scan_finishes() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        let completion = Arc::new(OnceLock::new());
        let scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: Some(Arc::new(Mutex::new(state.library.read_view().unwrap()))),
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_scan(false)
        };
        let (_, saved) = owner
            .mutate(|library| {
                assert!(owner.try_read().is_none());
                let path = save_current(library, "note.md", "# After")?;
                Ok(((), vec![path]))
            })
            .unwrap();
        owner.publish(saved.generation, || {
            assert!(owner.try_read().is_some());
        });
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()[0]
                .title,
            "Before"
        );

        let changes = owner.run_steps(0, completion, scan).unwrap();

        assert_eq!(changes.paths, ["note.md"]);
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()[0]
                .title,
            "After"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_answer_from_the_new_spelling_once_a_respell_returns_during_a_scan() {
        let directory = tempfile::tempdir().unwrap();
        let root = notras_core::canonicalize(directory.path()).unwrap();
        let (real, alias) = (root.join("real"), root.join("alias"));
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        fs::write(real.join("a.md"), "# Alpha").unwrap();
        let content = format!("# Via\n`{}/a.md`", alias.display());
        fs::write(real.join("via.md"), content).unwrap();
        let library = Library::open(&real, &root.join(".index")).unwrap();
        let owner = LibraryOwner::new(library, |_| {});
        owner.scan().unwrap();
        let completion = Arc::new(OnceLock::new());
        let scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: Some(Arc::new(Mutex::new(state.library.read_view().unwrap()))),
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_scan(false)
        };

        thread::scope(|scope| {
            let respelled = scope.spawn(|| {
                owner.respell(&alias).unwrap();
                owner.query(ReadView::graph).unwrap().connections.len()
            });
            thread::sleep(Duration::from_millis(100));
            owner.run_steps(0, completion, scan).unwrap();
            assert_eq!(respelled.join().unwrap(), 1);
        });
    }

    #[test]
    fn should_allow_a_save_while_a_query_retains_its_read_view() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();

        let notes = owner
            .query(|view| {
                assert!(owner.try_read().is_some(), "query held the operation guard");
                save_current(&owner.read(), "note.md", "# After")?;
                assert_eq!(owner.read().read_note("note.md".into())?.content, "# After");
                view.list_notes(&Default::default())
            })
            .unwrap();

        assert_eq!(notes[0].title, "Before");
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()[0]
                .title,
            "After"
        );
    }

    #[test]
    fn should_reject_a_query_result_after_its_library_is_replaced() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("old.md"), "# Old").unwrap();
        let owner = LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("new.md"), "# New").unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let mut preparation = replacement.begin_scan(false);
        while !replacement.advance_scan(&mut preparation).unwrap() {}
        replacement.finish_scan(preparation).unwrap();

        let result = owner.query(|view| {
            assert!(owner.try_read().is_some());
            owner.replace_scanned(replacement);
            view.list_notes(&Default::default())
        });

        assert_eq!(result.unwrap_err().message, "The selected library changed");
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()[0]
                .path,
            "new.md"
        );
    }

    #[test]
    fn should_allow_file_operations_when_index_recovery_fails() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        fs::write(directory.path().join("broken.md"), [0xff]).unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        assert!(owner.query(|view| view.list_tags()).is_err());
        save_current(&owner.read(), "note.md", "# After").unwrap();
        assert_eq!(
            owner.read().read_note("note.md".into()).unwrap().content,
            "# After"
        );
        assert!(owner.query(|view| view.list_tags()).is_err());
        fs::write(directory.path().join("broken.md"), "# Repaired").unwrap();
        let notes = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap();
        assert_eq!(notes.len(), 2);
        assert!(notes.iter().any(|note| note.title == "After"));
        assert!(notes.iter().any(|note| note.title == "Repaired"));
    }

    #[test]
    fn should_announce_a_change_that_a_failed_rebuild_indexed() {
        let directory = tempfile::tempdir().unwrap();
        let (sender, found) = std::sync::mpsc::channel();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            move |event| {
                if let LibraryEvent::Found(changes) = event {
                    sender.send(changes.paths).unwrap();
                }
            },
        );
        owner.scan().unwrap();
        fs::write(directory.path().join("bad.md"), [0xff]).unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();

        assert!(owner.rebuild().is_err());

        assert_eq!(found.try_iter().collect::<Vec<_>>(), [["note.md"]]);
    }

    #[test]
    fn should_cancel_scan_work_and_events_from_a_replaced_library() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("old.md"), "# Old").unwrap();
        let owner = LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        );
        let completion = Arc::new(OnceLock::new());
        let scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: None,
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_scan(false)
        };
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("new.md"), "# New").unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let mut preparation = replacement.begin_scan(false);
        while !replacement.advance_scan(&mut preparation).unwrap() {}
        replacement.finish_scan(preparation).unwrap();
        owner.replace_scanned(replacement);

        assert!(owner.run_steps(0, completion.clone(), scan).is_err());
        assert!(completion.get().unwrap().is_err());
        owner.publish(0, || {
            panic!("old events must not reach the current library")
        });
        assert!(owner
            .observe(0, vec![fresh.path().join("new.md")])
            .unwrap()
            .paths
            .is_empty());
        let notes = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].path, "new.md");
        owner.publish(1, || assert!(owner.try_read().is_some()));
    }

    fn reporting_owner(library: Library) -> (LibraryOwner, std::sync::mpsc::Receiver<IndexStatus>) {
        let (sender, statuses) = std::sync::mpsc::channel();
        let owner = LibraryOwner::new(library, move |event| {
            if let LibraryEvent::Status(status) = event {
                sender.send(status).unwrap();
            }
        });
        (owner, statuses)
    }

    #[test]
    fn should_report_scanning_while_readers_wait_and_ready_after_the_scan() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        let (owner, statuses) = reporting_owner(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
        );
        assert_eq!(owner.status(), IndexStatus::Scanning);

        owner.scan().unwrap();

        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            [IndexStatus::Ready]
        );
        assert_eq!(owner.status(), IndexStatus::Ready);
    }

    #[test]
    fn should_report_a_failed_scan_with_its_reason() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("broken.md"), [0xff]).unwrap();
        let (owner, statuses) = reporting_owner(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
        );

        let Err(error) = owner.query(|view| view.list_tags()) else {
            panic!("an unreadable note must fail recovery");
        };

        let failed = IndexStatus::Failed {
            reason: error.message,
        };
        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            std::slice::from_ref(&failed)
        );
        assert_eq!(owner.status(), failed);

        fs::write(directory.path().join("broken.md"), "# Repaired").unwrap();
        owner.query(|view| view.list_tags()).unwrap();

        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            [IndexStatus::Scanning, IndexStatus::Ready]
        );
    }

    #[test]
    fn should_drop_a_status_change_overtaken_before_publication() {
        let old = tempfile::tempdir().unwrap();
        let (owner, statuses) =
            reporting_owner(Library::open(old.path(), &old.path().join(".index")).unwrap());
        owner.scan().unwrap();
        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            [IndexStatus::Ready]
        );
        let stale = set_status(
            &mut owner.foreground(),
            IndexStatus::Failed {
                reason: "overtaken".into(),
            },
        );
        let fresh = tempfile::tempdir().unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let mut preparation = replacement.begin_scan(false);
        while !replacement.advance_scan(&mut preparation).unwrap() {}
        replacement.finish_scan(preparation).unwrap();
        owner.replace_scanned(replacement);

        owner.report(stale);

        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            [IndexStatus::Ready]
        );
        assert_eq!(owner.status(), IndexStatus::Ready);
    }

    #[test]
    fn should_not_report_a_healthy_rebuild_as_scanning() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        let (owner, statuses) = reporting_owner(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
        );
        owner.scan().unwrap();
        assert_eq!(statuses.try_iter().count(), 1);

        owner.rebuild().unwrap();

        assert_eq!(statuses.try_iter().count(), 0);
        assert_eq!(owner.status(), IndexStatus::Ready);
    }

    #[test]
    fn should_report_ready_after_a_replacement() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("broken.md"), [0xff]).unwrap();
        let (owner, statuses) =
            reporting_owner(Library::open(old.path(), &old.path().join(".index")).unwrap());
        assert!(owner.query(|view| view.list_tags()).is_err());
        assert!(matches!(owner.status(), IndexStatus::Failed { .. }));
        let fresh = tempfile::tempdir().unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let mut preparation = replacement.begin_scan(false);
        while !replacement.advance_scan(&mut preparation).unwrap() {}
        replacement.finish_scan(preparation).unwrap();

        owner.replace_scanned(replacement);

        assert_eq!(statuses.try_iter().last(), Some(IndexStatus::Ready));
        assert_eq!(owner.status(), IndexStatus::Ready);
    }

    #[test]
    fn should_abandon_a_running_scan_on_shutdown_and_let_the_next_launch_finish_it() {
        let directory = tempfile::tempdir().unwrap();
        for index in 0..40 {
            fs::write(
                directory.path().join(format!("note-{index}.md")),
                format!("# Note {index}"),
            )
            .unwrap();
        }
        let (owner, statuses) = reporting_owner(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
        );
        let owner = Arc::new(owner);
        let completion = Arc::new(OnceLock::new());
        let scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: None,
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_scan(false)
        };
        let paused = owner.read();
        let scanner = owner.clone();
        let scan_completion = completion.clone();
        let scanning = thread::spawn(move || scanner.run_steps(0, scan_completion, scan));
        let closer = owner.clone();
        let closing = thread::spawn(move || closer.shutdown());
        while !owner.closing() {
            thread::yield_now();
        }
        drop(paused);

        let Err(failure) = scanning.join().unwrap() else {
            panic!("a scan must not finish after shutdown");
        };
        closing.join().unwrap();

        assert_eq!(failure.error.message, "The library is closing");
        assert!(completion.get().unwrap().is_err());
        assert!(owner.read().index_needs_rebuild());
        let Err(refused) = owner.query(|view| view.list_tags()) else {
            panic!("a query must not answer after shutdown");
        };
        assert_eq!(refused.message, "The library is closing");
        let failed = IndexStatus::Failed {
            reason: "The library is closing".into(),
        };
        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            std::slice::from_ref(&failed)
        );
        assert_eq!(owner.status(), failed);

        let relaunched = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        relaunched.scan().unwrap();
        assert_eq!(
            relaunched
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()
                .len(),
            40
        );
    }

    #[test]
    fn should_return_from_shutdown_when_no_scan_is_running() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        let owner = LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();

        owner.shutdown();

        let Err(error) = owner.scan() else {
            panic!("a scan must not start after shutdown");
        };
        assert_eq!(error.message, "The library is closing");
        assert_eq!(
            owner.read().read_note("note.md".into()).unwrap().content,
            "# Note"
        );
    }

    #[test]
    fn should_queue_observations_for_a_prepared_replacement_and_index_them_when_installed() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("old.md"), "# Old").unwrap();
        let owner = LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("one.md"), "# One").unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        // The watcher reports paths under the resolved root, as the library names it.
        let late = replacement.directory().as_std_path().join("late.md");

        let preparation = owner.begin_replacement();
        owner.prepare(&replacement).unwrap();
        fs::write(&late, "# Late").unwrap();
        let held = owner
            .observe(preparation.generation, vec![late.clone()])
            .unwrap();
        assert!(held.paths.is_empty());
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()
                .len(),
            1
        );

        let observed = owner.replace_scanned(replacement);
        drop(preparation);

        assert_eq!(observed, vec![late]);
        let replayed = owner.observe(1, observed).unwrap();
        assert_eq!(replayed.paths, vec!["late.md"]);
        let mut paths: Vec<_> = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap()
            .into_iter()
            .map(|note| note.path)
            .collect();
        paths.sort();
        assert_eq!(paths, vec!["late.md", "one.md"]);
    }

    #[test]
    fn should_drop_a_queue_when_its_preparation_is_abandoned() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("old.md"), "# Old").unwrap();
        let owner = LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        );
        owner.scan().unwrap();
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("one.md"), "# One").unwrap();

        let abandoned = owner.begin_replacement();
        let generation = abandoned.generation;
        owner
            .observe(generation, vec![fresh.path().join("one.md")])
            .unwrap();
        drop(abandoned);

        assert!(owner
            .observe(generation, vec![fresh.path().join("one.md")])
            .unwrap()
            .paths
            .is_empty());
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let preparation = owner.begin_replacement();
        owner.prepare(&replacement).unwrap();
        assert_eq!(preparation.generation, generation);
        assert!(owner.replace_scanned(replacement).is_empty());
    }

    #[test]
    fn should_prepare_a_replacement_while_the_operation_guard_is_held() {
        let old = tempfile::tempdir().unwrap();
        fs::write(old.path().join("old.md"), "# Old").unwrap();
        let owner = Arc::new(LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        ));
        owner.scan().unwrap();
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("one.md"), "# One").unwrap();
        fs::write(fresh.path().join("two.md"), "# Two").unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        let held = owner.read();
        let (sender, prepared) = std::sync::mpsc::channel();
        let preparer = owner.clone();
        thread::spawn(move || {
            sender
                .send(preparer.prepare(&replacement).map(|()| replacement))
                .unwrap();
        });

        let prepared_replacement = prepared
            .recv_timeout(Duration::from_secs(5))
            .expect("preparation must not wait on the operation guard")
            .unwrap();

        assert_eq!(held.read_note("old.md".into()).unwrap().content, "# Old");
        drop(held);
        owner.replace_scanned(prepared_replacement);
        assert_eq!(
            owner
                .query(|view| view.list_notes(&Default::default()))
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn should_stop_preparing_a_replacement_when_closing() {
        let old = tempfile::tempdir().unwrap();
        let owner = LibraryOwner::new(
            Library::open(old.path(), &old.path().join(".index")).unwrap(),
            |_| {},
        );
        let fresh = tempfile::tempdir().unwrap();
        fs::write(fresh.path().join("one.md"), "# One").unwrap();
        let replacement = Library::open(fresh.path(), &fresh.path().join(".index")).unwrap();
        owner.shutdown();

        let Err(error) = owner.prepare(&replacement) else {
            panic!("preparation must stop after shutdown");
        };

        assert_eq!(error.message, "The library is closing");
    }

    #[test]
    fn should_keep_complete_paths_visible_during_a_folder_rescan() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("before")).unwrap();
        fs::write(directory.path().join("before/note.md"), "# Note").unwrap();
        let owner = Arc::new(LibraryOwner::new(
            Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
            |_| {},
        ));
        owner.scan().unwrap();
        fs::rename(
            directory.path().join("before"),
            directory.path().join("after"),
        )
        .unwrap();
        let completion = Arc::new(OnceLock::new());
        let mut scan = {
            let mut state = owner.foreground();
            state.active = Some(ActiveScan {
                completion: completion.clone(),
                view: Some(Arc::new(Mutex::new(state.library.read_view().unwrap()))),
                changed: Vec::new(),
                announces: Announces::Always,
            });
            state.library.begin_observations(vec![state
                .library
                .directory()
                .as_std_path()
                .join("after")])
        };
        {
            let library = owner.read();
            while library
                .read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()
                .len()
                < 2
            {
                assert!(!library.advance_scan(&mut scan).unwrap());
            }
        }
        let previous = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap();
        assert_eq!(previous.len(), 1);
        assert_eq!(previous[0].path, "before/note.md");
        owner.run_steps(0, completion, scan).unwrap();
        let notes = owner
            .query(|view| view.list_notes(&Default::default()))
            .unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].path, "after/note.md");
    }
}

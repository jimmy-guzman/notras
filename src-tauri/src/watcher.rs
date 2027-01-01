use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use notify::{EventKindMask, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{
    new_debouncer_opt, Config, DebounceEventResult, DebouncedEvent, Debouncer, RecommendedCache,
};
use notras_core::CommandError;
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};
use tauri_specta::Event as _;

use crate::bindings::WatchFailed;
use crate::notes;
use crate::state::AppState;

/// A running watcher. Its recovery acts only while `_kept` is held, so dropping
/// the watcher also calls off a recovery that is still waiting its turn.
pub struct NotesWatcher {
    _debouncer: Debouncer<RecommendedWatcher, RecommendedCache>,
    _kept: Arc<()>,
}

/// Why changes in the notes folder can go unseen, until the main window takes it.
#[derive(Default)]
pub(crate) struct WatchFailure(Mutex<Option<String>>);

/// Take the reason once, even if the main webview was loading when watching failed.
#[tauri::command]
pub fn take_watch_failure<R: Runtime>(
    window: WebviewWindow<R>,
    failure: State<'_, WatchFailure>,
) -> Result<Option<String>, CommandError> {
    if window.label() != "main" {
        return Err("Only the main window can receive a watch failure".into());
    }
    Ok(failure
        .0
        .lock()
        .expect("the watch failure was poisoned")
        .take())
}

pub(crate) fn watch_error(error: notify::Error) -> CommandError {
    let reason = match &error.kind {
        notify::ErrorKind::Io(error) => CommandError::io_reason(error),
        notify::ErrorKind::PathNotFound => "The folder no longer exists".into(),
        notify::ErrorKind::WatchNotFound => "The folder is no longer being watched".into(),
        notify::ErrorKind::MaxFilesWatch => "The system's file watch limit has been reached".into(),
        _ => {
            log::error!("unexpected folder watcher failure: {error}");
            "An unexpected error".into()
        }
    };
    CommandError::with_source(reason, error)
}

/// Forget why the last watcher failed, once a fresh one has taken its place.
pub(crate) fn clear_failure<R: Runtime>(app: &AppHandle<R>) {
    app.state::<WatchFailure>()
        .0
        .lock()
        .expect("the watch failure was poisoned")
        .take();
}

/// Hold why the notes folder is not fully watched, and tell the main window.
pub(crate) fn report_failure<R: Runtime>(app: &AppHandle<R>, error: notify::Error) {
    *app.state::<WatchFailure>()
        .0
        .lock()
        .expect("the watch failure was poisoned") = Some(watch_error(error).message);
    if let Err(unsent) = WatchFailed.emit(app) {
        log::error!("could not emit watch-failed: {unsent}");
    }
}

/// The changed paths the library found while looking at `paths`, or `None` when
/// it is closing.
/// One unreadable note fails the scan, and the other changes still count.
fn observe<R: Runtime>(
    app: &AppHandle<R>,
    generation: u64,
    paths: Vec<PathBuf>,
) -> Option<Vec<String>> {
    let state = app.state::<AppState>();
    match state.library.observe(generation, paths) {
        Ok(changed) => Some(changed.paths),
        Err(_) if state.library.closing() => None,
        Err(failure) => {
            log::error!("could not reconcile observed paths: {}", failure.error);
            Some(failure.changed)
        }
    }
}

/// Walk the whole folder and report all of it, since an image or a code file
/// has no index row to tell whether it changed.
pub(crate) fn refresh_all<R: Runtime>(app: &AppHandle<R>, notes_dir: &Path, generation: u64) {
    if observe(app, generation, vec![notes_dir.to_owned()]).is_some() {
        notes::emit_changed(app, generation, Vec::new());
    }
}

fn handle<R: Runtime>(
    app: &AppHandle<R>,
    notes_dir: &Path,
    generation: u64,
    events: &[DebouncedEvent],
) {
    // The system can drop events in a burst without naming what it dropped.
    if events.iter().any(|event| event.need_rescan()) {
        refresh_all(app, notes_dir, generation);
        return;
    }
    let paths = events
        .iter()
        .flat_map(|event| event.paths.iter().cloned())
        .collect();
    if let Some(changed) = observe(app, generation, paths).filter(|changed| !changed.is_empty()) {
        notes::emit_changed(app, generation, changed);
    }
}

/// Replace a watcher that failed, or report the failure of one that already
/// was a replacement, then look for what went unseen. A watcher that cannot be
/// replaced stays, since one at the system's watch limit still sees most folders.
fn recover<R: Runtime>(
    app: &AppHandle<R>,
    notes_dir: &Path,
    generation: u64,
    restarted: bool,
    kept: &Weak<()>,
    error: notify::Error,
) {
    let state = app.state::<AppState>();
    let mut watcher = state.watcher();
    if state.library.closing() || kept.strong_count() == 0 {
        return;
    }
    if restarted {
        report_failure(app, error);
    } else {
        match watch(app.clone(), notes_dir.to_owned(), generation, true) {
            Ok(fresh) => *watcher = Some(fresh),
            Err(refused) => report_failure(app, refused),
        }
    }
    drop(watcher);
    refresh_all(app, notes_dir, generation);
}

/// What a watcher does with each batch. `restarted` marks one that replaced a
/// failed watcher. Only a watcher's first failure is acted on, since each
/// folder it cannot watch is a failure of its own.
fn handler<R: Runtime>(
    app: AppHandle<R>,
    notes_dir: PathBuf,
    generation: u64,
    restarted: bool,
    kept: Weak<()>,
) -> impl FnMut(DebounceEventResult) + Send + 'static {
    let mut failed = false;
    move |result| match result {
        Ok(events) => handle(&app, &notes_dir, generation, &events),
        Err(errors) => {
            for error in &errors {
                log::error!("watching the notes dir failed: {error}");
            }
            if failed {
                return;
            }
            if let Some(error) = errors.into_iter().next() {
                failed = true;
                let recovering = app.clone();
                let dir = notes_dir.clone();
                let kept = kept.clone();
                // A folder switch holds the watcher while it scans, and this
                // thread has to keep delivering events meanwhile.
                std::thread::spawn(move || {
                    recover(&recovering, &dir, generation, restarted, &kept, error);
                });
            }
        }
    }
}

fn watch<R: Runtime>(
    app: AppHandle<R>,
    notes_dir: PathBuf,
    generation: u64,
    restarted: bool,
) -> Result<NotesWatcher, notify::Error> {
    // The library reads no linked folder, and a link that loops back or cannot
    // be read would count as a failure of the watcher on Linux.
    let config = notify::Config::default()
        .with_event_kinds(EventKindMask::CORE)
        .with_follow_symlinks(false);
    let kept = Arc::new(());
    let mut debouncer = new_debouncer_opt(
        Config::default()
            .with_timeout(Duration::from_millis(50))
            .with_notify_config(config),
        handler(
            app,
            notes_dir.clone(),
            generation,
            restarted,
            Arc::downgrade(&kept),
        ),
        RecommendedCache::new(),
    )?;
    debouncer.watch(&notes_dir, RecursiveMode::Recursive)?;

    Ok(NotesWatcher {
        _debouncer: debouncer,
        _kept: kept,
    })
}

/// Watch the notes directory for external writers (editors, git, AI agents).
/// Our own note writes are indexed synchronously by the commands; the mtime skip
/// in `index_note` keeps those from echoing back out as change events. An image
/// has no row to skip on, so one is reported whoever wrote it.
///
/// A watcher that fails later is replaced once. A second failure is reported.
pub fn start<R: Runtime>(
    app: AppHandle<R>,
    notes_dir: PathBuf,
    generation: u64,
) -> Result<NotesWatcher, notify::Error> {
    watch(app, notes_dir, generation, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bindings::NotesChanged;
    use crate::library::LibraryOwner;
    use crate::state::QuitHandshake;
    use notify::event::Flag;
    use notras_core::{Library, NoteFilters};
    use std::fs;
    use std::sync::mpsc;
    use std::time::Instant;
    use tauri::Listener;

    #[test]
    fn should_report_a_note_only_once_it_can_be_read() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        let (app, events) = app_over(&notes_dir);
        let path = notes_dir.join("note.md");
        let changed = DebouncedEvent::new(
            notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
                .add_path(path.clone()),
            Instant::now(),
        );

        fs::write(&path, [0xff]).unwrap();
        handle(app.handle(), &notes_dir, 0, std::slice::from_ref(&changed));
        assert!(events.try_recv().is_err());

        fs::write(&path, "# Repaired").unwrap();
        handle(app.handle(), &notes_dir, 0, std::slice::from_ref(&changed));

        let (name, payload) = events.try_recv().unwrap();
        assert_eq!(
            (name, payload.as_str()),
            ("notes-changed", r#"{"paths":["note.md"]}"#)
        );

        handle(app.handle(), &notes_dir, 0, &[changed]);
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn should_report_other_changes_while_a_note_cannot_be_read() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        fs::write(notes_dir.join("good.md"), "# Good").unwrap();
        fs::write(notes_dir.join("untouched.md"), "# Untouched").unwrap();
        let (app, events) = app_over(&notes_dir);
        let change = |name: &str, content: &[u8]| {
            fs::write(notes_dir.join(name), content).unwrap();
            let event =
                notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
                    .add_path(notes_dir.join(name));
            handle(
                app.handle(),
                &notes_dir,
                0,
                &[DebouncedEvent::new(event, Instant::now())],
            );
        };

        let sent = || events.try_recv().ok().map(|(_, payload)| payload);

        change("bad.md", &[0xff]);
        assert_eq!(sent(), None);
        change("bad.md", &[0xff]);
        assert_eq!(sent(), None);

        change("good.md", b"# Better");
        assert_eq!(sent().unwrap(), r#"{"paths":["good.md"]}"#);

        change("data.csv", b"city");
        assert_eq!(sent().unwrap(), r#"{"paths":["data.csv"]}"#);

        let dropped = notify::Event::new(notify::EventKind::Other).set_flag(Flag::Rescan);
        handle(
            app.handle(),
            &notes_dir,
            0,
            &[DebouncedEvent::new(dropped, Instant::now())],
        );
        assert_eq!(sent().unwrap(), r#"{"paths":[]}"#);
    }

    #[test]
    fn should_report_a_change_that_a_query_found_while_repairing_the_index() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        let (app, events) = app_over(&notes_dir);
        let path = notes_dir.join("note.md");
        fs::write(&path, [0xff]).unwrap();
        let changed = notify::Event::new(notify::EventKind::Any).add_path(path.clone());
        handle(
            app.handle(),
            &notes_dir,
            0,
            &[DebouncedEvent::new(changed, Instant::now())],
        );
        let state = app.state::<AppState>();
        assert!(state.library.query(|view| view.list_tags()).is_err());
        assert!(events.try_recv().is_err());
        fs::write(&path, "# Repaired").unwrap();

        state.library.query(|view| view.list_tags()).unwrap();

        let (_, payload) = events.try_recv().unwrap();
        assert_eq!(payload, r#"{"paths":["note.md"]}"#);
        state.library.query(|view| view.list_tags()).unwrap();
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn should_report_nothing_while_the_library_closes() {
        let directory = tempfile::tempdir().unwrap();
        let (app, events) = app_over(directory.path());
        app.state::<AppState>().library.shutdown();
        let dropped = notify::Event::new(notify::EventKind::Other).set_flag(Flag::Rescan);

        handle(
            app.handle(),
            directory.path(),
            0,
            &[DebouncedEvent::new(dropped, Instant::now())],
        );

        assert!(events.try_recv().is_err());
    }

    #[test]
    fn should_report_a_data_file_changed_along_with_a_repaired_note() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        let (app, events) = app_over(&notes_dir);
        let (note, data) = (notes_dir.join("note.md"), notes_dir.join("data.csv"));
        let changed = |path: &Path| {
            DebouncedEvent::new(
                notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
                    .add_path(path.to_owned()),
                Instant::now(),
            )
        };
        fs::write(&note, [0xff]).unwrap();
        handle(app.handle(), &notes_dir, 0, &[changed(&note)]);

        fs::write(&note, "# Repaired").unwrap();
        fs::write(&data, "city").unwrap();
        handle(
            app.handle(),
            &notes_dir,
            0,
            &[changed(&note), changed(&data)],
        );

        let (_, payload) = events.try_recv().unwrap();
        assert_eq!(payload, r#"{"paths":["data.csv","note.md"]}"#);
    }

    #[test]
    fn should_report_the_whole_library_when_the_system_dropped_events() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let notes_dir = library.directory().as_std_path().to_owned();
        let contract = crate::bindings::builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: LibraryOwner::new(library, |_| {}),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let (sender, events) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender.send(event.payload().to_owned()).unwrap();
        });
        let state = app.state::<AppState>();
        state.library.scan().unwrap();
        let dropped = notify::Event::new(notify::EventKind::Other).set_flag(Flag::Rescan);
        let above = notes_dir.parent().unwrap().to_owned();

        // Linux and Windows name no path, and macOS can name a folder above the library.
        for (name, event) in [
            ("first.md", dropped.clone()),
            ("second.md", dropped.add_path(above)),
        ] {
            fs::write(notes_dir.join(name), "# Missed").unwrap();

            handle(
                app.handle(),
                &notes_dir,
                0,
                &[DebouncedEvent::new(event, Instant::now())],
            );

            let sent: NotesChanged = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
            assert!(sent.paths.is_empty(), "{name}");
            let notes = state
                .library()
                .read_view()
                .unwrap()
                .list_notes(&NoteFilters::default())
                .unwrap();
            assert!(notes.iter().any(|note| note.path == name), "{name}");
        }
    }

    /// An app over `notes_dir`, with every `notes-changed` and `watch-failed` it sends, by name.
    fn app_over(
        notes_dir: &Path,
    ) -> (
        tauri::App<tauri::test::MockRuntime>,
        mpsc::Receiver<(&'static str, String)>,
    ) {
        let library = Library::open(notes_dir, &notes_dir.join(".index")).unwrap();
        let contract = crate::bindings::builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(WatchFailure::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let handle = app.handle().clone();
        app.manage(AppState {
            library: LibraryOwner::new(library, move |event| notes::announce(&handle, event)),
            watcher: Mutex::new(None),
            quit: QuitHandshake::default(),
        });
        let (sender, events) = mpsc::channel();
        for name in ["notes-changed", "watch-failed"] {
            let named = sender.clone();
            app.listen(name, move |event| {
                named.send((name, event.payload().to_owned())).unwrap();
            });
        }
        app.state::<AppState>().library.scan().unwrap();
        (app, events)
    }

    fn held_failure(app: &tauri::App<tauri::test::MockRuntime>) -> Option<String> {
        app.state::<WatchFailure>().0.lock().unwrap().clone()
    }

    #[test]
    fn should_watch_again_and_find_what_it_missed_after_a_failure() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        let (app, events) = app_over(&notes_dir);
        fs::write(notes_dir.join("missed.md"), "# Missed").unwrap();
        let kept = Arc::new(());
        let mut failing = handler(
            app.handle().clone(),
            notes_dir.clone(),
            0,
            false,
            Arc::downgrade(&kept),
        );

        failing(Err(vec![notify::Error::generic("stopped")]));

        let wait = Duration::from_secs(5);
        let (name, payload) = events.recv_timeout(wait).unwrap();
        assert_eq!(
            (name, payload.as_str()),
            ("notes-changed", r#"{"paths":[]}"#)
        );
        assert_eq!(held_failure(&app), None);
        let state = app.state::<AppState>();
        let notes = state
            .library()
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters::default())
            .unwrap();
        assert_eq!(notes.len(), 1);

        fs::write(notes_dir.join("later.md"), "# Later").unwrap();
        loop {
            let (_, later) = events.recv_timeout(wait).unwrap();
            if later.contains("later.md") {
                break;
            }
        }
        *state.watcher() = None;
    }

    #[test]
    fn should_report_one_failure_when_a_restarted_watcher_fails() {
        let directory = tempfile::tempdir().unwrap();
        let (app, events) = app_over(directory.path());
        let kept = Arc::new(());
        let mut failing = handler(
            app.handle().clone(),
            directory.path().to_owned(),
            0,
            true,
            Arc::downgrade(&kept),
        );
        let limit = || notify::Error::new(notify::ErrorKind::MaxFilesWatch);

        failing(Err(vec![limit()]));
        failing(Err(vec![limit()]));

        let sent: Vec<_> = std::iter::from_fn(|| events.recv_timeout(Duration::from_secs(1)).ok())
            .map(|(name, _)| name)
            .filter(|name| *name == "watch-failed")
            .collect();
        assert_eq!(sent, ["watch-failed"]);
        assert_eq!(
            held_failure(&app).as_deref(),
            Some("The system's file watch limit has been reached")
        );
        assert!(app.state::<AppState>().watcher().is_none());
    }

    #[test]
    fn should_keep_the_failed_watcher_when_it_cannot_be_replaced() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = directory.path().to_owned();
        let (app, events) = app_over(&notes_dir);
        let state = app.state::<AppState>();
        *state.watcher() = Some(start(app.handle().clone(), notes_dir.clone(), 0).unwrap());
        let kept = Arc::new(());
        let mut failing = handler(
            app.handle().clone(),
            notes_dir.join("gone"),
            0,
            false,
            Arc::downgrade(&kept),
        );

        failing(Err(vec![notify::Error::generic("stopped")]));

        loop {
            let (name, _) = events.recv_timeout(Duration::from_secs(5)).unwrap();
            if name == "watch-failed" {
                break;
            }
        }
        // The walk that follows the report ends with this event.
        let (name, _) = events.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(name, "notes-changed");
        assert_eq!(
            held_failure(&app).as_deref(),
            Some("The folder no longer exists")
        );
        assert!(state.watcher().is_some());
        *state.watcher() = None;
    }

    #[test]
    fn should_do_nothing_when_a_watcher_fails_as_it_is_replaced() {
        for restarted in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let (app, events) = app_over(directory.path());
            let state = app.state::<AppState>();
            let kept = Arc::new(());
            let mut failing = handler(
                app.handle().clone(),
                directory.path().to_owned(),
                0,
                restarted,
                Arc::downgrade(&kept),
            );

            let replacing = state.watcher();
            failing(Err(vec![notify::Error::generic("stopped")]));
            drop(kept);
            drop(replacing);

            assert!(events.recv_timeout(Duration::from_secs(1)).is_err());
            assert!(state.watcher().is_none());
            assert_eq!(held_failure(&app), None);
        }
    }

    #[test]
    fn should_not_watch_again_while_the_library_closes() {
        let directory = tempfile::tempdir().unwrap();
        let (app, events) = app_over(directory.path());
        app.state::<AppState>().library.shutdown();
        let kept = Arc::new(());
        let mut failing = handler(
            app.handle().clone(),
            directory.path().to_owned(),
            0,
            false,
            Arc::downgrade(&kept),
        );

        failing(Err(vec![notify::Error::generic("stopped")]));

        assert!(events.recv_timeout(Duration::from_secs(1)).is_err());
        assert!(app.state::<AppState>().watcher().is_none());
        assert_eq!(held_failure(&app), None);
    }

    #[cfg(unix)]
    #[test]
    fn should_watch_a_folder_that_holds_a_link_back_to_itself() {
        let directory = tempfile::tempdir().unwrap();
        let notes_dir = notras_core::canonicalize(directory.path()).unwrap();
        let folder = notes_dir.join("sub");
        fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&notes_dir, folder.join("loop")).unwrap();
        let (app, events) = app_over(&notes_dir);
        let state = app.state::<AppState>();
        *state.watcher() = Some(start(app.handle().clone(), notes_dir, 0).unwrap());

        fs::write(folder.join("later.md"), "# Later").unwrap();

        let sent: Vec<_> =
            std::iter::from_fn(|| events.recv_timeout(Duration::from_secs(2)).ok()).collect();
        assert!(sent.iter().any(|(_, payload)| payload.contains("later.md")));
        assert!(sent.iter().all(|(name, _)| *name == "notes-changed"));
        assert_eq!(held_failure(&app), None);
        *state.watcher() = None;
    }

    #[test]
    fn should_report_watcher_reasons_without_marking_a_note_missing() {
        use std::{error::Error as _, io};

        for (source, reason) in [
            (
                notify::Error::io(io::Error::from(io::ErrorKind::PermissionDenied)),
                "Permission denied",
            ),
            (
                notify::Error::io(io::Error::from(io::ErrorKind::NotFound)),
                "No such file",
            ),
            (
                notify::Error::path_not_found(),
                "The folder no longer exists",
            ),
            (
                notify::Error::watch_not_found(),
                "The folder is no longer being watched",
            ),
            (
                notify::Error::new(notify::ErrorKind::MaxFilesWatch),
                "The system's file watch limit has been reached",
            ),
        ] {
            let error = watch_error(source);
            assert_eq!(error.kind, notras_core::ErrorKind::Failed);
            assert_eq!(error.message, reason);
            assert!(error.source().unwrap().is::<notify::Error>());
        }
    }
}

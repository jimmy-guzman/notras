use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use camino::{Utf8Path, Utf8PathBuf};
use cap_fs_ext::DirExt;
use cap_std::fs::{Dir, ReadDir};
use rusqlite::{Connection, OptionalExtension};

use crate::application::CommandError;
use crate::index::{self, IndexError, ScanReport};
use crate::relative_path::{host_path, join, RelativePath};

#[derive(Debug)]
enum Entry {
    Root,
    Entries {
        dir: Dir,
        relative: String,
        entries: Box<ReadDir>,
    },
    Observed(PathBuf),
}

/// A folder named like a note keeps a trailing slash in the report, so a reader
/// of the report does not take it for a note.
fn reported_folder_path(relative: &str) -> String {
    if index::is_note_file(Path::new(relative)) {
        join(relative, "")
    } else {
        relative.to_owned()
    }
}

/// Why a scan left the index incomplete, and the paths it still found changed.
#[derive(Debug)]
pub struct ScanFailure {
    pub error: CommandError,
    pub changed: Vec<String>,
}

impl From<CommandError> for ScanFailure {
    fn from(error: CommandError) -> Self {
        Self {
            error,
            changed: Vec::new(),
        }
    }
}

/// A resumable scan of one library. The host serializes each step with file
/// mutations; no document bytes are retained between steps.
#[derive(Debug)]
pub struct Scan {
    pub(crate) root: Utf8PathBuf,
    entries: Vec<Entry>,
    force: bool,
    full: bool,
    seen: HashSet<String>,
    folders: HashSet<String>,
    shadowed: Vec<String>,
    paths_complete: bool,
    cleanup: Option<(i64, i64)>,
    stale: Vec<String>,
    deletions: Option<std::vec::IntoIter<String>>,
    report: ScanReport,
}

impl Scan {
    pub(crate) fn new(root: &Utf8Path, force: bool) -> Self {
        Self {
            root: root.to_owned(),
            entries: vec![Entry::Root],
            force,
            full: true,
            seen: HashSet::new(),
            folders: HashSet::new(),
            shadowed: Vec::new(),
            paths_complete: true,
            cleanup: None,
            stale: Vec::new(),
            deletions: None,
            report: ScanReport {
                changed: Vec::new(),
                failures: Vec::new(),
            },
        }
    }

    /// A file that is not a note has no index row to change, and neither has
    /// anything in the attachments store but a note, so each is reported as seen
    /// for the tab that shows it. A removed path cannot say whether it was a
    /// folder, so the whole store counts. A folder the index already holds has no
    /// row to change either, though its images may have. Taken up front, since a
    /// folder change in the batch replaces the entries with a walk.
    pub(crate) fn observed(root: &Utf8Path, paths: Vec<PathBuf>) -> Self {
        let seen = paths
            .iter()
            .filter_map(|path| {
                let relative = index::relative_path(root.as_std_path(), path)?;
                let note = path.is_file() && index::is_note_file(path);
                let folder = path.is_dir() && !relative.is_empty();
                let unindexed = !(index::is_note_file(path) || path.is_dir());
                (unindexed || folder || !(index::is_note_folder(&relative) || note))
                    .then(|| reported_folder_path(&relative))
            })
            .collect();
        Self {
            entries: paths.into_iter().rev().map(Entry::Observed).collect(),
            full: false,
            report: ScanReport {
                changed: seen,
                failures: Vec::new(),
            },
            ..Self::new(root, false)
        }
    }

    /// Walk the whole library in place of the observed entries, and keep the paths
    /// reported up front, since a walk does not find a changed file with no row.
    pub(crate) fn widened(self) -> Self {
        Self {
            entries: vec![Entry::Root],
            full: true,
            ..self
        }
    }

    fn unreadable(&mut self, relative: &str, error: io::Error) {
        let path = host_path(&self.root, relative).into_string();
        log::warn!("could not list {path}: {error}");
        self.shadowed.push(join(relative, ""));
        self.report
            .failures
            .push(IndexError::Unreadable { path, error });
    }

    fn list(&mut self, dir: Dir, relative: String) {
        match dir.entries() {
            Ok(entries) => self.entries.push(Entry::Entries {
                dir,
                relative,
                entries: Box::new(entries),
            }),
            Err(error) => self.unreadable(&relative, error),
        }
    }

    fn index_path(&mut self, conn: &Connection, root: &Dir, path: &str) -> Result<(), IndexError> {
        match index::index_note(conn, root, path, self.force) {
            Ok(true) => self.report.changed.push(path.to_owned()),
            Ok(false) => {}
            Err(IndexError::Io(error)) => {
                let path = host_path(&self.root, path).into_string();
                log::warn!("could not read {path}: {error}");
                self.report
                    .failures
                    .push(IndexError::Unreadable { path, error });
            }
            Err(error) => return Err(error),
        }
        Ok(())
    }

    fn file(&mut self, conn: &Connection, root: &Dir, relative: &str) -> Result<(), IndexError> {
        match RelativePath::parse(relative) {
            Ok(relative) => {
                self.index_path(conn, root, relative.as_str())?;
                self.seen.insert(relative.into_string());
            }
            Err(error) => {
                log::warn!("could not index {relative}: {error}");
                self.paths_complete = false;
                self.report.failures.push(error.into());
            }
        }
        Ok(())
    }

    fn folder(&mut self, conn: &Connection, relative: &str) -> Result<(), IndexError> {
        if RelativePath::parse(relative).is_err() || !index::is_note_folder(relative) {
            return Ok(());
        }
        if index::record_folder(conn, relative)? {
            self.report.changed.push(reported_folder_path(relative));
        }
        self.folders.insert(relative.to_owned());
        Ok(())
    }

    /// Forget folders a complete walk did not find, keeping any under a
    /// directory it could not list.
    fn prune_folders(&mut self, conn: &Connection, root: &Dir) -> Result<(), IndexError> {
        let known = conn
            .prepare("SELECT path FROM folder")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for path in known {
            let prefix = format!("{path}/");
            if self.folders.contains(&path)
                || self.shadowed.iter().any(|dir| prefix.starts_with(dir))
            {
                continue;
            }
            // A foreground move may have created it after the walk passed its parent.
            if root
                .symlink_metadata(&path)
                .is_ok_and(|metadata| metadata.is_dir())
            {
                continue;
            }
            if index::remove_folder(conn, &path)? {
                self.report.changed.push(reported_folder_path(&path));
            }
        }
        Ok(())
    }

    fn child(
        &mut self,
        conn: &Connection,
        root: &Dir,
        dir: &Dir,
        relative: &str,
        entry: &cap_std::fs::DirEntry,
    ) -> Result<(), IndexError> {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            self.paths_complete = false;
            self.report.failures.push(
                io::Error::new(io::ErrorKind::InvalidData, "The path is not valid Unicode").into(),
            );
            return Ok(());
        };
        if name.starts_with('.') {
            return Ok(());
        }
        let child = join(relative, name);
        let kind = match entry.file_type() {
            Ok(kind) => kind,
            Err(error) => {
                self.unreadable(relative, error);
                return Ok(());
            }
        };
        if kind.is_dir() {
            match dir.open_dir_nofollow(name) {
                Ok(child_dir) => {
                    self.folder(conn, &child)?;
                    self.list(child_dir, child);
                }
                Err(error) => self.unreadable(&child, error),
            }
        } else if kind.is_file() && index::is_note_file(Path::new(name)) {
            self.file(conn, root, &child)?;
        }
        Ok(())
    }

    pub(crate) fn step(&mut self, conn: &Connection, root: &Dir) -> Result<bool, IndexError> {
        if let Some(entry) = self.entries.pop() {
            match entry {
                Entry::Root => match root.try_clone() {
                    Ok(dir) => self.list(dir, String::new()),
                    Err(error) => self.unreadable("", error),
                },
                Entry::Entries {
                    dir,
                    relative,
                    mut entries,
                } => match entries.next() {
                    None => {}
                    Some(Err(error)) => {
                        self.entries.push(Entry::Entries {
                            dir,
                            relative: relative.clone(),
                            entries,
                        });
                        self.unreadable(&relative, error);
                    }
                    Some(Ok(dir_entry)) => {
                        let parent = Entry::Entries {
                            dir: dir.try_clone()?,
                            relative: relative.clone(),
                            entries,
                        };
                        self.entries.push(parent);
                        self.child(conn, root, &dir, &relative, &dir_entry)?;
                    }
                },
                Entry::Observed(path) => {
                    let Some(relative) = index::relative_path(self.root.as_std_path(), &path)
                    else {
                        return Ok(false);
                    };
                    let note = index::is_note_file(&path);
                    // The store records no folders, so a path gone from it may have been one.
                    let unknown_removal =
                        !path.exists() && !(note && index::is_note_folder(&relative));
                    if path.is_dir()
                        || unknown_removal
                        || index::is_recorded_folder(conn, &relative)?
                    {
                        self.entries = vec![Entry::Root];
                        self.full = true;
                    } else if note {
                        self.file(conn, root, &relative)?;
                    }
                }
            }
            return Ok(false);
        }
        if !self.full || !self.paths_complete {
            return Ok(true);
        }
        if let Some(deletions) = &mut self.deletions {
            let Some(path) = deletions.next() else {
                self.prune_folders(conn, root)?;
                return Ok(true);
            };
            // A foreground create or move may have arrived after directory enumeration.
            // Re-read the path under the same lock instead of deleting from an old listing.
            if RelativePath::parse(&path).is_ok() {
                self.index_path(conn, root, &path)?;
            } else {
                index::remove(conn, &path)?;
                self.report.changed.push(path);
            }
            return Ok(false);
        }
        let (previous, upper) = match self.cleanup {
            Some(cursor) => cursor,
            None => {
                let upper = conn.query_row("SELECT coalesce(max(id), 0) FROM note", [], |row| {
                    row.get(0)
                })?;
                self.cleanup = Some((0, upper));
                return Ok(false);
            }
        };
        let next = conn
            .query_row(
                "SELECT id, path FROM note WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT 1",
                (previous, upper),
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let Some((id, path)) = next else {
            // Deleting first would lose rows if a later path failed to decode.
            self.deletions = Some(std::mem::take(&mut self.stale).into_iter());
            return Ok(false);
        };
        self.cleanup = Some((id, upper));
        if !self.seen.contains(&path) && !self.shadowed.iter().any(|dir| path.starts_with(dir)) {
            self.stale.push(path);
        }
        Ok(false)
    }

    /// The paths an unfinished scan already found changed.
    pub fn into_changed(self) -> Vec<String> {
        self.finish().changed
    }

    /// A path can be reported up front and again by the walk, so each lands once.
    pub(crate) fn finish(mut self) -> ScanReport {
        self.report.changed.sort_unstable();
        self.report.changed.dedup();
        self.report
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use crate::{CreateNote, Library, NoteName, SaveOutcome};

    #[test]
    fn should_list_every_folder_a_note_could_be_filed_in() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("projects/empty")).unwrap();
        fs::write(directory.path().join("projects/plan.md"), "# Plan").unwrap();
        fs::create_dir(directory.path().join(".hidden")).unwrap();
        fs::create_dir(directory.path().join("attachments")).unwrap();
        fs::write(directory.path().join("attachments/shot.png"), [0]).unwrap();
        fs::create_dir(directory.path().join("images")).unwrap();
        fs::write(directory.path().join("images/shot.png"), [0]).unwrap();
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), directory.path().join("linked")).unwrap();
        }
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();

        assert_eq!(
            library.read_view().unwrap().list_folders().unwrap(),
            ["images", "projects", "projects/empty"]
        );
    }

    #[test]
    fn should_name_the_note_a_scan_could_not_read() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("work")).unwrap();
        fs::write(directory.path().join("work/broken.md"), [0xff]).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}

        let broken = library
            .directory()
            .as_std_path()
            .join("work")
            .join("broken.md");
        assert_eq!(
            library.finish_scan(scan).unwrap_err().error.message,
            format!("This file is not UTF-8 text: {}", broken.display())
        );
    }

    /// Root ignores the mode, so the assertion only runs where it bites.
    #[cfg(unix)]
    #[test]
    fn should_name_the_folder_a_scan_could_not_list() {
        use std::os::unix::fs::PermissionsExt as _;

        let directory = tempfile::tempdir().unwrap();
        let locked = directory.path().join("locked");
        fs::create_dir(&locked).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        let finished = library.finish_scan(scan);
        let blocked = fs::read_dir(&locked).is_err();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).unwrap();

        if blocked {
            assert_eq!(
                finished.unwrap_err().error.message,
                format!(
                    "Permission denied: {}",
                    library.directory().as_std_path().join("locked").display()
                )
            );
        }
    }

    #[test]
    fn should_report_an_image_added_or_removed_outside_the_app() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("attachments")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let image = library
            .directory()
            .as_std_path()
            .join("attachments/photo.png");
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        fs::write(&image, [0]).unwrap();
        assert_eq!(observe(vec![image.clone()]), ["attachments/photo.png"]);

        fs::remove_file(&image).unwrap();
        assert_eq!(observe(vec![image]), ["attachments/photo.png"]);
    }

    #[test]
    fn should_report_a_csv_or_code_file_changed_or_removed_anywhere_in_the_library() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("projects")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let root = library.directory().as_std_path().join("data.csv");
        let filed = library.directory().as_std_path().join("projects/data.tsv");
        let code = library
            .directory()
            .as_std_path()
            .join("projects/config.json");
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        fs::write(&root, "a,b").unwrap();
        fs::write(&filed, "a\tb").unwrap();
        fs::write(&code, "{}").unwrap();
        assert_eq!(
            observe(vec![root.clone(), filed.clone(), code.clone()]),
            ["data.csv", "projects/config.json", "projects/data.tsv"]
        );

        fs::remove_file(&root).unwrap();
        assert!(observe(vec![root]).contains(&"data.csv".to_owned()));
    }

    #[test]
    fn should_report_a_folder_moved_into_or_out_of_the_attachments_store() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("attachments")).unwrap();
        fs::create_dir(directory.path().join("pics")).unwrap();
        fs::write(directory.path().join("pics/photo.png"), [0]).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let root = library.directory().as_std_path();
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        fs::rename(root.join("pics"), root.join("attachments/pics")).unwrap();
        assert_eq!(
            observe(vec![root.join("attachments/pics")]),
            ["attachments/pics"]
        );

        fs::rename(root.join("attachments/pics"), root.join("elsewhere")).unwrap();
        assert!(observe(vec![root.join("attachments/pics")]).contains(&"attachments/pics".into()));
    }

    #[test]
    fn should_stay_quiet_about_an_unchanged_note_in_the_attachments_store() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("attachments")).unwrap();
        fs::write(directory.path().join("attachments/n.md"), "# N").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let note = library.directory().as_std_path().join("attachments/n.md");
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        assert_eq!(observe(vec![note.clone()]), ["attachments/n.md"]);
        assert!(observe(vec![note]).is_empty());
    }

    #[test]
    fn should_report_an_image_and_a_removed_file_seen_in_the_same_batch() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("photo.png"), [0]).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let root = library.directory().as_std_path();

        let mut scan =
            library.begin_observations(vec![root.join("gone.txt"), root.join("photo.png")]);
        while !library.advance_scan(&mut scan).unwrap() {}

        assert_eq!(
            library.finish_scan(scan).unwrap(),
            ["gone.txt", "photo.png"]
        );
    }

    #[test]
    fn should_stay_quiet_about_a_hidden_file_while_reporting_a_visible_one() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join(".trash")).unwrap();
        fs::write(directory.path().join(".trash/old.png"), [0]).unwrap();
        fs::write(directory.path().join("ticket.pdf"), [0]).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let root = library.directory().as_std_path();

        let mut scan =
            library.begin_observations(vec![root.join(".trash/old.png"), root.join("ticket.pdf")]);
        while !library.advance_scan(&mut scan).unwrap() {}

        assert_eq!(library.finish_scan(scan).unwrap(), ["ticket.pdf"]);
    }

    #[test]
    fn should_report_and_forget_empty_folders_removed_or_renamed_on_disk() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("empty")).unwrap();
        fs::create_dir(directory.path().join("named")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();

        fs::remove_dir(directory.path().join("empty")).unwrap();
        fs::rename(
            directory.path().join("named"),
            directory.path().join("renamed"),
        )
        .unwrap();
        fs::create_dir(directory.path().join("fresh")).unwrap();
        let mut observed_scan = library.begin_observations(vec![
            library.directory().as_std_path().join("empty"),
            library.directory().as_std_path().join("named"),
            library.directory().as_std_path().join("renamed"),
            library.directory().as_std_path().join("fresh"),
        ]);
        while !library.advance_scan(&mut observed_scan).unwrap() {}
        let mut changed = library.finish_scan(observed_scan).unwrap();
        changed.sort();

        assert_eq!(changed, ["empty", "fresh", "named", "renamed"]);
        assert_eq!(
            library.read_view().unwrap().list_folders().unwrap(),
            ["fresh", "renamed"]
        );
    }

    #[test]
    fn should_index_a_folder_named_like_a_note_renamed_into_the_library() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(outside.path().join("archive.md")).unwrap();
        fs::write(outside.path().join("archive.md/inner.md"), "# Inner").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let archive = library.directory().as_std_path().join("archive.md");

        fs::rename(outside.path().join("archive.md"), &archive).unwrap();
        let mut scan = library.begin_observations(vec![archive]);
        while !library.advance_scan(&mut scan).unwrap() {}
        let mut changed = library.finish_scan(scan).unwrap();
        changed.sort();

        assert_eq!(changed, ["archive.md/", "archive.md/inner.md"]);
        assert_eq!(
            library.read_view().unwrap().list_folders().unwrap(),
            ["archive.md"]
        );
    }

    #[test]
    fn should_forget_a_folder_named_like_a_note_moved_out_of_the_library() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("archive.md")).unwrap();
        fs::write(directory.path().join("archive.md/inner.md"), "# Inner").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let archive = library.directory().as_std_path().join("archive.md");

        fs::rename(&archive, outside.path().join("archive.md")).unwrap();
        let mut moved_scan = library.begin_observations(vec![archive]);
        while !library.advance_scan(&mut moved_scan).unwrap() {}
        let mut changed = library.finish_scan(moved_scan).unwrap();
        changed.sort();

        assert_eq!(changed, ["archive.md/", "archive.md/inner.md"]);
        let view = library.read_view().unwrap();
        assert!(view.list_folders().unwrap().is_empty());
        assert!(view.list_notes(&Default::default()).unwrap().is_empty());
    }

    #[test]
    fn should_report_a_folder_named_like_a_note_holding_only_images_as_a_folder() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("shots.md")).unwrap();
        fs::write(directory.path().join("shots.md/photo.png"), [0]).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let shots = library.directory().as_std_path().join("shots.md");
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        assert_eq!(observe(vec![shots.clone()]), ["shots.md/"]);

        fs::remove_dir_all(&shots).unwrap();
        assert_eq!(observe(vec![shots]), ["shots.md/"]);
    }

    #[test]
    fn should_report_an_observed_folder_the_index_already_holds() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("shots")).unwrap();
        fs::create_dir(directory.path().join("shots.md")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };
        let shots = library.directory().as_std_path().join("shots");
        let named_like_a_note = library.directory().as_std_path().join("shots.md");
        observe(vec![shots.clone()]);

        fs::write(shots.join("photo.png"), [0]).unwrap();
        fs::write(named_like_a_note.join("photo.png"), [0]).unwrap();

        assert_eq!(observe(vec![shots]), ["shots"]);
        assert_eq!(observe(vec![named_like_a_note]), ["shots.md/"]);
    }

    #[test]
    fn should_not_report_the_library_root_when_it_is_observed() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan =
            library.begin_observations(vec![library.directory().as_std_path().to_path_buf()]);

        while !library.advance_scan(&mut scan).unwrap() {}

        assert!(library.finish_scan(scan).unwrap().is_empty());
    }

    #[test]
    fn should_report_a_folder_named_like_a_note_moved_through_the_attachments_store() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("attachments")).unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(outside.path().join("shots.md")).unwrap();
        fs::write(outside.path().join("shots.md/inner.md"), "# Inner").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let shots = library
            .directory()
            .as_std_path()
            .join("attachments/shots.md");
        let observe = |paths: Vec<std::path::PathBuf>| {
            let mut scan = library.begin_observations(paths);
            while !library.advance_scan(&mut scan).unwrap() {}
            library.finish_scan(scan).unwrap()
        };

        fs::rename(outside.path().join("shots.md"), &shots).unwrap();
        assert!(observe(vec![shots.clone()]).contains(&"attachments/shots.md/".into()));

        fs::remove_dir_all(&shots).unwrap();
        assert!(observe(vec![shots]).contains(&"attachments/shots.md/".into()));
        assert!(library
            .read_view()
            .unwrap()
            .list_notes(&Default::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn should_index_a_note_that_replaces_a_folder_of_the_same_name() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("archive.md")).unwrap();
        fs::write(directory.path().join("archive.md/inner.md"), "# Inner").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let archive = library.directory().as_std_path().join("archive.md");

        fs::remove_dir_all(&archive).unwrap();
        fs::write(&archive, "# Archive").unwrap();
        let mut replaced_scan = library.begin_observations(vec![archive]);
        while !library.advance_scan(&mut replaced_scan).unwrap() {}
        library.finish_scan(replaced_scan).unwrap();

        let view = library.read_view().unwrap();
        assert!(view.list_folders().unwrap().is_empty());
        let notes = view.list_notes(&Default::default()).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].path, "archive.md");
    }

    #[test]
    fn should_not_walk_the_library_for_a_deleted_note() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("gone.md"), "# Gone").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let gone = library.directory().as_std_path().join("gone.md");
        // A walk would find this note, which no observation names.
        fs::write(directory.path().join("unobserved.md"), "# Unobserved").unwrap();

        fs::remove_file(&gone).unwrap();
        let mut deleted_scan = library.begin_observations(vec![gone]);
        while !library.advance_scan(&mut deleted_scan).unwrap() {}

        assert_eq!(library.finish_scan(deleted_scan).unwrap(), ["gone.md"]);
        assert!(library
            .read_view()
            .unwrap()
            .list_notes(&Default::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn should_list_a_folder_a_move_creates_and_keep_it_once_emptied() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();

        library.move_note("note.md".into(), "inbox/later").unwrap();
        assert_eq!(
            library.read_view().unwrap().list_folders().unwrap(),
            ["inbox", "inbox/later"]
        );
        library.move_note("inbox/later/note.md".into(), "").unwrap();
        let mut rescan = library.begin_scan(false);
        while !library.advance_scan(&mut rescan).unwrap() {}
        library.finish_scan(rescan).unwrap();

        assert_eq!(
            library.read_view().unwrap().list_folders().unwrap(),
            ["inbox", "inbox/later"]
        );
    }

    #[test]
    fn should_preserve_saves_moves_and_recreated_files_during_cleanup() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("keep.md"), "# Keep").unwrap();
        fs::write(directory.path().join("gone.md"), "# Gone").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        fs::remove_file(directory.path().join("gone.md")).unwrap();
        let mut forced_scan = library.begin_scan(true);
        while forced_scan.deletions.is_none() {
            assert!(!library.advance_scan(&mut forced_scan).unwrap());
        }

        library
            .create_note(&CreateNote {
                content: Some("# Recreated".into()),
                name: Some(NoteName::Filename("gone".into())),
            })
            .unwrap();
        let expected = library.read_note("keep.md".into()).unwrap().revision;
        library
            .save_note("keep.md", "# Latest", None, &expected)
            .unwrap();
        library.move_note("keep.md".into(), "moved").unwrap();
        while !library.advance_scan(&mut forced_scan).unwrap() {}
        library.finish_scan(forced_scan).unwrap();

        let notes = library
            .read_view()
            .unwrap()
            .list_notes(&Default::default())
            .unwrap();
        assert_eq!(notes.len(), 2);
        assert!(notes
            .iter()
            .any(|note| note.path == "gone.md" && note.title == "Recreated"));
        assert!(notes
            .iter()
            .any(|note| note.path == "moved/keep.md" && note.title == "Latest"));
        assert_eq!(
            library.read_note("moved/keep.md".into()).unwrap().content,
            "# Latest"
        );
    }

    #[test]
    fn should_keep_last_known_rows_until_a_forced_scan_refreshes_them() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Current").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        library
            .conn
            .execute("UPDATE note SET title = 'Previous'", [])
            .unwrap();

        let mut forced_scan = library.begin_scan(true);
        assert_eq!(
            library
                .read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()[0]
                .title,
            "Previous"
        );
        while !library.advance_scan(&mut forced_scan).unwrap() {}
        library.finish_scan(forced_scan).unwrap();
        assert_eq!(
            library
                .read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()[0]
                .title,
            "Current"
        );
    }

    #[test]
    fn should_not_hide_a_failed_mutation_when_a_scan_finishes() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Before").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let mut forced_scan = library.begin_scan(true);
        while forced_scan.deletions.is_none() {
            assert!(!library.advance_scan(&mut forced_scan).unwrap());
        }
        library.conn.execute_batch("CREATE TRIGGER refuse_delete BEFORE DELETE ON note_tag BEGIN SELECT RAISE(FAIL, 'unavailable'); END;").unwrap();
        // A tag gives the trigger an existing row to reject.
        library
            .conn
            .execute("INSERT INTO note_tag VALUES ('note.md', 'old')", [])
            .unwrap();
        let expected = library.read_note("note.md".into()).unwrap().revision;
        let SaveOutcome::Committed { receipt } = library
            .save_note("note.md", "# After", None, &expected)
            .unwrap()
        else {
            panic!("the save should commit at the current revision");
        };
        assert_eq!(receipt.warnings.len(), 1);
        library
            .conn
            .execute_batch("DROP TRIGGER refuse_delete")
            .unwrap();
        while !library.advance_scan(&mut forced_scan).unwrap() {}
        assert!(library.finish_scan(forced_scan).is_err());
        assert!(library.index_needs_rebuild());
        assert_eq!(
            library.read_note("note.md".into()).unwrap().content,
            "# After"
        );
        assert!(library.read_view().is_err());
        let mut recovery_scan = library.begin_scan(true);
        while !library.advance_scan(&mut recovery_scan).unwrap() {}
        library.finish_scan(recovery_scan).unwrap();
        assert_eq!(
            library
                .read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()[0]
                .title,
            "After"
        );
    }
}

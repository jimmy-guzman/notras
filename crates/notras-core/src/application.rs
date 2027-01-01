use std::fs::{self, File};
use std::io::{self, BufRead as _, Read as _, Seek as _, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use cap_std::{ambient_authority, fs::Dir};
use serde::{Deserialize, Serialize};

use crate::{
    frontmatter, index, markdown,
    note_file::{content_revision, in_line_feeds, timestamp_millis, Exchange, TempSibling},
    relationships,
    relative_path::{ensure_folder, host_path, join, valid_segment, Located, RelativePath},
    Library,
};

/// Why a command failed. A webview tab has to tell a file that is gone from a
/// read it should retry or report, and a message string cannot carry that.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorKind {
    Failed,
    NotFound,
}

/// A command failure: the kind the caller branches on, and the message it shows.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
pub struct CommandError {
    pub kind: ErrorKind,
    pub message: String,
    #[serde(skip)]
    #[cfg_attr(feature = "bindings", specta(skip))]
    source: Option<Arc<dyn std::error::Error + Send + Sync>>,
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match &self.source {
            Some(source) => Some(source.as_ref()),
            None => None,
        }
    }
}

impl CommandError {
    /// The reason a syscall gives, in the app's words where it has them, and without the errno.
    pub fn io_reason(error: &io::Error) -> String {
        match error.kind() {
            io::ErrorKind::NotFound => "No such file".to_string(),
            io::ErrorKind::PermissionDenied => "Permission denied".to_string(),
            io::ErrorKind::IsADirectory => "That path is a folder".to_string(),
            io::ErrorKind::ReadOnlyFilesystem => "The volume is read-only".to_string(),
            io::ErrorKind::StorageFull => "The disk is full".to_string(),
            _ => {
                let text = error.to_string();
                text.split_once(" (os error ")
                    .map_or(text.as_str(), |(head, _)| head)
                    .to_string()
            }
        }
    }

    /// Retain a diagnostic cause without exposing it in the serialized failure.
    pub fn with_source(
        message: impl Into<String>,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self {
            kind: ErrorKind::Failed,
            message: message.into(),
            source: Some(Arc::new(source)),
        }
    }
}

/// A missing file is the one failure a tab treats as a deletion; every other
/// syscall failure leaves the note where it was.
impl From<io::Error> for CommandError {
    fn from(error: io::Error) -> Self {
        Self {
            kind: if error.kind() == io::ErrorKind::NotFound {
                ErrorKind::NotFound
            } else {
                ErrorKind::Failed
            },
            message: CommandError::io_reason(&error),
            source: Some(Arc::new(error)),
        }
    }
}

impl From<rusqlite::Error> for CommandError {
    fn from(error: rusqlite::Error) -> Self {
        let reason = match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DiskFull) => "The disk is full",
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
                "The index is busy"
            }
            _ => {
                log::error!("unexpected index failure: {error}");
                "The index could not be used"
            }
        };
        Self::with_source(reason, error)
    }
}

impl From<index::IndexError> for CommandError {
    fn from(error: index::IndexError) -> Self {
        match error {
            index::IndexError::Io(error) => error.into(),
            index::IndexError::Unreadable { path, error } => {
                let reason = if error.kind() == io::ErrorKind::InvalidData {
                    "This file is not UTF-8 text".to_owned()
                } else {
                    Self::io_reason(&error)
                };
                Self::with_source(format!("{reason}: {path}"), error)
            }
            index::IndexError::Db(error) => error.into(),
            index::IndexError::Prose(error) => {
                Self::with_source("The index holds a line that cannot be read", error)
            }
        }
    }
}

/// Every `?` on a `Result<_, String>` lands here, so a command that has nothing
/// to say about the kind keeps its body unchanged.
impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self {
            kind: ErrorKind::Failed,
            message,
            source: None,
        }
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        message.to_string().into()
    }
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteFile {
    pub content: String,
    pub revision: String,
    #[cfg_attr(feature = "bindings", specta(type = crate::UnixMillis))]
    pub updated_at: i64,
}

impl NoteFile {
    /// A file as the frontend holds it, in line feeds alone. The revision is the
    /// one the bytes on disk carry, since that is what a save is checked against.
    fn from_disk(text: String, updated_at: i64) -> Self {
        Self {
            revision: content_revision(&text),
            content: in_line_feeds(&text),
            updated_at,
        }
    }
}

/// `content` in the line endings of the file it replaces, which the frontend
/// never sees. The frontend holds a file in line feeds alone, so a file that
/// mixes LF, CRLF and lone CR takes the ending most of its lines have, which
/// changes the fewest of them. LF wins a tie, and CRLF wins one against CR.
fn in_line_endings_of(disk: &str, content: &str) -> String {
    let crlf = disk.matches("\r\n").count();
    let lone_cr = disk.matches('\r').count() - crlf;
    let lf = disk.matches('\n').count() - crlf;
    let ending = if crlf >= lone_cr && crlf > lf {
        "\r\n"
    } else if lone_cr > lf {
        "\r"
    } else {
        "\n"
    };
    in_line_feeds(content).replace('\n', ending)
}

/// A path as text, refused when it is not valid Unicode, since the webview and
/// the index both hold paths as strings.
pub fn path_text(path: &Path) -> Result<&str, CommandError> {
    path.to_str()
        .ok_or_else(|| "The path is not valid Unicode".into())
}

/// Whether the system would run the file rather than open it.
///
/// LaunchServices executes a file with no extension when its mode allows, and
/// hands `.command`, `.tool` and `.sh` to Terminal; a `.pdf` with an execute
/// bit, which FAT volumes give every file, still opens in its viewer. Windows
/// decides by extension alone.
fn runs_on_open(name: &str, metadata: &cap_std::fs::Metadata) -> bool {
    let extension = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    #[cfg(unix)]
    {
        use cap_std::fs::PermissionsExt as _;

        metadata.permissions().mode() & 0o111 != 0
            && extension
                .as_deref()
                .is_none_or(|ext| matches!(ext, "command" | "sh" | "tool"))
    }
    #[cfg(windows)]
    {
        let _ = metadata;
        extension.as_deref().is_some_and(|ext| {
            matches!(
                ext,
                "bat"
                    | "cmd"
                    | "com"
                    | "cpl"
                    | "exe"
                    | "hta"
                    | "js"
                    | "jse"
                    | "lnk"
                    | "msi"
                    | "pif"
                    | "ps1"
                    | "scr"
                    | "vbe"
                    | "vbs"
                    | "wsf"
                    | "wsh"
            )
        })
    }
}

fn collision(path: &str) -> CommandError {
    let path = Path::new(path);
    let name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    match path.parent().and_then(|folder| folder.to_str()) {
        Some(folder) if !folder.is_empty() => {
            format!("A note named {name} already exists in {folder}").into()
        }
        _ => format!("A note named {name} already exists").into(),
    }
}

fn publish_error(path: &str, error: io::Error) -> CommandError {
    if error.kind() == io::ErrorKind::AlreadyExists {
        CommandError::with_source(collision(path).message, error)
    } else {
        error.into()
    }
}

/// Publish a fully written sibling, refusing a destination that already exists.
fn create_file(target: &Located, rel: &str, content: &str) -> Result<i64, CommandError> {
    let mut temp = TempSibling::create(&target.dir)?;
    write_temp(temp.file_mut(), content)?;
    let updated_at = checked_mtime(temp.file())?;
    temp.publish(&target.name)
        .map_err(|error| publish_error(rel, error))?;
    Ok(updated_at)
}

fn write_temp(file: &mut File, content: &str) -> io::Result<()> {
    file.write_all(content.as_bytes())?;
    // A rename can reach disk before the bytes it publishes, so without this
    // a power cut leaves the empty file this whole dance exists to prevent.
    file.sync_all()
}

/// A committed file change whose derived index or source cleanup needs attention.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum MutationWarning {
    Index { path: String, message: String },
    Cleanup { path: String, message: String },
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MutationReceipt {
    pub path: String,
    pub revision: String,
    #[cfg_attr(feature = "bindings", specta(type = crate::UnixMillis))]
    pub updated_at: i64,
    pub warnings: Vec<MutationWarning>,
}

/// What a save did: published at the expected revision, or refused because the file moved on.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SaveOutcome {
    Committed { receipt: MutationReceipt },
    Conflict { file: NoteFile },
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathMutationReceipt {
    pub path: String,
    pub file: NoteFile,
    pub remaining_source: Option<String>,
    pub title: Option<String>,
    pub warnings: Vec<MutationWarning>,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, Serialize)]
pub struct DeleteReceipt {
    pub path: String,
    pub warnings: Vec<MutationWarning>,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "kebab-case")]
pub enum SaveName {
    Content,
    Filename(String),
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "kebab-case")]
pub enum NoteName {
    Filename(String),
    Title(String),
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Default, Deserialize)]
pub struct CreateNote {
    pub content: Option<String>,
    pub name: Option<NoteName>,
}

fn validate_folder(folder: &str) -> Result<String, CommandError> {
    let folder = folder.trim_matches(frontmatter::is_space);
    if folder.encode_utf16().count() > 120 {
        return Err("Folder must be 120 characters or fewer".into());
    }
    if !folder.is_empty() && !folder.split('/').all(valid_segment) {
        return Err(r"Folder parts cannot be blank, contain \ or :, or start with a dot".into());
    }
    Ok(folder.to_owned())
}

fn validate_filename(filename: &str) -> Result<String, CommandError> {
    let filename = filename.trim_matches(frontmatter::is_space);
    if filename.is_empty() {
        return Err("Filename is required".into());
    }
    if filename.encode_utf16().count() > 120 {
        return Err("Filename must be 120 characters or fewer".into());
    }
    if !valid_segment(filename) {
        return Err(r"Filename cannot contain / \ : or start with a dot".into());
    }
    Ok(filename.to_owned())
}

fn validate_title(title: &str) -> Result<String, CommandError> {
    let title = title.trim_matches(frontmatter::is_space);
    if title.is_empty() {
        return Err("Title is required".into());
    }
    if title.contains(['\n', '\r']) {
        return Err("Title cannot span lines".into());
    }
    Ok(title.to_owned())
}

fn truncate_name(name: &str, limit: usize) -> String {
    let mut units = 0;
    name.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}

/// UTF-16 units a title's filename keeps, so a pasted paragraph does not
/// become the whole name.
const SLUG_LIMIT: usize = 60;

fn filename_from_title(title: &str) -> String {
    let mut separated = String::new();
    for c in title.to_lowercase().chars() {
        let c = if frontmatter::is_space(c) || c.is_control() || "\"*/:<>?\\|".contains(c) {
            '-'
        } else {
            c
        };
        if c != '-' || !separated.ends_with('-') {
            separated.push(c);
        }
    }
    let separated = separated.trim_start_matches(['.', '-']);
    let cut = truncate_name(separated, SLUG_LIMIT);
    let ends_mid_word = separated[cut.len()..]
        .chars()
        .next()
        .is_some_and(|next| next != '-');
    let kept = match cut.rfind('-') {
        Some(boundary) if ends_mid_word => &cut[..boundary],
        _ => cut.as_str(),
    };
    let slug = kept.trim_end_matches(['.', '-']);
    if slug.is_empty() {
        "untitled".into()
    } else {
        slug.to_owned()
    }
}

fn suffixed_filename(base: &str, counter: usize) -> String {
    let suffix = format!("-{counter}");
    let room = 120 - suffix.len();
    let stem = if base.encode_utf16().count() > room {
        truncate_name(base, room)
            .trim_end_matches(['.', '-'])
            .to_owned()
    } else {
        base.to_owned()
    };
    format!("{stem}{suffix}")
}

fn checked_mtime(file: &File) -> Result<i64, CommandError> {
    Ok(timestamp_millis(file.metadata()?.modified())?)
}

/// A publication that either landed or found the file changed underneath it.
enum Publication<T> {
    Committed(T),
    Conflict(NoteFile),
}

impl<T> Publication<T> {
    fn map<U>(self, f: impl FnOnce(T) -> U) -> Publication<U> {
        match self {
            Self::Committed(value) => Publication::Committed(f(value)),
            Self::Conflict(file) => Publication::Conflict(file),
        }
    }
}

/// The text behind an open handle, read from its start.
fn current_text(original: &mut File) -> io::Result<String> {
    original.rewind()?;
    let mut text = String::new();
    original.read_to_string(&mut text)?;
    Ok(text)
}

/// The file and timestamp behind an open handle, read from its start.
fn current_file(original: &mut File) -> Result<NoteFile, CommandError> {
    let text = current_text(original)?;
    Ok(NoteFile::from_disk(text, checked_mtime(original)?))
}

fn handle_identity(file: &File) -> io::Result<(u64, u64)> {
    use cap_fs_ext::MetadataExt as _;

    let metadata = cap_std::fs::Metadata::from_file(file)?;
    Ok((metadata.dev(), metadata.ino()))
}

/// An entry moved to a private name, where only this process can reach it.
struct Withdrawn {
    grave: TempSibling,
}

/// Move the entry at `source` to a name no other writer knows.
fn withdraw(source: &Located, handle: &File) -> Result<Withdrawn, CommandError> {
    let mut grave = TempSibling::create(&source.dir)?;
    grave.take(&source.name, handle)?;
    Ok(Withdrawn { grave })
}

impl Withdrawn {
    fn holds(&self, source: &Located, handle: &File) -> Result<bool, CommandError> {
        Ok(source.sibling(self.grave.name())?.identity()? == handle_identity(handle)?)
    }

    fn give_back(mut self, source: &Located, handle: &File) -> Result<(), CommandError> {
        Ok(self.grave.give_back(&source.name, handle)?)
    }
}

/// A replacement beside its original, which stays open until publication decides.
struct Staged {
    original: File,
    /// The revision of the bytes written, which a save's receipt carries.
    revision: String,
    temp: TempSibling,
    updated_at: i64,
}

/// Write the replacement only while the original still carries `expected`.
fn stage(
    source: &Located,
    content: &str,
    expected: &str,
) -> Result<Publication<Staged>, CommandError> {
    let mut original = source.open_write()?;
    let disk = current_text(&mut original)?;
    if content_revision(&disk) != expected {
        let updated_at = checked_mtime(&original)?;
        return Ok(Publication::Conflict(NoteFile::from_disk(disk, updated_at)));
    }
    let written = in_line_endings_of(&disk, content);
    let mut temp = TempSibling::create(&source.dir)?;
    temp.file()
        .set_permissions(original.metadata()?.permissions())?;
    write_temp(temp.file_mut(), &written)?;
    let updated_at = checked_mtime(temp.file())?;
    Ok(Publication::Committed(Staged {
        original,
        revision: content_revision(&written),
        temp,
        updated_at,
    }))
}

impl Staged {
    /// True when the original handle still names the bytes the save started from.
    fn original_unchanged(&mut self, expected: &str) -> Result<bool, CommandError> {
        Ok(current_file(&mut self.original)?.revision == expected)
    }

    /// Put the replacement at `target`, re-proving the precondition after the swap
    /// where the platform can swap; elsewhere the check-then-rename window is accepted.
    fn exchange_over(
        &mut self,
        source: &Located,
        target: &str,
        expected: &str,
    ) -> Result<Publication<i64>, CommandError> {
        if self.temp.exchange(target)? == Exchange::Unsupported {
            if !self.original_unchanged(expected)? {
                let mut current = source.open_read()?;
                return Ok(Publication::Conflict(current_file(&mut current)?));
            }
            self.temp.replace(target)?;
            return Ok(Publication::Committed(self.updated_at));
        }
        // After the swap the original inode should sit under the temp name. A
        // different inode means a rename landed over the target in between, and
        // it can carry the very bytes the handle still shows, so identity comes
        // before the hash.
        let displaced = source.sibling(self.temp.name())?;
        let intact = displaced.identity()? == handle_identity(&self.original)?
            && self.original_unchanged(expected)?;
        if intact {
            return Ok(Publication::Committed(self.updated_at));
        }
        self.temp.exchange(target)?;
        let mut current = source.open_read()?;
        Ok(Publication::Conflict(current_file(&mut current)?))
    }

    /// Remove the original after `candidate` was published under a new name, unless
    /// it changed in between, in which case the candidate is withdrawn instead.
    /// Each removal first moves the entry to a private name, so a file that lands
    /// under the public name in the meantime is never the one unlinked.
    fn retire_original(
        &mut self,
        source: &Located,
        candidate: &str,
        expected: &str,
    ) -> Result<Publication<Vec<MutationWarning>>, CommandError> {
        // Windows withdraws by handle, which would move an original that a
        // rename already displaced, so the public name is checked first: a
        // foreign file there is left where it is on every platform.
        if source.identity()? == handle_identity(&self.original)? {
            let original = match withdraw(source, &self.original) {
                Ok(original) => original,
                Err(error) => {
                    return Ok(Publication::Committed(vec![MutationWarning::Cleanup {
                        path: source.name.clone(),
                        message: error.message,
                    }]))
                }
            };
            if original.holds(source, &self.original)? && self.original_unchanged(expected)? {
                drop(original);
                return Ok(Publication::Committed(vec![]));
            }
            original.give_back(source, &self.original)?;
        }
        let published = source.sibling(candidate)?;
        let withdrawn = withdraw(&published, self.temp.file())?;
        if withdrawn.holds(&published, self.temp.file())? {
            drop(withdrawn);
        } else {
            withdrawn.give_back(&published, self.temp.file())?;
        }
        let mut current = source.open_read()?;
        Ok(Publication::Conflict(current_file(&mut current)?))
    }
}

fn reconcile(core: &Library, paths: &[&str]) -> Vec<MutationWarning> {
    let mut warnings = Vec::new();
    for path in paths {
        if let Err(error) = index::reindex_file(&core.conn, &core.root, path) {
            core.index_dirty.set(true);
            core.refused.borrow_mut().push((*path).to_owned());
            log::error!("committed {path}, but indexing failed: {error}");
            warnings.push(MutationWarning::Index {
                path: (*path).to_owned(),
                message: CommandError::from(error).message,
            });
        }
    }
    warnings
}

/// Index every folder on the way to `folder`, so the first note moved into a
/// new folder lists it before the watcher's rescan arrives.
fn record_folders(core: &Library, folder: &str) -> Vec<MutationWarning> {
    let mut warnings = Vec::new();
    if folder.is_empty() || !index::is_note_folder(folder) {
        return warnings;
    }
    let ancestors = folder.match_indices('/').map(|(end, _)| &folder[..end]);
    for path in ancestors.chain([folder]) {
        if let Err(error) = index::record_folder(&core.conn, path) {
            core.index_dirty.set(true);
            log::error!("created {path}, but indexing it failed: {error}");
            warnings.push(MutationWarning::Index {
                path: path.to_owned(),
                message: CommandError::from(error).message,
            });
        }
    }
    warnings
}

/// A dangling symlink counts as taken.
fn taken(dir: &Dir, name: &str) -> io::Result<bool> {
    match dir.symlink_metadata(name) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn publish_move(
    core: &Library,
    from: &RelativePath,
    to: &RelativePath,
    content: String,
    metadata: &fs::Metadata,
) -> Result<PathMutationReceipt, CommandError> {
    let source = from.resolve(&core.root)?;
    let (folder, name) = to.split();
    let target = Located {
        dir: ensure_folder(&core.root, folder)?,
        name: name.to_owned(),
    };
    if taken(&target.dir, &target.name)? {
        return Err(collision(to.as_str()));
    }
    let mut temp = TempSibling::create(&target.dir)?;
    temp.file().set_permissions(metadata.permissions())?;
    write_temp(temp.file_mut(), &content)?;
    temp.file()
        .set_times(fs::FileTimes::new().set_modified(metadata.modified()?))?;
    temp.file().sync_all()?;
    let updated_at = checked_mtime(temp.file())?;
    temp.publish(&target.name)
        .map_err(|error| publish_error(to.as_str(), error))?;
    let mut warnings = Vec::new();
    let remaining_source = match source.remove_file() {
        Ok(()) => None,
        Err(error) => {
            log::error!(
                "committed {}, but could not remove {}: {error}",
                to.as_str(),
                from.as_str()
            );
            warnings.push(MutationWarning::Cleanup {
                path: from.as_str().to_owned(),
                message: CommandError::io_reason(&error),
            });
            Some(from.as_str().to_owned())
        }
    };
    warnings.extend(reconcile(core, &[from.as_str(), to.as_str()]));
    warnings.extend(record_folders(core, folder));
    Ok(PathMutationReceipt {
        path: to.as_str().to_owned(),
        file: NoteFile::from_disk(content, updated_at),
        remaining_source,
        title: None,
        warnings,
    })
}

struct FileCommit {
    name: String,
    revision: String,
    updated_at: i64,
    warnings: Vec<MutationWarning>,
}

fn same_file(
    source: &Located,
    candidate: &str,
    identity: (u64, u64),
) -> Result<bool, CommandError> {
    let candidate = source.sibling(candidate)?;
    match candidate.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => Ok(candidate.identity()? == identity),
        Ok(_) => Ok(false),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Publish one complete document and its filename without overwriting another note.
fn save_file(
    source: &Located,
    content: &str,
    name: Option<SaveName>,
    expected: &str,
) -> Result<Publication<FileCommit>, CommandError> {
    if !index::is_note_file(Path::new(&source.name)) {
        return Err("Notes must be Markdown files".into());
    }
    let filename = match name {
        Some(SaveName::Content) => {
            let parsed = frontmatter::parse(content);
            markdown::body_title(parsed.body)
                .map(|title| title.text)
                .or(parsed.frontmatter.title)
                .map(|title| format!("{}.md", filename_from_title(&title)))
        }
        Some(SaveName::Filename(filename)) => {
            if !valid_segment(&filename) || !index::is_note_file(Path::new(&filename)) {
                return Err("Invalid note filename".into());
            }
            Some(filename)
        }
        None => None,
    };
    let mut staged = match stage(source, content, expected)? {
        Publication::Committed(staged) => staged,
        Publication::Conflict(file) => return Ok(Publication::Conflict(file)),
    };
    let revision = staged.revision.clone();
    let Some(filename) = filename else {
        return Ok(staged
            .exchange_over(source, &source.name, expected)?
            .map(|updated_at| FileCommit {
                name: source.name.clone(),
                revision,
                updated_at,
                warnings: vec![],
            }));
    };
    let stem = Path::new(&filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("Invalid filename")?;
    let extension = Path::new(&filename)
        .extension()
        .and_then(|s| s.to_str())
        .ok_or("Invalid filename")?;
    let identity = source.identity()?;
    let mut counter = 1;
    loop {
        let candidate = if counter == 1 {
            filename.clone()
        } else {
            format!("{}.{}", suffixed_filename(stem, counter), extension)
        };
        // The current file, by its own name, another spelling of it on a
        // case-insensitive filesystem, or a hard link: every one displaces the
        // original inode, so the swap's identity check holds for all of them.
        if candidate == source.name || same_file(source, &candidate, identity)? {
            return Ok(staged
                .exchange_over(source, &candidate, expected)?
                .map(|updated_at| FileCommit {
                    name: candidate,
                    revision,
                    updated_at,
                    warnings: vec![],
                }));
        }
        match staged.temp.publish(&candidate) {
            Ok(()) => {
                let updated_at = staged.updated_at;
                return Ok(staged
                    .retire_original(source, &candidate, expected)?
                    .map(|warnings| FileCommit {
                        name: candidate,
                        revision,
                        updated_at,
                        warnings,
                    }));
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => counter += 1,
            Err(error) => return Err(error.into()),
        }
    }
}

pub fn read_external(path: &Path) -> Result<NoteFile, CommandError> {
    if !index::is_note_file(path) {
        return Err("Only Markdown files can be opened".into());
    }
    let file = File::open(path)?;
    let updated_at = timestamp_millis(file.metadata()?.modified())?;
    Ok(NoteFile::from_disk(io::read_to_string(file)?, updated_at))
}

/// The file a relative destination names from an external document.
///
/// Checked on each request rather than granted once: the document has to be a
/// markdown file on disk and the destination relative. `..` climbs and a
/// symlink is followed, since the document is the anchor and nothing around it
/// is the library's to fence.
fn external_target(document: &Path, destination: &str) -> Result<PathBuf, CommandError> {
    if !index::is_note_file(document) {
        return Err("Only Markdown files can be opened".into());
    }
    if !fs::metadata(document)?.is_file() {
        return Err("The document is not a file".into());
    }
    let parent = document
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or("A note outside any folder")?;
    if destination.is_empty() {
        return Err("The destination names no file".into());
    }
    let target = Path::new(destination);
    if target
        .components()
        .any(|part| matches!(part, Component::RootDir | Component::Prefix(_)))
    {
        return Err("The destination names an absolute path".into());
    }
    Ok(dunce::canonicalize(parent.join(target))?)
}

/// The image a decoded relative source names from an external document.
pub fn external_image(document: &Path, src: &str) -> Result<PathBuf, CommandError> {
    let image = external_target(document, src)?;
    if !fs::metadata(&image)?.is_file() {
        return Err("That path is not a file".into());
    }
    Ok(image)
}

/// The file a link in an external document leads to.
///
/// Any regular file resolves: the shell classifies it as a note, external
/// markdown, a csv, or code, and names code notras cannot show for the webview
/// to hand to the system app.
pub fn external_tab(document: &Path, destination: &str) -> Result<PathBuf, CommandError> {
    let target = external_target(document, &relationships::bare_file_destination(destination))?;
    if !fs::metadata(&target)?.is_file() {
        return Err("That path is not a file".into());
    }
    Ok(target)
}

/// The file a link in an external document names, for the system to open.
///
/// Checked the way a note's linked file is before the shell hands it over.
pub fn external_file(document: &Path, destination: &str) -> Result<PathBuf, CommandError> {
    let target = external_target(document, &relationships::bare_file_destination(destination))?;
    if index::is_note_file(&target) {
        return Err("Markdown files open in notras".into());
    }
    let metadata = fs::metadata(&target)?;
    if metadata.is_dir() {
        return Err("That path is a folder".into());
    }
    if !metadata.is_file() {
        return Err("That path is not a file".into());
    }
    ensure_not_program(&target)?;
    Ok(target)
}

/// The csv or tsv file an absolute host path names, canonicalized.
///
/// Checked on each request: a file reached through a note link or "Open With"
/// is read by host path, outside the library handle, so the path has to be
/// absolute and name a regular file with a csv extension.
pub fn csv_file(path: &Path) -> Result<PathBuf, CommandError> {
    if !path.is_absolute() {
        return Err("The path is not absolute".into());
    }
    if !index::is_csv_file(path) {
        return Err("Only CSV files open as tables".into());
    }
    let metadata = fs::metadata(path)?;
    if metadata.is_dir() {
        return Err("That path is a folder".into());
    }
    if !metadata.is_file() {
        return Err("That path is not a file".into());
    }
    Ok(dunce::canonicalize(path)?)
}

/// How many body rows one page holds when the webview asks for rows.
const CSV_PAGE: usize = 256;

/// How many of a column's longest cells the webview lays out to size the column.
const CSV_PROBE: usize = 8;

/// What the webview needs before any body row: the header, padded to the
/// widest row; how many body rows follow; each column's longest cells, as rows,
/// to size it by; and the byte where each page of rows starts, so a page is
/// read without parsing what precedes it. The revision ties the pages to the
/// file as it stood.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, PartialEq, Serialize)]
pub struct CsvFile {
    pub header: Vec<String>,
    pub rows: usize,
    pub probe: Vec<Vec<String>>,
    pub pages: Vec<u64>,
    pub page: usize,
    pub revision: String,
}

/// The length and timestamp a read came from, so a page is refused once the file moved on.
fn file_revision(metadata: &fs::Metadata) -> Result<String, CommandError> {
    Ok(format!(
        "{}:{}",
        timestamp_millis(metadata.modified())?,
        metadata.len()
    ))
}

/// Tab for a `.tsv`, and for a `.csv` whose first line holds more tabs than
/// commas, so a tab-separated file named `.csv` still opens; comma otherwise.
fn csv_delimiter(host: &Path) -> Result<u8, CommandError> {
    if host
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("tsv"))
    {
        return Ok(b'\t');
    }
    let mut first = Vec::new();
    io::BufReader::new(File::open(host)?).read_until(b'\n', &mut first)?;
    let count = |delimiter| first.iter().filter(|&&byte| byte == delimiter).count();
    Ok(if count(b'\t') > count(b',') {
        b'\t'
    } else {
        b','
    })
}

fn csv_reader(host: &Path) -> Result<csv::Reader<File>, CommandError> {
    Ok(csv::ReaderBuilder::new()
        .delimiter(csv_delimiter(host)?)
        .has_headers(false)
        .flexible(true)
        .from_reader(File::open(host)?))
}

fn csv_error(error: csv::Error) -> CommandError {
    let reason = match error.kind() {
        csv::ErrorKind::Utf8 { .. } => "This file is not UTF-8 text".to_owned(),
        csv::ErrorKind::Io(source) => CommandError::io_reason(source),
        _ => error.to_string(),
    };
    CommandError::with_source(reason, error)
}

fn csv_cells(record: &csv::StringRecord) -> Vec<String> {
    record.iter().map(str::to_owned).collect()
}

/// Keep a column's longest cells beside their character counts. The count is
/// the proxy that picks them; the webview lays them out, which settles the width.
fn keep_longest(column: &mut Vec<(usize, String)>, cell: &str) {
    let length = cell.chars().count();
    if column.len() < CSV_PROBE {
        column.push((length, cell.to_owned()));
        return;
    }
    if let Some(shortest) = column
        .iter_mut()
        .min_by_key(|(kept, _)| *kept)
        .filter(|(kept, _)| *kept < length)
    {
        *shortest = (length, cell.to_owned());
    }
}

/// Read a csv file through once. Row 0 is whatever the file has first; the
/// webview draws it as the header and asks for the body by page.
fn read_csv(path: &Path) -> Result<CsvFile, CommandError> {
    let host = csv_file(path)?;
    let revision = file_revision(&fs::metadata(&host)?)?;
    let mut reader = csv_reader(&host)?;
    let mut records = reader.records();
    let mut header = records
        .next()
        .transpose()
        .map_err(csv_error)?
        .map(|record| csv_cells(&record))
        .unwrap_or_default();
    let mut rows = 0;
    let mut columns = header.len();
    let mut longest: Vec<Vec<(usize, String)>> = Vec::new();
    let mut pages = Vec::new();
    for record in records {
        let record = record.map_err(csv_error)?;
        columns = columns.max(record.len());
        if rows % CSV_PAGE == 0 {
            let position = record
                .position()
                .ok_or("The csv reader gave a row without a position")?;
            pages.push(position.byte());
        }
        rows += 1;
        if longest.len() < record.len() {
            longest.resize_with(record.len(), Vec::new);
        }
        for (column, cell) in longest.iter_mut().zip(record.iter()) {
            keep_longest(column, cell);
        }
    }
    header.resize_with(columns, String::new);
    let probe = (0..CSV_PROBE.min(rows))
        .map(|row| {
            (0..columns)
                .map(|column| {
                    longest
                        .get(column)
                        .and_then(|kept| kept.get(row))
                        .map(|(_, cell)| cell.clone())
                        .unwrap_or_default()
                })
                .collect()
        })
        .collect();
    Ok(CsvFile {
        header,
        rows,
        probe,
        pages,
        page: CSV_PAGE,
        revision,
    })
}

/// Read a csv file through unless it still stands at the `known` revision,
/// which spares a large file a pass on each window focus.
pub fn read_csv_if_moved(
    path: &Path,
    known: Option<&str>,
) -> Result<Option<CsvFile>, CommandError> {
    let revision = file_revision(&fs::metadata(csv_file(path)?)?)?;
    if known == Some(revision.as_str()) {
        return Ok(None);
    }
    read_csv(path).map(Some)
}

/// Read one page of body rows from a byte `read_csv` reported as a page start.
/// Rows come as the file has them; the webview pads them to the header.
pub fn read_csv_rows(
    path: &Path,
    revision: &str,
    start: u64,
) -> Result<Vec<Vec<String>>, CommandError> {
    let host = csv_file(path)?;
    if file_revision(&fs::metadata(&host)?)? != revision {
        return Err("The file changed since it was opened".into());
    }
    let mut reader = csv_reader(&host)?;
    let mut position = csv::Position::new();
    position.set_byte(start);
    reader.seek(position).map_err(csv_error)?;
    reader
        .records()
        .take(CSV_PAGE)
        .map(|record| record.map(|record| csv_cells(&record)).map_err(csv_error))
        .collect()
}

/// The file an absolute host path names, canonicalized, to show as code.
///
/// Checked on each request like a csv. Any regular file qualifies but a note
/// or a csv, which open as their own kinds.
pub fn code_file(path: &Path) -> Result<PathBuf, CommandError> {
    if !path.is_absolute() {
        return Err("The path is not absolute".into());
    }
    if index::is_note_file(path) || index::is_csv_file(path) {
        return Err("Markdown and CSV files open as their own tabs".into());
    }
    let metadata = fs::metadata(path)?;
    if metadata.is_dir() {
        return Err("That path is a folder".into());
    }
    if !metadata.is_file() {
        return Err("That path is not a file".into());
    }
    Ok(dunce::canonicalize(path)?)
}

/// The most bytes a code file is shown whole at. The webview holds the whole
/// file as one highlighted block, so a larger one is refused rather than paged.
const CODE_LIMIT: u64 = 1024 * 1024;

/// A code file's text, with line feeds, and the revision it was read at.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, PartialEq, Serialize)]
pub struct CodeFile {
    pub text: String,
    pub revision: String,
}

/// The text of a code file notras can show, or the reason it cannot: at most
/// `CODE_LIMIT` bytes of UTF-8 with no NUL byte. A code tab says the reason; a
/// link takes it as the cue to hand the file to the system app. A NUL byte
/// counts as binary, as git counts it, since a binary can be valid UTF-8
/// throughout, as a bare WebAssembly header is.
fn code_text(host: &Path, metadata: &fs::Metadata) -> io::Result<Result<String, &'static str>> {
    if metadata.len() > CODE_LIMIT {
        return Ok(Err("This file is too large to show here"));
    }
    // The file can grow after the stat, so the read itself stops one byte past
    // the limit and that sentinel byte marks it too large.
    let mut bytes = Vec::new();
    File::open(host)?
        .take(CODE_LIMIT.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if u64::try_from(bytes.len()).map_or(true, |len| len > CODE_LIMIT) {
        return Ok(Err("This file is too large to show here"));
    }
    let Ok(text) = String::from_utf8(bytes) else {
        return Ok(Err("This file is not UTF-8 text"));
    };
    Ok(if text.contains('\0') {
        Err("This file is not text")
    } else {
        Ok(text)
    })
}

/// Read a code file whole unless it still stands at the `known` revision.
pub fn read_code_if_moved(
    path: &Path,
    known: Option<&str>,
) -> Result<Option<CodeFile>, CommandError> {
    let host = code_file(path)?;
    let metadata = fs::metadata(&host)?;
    let revision = file_revision(&metadata)?;
    if known == Some(revision.as_str()) {
        return Ok(None);
    }
    let text = code_text(&host, &metadata)??;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    Ok(Some(CodeFile {
        text: in_line_feeds(text),
        revision,
    }))
}

/// Persist an external document, rejecting non-Unicode paths before file access.
pub fn write_external(
    path: &Path,
    content: &str,
    name: Option<SaveName>,
    expected: &str,
) -> Result<SaveOutcome, CommandError> {
    let host = path_text(path)?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or("A note outside any folder")?;
    let source = Located {
        dir: Dir::open_ambient_dir(parent, ambient_authority())?,
        name: path
            .file_name()
            .and_then(|file_name| file_name.to_str())
            .ok_or("A note without a filename")?
            .to_owned(),
    };
    let result = match save_file(&source, content, name, expected)? {
        Publication::Committed(result) => result,
        Publication::Conflict(file) => return Ok(SaveOutcome::Conflict { file }),
    };
    let mut warnings = result.warnings;
    for warning in &mut warnings {
        if let MutationWarning::Cleanup {
            path: remaining, ..
        } = warning
        {
            *remaining = host.to_owned();
        }
    }
    Ok(SaveOutcome::Committed {
        receipt: MutationReceipt {
            path: path_text(&parent.join(result.name))?.to_owned(),
            revision: result.revision,
            updated_at: result.updated_at,
            warnings,
        },
    })
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OpenKind {
    Code,
    Csv,
    External,
    Note,
}

/// A queued "Open With" path, classified so the webview opens it as the tab
/// kind the file already is: a note inside the notes dir, external for
/// markdown anywhere else, a csv or code wherever it sits.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, PartialEq, Serialize)]
pub struct PendingOpen {
    pub kind: OpenKind,
    pub path: String,
}

pub(crate) fn classify_open(notes_dir: &Path, path: String) -> PendingOpen {
    let host = dunce::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));
    // The canonical spelling, as a note's link and the watcher use, so one file
    // keeps one tab.
    if !index::is_note_file(&host) {
        return PendingOpen {
            kind: if index::is_csv_file(&host) {
                OpenKind::Csv
            } else {
                OpenKind::Code
            },
            path: host.to_str().map_or(path, str::to_owned),
        };
    }
    match index::relative_path(notes_dir, &host) {
        Some(rel) => PendingOpen {
            kind: OpenKind::Note,
            path: rel,
        },
        None => PendingOpen {
            kind: OpenKind::External,
            path,
        },
    }
}

/// Where a link to a host file leads: the tab Open With would give the file it
/// resolves to, or the resolved path for the system app when that file is code
/// notras cannot show.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case", tag = "to")]
pub enum LinkTarget {
    App { path: String },
    Tab { open: PendingOpen },
}

/// Where a link leads, classified by the file its absolute host path resolves
/// to, as Open With classifies it, so a link through a symlink lands on the tab
/// the file already has, whatever the link's own name says.
pub(crate) fn link_target(notes_dir: &Path, path: &Path) -> Result<LinkTarget, CommandError> {
    if !path.is_absolute() {
        return Err("The path is not absolute".into());
    }
    let host = dunce::canonicalize(path)?;
    let metadata = fs::metadata(&host)?;
    if metadata.is_dir() {
        return Err("That path is a folder".into());
    }
    if !metadata.is_file() {
        return Err("That path is not a file".into());
    }
    let host_text = path_text(&host)?.to_owned();
    let open = classify_open(notes_dir, host_text.clone());
    Ok(
        if open.kind == OpenKind::Code && code_text(&host, &metadata)?.is_err() {
            LinkTarget::App { path: host_text }
        } else {
            LinkTarget::Tab { open }
        },
    )
}

/// Refuse a host file the system would run rather than open.
pub fn ensure_not_program(host: &Path) -> Result<(), CommandError> {
    let name = path_text(Path::new(
        host.file_name().ok_or("A file without a filename")?,
    ))?;
    let dir = Dir::open_ambient_dir(
        host.parent().ok_or("A file outside any folder")?,
        ambient_authority(),
    )?;
    if runs_on_open(name, &dir.metadata(name)?) {
        return Err("That file is a program".into());
    }
    Ok(())
}

/// The extension for an image's bytes, read from its signature rather than
/// from the type the webview reports.
fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

impl Library {
    pub fn read_note(&self, path: String) -> Result<NoteFile, CommandError> {
        let relative = RelativePath::parse(&path)?;
        let file = relative.resolve(&self.root)?.open_read()?;
        let metadata = file.metadata()?;
        Ok(NoteFile::from_disk(
            io::read_to_string(file)?,
            timestamp_millis(metadata.modified())?,
        ))
    }

    pub fn create_note(&self, options: &CreateNote) -> Result<MutationReceipt, CommandError> {
        let base = match &options.name {
            Some(NoteName::Filename(name)) => {
                let filename = validate_filename(name)?;
                match filename.rsplit_once('.') {
                    Some((stem, extension)) if extension.eq_ignore_ascii_case("md") => {
                        stem.to_owned()
                    }
                    _ => filename,
                }
            }
            Some(NoteName::Title(title)) => filename_from_title(&validate_title(title)?),
            None => {
                let parsed = frontmatter::parse(options.content.as_deref().unwrap_or(""));
                let title = markdown::resolve_title(&parsed, "untitled.md");
                filename_from_title(&title)
            }
        };
        let mut path = RelativePath::parse(&format!("{base}.md"))?;
        let parent = self.root.try_clone()?;
        let mut counter = 1;
        while taken(&parent, path.split().1)? {
            counter += 1;
            path = RelativePath::parse(&format!("{}.md", suffixed_filename(&base, counter)))?;
        }
        let target = Located {
            dir: parent,
            name: path.split().1.to_owned(),
        };
        let content = options.content.as_deref().unwrap_or("");
        let updated_at = create_file(&target, path.as_str(), content)?;
        let warnings = reconcile(self, &[path.as_str()]);
        Ok(MutationReceipt {
            path: path.into_string(),
            revision: content_revision(content),
            updated_at,
            warnings,
        })
    }

    /// Save a document at the revision it started from, or return the changed file.
    pub fn save_note(
        &self,
        path: &str,
        content: &str,
        name: Option<SaveName>,
        expected: &str,
    ) -> Result<SaveOutcome, CommandError> {
        let relative = RelativePath::parse(path)?;
        let source = relative.resolve(&self.root)?;
        let result = match save_file(&source, content, name, expected)? {
            Publication::Committed(result) => result,
            Publication::Conflict(file) => return Ok(SaveOutcome::Conflict { file }),
        };
        let (folder, _) = relative.split();
        let mut receipt = MutationReceipt {
            path: join(folder, &result.name),
            revision: result.revision,
            updated_at: result.updated_at,
            warnings: result.warnings,
        };
        for warning in &mut receipt.warnings {
            if let MutationWarning::Cleanup {
                path: remaining, ..
            } = warning
            {
                *remaining = path.to_owned();
            }
        }
        let paths = if path == receipt.path {
            vec![path]
        } else {
            vec![path, receipt.path.as_str()]
        };
        receipt.warnings.extend(reconcile(self, &paths));
        Ok(SaveOutcome::Committed { receipt })
    }

    pub fn move_note(
        &self,
        path: String,
        folder: &str,
    ) -> Result<PathMutationReceipt, CommandError> {
        let folder = validate_folder(folder)?;
        let name = path.rsplit('/').next().ok_or("A note without a filename")?;
        let from = RelativePath::parse(&path)?;
        let to = RelativePath::parse(&join(&folder, name))?;
        let opened = from.resolve(&self.root)?.open_read()?;
        let metadata = opened.metadata()?;
        let updated_at = timestamp_millis(metadata.modified())?;
        let content = io::read_to_string(opened)?;
        if path == to.as_str() {
            return Ok(PathMutationReceipt {
                path,
                file: NoteFile::from_disk(content, updated_at),
                remaining_source: None,
                title: None,
                warnings: vec![],
            });
        }
        publish_move(self, &from, &to, content, &metadata)
    }

    pub fn delete_note(&self, path: String) -> Result<DeleteReceipt, CommandError> {
        RelativePath::parse(&path)?
            .resolve(&self.root)?
            .remove_file()?;
        let warnings = reconcile(self, &[&path]);
        Ok(DeleteReceipt { path, warnings })
    }

    pub fn attach_file(&self, source: &Path) -> Result<String, CommandError> {
        let name = path_text(Path::new(
            source.file_name().ok_or("Source has no file name")?,
        ))?
        .to_owned();

        RelativePath::parse(&format!("{}/{name}", index::ATTACHMENTS))?;
        let dir = ensure_folder(&self.root, index::ATTACHMENTS)?;

        let (stem, ext) = match name.rsplit_once('.') {
            Some((stem, ext)) => (stem.to_string(), format!(".{ext}")),
            None => (name.clone(), String::new()),
        };
        let mut candidate = name;
        let mut counter = 1;
        while taken(&dir, &candidate)? {
            counter += 1;
            candidate = format!("{stem}-{counter}{ext}");
        }

        let relative = RelativePath::parse(&format!("{}/{candidate}", index::ATTACHMENTS))?;
        let target = Located {
            dir,
            name: candidate,
        };
        io::copy(&mut File::open(source)?, &mut target.create_new()?)?;
        Ok(relative.into_string())
    }

    /// The host path of a file a note links to, for the system to open.
    ///
    /// Checked on the library handle the way a note read is.
    pub fn linked_file_path(&self, from: &str, destination: &str) -> Result<PathBuf, CommandError> {
        if destination.starts_with('/') {
            return Err("The link names an absolute path".into());
        }
        let path = relationships::resolve_file_path(destination, from)
            .ok_or("The link climbs out of the notes folder")?;
        if index::is_note_file(Path::new(&path)) {
            return Err("Notes open in notras".into());
        }
        let located = RelativePath::parse(&path)?.resolve(&self.root)?;
        let metadata = located.symlink_metadata()?;
        if metadata.is_dir() {
            return Err("That path is a folder".into());
        }
        if !metadata.is_file() {
            return Err("That path is not a file".into());
        }
        if runs_on_open(&located.name, &metadata) {
            return Err("That file is a program".into());
        }
        Ok(dunce::canonicalize(host_path(&self.notes_dir, &path))?)
    }

    pub fn attach_image(&self, base64_data: &str) -> Result<String, CommandError> {
        use base64::Engine as _;

        let bytes = base64::engine::general_purpose::STANDARD
            .decode(base64_data)
            .map_err(|error| CommandError::with_source("The pasted image is not valid", error))?;
        let extension =
            image_extension(&bytes).ok_or("The pasted image is not a PNG, JPEG, GIF or WebP")?;

        let dir = ensure_folder(&self.root, index::ATTACHMENTS)?;

        let stamp = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or_default();
        let mut candidate = format!("pasted-{stamp}.{extension}");
        let mut counter = 1;
        while taken(&dir, &candidate)? {
            counter += 1;
            candidate = format!("pasted-{stamp}-{counter}.{extension}");
        }

        let relative = RelativePath::parse(&format!("{}/{candidate}", index::ATTACHMENTS))?;
        let target = Located {
            dir,
            name: candidate,
        };
        target.create_new()?.write_all(&bytes)?;
        Ok(relative.into_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::Value;

    fn located(directory: &Path, name: &str) -> Located {
        Located {
            dir: Dir::open_ambient_dir(directory, ambient_authority()).unwrap(),
            name: name.to_owned(),
        }
    }

    fn committed(outcome: SaveOutcome) -> MutationReceipt {
        match outcome {
            SaveOutcome::Committed { receipt } => receipt,
            SaveOutcome::Conflict { file } => panic!("expected a committed save, got {file:?}"),
        }
    }

    fn conflicted(outcome: SaveOutcome) -> NoteFile {
        match outcome {
            SaveOutcome::Conflict { file } => file,
            SaveOutcome::Committed { receipt } => panic!("expected a conflict, got {receipt:?}"),
        }
    }

    /// Save at the revision the file carries now, the way a session that just read it would.
    fn saved(
        core: &Library,
        path: &str,
        content: &str,
        name: Option<SaveName>,
    ) -> Result<MutationReceipt, CommandError> {
        let expected = core.read_note(path.into())?.revision;
        core.save_note(path, content, name, &expected)
            .map(committed)
    }

    fn written(
        path: &Path,
        content: &str,
        name: Option<SaveName>,
    ) -> Result<MutationReceipt, CommandError> {
        let expected = read_external(path)?.revision;
        write_external(path, content, name, &expected).map(committed)
    }

    /// The old whole-file replacement: stage at the current revision and publish.
    fn replace(source: &Located, content: &str) -> Result<i64, CommandError> {
        let expected = current_file(&mut source.open_read()?)?.revision;
        let Publication::Committed(mut staged) = stage(source, content, &expected)? else {
            panic!("the file changed between reading and staging");
        };
        match staged.exchange_over(source, &source.name, &expected)? {
            Publication::Committed(updated_at) => Ok(updated_at),
            Publication::Conflict(file) => panic!("the file changed underneath: {file:?}"),
        }
    }

    #[test]
    fn should_save_a_same_filename_heading_while_a_reader_holds_the_original() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("errands.md");
        fs::write(&path, "# Errands\n\noriginal").unwrap();
        let reader = File::open(&path).unwrap();

        let receipt = saved(
            &core,
            "errands.md",
            "# Errands\n\nreplacement",
            Some(SaveName::Content),
        )
        .unwrap();

        assert_eq!(receipt.path, "errands.md");
        assert!(receipt.warnings.is_empty());
        assert_eq!(io::read_to_string(reader).unwrap(), "# Errands\n\noriginal");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# Errands\n\nreplacement"
        );
    }

    #[test]
    fn should_return_the_revision_of_a_created_note() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        let receipt = core
            .create_note(&CreateNote {
                content: Some("# Created\n\nbody".into()),
                name: Some(NoteName::Filename("created".into())),
            })
            .unwrap();

        assert_eq!(receipt.revision, content_revision("# Created\n\nbody"));
        assert_eq!(receipt.revision.len(), 64);
        assert_eq!(
            core.read_note("created.md".into()).unwrap().revision,
            receipt.revision
        );
    }

    #[test]
    fn should_report_a_revision_that_matches_the_bytes_read() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("note.md"), "# Read\n\ncaf\u{e9}").unwrap();

        let note = core.read_note("note.md".into()).unwrap();
        let external = read_external(&directory.path().join("note.md")).unwrap();
        let saved = saved(&core, "note.md", "# Read\n\nchanged", None).unwrap();
        let moved = core.move_note("note.md".into(), "folder").unwrap();

        assert_eq!(note.revision, content_revision("# Read\n\ncaf\u{e9}"));
        assert_eq!(external.revision, note.revision);
        assert_eq!(saved.revision, content_revision("# Read\n\nchanged"));
        assert_eq!(moved.file.revision, saved.revision);
        assert_ne!(saved.revision, note.revision);
    }

    #[test]
    fn should_read_a_note_with_carriage_returns_in_line_feeds() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("note.md"), "# Read\r\n\r\nbody\r\n").unwrap();

        let note = core.read_note("note.md".into()).unwrap();
        let external = read_external(&directory.path().join("note.md")).unwrap();

        assert_eq!(note.content, "# Read\n\nbody\n");
        assert_eq!(note.revision, content_revision("# Read\r\n\r\nbody\r\n"));
        assert_eq!(external.content, note.content);
        assert_eq!(external.revision, note.revision);
    }

    #[test]
    fn should_save_a_note_in_the_line_endings_it_has_on_disk() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "# Saved\r\n\r\nbody\r\n").unwrap();

        let receipt = saved(&core, "note.md", "# Saved\n\nbody changed\n", None).unwrap();

        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# Saved\r\n\r\nbody changed\r\n"
        );
        assert_eq!(
            core.read_note("note.md".into()).unwrap().revision,
            receipt.revision
        );
    }

    #[test]
    fn should_read_a_lone_cr_note_in_line_feeds_and_save_it_in_lone_crs() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "---\rtags: [x]\r---\r# Old\rbody\r").unwrap();

        let note = core.read_note("note.md".into()).unwrap();
        saved(
            &core,
            "note.md",
            "---\ntags: [x]\n---\n# Old\nbody changed\n",
            None,
        )
        .unwrap();

        assert_eq!(note.content, "---\ntags: [x]\n---\n# Old\nbody\n");
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "---\rtags: [x]\r---\r# Old\rbody changed\r"
        );
    }

    #[test]
    fn should_write_an_external_file_in_the_line_endings_it_has_on_disk() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("outside.md");
        fs::write(&path, "one\r\ntwo\r\n").unwrap();

        let receipt = written(&path, "one\ntwo changed\n", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "one\r\ntwo changed\r\n");
        assert_eq!(read_external(&path).unwrap().revision, receipt.revision);
    }

    #[test]
    fn should_save_a_note_that_mixes_line_endings_in_the_one_most_lines_have() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "a\nb\r\nc\n").unwrap();

        saved(&core, "note.md", "a\nb\nc changed\n", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "a\nb\nc changed\n");
    }

    #[test]
    fn should_keep_crlf_when_a_note_has_as_many_lone_crs_and_no_line_feeds() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "a\r\nb\rc").unwrap();

        saved(&core, "note.md", "a\nb\nc changed", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "a\r\nb\r\nc changed");
    }

    #[test]
    fn should_keep_line_feeds_when_a_note_has_as_many_crlfs() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "a\r\nb\n").unwrap();

        saved(&core, "note.md", "a\nb changed\n", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "a\nb changed\n");
    }

    #[test]
    fn should_keep_line_feeds_when_a_note_has_as_many_lone_crs() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "a\rb\n").unwrap();

        saved(&core, "note.md", "a\nb changed\n", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "a\nb changed\n");
    }

    #[test]
    fn should_save_carriage_returns_sent_for_a_note_with_line_feeds_as_line_feeds() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "a\nb\n").unwrap();

        saved(&core, "note.md", "a\r\nb changed\r\n", None).unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "a\nb changed\n");
    }

    #[test]
    fn should_save_a_note_with_line_feeds_as_line_feeds() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "# Saved\n\nbody\n").unwrap();

        saved(&core, "note.md", "# Saved\n\nbody changed\n", None).unwrap();

        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# Saved\n\nbody changed\n"
        );
    }

    #[test]
    fn should_create_content_names_and_preserve_collision_contents() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        for (content, expected) in [
            ("- [ ] buy **milk**", "buy-milk.md"),
            ("buy milk\n\nsecond capture", "buy-milk-2.md"),
            ("# buy milk", "buy-milk-3.md"),
            ("---\ntitle: Imported\n---\n```\ncode\n```", "imported.md"),
            ("![image](a.png)", "untitled.md"),
            ("```\ncode\n```", "untitled-2.md"),
        ] {
            let receipt = core
                .create_note(&CreateNote {
                    content: Some(content.into()),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(receipt.path, expected);
            assert_eq!(
                fs::read_to_string(directory.path().join(expected)).unwrap(),
                content
            );
        }
        assert_eq!(
            fs::read_to_string(directory.path().join("buy-milk.md")).unwrap(),
            "- [ ] buy **milk**"
        );
    }

    #[test]
    fn should_rename_content_and_frontmatter_fallbacks_without_changing_the_document() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("imported.md");
        fs::write(&path, "first thought").unwrap();
        let content = "- [ ] next **thought**\n\nbody";
        let receipt = written(&path, content, Some(SaveName::Content)).unwrap();
        let renamed = Path::new(&receipt.path);
        assert_eq!(renamed.file_name().unwrap(), "next-thought.md");
        assert_eq!(fs::read_to_string(renamed).unwrap(), content);
        let fallback = "---\ntitle: Imported title\n---\n```\ncode\n```";
        let fallback_receipt = written(renamed, fallback, Some(SaveName::Content)).unwrap();
        assert_eq!(
            Path::new(&fallback_receipt.path).file_name().unwrap(),
            "imported-title.md"
        );
        assert_eq!(
            fs::read_to_string(&fallback_receipt.path).unwrap(),
            fallback
        );
    }

    #[test]
    fn should_create_explicit_filenames_with_one_markdown_extension() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        for (name, expected) in [
            ("entry.md", "entry.md"),
            ("entry", "entry-2.md"),
            (" entry.md ", "entry-3.md"),
            ("entry.MD", "entry-4.md"),
            ("entry.Md", "entry-5.md"),
            ("entry.mD", "entry-6.md"),
        ] {
            let receipt = core
                .create_note(&CreateNote {
                    name: Some(NoteName::Filename(name.into())),
                    content: Some("body".into()),
                })
                .unwrap();
            assert_eq!(receipt.path, expected);
            assert_eq!(
                fs::read_to_string(directory.path().join(expected)).unwrap(),
                "body"
            );
        }
        for name in [".md", "../entry.md", "folder/entry.md", ""] {
            assert!(core
                .create_note(&CreateNote {
                    name: Some(NoteName::Filename(name.into())),
                    ..Default::default()
                })
                .is_err());
        }
    }

    #[test]
    fn should_preserve_missing_file_causes_without_changing_the_wire_error() {
        use std::error::Error as _;
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let error = library.read_note("missing.md".into()).unwrap_err();

        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({"kind": "not-found", "message": "No such file"})
        );
        let source = error.source().unwrap().downcast_ref::<io::Error>().unwrap();
        assert_eq!(source.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn should_keep_the_sqlite_cause_behind_a_sentence() {
        use std::error::Error as _;
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        library.conn.execute_batch("DROP TABLE note").unwrap();
        let error = library
            .read_view()
            .unwrap()
            .list_notes(&Default::default())
            .unwrap_err();

        assert_eq!(
            serde_json::to_value(&error).unwrap(),
            serde_json::json!({"kind": "failed", "message": "The index could not be used"})
        );
        assert!(error.source().unwrap().is::<rusqlite::Error>());
    }

    #[test]
    fn should_name_a_full_disk_and_a_busy_index() {
        for (code, reason) in [
            (rusqlite::ffi::SQLITE_FULL, "The disk is full"),
            (rusqlite::ffi::SQLITE_BUSY, "The index is busy"),
            (rusqlite::ffi::SQLITE_LOCKED, "The index is busy"),
        ] {
            let error = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), None);

            assert_eq!(CommandError::from(error).message, reason);
        }
    }

    #[test]
    fn should_preserve_invalid_image_causes_without_creating_an_attachment() {
        use std::error::Error as _;
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let error = library.attach_image("%%%").unwrap_err();

        assert_eq!(error.message, "The pasted image is not valid");
        assert!(error.source().unwrap().is::<base64::DecodeError>());
        assert!(!directory.path().join("attachments").exists());
    }

    #[test]
    fn should_name_a_pasted_image_by_its_format() {
        use base64::Engine as _;
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let cases: [(&[u8], &str); 4] = [
            (b"\x89PNG\r\n\x1a\n", ".png"),
            (b"\xFF\xD8\xFF\xE0", ".jpg"),
            (b"GIF89a", ".gif"),
            (b"RIFF\0\0\0\0WEBPVP8 ", ".webp"),
        ];

        for (bytes, extension) in cases {
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            let path = library.attach_image(&encoded).unwrap();

            assert!(path.starts_with("attachments/pasted-"), "{path}");
            assert!(path.ends_with(extension), "{path}");
            assert_eq!(fs::read(directory.path().join(&path)).unwrap(), bytes);
        }
    }

    #[test]
    fn should_refuse_pasted_bytes_that_are_not_an_image() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let error = library.attach_image("aGVsbG8=").unwrap_err();

        assert_eq!(
            error.message,
            "The pasted image is not a PNG, JPEG, GIF or WebP"
        );
        assert!(!directory.path().join("attachments").exists());
    }

    #[test]
    fn should_recompute_collision_suffixes_and_exclude_the_current_file() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("shopping.md"), "# imported").unwrap();
        fs::write(
            directory.path().join("weekend-errands.md"),
            "someone else's note",
        )
        .unwrap();
        let first = saved(
            &core,
            "shopping.md",
            "# Weekend errands\n\nbody",
            Some(SaveName::Content),
        )
        .unwrap();
        assert_eq!(first.path, "weekend-errands-2.md");
        let second = saved(
            &core,
            &first.path,
            "# Weekend errands\n\nbody",
            Some(SaveName::Content),
        )
        .unwrap();
        assert_eq!(second.path, "weekend-errands-2.md");
        assert_eq!(
            fs::read_to_string(directory.path().join("weekend-errands.md")).unwrap(),
            "someone else's note"
        );
        fs::remove_file(directory.path().join("weekend-errands.md")).unwrap();
        let third = saved(
            &core,
            &second.path,
            "# Weekend errands\n\nbody",
            Some(SaveName::Content),
        )
        .unwrap();
        assert_eq!(third.path, "weekend-errands.md");
        assert!(!directory.path().join("weekend-errands-2.md").exists());
        assert_eq!(
            core.read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()
                .into_iter()
                .map(|note| note.path)
                .collect::<Vec<_>>(),
            vec!["weekend-errands.md"]
        );
    }

    #[test]
    fn should_keep_filenames_for_reads_body_edits_and_empty_content() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("shopping.md"), "# Errands\n\nbody").unwrap();
        core.read_note("shopping.md".into()).unwrap();
        assert!(directory.path().join("shopping.md").exists());
        assert!(!directory.path().join("errands.md").exists());
        let body = saved(&core, "shopping.md", "# Errands\n\nnew body", None).unwrap();
        assert_eq!(body.path, "shopping.md");
        let empty = saved(&core, &body.path, "# \n\n", Some(SaveName::Content)).unwrap();
        assert_eq!(empty.path, "shopping.md");
    }

    #[test]
    fn should_restore_a_filename_for_undo_without_overwriting_another_note() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("weekend.md"), "# Weekend").unwrap();
        let restored = saved(
            &core,
            "weekend.md",
            "# Errands",
            Some(SaveName::Filename("shopping.md".into())),
        )
        .unwrap();
        assert_eq!(restored.path, "shopping.md");
        fs::write(directory.path().join("weekend.md"), "# other").unwrap();
        let redo = saved(
            &core,
            &restored.path,
            "# Weekend",
            Some(SaveName::Filename("weekend.md".into())),
        )
        .unwrap();
        assert_eq!(redo.path, "weekend-2.md");
        assert_eq!(
            fs::read_to_string(directory.path().join("weekend.md")).unwrap(),
            "# other"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_treat_a_symlink_to_the_current_file_as_a_taken_filename() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("shopping.md");
        let link = directory.path().join("errands.md");
        fs::write(&source, "# imported").unwrap();
        std::os::unix::fs::symlink(&source, &link).unwrap();
        let receipt = written(&source, "# Errands", Some(SaveName::Content)).unwrap();
        assert_eq!(
            Path::new(&receipt.path),
            directory.path().join("errands-2.md")
        );
        assert_eq!(fs::read_link(link).unwrap(), source);
        assert!(!source.exists());
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_non_unicode_external_paths_before_file_access() {
        use std::os::unix::ffi::OsStringExt;

        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join(std::ffi::OsString::from_vec(b"note-\xff.md".to_vec()));

        let error = write_external(&path, "# changed", None, "").unwrap_err();

        assert_eq!(error.kind, ErrorKind::Failed);
        assert_eq!(error.message, "The path is not valid Unicode");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn should_reject_non_unicode_external_paths_before_saving() {
        use std::os::unix::ffi::OsStringExt;

        let directory = tempfile::tempdir().unwrap();
        let path = directory
            .path()
            .join(std::ffi::OsString::from_vec(b"note-\xff.md".to_vec()));
        fs::write(&path, "# original").unwrap();

        let error = write_external(&path, "# changed", None, "").unwrap_err();

        assert_eq!(error.message, "The path is not valid Unicode");
        assert_eq!(fs::read_to_string(path).unwrap(), "# original");
    }

    #[cfg(unix)]
    #[test]
    fn should_read_an_external_file_through_a_symlink() {
        let directory = tempfile::tempdir().unwrap();
        let real = directory.path().join("real.md");
        let link = directory.path().join("link.md");
        fs::write(&real, "# Real").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let file = read_external(&link).unwrap();

        assert_eq!(file.content, "# Real");
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_to_save_an_external_file_through_a_symlink() {
        let directory = tempfile::tempdir().unwrap();
        let real = directory.path().join("real.md");
        let link = directory.path().join("link.md");
        fs::write(&real, "# Real").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        assert!(write_external(&link, "# Changed", None, "").is_err());

        assert_eq!(fs::read_to_string(&real).unwrap(), "# Real");
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn should_save_external_heading_edits_without_an_index() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shopping.md");
        fs::write(&path, "# Errands").unwrap();
        let receipt = written(&path, "# Weekend errands", Some(SaveName::Content)).unwrap();
        assert_eq!(
            Path::new(&receipt.path),
            directory.path().join("weekend-errands.md")
        );
        assert!(!path.exists());
        assert!(!directory.path().join(".notras").exists());
    }

    #[test]
    fn should_leave_whole_unicode_characters_at_the_filename_limit() {
        assert_eq!(
            filename_from_title(&format!("{}😀", "a".repeat(59))),
            "a".repeat(59)
        );
        assert_eq!(
            filename_from_title(&format!("{}😀", "a".repeat(58))),
            format!("{}😀", "a".repeat(58))
        );
    }

    #[test]
    fn should_match_the_recorded_filename_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../../fixtures/note-mutations.json")).unwrap();
        for case in fixtures["filenames"].as_array().unwrap() {
            assert_eq!(
                filename_from_title(case["title"].as_str().unwrap()),
                case["expected"].as_str().unwrap(),
                "{case}"
            );
        }
    }

    #[test]
    fn should_validate_names_before_creating_any_files_and_suffix_existing_names() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        for name in ["", ".hidden", "a/b", "a\\b", "a:b"] {
            assert!(core
                .create_note(&CreateNote {
                    name: Some(NoteName::Filename(name.into())),
                    ..Default::default()
                })
                .is_err());
        }
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
        let base = "a".repeat(120);
        let first = core
            .create_note(&CreateNote {
                name: Some(NoteName::Filename(base.clone())),
                ..Default::default()
            })
            .unwrap();
        let second = core
            .create_note(&CreateNote {
                name: Some(NoteName::Filename(base)),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(first.path, format!("{}.md", "a".repeat(120)));
        assert_eq!(second.path, format!("{}-2.md", "a".repeat(118)));
    }

    #[test]
    fn should_refuse_incomplete_index_recovery_and_keep_direct_file_reads_available() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        core.index_dirty.set(true);
        fs::write(directory.path().join("good.md"), "readable").unwrap();
        fs::write(directory.path().join("bad.md"), [0xff]).unwrap();
        assert!(core.read_view().is_err());
        let mut scan = core.begin_scan(true);
        while !core.advance_scan(&mut scan).unwrap() {}
        assert!(core.finish_scan(scan).is_err());
        assert!(core.read_view().is_err());
        assert!(core.index_dirty.get());
        assert_eq!(
            core.read_note("good.md".into()).unwrap().content,
            "readable"
        );
        fs::write(directory.path().join("bad.md"), "fixed").unwrap();
        let mut rescan = core.begin_scan(true);
        while !core.advance_scan(&mut rescan).unwrap() {}
        core.finish_scan(rescan).unwrap();
        assert_eq!(
            core.read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()
                .len(),
            2
        );
    }

    proptest! {
        #[test]
        fn should_derive_a_valid_bounded_filename(title in ".{0,300}") {
            let filename = filename_from_title(&title);
            prop_assert!(valid_segment(&filename));
            prop_assert!(filename.encode_utf16().count() <= SLUG_LIMIT);
            prop_assert_eq!(filename_from_title(&filename), filename);
        }
    }

    #[test]
    fn should_report_committed_writes_and_refuse_stale_reads_until_recovery_succeeds() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("a.md"), "# old").unwrap();
        index::index_note(&core.conn, &core.root, "a.md", false).unwrap();
        core.conn.execute_batch("PRAGMA query_only = ON").unwrap();
        let receipt = saved(&core, "a.md", "# saved", None).unwrap();
        assert!(
            matches!(receipt.warnings.as_slice(), [MutationWarning::Index { path, .. }] if path == "a.md")
        );
        assert_eq!(core.read_note("a.md".into()).unwrap().content, "# saved");
        assert!(core.read_view().is_err());
        core.conn.execute_batch("PRAGMA query_only = OFF").unwrap();
        let path = directory.path().join("a.md");
        let written = fs::metadata(&path).unwrap().modified().unwrap();
        core.conn
            .execute(
                "UPDATE note SET updated_at = ?1",
                [crate::note_file::timestamp_millis(Ok(written)).unwrap()],
            )
            .unwrap();
        let rewrite = |content: &[u8]| {
            fs::write(&path, content).unwrap();
            let file = fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(written).unwrap();
        };

        core.conn.execute_batch("PRAGMA query_only = ON").unwrap();
        let mut refused = core.begin_full_observations(vec![]);
        while !core.advance_scan(&mut refused).unwrap() {}
        assert!(core.finish_scan(refused).is_err());
        core.conn.execute_batch("PRAGMA query_only = OFF").unwrap();

        rewrite(&[0xff]);
        let mut unreadable = core.begin_scan(false);
        while !core.advance_scan(&mut unreadable).unwrap() {}
        assert!(core.finish_scan(unreadable).is_err());

        rewrite(b"# saved");
        let mut scan = core.begin_scan(false);
        while !core.advance_scan(&mut scan).unwrap() {}
        core.finish_scan(scan).unwrap();
        assert_eq!(
            core.read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()
                .into_iter()
                .map(|note| note.title)
                .collect::<Vec<_>>(),
            vec!["saved"]
        );
        assert!(!core.index_dirty.get());
    }

    #[cfg(unix)]
    #[test]
    fn should_report_the_destination_and_remaining_source_when_cleanup_fails() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("source")).unwrap();
        fs::write(directory.path().join("source/a.md"), "# original").unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let source = directory.path().join("source");
        fs::set_permissions(&source, fs::Permissions::from_mode(0o555)).unwrap();
        if fs::File::create(source.join("probe")).is_err() {
            let receipt = core.move_note("source/a.md".into(), "destination").unwrap();
            assert_eq!(receipt.path, "destination/a.md");
            assert_eq!(receipt.remaining_source.as_deref(), Some("source/a.md"));
            assert!(matches!(
                receipt.warnings.as_slice(),
                [MutationWarning::Cleanup { .. }]
            ));
            assert_eq!(
                fs::read_to_string(source.join("a.md")).unwrap(),
                "# original"
            );
            assert_eq!(
                fs::read_to_string(directory.path().join("destination/a.md")).unwrap(),
                "# original"
            );
        }
        fs::set_permissions(source, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn should_save_and_read_indexed_notes_without_a_native_runtime() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        let receipt = core
            .create_note(&CreateNote {
                content: Some("# title\nbody".into()),
                name: Some(NoteName::Filename("a".into())),
            })
            .unwrap();
        let read = core.read_note("a.md".into()).unwrap();

        assert_eq!(receipt.path, "a.md");
        assert_eq!(read.content, "# title\nbody");
        assert_eq!(read.updated_at, receipt.updated_at);
        assert_eq!(
            core.read_view()
                .unwrap()
                .list_notes(&Default::default())
                .unwrap()
                .into_iter()
                .map(|note| (note.path, note.title))
                .collect::<Vec<_>>(),
            vec![("a.md".into(), "title".into())]
        );
    }

    #[test]
    fn should_report_a_missing_file_as_not_found() {
        let error = fs::read_to_string("/notras-does-not-exist/missing.md").unwrap_err();

        assert_eq!(CommandError::from(error).kind, ErrorKind::NotFound);
    }

    #[test]
    fn should_report_an_unreadable_file_as_failed() {
        // A directory opens and then refuses the read on both macOS and Linux,
        // which is the cheapest non-NotFound io error to raise on either.
        let directory = tempfile::tempdir().unwrap();
        let error = fs::read_to_string(directory.path()).unwrap_err();

        assert_eq!(CommandError::from(error).kind, ErrorKind::Failed);
    }

    #[test]
    fn should_refuse_to_replace_a_missing_file() {
        let missing_directory = tempfile::tempdir().unwrap();
        let missing = missing_directory.path().to_owned().join("gone.md");

        let error =
            replace(&located(missing_directory.path(), "gone.md"), "recreated").unwrap_err();

        assert_eq!(error.kind, ErrorKind::NotFound);
        assert!(!missing.exists());
    }

    /// A read-only directory blocks the sibling `commit` writes, which is the
    /// cheapest way to fail a write after the destination has been proven to
    /// exist. Root ignores the mode, so the assertions only run where it bites.
    #[cfg(unix)]
    #[test]
    fn should_leave_original_bytes_when_replacement_fails() {
        use std::os::unix::fs::PermissionsExt;

        let dir_directory = tempfile::tempdir().unwrap();
        let dir = dir_directory.path().to_owned();
        let note = dir.join("note.md");
        fs::write(&note, "the original bytes").unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();

        if fs::File::create(dir.join("probe")).is_err() {
            assert!(replace(&located(&dir, "note.md"), "replacement").is_err());
            assert_eq!(fs::read_to_string(&note).unwrap(), "the original bytes");
        }

        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn should_keep_the_note_mode_on_replacement() {
        use std::os::unix::fs::PermissionsExt;

        // Neither `tempfile`'s owner-only default nor the usual umask result,
        // so a mode that survives can only have been carried over.
        let note_directory = tempfile::tempdir().unwrap();
        let note = note_directory.path().to_owned().join("note.md");
        fs::write(&note, "before").unwrap();
        fs::set_permissions(&note, fs::Permissions::from_mode(0o640)).unwrap();

        replace(&located(note_directory.path(), "note.md"), "after").unwrap();

        let mode = fs::metadata(&note).unwrap().permissions().mode();

        assert_eq!(mode & 0o777, 0o640);
    }

    #[test]
    fn should_leave_no_temporary_file_after_replacement() {
        let dir_directory = tempfile::tempdir().unwrap();
        let dir = dir_directory.path().to_owned();
        let note = dir.join("note.md");
        fs::write(&note, "before").unwrap();

        replace(&located(&dir, "note.md"), "after").unwrap();

        let left: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();

        assert_eq!(left, vec![std::ffi::OsString::from("note.md")]);
    }

    #[test]
    fn should_refuse_to_create_at_an_occupied_path() {
        let taken_directory = tempfile::tempdir().unwrap();
        let taken = taken_directory.path().to_owned().join("taken.md");
        fs::write(&taken, "someone else's note").unwrap();

        let error = create_file(
            &located(taken_directory.path(), "taken.md"),
            "taken.md",
            "clobbered",
        )
        .unwrap_err();

        assert_eq!(error.message, "A note named taken already exists");
        assert_eq!(fs::read_to_string(&taken).unwrap(), "someone else's note");
    }

    #[test]
    fn should_replace_an_existing_file() {
        let existing_directory = tempfile::tempdir().unwrap();
        let existing = existing_directory.path().to_owned().join("note.md");
        fs::write(&existing, "before").unwrap();

        replace(&located(existing_directory.path(), "note.md"), "after").unwrap();

        assert_eq!(fs::read_to_string(&existing).unwrap(), "after");
    }

    #[cfg(unix)]
    fn swap_folder_for_link(directory: &Path, folder: &str, outside: &Path) {
        fs::rename(
            directory.join(folder),
            directory.join(format!("{folder}-original")),
        )
        .unwrap();
        std::os::unix::fs::symlink(outside, directory.join(folder)).unwrap();
    }

    fn library_with_folder_note() -> (tempfile::TempDir, tempfile::TempDir, Library) {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("folder")).unwrap();
        fs::write(directory.path().join("folder/note.md"), "original").unwrap();
        fs::write(outside.path().join("note.md"), "outside").unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        (directory, outside, core)
    }

    #[cfg(unix)]
    #[test]
    fn should_write_the_validated_note_after_its_parent_is_swapped_for_a_symlink() {
        let (directory, outside, core) = library_with_folder_note();
        let located = RelativePath::parse("folder/note.md")
            .unwrap()
            .resolve(&core.root)
            .unwrap();
        swap_folder_for_link(directory.path(), "folder", outside.path());

        replace(&located, "written").unwrap();

        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "outside"
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("folder-original/note.md")).unwrap(),
            "written"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_read_the_validated_note_after_its_parent_is_swapped() {
        let (directory, outside, core) = library_with_folder_note();
        let located = RelativePath::parse("folder/note.md")
            .unwrap()
            .resolve(&core.root)
            .unwrap();
        swap_folder_for_link(directory.path(), "folder", outside.path());

        let content = io::read_to_string(located.open_read().unwrap()).unwrap();

        assert_eq!(content, "original");
    }

    #[cfg(unix)]
    #[test]
    fn should_delete_the_validated_note_and_leave_the_swap_target_alone() {
        let (directory, outside, core) = library_with_folder_note();
        let located = RelativePath::parse("folder/note.md")
            .unwrap()
            .resolve(&core.root)
            .unwrap();
        swap_folder_for_link(directory.path(), "folder", outside.path());

        located.remove_file().unwrap();

        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "outside"
        );
        assert!(!directory.path().join("folder-original/note.md").exists());
    }

    #[cfg(unix)]
    #[test]
    fn should_place_a_move_destination_in_the_validated_folder() {
        let (directory, outside, core) = library_with_folder_note();
        let target = Located {
            dir: ensure_folder(&core.root, "folder").unwrap(),
            name: "moved.md".into(),
        };
        swap_folder_for_link(directory.path(), "folder", outside.path());

        create_file(&target, "folder/moved.md", "moved").unwrap();

        assert!(!outside.path().join("moved.md").exists());
        assert_eq!(
            fs::read_to_string(directory.path().join("folder-original/moved.md")).unwrap(),
            "moved"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_copy_an_attachment_into_the_validated_attachments_folder() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let target = Located {
            dir: ensure_folder(&core.root, "attachments").unwrap(),
            name: "image.png".into(),
        };
        swap_folder_for_link(directory.path(), "attachments", outside.path());

        target.create_new().unwrap().write_all(b"bytes").unwrap();

        assert!(!outside.path().join("image.png").exists());
        assert_eq!(
            fs::read(directory.path().join("attachments-original/image.png")).unwrap(),
            b"bytes"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_follow_a_validated_folder_that_moves_outside_the_library() {
        let (directory, outside, core) = library_with_folder_note();
        let located = RelativePath::parse("folder/note.md")
            .unwrap()
            .resolve(&core.root)
            .unwrap();
        let mut scan = core.begin_scan(false);
        while !core.advance_scan(&mut scan).unwrap() {}
        core.finish_scan(scan).unwrap();
        fs::rename(
            directory.path().join("folder"),
            outside.path().join("folder"),
        )
        .unwrap();

        replace(&located, "written").unwrap();

        assert_eq!(
            fs::read_to_string(outside.path().join("folder/note.md")).unwrap(),
            "written"
        );
        assert!(!directory.path().join("folder").exists());
        let mut rescan = core.begin_scan(false);
        while !core.advance_scan(&mut rescan).unwrap() {}
        core.finish_scan(rescan).unwrap();
        assert!(core
            .read_view()
            .unwrap()
            .list_notes(&Default::default())
            .unwrap()
            .is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn should_refuse_to_move_a_validated_folder_while_an_operation_holds_it() {
        const ERROR_SHARING_VIOLATION: i32 = 32;
        let (directory, outside, core) = library_with_folder_note();
        let located = RelativePath::parse("folder/note.md")
            .unwrap()
            .resolve(&core.root)
            .unwrap();

        let refused = fs::rename(
            directory.path().join("folder"),
            directory.path().join("folder-original"),
        )
        .unwrap_err();
        replace(&located, "written").unwrap();

        assert_eq!(refused.raw_os_error(), Some(ERROR_SHARING_VIOLATION));
        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "outside"
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("folder/note.md")).unwrap(),
            "written"
        );
    }

    #[cfg(windows)]
    #[test]
    fn should_refuse_a_junction_as_a_folder_component() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("note.md"), "outside").unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(directory.path().join("link"))
            .arg(outside.path())
            .status()
            .unwrap();
        assert!(status.success());

        let located = RelativePath::parse("link/note.md")
            .unwrap()
            .locate(&core.root);

        assert!(!matches!(located, Ok(Some(_))));
        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "outside"
        );
    }

    #[test]
    fn should_treat_a_message_without_a_kind_as_a_failure() {
        let error: CommandError = "Invalid note path: ../escape".into();

        assert_eq!(error.kind, ErrorKind::Failed);
        assert_eq!(error.message, "Invalid note path: ../escape");
    }
    #[test]
    fn should_classify_a_library_file_as_a_note() {
        let open = classify_open(Path::new("/vault"), "/vault/work/a.md".into());

        assert_eq!(
            open,
            PendingOpen {
                kind: OpenKind::Note,
                path: "work/a.md".into()
            }
        );
    }

    #[test]
    fn should_classify_a_file_outside_the_library_as_external() {
        let open = classify_open(Path::new("/vault"), "/elsewhere/a.md".into());

        assert_eq!(
            open,
            PendingOpen {
                kind: OpenKind::External,
                path: "/elsewhere/a.md".into()
            }
        );
    }

    #[test]
    fn should_treat_a_sibling_directory_sharing_the_prefix_as_external() {
        let open = classify_open(Path::new("/vault"), "/vault-archive/a.md".into());

        assert_eq!(open.kind, OpenKind::External);
    }

    #[test]
    fn should_treat_a_hidden_segment_inside_the_library_as_external() {
        let open = classify_open(Path::new("/vault"), "/vault/.drafts/a.md".into());

        assert_eq!(open.kind, OpenKind::External);
    }

    #[test]
    fn should_classify_a_file_that_is_neither_markdown_nor_csv_as_code_wherever_it_sits() {
        let inside = classify_open(Path::new("/vault"), "/vault/a.txt".into());
        let outside = classify_open(Path::new("/vault"), "/elsewhere/config.JSON".into());
        let binary = classify_open(Path::new("/vault"), "/elsewhere/spec.pdf".into());

        assert_eq!(
            inside,
            PendingOpen {
                kind: OpenKind::Code,
                path: "/vault/a.txt".into()
            }
        );
        assert_eq!(outside.kind, OpenKind::Code);
        assert_eq!(binary.kind, OpenKind::Code);
    }

    #[test]
    fn should_recognize_an_uppercase_extension_inside_the_library() {
        let open = classify_open(Path::new("/vault"), "/vault/NOTE.MD".into());

        assert_eq!(
            open,
            PendingOpen {
                kind: OpenKind::Note,
                path: "NOTE.MD".into()
            }
        );
    }
    #[test]
    #[cfg(unix)]
    fn should_classify_through_a_symlinked_notes_dir() {
        let real_directory = tempfile::tempdir().unwrap();
        let real = real_directory.path().to_owned();
        fs::write(real.join("a.md"), "").unwrap();
        let link_directory = tempfile::tempdir().unwrap();
        let link = link_directory.path().join("library");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let through_link = Library::open(&link, &link_directory.path().join(".index"))
            .unwrap()
            .classify_opens(vec![real.join("a.md").to_string_lossy().to_string()]);
        let through_real = Library::open(&real, &real_directory.path().join(".index"))
            .unwrap()
            .classify_opens(vec![link.join("a.md").to_string_lossy().to_string()]);

        assert_eq!(
            through_link,
            vec![PendingOpen {
                kind: OpenKind::Note,
                path: "a.md".into()
            }]
        );
        assert_eq!(
            through_real,
            vec![PendingOpen {
                kind: OpenKind::Note,
                path: "a.md".into()
            }]
        );
    }
    #[test]
    fn should_report_a_syscall_failure_in_the_apps_words() {
        let denied = CommandError::from(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Permission denied (os error 13)",
        ));
        let missing = CommandError::from(io::Error::from(io::ErrorKind::NotFound));

        assert_eq!(denied.kind, ErrorKind::Failed);
        assert_eq!(denied.message, "Permission denied");
        assert_eq!(missing.kind, ErrorKind::NotFound);
        assert_eq!(missing.message, "No such file");
    }

    #[test]
    fn should_keep_unmapped_syscall_text_without_the_errno() {
        let error = CommandError::from(io::Error::other("Too many open files (os error 24)"));

        assert_eq!(error.message, "Too many open files");
    }

    #[test]
    fn should_reject_noncanonical_library_paths() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::create_dir(directory.path().join("folder")).unwrap();
        fs::write(directory.path().join("folder/note.md"), "# note").unwrap();
        #[cfg(unix)]
        fs::write(directory.path().join(r"folder\note.md"), "# note").unwrap();

        for path in [
            "folder/./note.md",
            "folder//note.md",
            r"folder\note.md",
            "folder/note.md/",
        ] {
            assert!(library.read_note(path.into()).is_err(), "accepted {path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_reading_a_symlinked_note() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("note.md"), "# outside").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("note.md"),
            directory.path().join("note.md"),
        )
        .unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        assert!(library.read_note("note.md".into()).is_err());
        assert_eq!(
            read_external(&outside.path().join("note.md"))
                .unwrap()
                .content,
            "# outside"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_saving_through_a_symlinked_parent() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("note.md"), "# outside").unwrap();
        std::os::unix::fs::symlink(outside.path(), directory.path().join("linked")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        assert!(library
            .save_note("linked/note.md", "# changed", None, "")
            .is_err());
        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "# outside"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_deleting_a_symlinked_note() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("note.md"), "# outside").unwrap();
        let link = directory.path().join("note.md");
        std::os::unix::fs::symlink(outside.path().join("note.md"), &link).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        assert!(library.delete_note("note.md".into()).is_err());
        assert!(fs::symlink_metadata(link).unwrap().is_symlink());
        assert_eq!(
            fs::read_to_string(outside.path().join("note.md")).unwrap(),
            "# outside"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_moving_out_of_the_library_or_into_a_symlinked_folder() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), directory.path().join("linked")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("note.md"), "# source").unwrap();

        assert!(library.move_note("note.md".into(), "../outside").is_err());
        assert!(library.move_note("note.md".into(), "linked").is_err());
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# source"
        );
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn should_refuse_a_blank_or_nul_folder_part_with_the_folder_reason() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("note.md"), "# source").unwrap();

        let blank = library.move_note("note.md".into(), "a/ /b").unwrap_err();
        let nul = library.move_note("note.md".into(), "a\0b").unwrap_err();

        assert_eq!(
            blank.message,
            r"Folder parts cannot be blank, contain \ or :, or start with a dot"
        );
        assert_eq!(
            nul.message,
            r"Folder parts cannot be blank, contain \ or :, or start with a dot"
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_reject_writing_attachments_through_a_symlinked_folder() {
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("source.txt"), "attachment").unwrap();
        std::os::unix::fs::symlink(outside.path(), directory.path().join("attachments")).unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        assert!(library
            .attach_file(&outside.path().join("source.txt"))
            .is_err());
        assert!(library.attach_image("iVBORw0KGgo=").is_err());
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    fn library_with_linked_files() -> (tempfile::TempDir, Library) {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("projects")).unwrap();
        fs::create_dir_all(directory.path().join("docs")).unwrap();
        fs::create_dir_all(directory.path().join("attachments")).unwrap();
        fs::write(directory.path().join("projects/a.md"), "# A").unwrap();
        fs::write(directory.path().join("b.md"), "# B").unwrap();
        fs::write(directory.path().join("docs/my spec.pdf"), "pdf").unwrap();
        fs::write(directory.path().join("attachments/draft #2.pdf"), "pdf").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        (directory, library)
    }

    #[test]
    fn should_resolve_a_linked_file_against_the_note() {
        let (directory, library) = library_with_linked_files();
        let root = dunce::canonicalize(directory.path()).unwrap();

        assert_eq!(
            library
                .linked_file_path("projects/a.md", "../docs/my%20spec.pdf")
                .unwrap()
                .into_os_string(),
            root.join("docs").join("my spec.pdf").into_os_string()
        );
        assert_eq!(
            library
                .linked_file_path("b.md", "./docs/my%20spec.pdf#page=2")
                .unwrap(),
            root.join("docs/my spec.pdf")
        );
    }

    #[cfg(windows)]
    #[test]
    fn should_keep_the_verbatim_prefix_on_a_linked_file_past_the_path_limit() {
        let directory = tempfile::tempdir().unwrap();
        let folder = ["a".repeat(100), "b".repeat(100), "c".repeat(100)].join("/");
        fs::create_dir_all(directory.path().join(&folder)).unwrap();
        fs::write(directory.path().join(&folder).join("spec.pdf"), "pdf").unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();

        let opened = library
            .linked_file_path("a.md", &format!("{folder}/spec.pdf"))
            .unwrap();

        assert!(opened.to_str().unwrap().starts_with(r"\\?\"));
    }

    #[test]
    fn should_decode_a_file_destination_whole() {
        let (directory, library) = library_with_linked_files();

        assert_eq!(
            library
                .linked_file_path("projects/a.md", "../attachments/draft%20%232.pdf")
                .unwrap(),
            dunce::canonicalize(directory.path())
                .unwrap()
                .join("attachments/draft #2.pdf")
        );
    }

    #[test]
    fn should_refuse_a_linked_file_the_library_cannot_hand_over() {
        let (_directory, library) = library_with_linked_files();

        for (destination, reason) in [
            (
                "../../outside.pdf",
                "The link climbs out of the notes folder",
            ),
            ("/etc/hosts", "The link names an absolute path"),
            ("../b.md", "Notes open in notras"),
            ("../docs", "That path is a folder"),
        ] {
            let error = library
                .linked_file_path("projects/a.md", destination)
                .unwrap_err();
            assert_eq!(error.kind, ErrorKind::Failed, "{destination}");
            assert_eq!(error.message, reason, "{destination}");
        }
    }

    #[test]
    fn should_report_a_missing_linked_file_as_not_found() {
        let (_directory, library) = library_with_linked_files();

        let error = library
            .linked_file_path("projects/a.md", "../docs/gone.pdf")
            .unwrap_err();

        assert_eq!(error.kind, ErrorKind::NotFound);
        assert_eq!(error.message, "No such file");
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_a_linked_file_through_a_symlink() {
        let (directory, library) = library_with_linked_files();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.pdf"), "pdf").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("secret.pdf"),
            directory.path().join("docs/link.pdf"),
        )
        .unwrap();

        let error = library
            .linked_file_path("projects/a.md", "../docs/link.pdf")
            .unwrap_err();

        assert_eq!(error.message, "The path passes through a symlink");
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_a_linked_file_that_is_not_a_regular_file() {
        let (directory, library) = library_with_linked_files();
        let _socket =
            std::os::unix::net::UnixListener::bind(directory.path().join("docs/sock")).unwrap();

        let error = library
            .linked_file_path("projects/a.md", "../docs/sock")
            .unwrap_err();

        assert_eq!(error.message, "That path is not a file");
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_a_linked_file_the_system_would_run() {
        use std::os::unix::fs::PermissionsExt as _;

        let (directory, library) = library_with_linked_files();
        for name in ["tool", "run.command", "setup.sh", "doc.pdf"] {
            let path = directory.path().join("docs").join(name);
            fs::write(&path, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }

        for name in ["tool", "run.command", "setup.sh"] {
            let error = library
                .linked_file_path("projects/a.md", &format!("../docs/{name}"))
                .unwrap_err();
            assert_eq!(error.message, "That file is a program", "{name}");
        }
        assert!(library
            .linked_file_path("projects/a.md", "../docs/doc.pdf")
            .is_ok());
    }

    #[test]
    fn should_classify_a_csv_as_csv_wherever_it_sits() {
        let inside = classify_open(Path::new("/vault"), "/vault/attachments/a.csv".into());
        let outside = classify_open(Path::new("/vault"), "/elsewhere/a.TSV".into());

        assert_eq!(
            inside,
            PendingOpen {
                kind: OpenKind::Csv,
                path: "/vault/attachments/a.csv".into()
            }
        );
        assert_eq!(outside.kind, OpenKind::Csv);
    }

    #[cfg(unix)]
    #[test]
    fn should_classify_a_csv_by_the_path_a_note_link_would_build() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let notes = root.join("notes");
        let link = root.join("link");
        fs::create_dir_all(notes.join("attachments")).unwrap();
        fs::write(notes.join("attachments/data.csv"), "a,b").unwrap();
        std::os::unix::fs::symlink(&notes, &link).unwrap();

        let opened = classify_open(
            &notes,
            link.join("attachments/data.csv")
                .to_string_lossy()
                .into_owned(),
        );

        assert_eq!(
            opened,
            PendingOpen {
                kind: OpenKind::Csv,
                path: notes
                    .join("attachments/data.csv")
                    .to_string_lossy()
                    .into_owned(),
            }
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_open_a_link_through_a_symlink_as_the_tab_open_with_gives_its_target() {
        let directory = tempfile::tempdir().unwrap();
        let notes = dunce::canonicalize(directory.path()).unwrap();
        fs::create_dir(notes.join("real")).unwrap();
        fs::write(notes.join("real/config.json"), "{}").unwrap();
        fs::write(notes.join("real/q3.dat"), "a,b").unwrap();
        std::os::unix::fs::symlink(notes.join("real"), notes.join("shortcut")).unwrap();
        std::os::unix::fs::symlink(notes.join("real/q3.dat"), notes.join("q3.csv")).unwrap();
        let open_with = |path: &Path| classify_open(&notes, path.to_string_lossy().into_owned());

        let code = notes.join("shortcut/config.json");
        let renamed = notes.join("q3.csv");

        assert_eq!(
            link_target(&notes, &code).unwrap(),
            LinkTarget::Tab {
                open: open_with(&code)
            }
        );
        assert_eq!(
            link_target(&notes, &renamed).unwrap(),
            LinkTarget::Tab {
                open: PendingOpen {
                    kind: OpenKind::Code,
                    path: notes.join("real/q3.dat").to_string_lossy().into_owned(),
                }
            }
        );
        assert_eq!(open_with(&renamed).kind, OpenKind::Code);
    }

    #[test]
    fn should_send_code_notras_cannot_show_to_the_system_app() {
        let directory = tempfile::tempdir().unwrap();
        let notes = dunce::canonicalize(directory.path()).unwrap();
        fs::write(notes.join("app.wasm"), b"\0asm\x01\0\0\0").unwrap();
        fs::write(notes.join("bundle.js"), vec![b' '; CODE_LIMIT as usize + 1]).unwrap();
        fs::write(notes.join("latin1.txt"), b"caf\xE9").unwrap();
        let app = |name: &str| LinkTarget::App {
            path: notes.join(name).to_string_lossy().into_owned(),
        };

        assert_eq!(
            link_target(&notes, &notes.join("app.wasm")).unwrap(),
            app("app.wasm")
        );
        assert_eq!(
            link_target(&notes, &notes.join("bundle.js")).unwrap(),
            app("bundle.js")
        );
        assert_eq!(
            link_target(&notes, &notes.join("latin1.txt")).unwrap(),
            app("latin1.txt")
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_send_code_notras_cannot_show_to_the_system_app_by_its_resolved_path() {
        let directory = tempfile::tempdir().unwrap();
        let notes = dunce::canonicalize(directory.path()).unwrap();
        let vendor = notes.join("vendor-real");
        fs::create_dir(&vendor).unwrap();
        fs::write(vendor.join("app.wasm"), b"\0asm\x01\0\0\0").unwrap();
        std::os::unix::fs::symlink(&vendor, notes.join("vendor")).unwrap();

        assert_eq!(
            link_target(&notes, &notes.join("vendor/app.wasm")).unwrap(),
            LinkTarget::App {
                path: vendor.join("app.wasm").to_string_lossy().into_owned(),
            }
        );
    }

    #[test]
    fn should_open_a_tab_for_text_at_the_size_limit_and_for_any_csv() {
        let directory = tempfile::tempdir().unwrap();
        let notes = dunce::canonicalize(directory.path()).unwrap();
        fs::write(notes.join("full.js"), vec![b' '; CODE_LIMIT as usize]).unwrap();
        fs::write(notes.join("data.csv"), b"\xE9,b").unwrap();
        let open = |name: &str| match link_target(&notes, &notes.join(name)).unwrap() {
            LinkTarget::Tab { open } => Some(open),
            LinkTarget::App { .. } => None,
        };

        assert_eq!(
            open("full.js"),
            Some(PendingOpen {
                kind: OpenKind::Code,
                path: notes.join("full.js").to_string_lossy().into_owned(),
            })
        );
        assert_eq!(
            open("data.csv"),
            Some(PendingOpen {
                kind: OpenKind::Csv,
                path: notes.join("data.csv").to_string_lossy().into_owned(),
            })
        );
    }

    #[test]
    fn should_refuse_a_link_to_a_folder_or_a_relative_path() {
        let directory = tempfile::tempdir().unwrap();
        let notes = dunce::canonicalize(directory.path()).unwrap();
        fs::create_dir(notes.join("folder.json")).unwrap();

        let folder = link_target(&notes, &notes.join("folder.json")).unwrap_err();
        let relative = link_target(&notes, Path::new("config.json")).unwrap_err();

        assert_eq!(folder.message, "That path is a folder");
        assert_eq!(relative.message, "The path is not absolute");
    }

    fn first_page(path: &Path, file: &CsvFile) -> Vec<Vec<String>> {
        read_csv_rows(path, &file.revision, file.pages[0]).unwrap()
    }

    #[test]
    fn should_read_the_header_and_page_the_rows_of_a_comma_separated_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        fs::write(&path, "name,note\r\nann,\"says, \"\"hi\"\"\"\nbob,ok\n").unwrap();

        let file = read_csv(&path).unwrap();

        assert_eq!(file.header, vec!["name", "note"]);
        assert_eq!(file.rows, 2);
        assert_eq!(
            first_page(&path, &file),
            vec![
                vec!["ann".to_string(), "says, \"hi\"".to_string()],
                vec!["bob".to_string(), "ok".to_string()]
            ]
        );
    }

    #[test]
    fn should_read_tabs_from_a_tsv_and_from_a_csv_whose_first_line_says_so() {
        let directory = tempfile::tempdir().unwrap();
        let sniffed = directory.path().join("data.csv");
        let named = directory.path().join("data.tsv");
        fs::write(&sniffed, "a\tb\tc,d\n1\t2\t3,4\n").unwrap();
        fs::write(&named, "notes, remarks\tamount\nfine, thanks\t3\n").unwrap();

        let sniffed_file = read_csv(&sniffed).unwrap();
        let named_file = read_csv(&named).unwrap();

        assert_eq!(sniffed_file.header, vec!["a", "b", "c,d"]);
        assert_eq!(
            first_page(&sniffed, &sniffed_file),
            vec![vec!["1", "2", "3,4"]]
        );
        assert_eq!(named_file.header, vec!["notes, remarks", "amount"]);
        assert_eq!(
            first_page(&named, &named_file),
            vec![vec!["fine, thanks", "3"]]
        );
    }

    #[test]
    fn should_pad_the_header_to_the_widest_row() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.tsv");
        fs::write(&path, "a\tb\n1\t2\t3\n").unwrap();

        let file = read_csv(&path).unwrap();

        assert_eq!(file.header, vec!["a", "b", ""]);
        assert_eq!(first_page(&path, &file), vec![vec!["1", "2", "3"]]);
    }

    #[test]
    fn should_strip_a_byte_order_mark_and_read_an_empty_file_as_no_rows() {
        let directory = tempfile::tempdir().unwrap();
        let marked = directory.path().join("marked.csv");
        let empty = directory.path().join("empty.csv");
        fs::write(&marked, "\u{feff}a,b\n").unwrap();
        fs::write(&empty, "").unwrap();

        let marked_file = read_csv(&marked).unwrap();
        let empty_file = read_csv(&empty).unwrap();

        assert_eq!(marked_file.header, vec!["a", "b"]);
        assert_eq!(marked_file.rows, 0);
        assert!(marked_file.pages.is_empty());
        assert!(marked_file.probe.is_empty());
        assert!(empty_file.header.is_empty());
    }

    #[test]
    fn should_keep_each_columns_longest_cells_as_the_probe() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        let body = (1..=12)
            .map(|length| format!("{},k\n", "x".repeat(length)))
            .collect::<String>();
        fs::write(&path, format!("wide,narrow\n{body}")).unwrap();

        let file = read_csv(&path).unwrap();

        let mut lengths = file
            .probe
            .iter()
            .map(|row| row[0].len())
            .collect::<Vec<_>>();
        lengths.sort_unstable();
        assert_eq!(lengths, (5..=12).collect::<Vec<_>>());
        assert!(file.probe.iter().all(|row| row[1] == "k"));
    }

    #[test]
    fn should_page_the_rows_from_where_each_page_starts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        let body = (0..600)
            .map(|row| format!("r{row},v\n"))
            .collect::<String>();
        fs::write(&path, format!("id,value\n{body}")).unwrap();

        let file = read_csv(&path).unwrap();
        let second = read_csv_rows(&path, &file.revision, file.pages[1]).unwrap();
        let last = read_csv_rows(&path, &file.revision, file.pages[2]).unwrap();

        assert_eq!(file.rows, 600);
        assert_eq!(file.pages.len(), 3);
        assert_eq!(second.len(), 256);
        assert_eq!(second[0], vec!["r256", "v"]);
        assert_eq!(last.len(), 88);
        assert_eq!(last[87], vec!["r599", "v"]);
    }

    #[test]
    fn should_rank_a_columns_cells_by_characters_rather_than_bytes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        let wide = "ж".repeat(12);
        let body = format!("{}{}\n", format!("{wide}\n").repeat(8), "a".repeat(20));
        fs::write(&path, format!("column\n{body}")).unwrap();

        let file = read_csv(&path).unwrap();

        assert!(file.probe.iter().any(|row| row[0] == "a".repeat(20)));
    }

    #[test]
    fn should_skip_the_pass_while_the_file_stands_at_the_known_revision() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        fs::write(&path, "a,b\n1,2\n").unwrap();
        let file = read_csv(&path).unwrap();

        let unchanged = read_csv_if_moved(&path, Some(&file.revision)).unwrap();
        fs::write(&path, "a,b\n1,2\n3,4\n").unwrap();
        let changed = read_csv_if_moved(&path, Some(&file.revision))
            .unwrap()
            .unwrap();

        assert_eq!(unchanged, None);
        assert_eq!(changed.rows, 2);
    }

    #[test]
    fn should_say_in_one_sentence_that_a_file_is_not_utf8_wherever_the_byte_sits() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.csv");
        let later = directory.path().join("later.csv");
        let tab = directory.path().join("later.tsv");
        fs::write(&first, b"\xE9,b\nc,d\n").unwrap();
        fs::write(&later, b"a,b\n\xE9,d\n").unwrap();
        fs::write(&tab, b"a\tb\n\xE9\td\n").unwrap();

        for path in [first, later, tab] {
            let refused = read_csv(&path).unwrap_err();

            assert_eq!(refused.message, "This file is not UTF-8 text");
        }
    }

    #[test]
    fn should_give_an_io_failure_without_its_error_number() {
        let failure = csv_error(csv::Error::from(io::Error::other(
            "Input/output error (os error 5)",
        )));

        assert_eq!(failure.message, "Input/output error");
    }

    #[test]
    fn should_refuse_a_page_once_the_file_changed() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("data.csv");
        fs::write(&path, "a,b\n1,2\n").unwrap();
        let file = read_csv(&path).unwrap();
        fs::write(&path, "a,b\n1,2\n3,4\n").unwrap();

        let refused = read_csv_rows(&path, &file.revision, file.pages[0]).unwrap_err();

        assert_eq!(refused.message, "The file changed since it was opened");
    }

    #[test]
    fn should_read_a_code_file_whole_with_line_feeds_and_no_byte_order_mark() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.json");
        fs::write(&path, "\u{feff}{\r\n  \"a\": 1\r\n}\n").unwrap();

        let file = read_code_if_moved(&path, None).unwrap().unwrap();

        assert_eq!(file.text, "{\n  \"a\": 1\n}\n");
        assert!(!file.revision.is_empty());
    }

    #[test]
    fn should_read_a_lone_cr_code_file_in_line_feeds() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("notes.txt");
        fs::write(&path, "a\rb\rc\r").unwrap();

        let file = read_code_if_moved(&path, None).unwrap().unwrap();

        assert_eq!(file.text, "a\nb\nc\n");
    }

    #[test]
    fn should_skip_the_code_read_while_the_file_stands_at_the_known_revision() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("main.rs");
        fs::write(&path, "fn main() {}\n").unwrap();
        let file = read_code_if_moved(&path, None).unwrap().unwrap();

        let unchanged = read_code_if_moved(&path, Some(&file.revision)).unwrap();
        fs::write(&path, "fn main() { run() }\n").unwrap();
        let changed = read_code_if_moved(&path, Some(&file.revision))
            .unwrap()
            .unwrap();

        assert_eq!(unchanged, None);
        assert_eq!(changed.text, "fn main() { run() }\n");
    }

    #[test]
    fn should_refuse_a_code_file_that_is_not_text_or_too_large_to_show() {
        let directory = tempfile::tempdir().unwrap();
        let binary = directory.path().join("blob.bin");
        let nul = directory.path().join("app.wasm");
        let large = directory.path().join("bundle.js");
        fs::write(&binary, b"\xE9\x00").unwrap();
        fs::write(&nul, b"\0asm\x01\0\0\0").unwrap();
        fs::write(&large, vec![b' '; CODE_LIMIT as usize + 1]).unwrap();

        let not_utf8 = read_code_if_moved(&binary, None).unwrap_err();
        let not_text = read_code_if_moved(&nul, None).unwrap_err();
        let too_large = read_code_if_moved(&large, None).unwrap_err();

        assert_eq!(not_utf8.message, "This file is not UTF-8 text");
        assert_eq!(not_text.message, "This file is not text");
        assert_eq!(too_large.message, "This file is too large to show here");
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_to_hand_the_system_a_file_it_would_run() {
        use std::os::unix::fs::PermissionsExt as _;

        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("setup.sh");
        let plain = directory.path().join("notes.sh");
        fs::write(&script, "#!/bin/sh\n").unwrap();
        fs::write(&plain, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(
            ensure_not_program(&script).unwrap_err().message,
            "That file is a program"
        );
        assert!(ensure_not_program(&plain).is_ok());
    }

    #[test]
    fn should_refuse_what_does_not_open_as_code() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        fs::write(directory.path().join("data.csv"), "a,b").unwrap();
        fs::create_dir(directory.path().join("folder.json")).unwrap();

        let relative = read_code_if_moved(Path::new("config.json"), None).unwrap_err();
        let markdown = read_code_if_moved(&directory.path().join("note.md"), None).unwrap_err();
        let csv = read_code_if_moved(&directory.path().join("data.csv"), None).unwrap_err();
        let folder = read_code_if_moved(&directory.path().join("folder.json"), None).unwrap_err();
        let missing = read_code_if_moved(&directory.path().join("absent.json"), None).unwrap_err();

        assert_eq!(relative.message, "The path is not absolute");
        assert_eq!(
            markdown.message,
            "Markdown and CSV files open as their own tabs"
        );
        assert_eq!(csv.message, "Markdown and CSV files open as their own tabs");
        assert_eq!(folder.message, "That path is a folder");
        assert_eq!(missing.kind, ErrorKind::NotFound);
    }

    #[test]
    fn should_refuse_what_is_not_a_csv_file() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        fs::create_dir(directory.path().join("folder.csv")).unwrap();

        let relative = read_csv(Path::new("data.csv")).unwrap_err();
        let markdown = read_csv(&directory.path().join("note.md")).unwrap_err();
        let folder = read_csv(&directory.path().join("folder.csv")).unwrap_err();
        let missing = read_csv(&directory.path().join("absent.csv")).unwrap_err();

        assert_eq!(relative.message, "The path is not absolute");
        assert_eq!(markdown.message, "Only CSV files open as tables");
        assert_eq!(folder.message, "That path is a folder");
        assert_eq!(missing.kind, ErrorKind::NotFound);
    }

    fn external_document() -> tempfile::TempDir {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("docs/images")).unwrap();
        fs::write(directory.path().join("docs/note.md"), "# Note").unwrap();
        fs::write(directory.path().join("docs/notes.txt"), "text").unwrap();
        fs::write(directory.path().join("docs/my shot.png"), "png").unwrap();
        fs::write(directory.path().join("docs/images/x.png"), "png").unwrap();
        fs::write(directory.path().join("up.png"), "png").unwrap();
        directory
    }

    #[test]
    fn should_resolve_an_external_image_against_its_document() {
        let directory = external_document();
        let document = directory.path().join("docs/note.md");
        let root = dunce::canonicalize(directory.path()).unwrap();

        for (src, expected) in [
            ("my shot.png", "docs/my shot.png"),
            ("./my shot.png", "docs/my shot.png"),
            ("images/x.png", "docs/images/x.png"),
            ("../up.png", "up.png"),
        ] {
            assert_eq!(
                external_image(&document, src).unwrap(),
                root.join(expected),
                "{src}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn should_follow_a_symlink_from_an_external_document() {
        let directory = external_document();
        let elsewhere = tempfile::tempdir().unwrap();
        fs::write(elsewhere.path().join("far.png"), "png").unwrap();
        std::os::unix::fs::symlink(
            elsewhere.path().join("far.png"),
            directory.path().join("docs/link.png"),
        )
        .unwrap();

        assert_eq!(
            external_image(&directory.path().join("docs/note.md"), "link.png").unwrap(),
            dunce::canonicalize(elsewhere.path().join("far.png")).unwrap()
        );
    }

    #[test]
    fn should_refuse_an_external_image_request_it_cannot_anchor() {
        let directory = external_document();
        let document = directory.path().join("docs/note.md");

        for (doc, src, reason) in [
            (
                document.clone(),
                "/etc/hosts",
                "The destination names an absolute path",
            ),
            (document.clone(), "", "The destination names no file"),
            (document.clone(), "images", "That path is not a file"),
            (
                directory.path().join("docs/notes.txt"),
                "my shot.png",
                "Only Markdown files can be opened",
            ),
            (
                directory.path().join("docs"),
                "my shot.png",
                "Only Markdown files can be opened",
            ),
        ] {
            let error = external_image(&doc, src).unwrap_err();
            assert_eq!(error.kind, ErrorKind::Failed, "{src}");
            assert_eq!(error.message, reason, "{src}");
        }
    }

    #[test]
    fn should_resolve_a_link_from_an_external_document_as_a_file_or_a_note() {
        let directory = external_document();
        fs::write(directory.path().join("docs/my spec.pdf"), "pdf").unwrap();
        fs::write(directory.path().join("other.md"), "# Other").unwrap();
        let document = directory.path().join("docs/note.md");
        let root = dunce::canonicalize(directory.path()).unwrap();

        assert_eq!(
            external_file(&document, "my%20spec.pdf#page=2").unwrap(),
            root.join("docs/my spec.pdf")
        );
        assert_eq!(
            external_tab(&document, "../other.md").unwrap(),
            root.join("other.md")
        );
    }

    #[test]
    fn should_resolve_a_csv_or_code_link_from_an_external_document() {
        let directory = external_document();
        fs::write(directory.path().join("docs/data.csv"), "a,b").unwrap();
        let document = directory.path().join("docs/note.md");
        let root = dunce::canonicalize(directory.path()).unwrap();

        assert_eq!(
            external_tab(&document, "data.csv").unwrap(),
            root.join("docs/data.csv")
        );
        assert_eq!(
            external_tab(&document, "notes.txt").unwrap(),
            root.join("docs/notes.txt")
        );
        assert_eq!(
            external_tab(&document, "images").unwrap_err().message,
            "That path is not a file"
        );
    }

    #[test]
    fn should_keep_files_and_notes_apart_from_an_external_document() {
        let directory = external_document();
        fs::write(directory.path().join("docs/my spec.pdf"), "pdf").unwrap();
        let document = directory.path().join("docs/note.md");

        assert_eq!(
            external_file(&document, "note.md").unwrap_err().message,
            "Markdown files open in notras"
        );
        assert_eq!(
            external_file(&document, "images").unwrap_err().message,
            "That path is a folder"
        );
        assert_eq!(
            external_file(&document, "gone.pdf").unwrap_err().kind,
            ErrorKind::NotFound
        );
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_a_program_linked_from_an_external_document() {
        use std::os::unix::fs::PermissionsExt as _;

        let directory = external_document();
        let path = directory.path().join("docs/run.command");
        fs::write(&path, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(
            external_file(&directory.path().join("docs/note.md"), "run.command")
                .unwrap_err()
                .message,
            "That file is a program"
        );
    }

    #[test]
    fn should_report_a_missing_external_image_or_document_as_not_found() {
        let directory = external_document();

        for (doc, src) in [
            (directory.path().join("docs/note.md"), "gone.png"),
            (directory.path().join("docs/gone.md"), "my shot.png"),
        ] {
            let error = external_image(&doc, src).unwrap_err();
            assert_eq!(error.kind, ErrorKind::NotFound, "{src}");
            assert_eq!(error.message, "No such file", "{src}");
        }
    }

    #[test]
    fn should_return_slash_separated_paths_after_saving_in_a_folder() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::create_dir(directory.path().join("folder")).unwrap();
        fs::write(directory.path().join("folder/note.md"), "# before").unwrap();

        let receipt = saved(
            &library,
            "folder/note.md",
            "# after",
            Some(SaveName::Content),
        )
        .unwrap();

        assert_eq!(receipt.path, "folder/after.md");
        assert_eq!(receipt.warnings.len(), 0);
    }

    #[test]
    fn should_refuse_a_save_whose_expected_revision_is_stale_and_return_the_file_on_disk() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("note.md"), "# on disk").unwrap();

        let file = conflicted(
            core.save_note(
                "note.md",
                "# mine",
                None,
                &content_revision("# started from"),
            )
            .unwrap(),
        );

        assert_eq!(file.content, "# on disk");
        assert_eq!(file.revision, content_revision("# on disk"));
        assert!(file.updated_at > 0);
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# on disk"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn should_refuse_a_stale_external_save_without_writing() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, "# on disk").unwrap();

        let file =
            conflicted(write_external(&path, "# mine", Some(SaveName::Content), "stale").unwrap());

        assert_eq!(file.content, "# on disk");
        assert_eq!(fs::read_to_string(&path).unwrap(), "# on disk");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn should_publish_when_nothing_changed_between_staging_and_publication() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# before").unwrap();
        let source = located(directory.path(), "note.md");
        let expected = content_revision("# before");
        let Publication::Committed(mut staged) = stage(&source, "# after", &expected).unwrap()
        else {
            panic!("staging should pass at the current revision");
        };

        let outcome = staged.exchange_over(&source, "note.md", &expected).unwrap();

        assert!(matches!(outcome, Publication::Committed(_)));
        drop(staged);
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# after"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[cfg(any(target_os = "linux", target_vendor = "apple"))]
    #[test]
    fn should_keep_an_in_place_write_that_landed_between_staging_and_publication() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# before").unwrap();
        let source = located(directory.path(), "note.md");
        let expected = content_revision("# before");
        let Publication::Committed(mut staged) = stage(&source, "# mine", &expected).unwrap()
        else {
            panic!("staging should pass at the current revision");
        };
        fs::write(directory.path().join("note.md"), "# written in place").unwrap();

        let outcome = staged.exchange_over(&source, "note.md", &expected).unwrap();

        let Publication::Conflict(file) = outcome else {
            panic!("an in-place write must be kept");
        };
        assert_eq!(file.content, "# written in place");
        drop(staged);
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# written in place"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[cfg(any(target_os = "linux", target_vendor = "apple"))]
    #[test]
    fn should_keep_a_replacement_that_landed_between_staging_and_publication() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# before").unwrap();
        let source = located(directory.path(), "note.md");
        let expected = content_revision("# before");
        let Publication::Committed(mut staged) = stage(&source, "# mine", &expected).unwrap()
        else {
            panic!("staging should pass at the current revision");
        };
        // The same bytes under a new inode: only the identity check can see it.
        fs::write(directory.path().join("incoming.md"), "# before").unwrap();
        fs::rename(
            directory.path().join("incoming.md"),
            directory.path().join("note.md"),
        )
        .unwrap();

        let outcome = staged.exchange_over(&source, "note.md", &expected).unwrap();

        let Publication::Conflict(file) = outcome else {
            panic!("a renamed-over file must be kept");
        };
        assert_eq!(file.content, "# before");
        drop(staged);
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# before"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn should_publish_over_a_hard_link_to_the_current_file_and_leave_no_sibling() {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        fs::write(directory.path().join("shopping.md"), "# imported").unwrap();
        fs::hard_link(
            directory.path().join("shopping.md"),
            directory.path().join("errands.md"),
        )
        .unwrap();

        let receipt = saved(&core, "shopping.md", "# Errands", Some(SaveName::Content)).unwrap();

        assert_eq!(receipt.path, "errands.md");
        assert_eq!(
            fs::read_to_string(directory.path().join("errands.md")).unwrap(),
            "# Errands"
        );
        assert_eq!(
            fs::read_to_string(directory.path().join("shopping.md")).unwrap(),
            "# imported"
        );
        let names: Vec<_> = fs::read_dir(directory.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".md") || name.starts_with(".tmp-"))
            .collect();
        assert_eq!(names.len(), 2);
    }

    #[test]
    fn should_keep_a_file_renamed_over_the_original_before_a_rename_could_retire_it() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("shopping.md"), "# before").unwrap();
        let source = located(directory.path(), "shopping.md");
        let expected = content_revision("# before");
        let Publication::Committed(mut staged) = stage(&source, "# Errands", &expected).unwrap()
        else {
            panic!("staging should pass at the current revision");
        };
        staged.temp.publish("errands.md").unwrap();
        fs::write(directory.path().join("incoming.md"), "# before").unwrap();
        fs::rename(
            directory.path().join("incoming.md"),
            directory.path().join("shopping.md"),
        )
        .unwrap();

        let outcome = staged
            .retire_original(&source, "errands.md", &expected)
            .unwrap();

        let Publication::Conflict(file) = outcome else {
            panic!("a renamed-over original must be kept");
        };
        assert_eq!(file.content, "# before");
        drop(staged);
        assert!(!directory.path().join("errands.md").exists());
        assert_eq!(
            fs::read_to_string(directory.path().join("shopping.md")).unwrap(),
            "# before"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn should_keep_the_original_when_it_changed_before_a_rename_could_retire_it() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("shopping.md"), "# before").unwrap();
        let source = located(directory.path(), "shopping.md");
        let expected = content_revision("# before");
        let Publication::Committed(mut staged) = stage(&source, "# Errands", &expected).unwrap()
        else {
            panic!("staging should pass at the current revision");
        };
        staged.temp.publish("errands.md").unwrap();
        fs::write(directory.path().join("shopping.md"), "# written in place").unwrap();

        let outcome = staged
            .retire_original(&source, "errands.md", &expected)
            .unwrap();

        let Publication::Conflict(file) = outcome else {
            panic!("a changed original must be kept");
        };
        assert_eq!(file.content, "# written in place");
        drop(staged);
        assert!(!directory.path().join("errands.md").exists());
        assert_eq!(
            fs::read_to_string(directory.path().join("shopping.md")).unwrap(),
            "# written in place"
        );
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }
}

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::Path;
use std::sync::LazyLock;

use camino::Utf8Path;
use cap_std::{ambient_authority, fs::Dir};
use regex::Regex;
use rusqlite::{Connection, OpenFlags, OptionalExtension, ToSql};
use serde::{Deserialize, Serialize};

use crate::application::CommandError;
use crate::index;
use crate::markdown::{fold, title_of, Phrase, PhraseSearch};
use crate::relationships::{self, file_phrases, NoteGraph, NoteLink};
use crate::scan::Scan;
use crate::Library;

/// A read-only transaction containing one complete indexed library version.
/// Its connection is independent of the writer and is released when dropped.
pub struct ReadView {
    conn: Connection,
    /// Each way a note can write the library folder ahead of a path.
    roots: Vec<String>,
}

/// Each way a note can write the library folder: every one of `folders` in full,
/// and from `~` where `home` holds it, as given or resolved. A Windows folder is
/// written with `/` as well. A folder that is not Unicode cannot be written in a
/// note.
fn written_roots(folders: [&Path; 2], home: Option<&Path>) -> Vec<String> {
    // A home that cannot be resolved still counts as given.
    let resolved_home = home.and_then(|home| dunce::canonicalize(home).ok());
    let homes: Vec<&str> = home
        .into_iter()
        .chain(resolved_home.as_deref())
        .filter_map(Path::to_str)
        .map(|home| home.trim_end_matches(['/', '\\']))
        .collect();
    let mut seen = HashSet::new();
    folders
        .into_iter()
        .filter_map(Path::to_str)
        .flat_map(|folder| {
            let full = folder.trim_end_matches(['/', '\\']);
            let from_home = homes
                .iter()
                .filter_map(move |above| full.strip_prefix(above))
                .filter(|below| below.is_empty() || below.starts_with(['/', '\\']))
                .map(|below| format!("~{below}"));
            [full.to_owned()].into_iter().chain(from_home)
        })
        .flat_map(|root| {
            let slashed = root.replace('\\', "/");
            [root, slashed]
        })
        .filter(|root| seen.insert(root.clone()))
        .collect()
}

impl Library {
    /// Capture the current healthy index. The host must prevent a scan step or
    /// mutation until this method returns, and must not expose partial scans.
    pub fn read_view(&self) -> Result<ReadView, CommandError> {
        if self.index_needs_rebuild() {
            return Err(std::io::Error::other("The index is still incomplete").into());
        }
        let conn = Connection::open_with_flags(
            self.index_path(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch("BEGIN DEFERRED")?;
        // BEGIN alone does not establish a WAL snapshot; the first read does.
        conn.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
            row.get::<_, i64>(0)
        })?;
        Ok(ReadView {
            conn,
            roots: written_roots(
                [&self.chosen_dir, self.notes_dir.as_std_path()],
                self.home.as_deref(),
            ),
        })
    }
}

impl ReadView {
    /// Read the notes in a folder that exists, saving nothing. A note or folder
    /// that cannot be read fails the whole view, as a partial answer reads as a
    /// complete one. `home` is the folder a note writes as `~`.
    pub fn of_folder(notes_dir: &Utf8Path, home: Option<&Path>) -> Result<Self, CommandError> {
        let root = Dir::open_ambient_dir(notes_dir, ambient_authority()).map_err(|error| {
            index::IndexError::Unreadable {
                path: notes_dir.to_string(),
                error,
            }
        })?;
        let conn = Connection::open_in_memory()?;
        // SQLite sorts a large library in a temporary file otherwise.
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        index::ensure_schema(&conn)?;
        let mut scan = Scan::new(notes_dir, true);
        while !scan.step(&conn, &root)? {}
        match scan.finish().failures.into_iter().next() {
            Some(error) => Err(error.into()),
            None => Ok(Self {
                conn,
                roots: written_roots(
                    [notes_dir.as_std_path(), &dunce::canonicalize(notes_dir)?],
                    home,
                ),
            }),
        }
    }
}

/// One indexed note. In a search result, `title`, `snippet` and `matched_path` wrap matched text in U+0001 and U+0002, which no markdown file carries. `matched_path` takes the place of the snippet where the note's path is why it was found.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteMeta {
    #[cfg_attr(feature = "bindings", specta(type = crate::UnixMillis))]
    pub created_at: i64,
    pub folder: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_path: Option<String>,
    pub path: String,
    pub pinned: bool,
    pub snippet: Option<String>,
    pub tags: Vec<String>,
    pub title: String,
    #[cfg_attr(feature = "bindings", specta(type = crate::UnixMillis))]
    pub updated_at: i64,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteFilters {
    pub folder: Option<String>,
    pub include_preview: Option<bool>,
    pub limit: Option<u32>,
    pub pinned_only: Option<bool>,
    pub query: Option<String>,
    pub tag: Option<String>,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub enum SearchFilter {
    Folder(String),
    From(String),
    Link(String),
    Mention(String),
    Tag(String),
    To(String),
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Deserialize)]
pub struct NoteSearch {
    pub filters: Vec<SearchFilter>,
    pub incomplete: bool,
    pub query: String,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Serialize)]
pub struct CountedTag {
    pub count: u32,
    pub tag: String,
}

/// A search the app has no use for, so its options stay out of [`NoteSearch`],
/// which generates the TypeScript client.
#[derive(Default)]
pub struct LibrarySearch {
    pub filters: Vec<SearchFilter>,
    pub limit: Option<u32>,
    /// Paths of notes the results have written links to.
    pub linking_to: Vec<String>,
    /// Phrases the results name, as [`NoteGraph`] finds mentions.
    pub mentioning: Vec<String>,
    /// Order by last change alone, ignoring pins and relevance.
    pub newest_first: bool,
    /// The earliest last change to include, in Unix milliseconds.
    pub since: Option<i64>,
    pub text: String,
}

/// A line of a note that a search matched, by its number in the file.
#[derive(Clone)]
pub struct FoundLine {
    pub line: usize,
    pub text: String,
}

pub struct FoundNote {
    /// In reading order, one per line. Empty when only the title, the path or a
    /// tag matched.
    pub lines: Vec<FoundLine>,
    pub note: NoteMeta,
}

pub struct Found {
    pub notes: Vec<FoundNote>,
    /// How many notes matched before the limit.
    pub total: usize,
}

/// One side of an `OR`, in FTS5 terms.
#[derive(Default)]
struct Side<'a> {
    asked: Vec<String>,
    typed: Vec<&'a str>,
}

/// Search text as FTS5 expressions.
struct TextMatch {
    /// Matches each note that holds what some side asks for.
    asked: Option<String>,
    /// Matches each note that holds a left-out word.
    left_out: Option<String>,
    /// Matches any asked word, to mark where a note holds one.
    marks: Option<String>,
    /// The words without their quotes, which one title can equal.
    title: Option<String>,
    /// The whole text, which a title that holds quotes or symbols can equal.
    typed: String,
}

/// The words of `text` as FTS5 splits them.
fn words(text: &str) -> Vec<&str> {
    static NON_WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[^\p{L}\p{N}\p{M}_]+").expect("valid FTS normalization pattern")
    });
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_]").expect("valid word pattern"));
    // unicode61 splits `budget-q3` into two tokens, so the query must too.
    // Combining marks stay in the term: unicode61 folds Latin accents into
    // their letter but splits on other marks, and only FTS5 tokenizing the
    // quoted term the way it tokenized the note agrees with both.
    NON_WORD
        .split(text)
        .filter(|term| WORD.is_match(term))
        .collect()
}

/// A word or phrase of search text.
struct Part<'a> {
    leaves_out: bool,
    /// Its last word may be unfinished, so it matches from its start.
    open: bool,
    quoted: bool,
    /// Without its dash or quotes.
    typed: &'a str,
}

/// The part `text` starts with, and the text after it.
fn next_part(text: &str) -> (Part<'_>, &str) {
    let left_out = text
        .strip_prefix('-')
        .filter(|after| !after.starts_with(|ch: char| ch == '-' || ch.is_whitespace()));
    let undashed = left_out.unwrap_or(text);
    let (typed, after, quoted, open) = match undashed.strip_prefix('"') {
        Some(phrase) => match phrase.split_once('"') {
            Some((phrase, after)) => (phrase, after, true, false),
            None => (phrase, "", true, true),
        },
        None => {
            let (word, after) =
                undashed.split_at(undashed.find(char::is_whitespace).unwrap_or(undashed.len()));
            (word, after, false, true)
        }
    };
    let part = Part {
        leaves_out: left_out.is_some(),
        open,
        quoted,
        typed,
    };
    (part, after.trim_start())
}

/// Read search text: `OR` splits the whole search, `"two words"` is a phrase of
/// whole words, and `-word` leaves notes out of every side. Words joined by
/// punctuation, like `budget-q3`, have to stand side by side. A quote still
/// open runs to the end and its last word matches from its start, so typing
/// keeps answering.
/// `None` when no part holds a letter or digit.
fn text_match(text: &str) -> Option<TextMatch> {
    let mut left_out = Vec::new();
    let mut sides = vec![Side::default()];
    let mut rest = text.trim_start();
    while !rest.is_empty() {
        let (part, after) = next_part(rest);
        rest = after;
        if part.typed == "OR" && !part.quoted && !part.leaves_out {
            sides.push(Side::default());
            continue;
        }
        let found = words(part.typed);
        if found.is_empty() {
            continue;
        }
        // Quoted, so a term like `NOT` reads as a word and not an operator.
        let phrase = format!(
            "\"{}\"{}",
            found.join(" "),
            if part.open { "*" } else { "" }
        );
        if part.leaves_out {
            left_out.push(phrase);
            continue;
        }
        let side = sides.last_mut().expect("a search has a side");
        side.typed.push(part.typed);
        side.asked.push(phrase);
    }

    let only_or = sides.len() > 1 && left_out.is_empty();
    sides.retain(|side| !side.asked.is_empty());
    if sides.is_empty() && only_or {
        sides.push(Side {
            asked: vec!["\"OR\"*".into()],
            typed: vec!["OR"],
        });
    }
    let any_of = |parts: Vec<String>| (!parts.is_empty()).then(|| parts.join(" OR "));
    let matched = TextMatch {
        asked: match sides.as_slice() {
            [side] => Some(side.asked.join(" AND ")),
            _ => any_of(
                sides
                    .iter()
                    .map(|side| format!("({})", side.asked.join(" AND ")))
                    .collect(),
            ),
        },
        left_out: any_of(left_out),
        marks: any_of(sides.iter().flat_map(|side| side.asked.clone()).collect()),
        title: match sides.as_slice() {
            [side] => Some(side.typed.join(" ")),
            _ => None,
        },
        typed: text.trim().to_owned(),
    };
    (matched.asked.is_some() || matched.left_out.is_some()).then_some(matched)
}

/// Whether search text holds anything to look for or leave out.
pub fn has_search_words(text: &str) -> bool {
    text_match(text).is_some()
}

struct RankedNote {
    id: i64,
    /// The part of `path` the whole search text names, where its title is not
    /// that text.
    named: Option<Range<usize>>,
    path: String,
}

/// A note whose path, title or filename is the whole search text.
struct NamedNote {
    /// The part of its path that is named, where its title is not.
    part: Option<Range<usize>>,
    /// 0 for a path, 1 for a title and 2 for a filename, and 3 more where only
    /// the text without its quotes or left-out words names it.
    rank: u8,
    /// Whether the text as typed names it, left-out words included.
    whole: bool,
}

/// Where the extension of the note at `path` starts.
fn extension_at(path: &str) -> usize {
    let name_at = path.rfind('/').map_or(0, |at| at + 1);
    name_at + title_of(path).len()
}

/// The part of `path` that `wanted` names: the whole path or its filename,
/// without the extension or with as much of it as is typed.
fn named_part(path: &str, wanted: &str) -> Option<Range<usize>> {
    let wanted = if cfg!(windows) {
        fold(&wanted.replace('\\', "/"))
    } else {
        fold(wanted)
    };
    let stem_end = extension_at(path);
    file_phrases(path).find_map(|file| {
        let start = path.len() - file.text().len();
        let stem = fold(&path[start..stem_end]);
        if wanted == stem {
            return Some(start..stem_end);
        }
        let types_extension =
            wanted.starts_with(&stem) && fold(&path[start..]).starts_with(&wanted);
        types_extension.then_some(start..path.len())
    })
}

/// Each note that the whole of `text` names, by path.
fn named_notes(
    conn: &Connection,
    text: &TextMatch,
) -> Result<HashMap<String, NamedNote>, CommandError> {
    let named_by = |wanted: &str, path: &str, title: &str| {
        let part = named_part(path, wanted);
        let titled = fold(wanted) == fold(title);
        let rank = match &part {
            Some(part) if part.start == 0 => 0,
            _ if titled => 1,
            Some(_) => 2,
            None => return None,
        };
        Some((rank, part.filter(|_| !titled)))
    };
    let mut statement = conn.prepare("SELECT path, title FROM note")?;
    let notes = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<(String, String)>>>()?;
    Ok(notes
        .into_iter()
        .filter_map(|(path, title)| {
            let whole = named_by(&text.typed, &path, &title);
            let note = match whole {
                Some((rank, part)) => NamedNote {
                    part,
                    rank,
                    whole: true,
                },
                None => {
                    let (rank, part) = named_by(text.title.as_ref()?, &path, &title)?;
                    NamedNote {
                        part,
                        rank: rank + 3,
                        whole: false,
                    }
                }
            };
            Some((path, note))
        })
        .collect())
}

/// Every note that passes `filters` and `matches`, best first, before any limit.
fn rank_notes(
    conn: &Connection,
    filters: &NoteFilters,
    text: Option<&TextMatch>,
    matches: &[HashMap<String, Option<String>>],
    since: Option<i64>,
    newest_first: bool,
) -> Result<Vec<RankedNote>, CommandError> {
    let order = if newest_first {
        "note.updated_at DESC, note.path"
    } else {
        r#"named.value NULLS LAST,
         note.id IN (SELECT rowid FROM note_fts WHERE note_fts MATCH coalesce(:titled, '""')) DESC,
         note.pinned DESC, hit.relevance, note.updated_at DESC, note.path"#
    };
    // MATCH fails on NULL and on an empty expression, while an empty phrase
    // finds nothing.
    let sql = format!(
        r#"WITH hit AS MATERIALIZED (
           SELECT rowid AS id, bm25(note_fts) AS relevance
           FROM note_fts WHERE note_fts MATCH coalesce(:asked, '""')
         )
         SELECT note.id, note.path
         FROM note LEFT JOIN hit ON hit.id = note.id
         LEFT JOIN json_each(:named) AS named ON named.key = note.path
         WHERE (:folder IS NULL OR note.folder = :folder)
         AND (:pinned = 0 OR note.pinned = 1)
         AND (:tag IS NULL OR note.path IN (SELECT path FROM note_tag WHERE tag = :tag))
         AND (:since IS NULL OR note.updated_at >= :since)
         AND (:asked IS NULL OR hit.id IS NOT NULL OR named.value IS NOT NULL)
         AND (note.path IN (SELECT value FROM json_each(:whole)) OR note.id NOT IN (
           SELECT rowid FROM note_fts WHERE note_fts MATCH coalesce(:left_out, '""')
         ))
         ORDER BY {order}"#
    );
    let mut named = match text {
        Some(text) => named_notes(conn, text)?,
        None => HashMap::new(),
    };
    let ranks: HashMap<&String, u8> = named.iter().map(|(path, note)| (path, note.rank)).collect();
    let ranks = serde_json::json!(ranks).to_string();
    let whole: Vec<&String> = named
        .iter()
        .filter(|(_, note)| note.whole)
        .map(|(path, _)| path)
        .collect();
    let whole = serde_json::json!(whole).to_string();
    let asked = text.and_then(|text| text.asked.as_ref());
    let titled = asked.map(|asked| format!("{{title}} : ({asked})"));
    let left_out = text.and_then(|text| text.left_out.as_ref());
    let pinned_only = filters.pinned_only.unwrap_or(false);
    let mut params: Vec<(&str, &dyn ToSql)> = vec![
        (":asked", &asked),
        (":folder", &filters.folder),
        (":left_out", &left_out),
        (":named", &ranks),
        (":pinned", &pinned_only),
        (":since", &since),
        (":tag", &filters.tag),
        (":whole", &whole),
    ];
    if !newest_first {
        params.push((":titled", &titled));
    }
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(params.as_slice(), |row| {
        let path: String = row.get(1)?;
        Ok(RankedNote {
            id: row.get(0)?,
            named: named.remove(&path).and_then(|note| note.part),
            path,
        })
    })?;
    rows.filter(|row| match row {
        Ok(note) => matches.iter().all(|found| found.contains_key(&note.path)),
        Err(_) => true,
    })
    .collect::<rusqlite::Result<_>>()
    .map_err(CommandError::from)
}

fn read_notes(
    conn: &Connection,
    ranked: &[RankedNote],
    text: Option<&TextMatch>,
    matches: &[HashMap<String, Option<String>>],
    include_preview: bool,
) -> Result<Vec<NoteMeta>, CommandError> {
    let marks = text.and_then(|text| text.marks.as_ref());
    let mut metadata = conn.prepare(
        "SELECT created_at, folder, path, pinned, title, updated_at FROM note WHERE id = ?1",
    )?;
    let mut tags = conn.prepare("SELECT tag FROM note_tag WHERE path = ?1 ORDER BY rowid")?;
    let mut preview = conn.prepare("SELECT content FROM note_fts WHERE rowid = ?1")?;
    // The row shows about nine tokens on one line, and FTS5 centres the hit
    // in the window or starts it at a sentence, so 8 keeps the mark visible.
    let mut snippet = conn.prepare(
        "SELECT snippet(note_fts, 2, char(1), char(2), '...', 8),
                highlight(note_fts, 1, char(1), char(2)),
                highlight(note_fts, 4, char(1), char(2))
         FROM note_fts WHERE note_fts MATCH ?1 AND rowid = ?2",
    )?;
    let mut found_by_text =
        conn.prepare("SELECT 1 FROM note_fts WHERE note_fts MATCH ?1 AND rowid = ?2")?;
    let in_text = text
        .and_then(|text| text.asked.as_ref())
        .map(|asked| format!("{{title text}} : ({asked})"));
    ranked
        .iter()
        .map(|RankedNote { id, named, path }| {
            // A note named as a file can hold none of the words.
            let marked: Option<(Option<String>, String, String)> = match marks {
                Some(query) => snippet
                    .query_row((query, id), |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })
                    .optional()?,
                None => None,
            };
            let matched_path = match (text, named, &marked) {
                (Some(_), Some(part), _) => Some(format!(
                    "{}\u{1}{}\u{2}{}",
                    &path[..part.start],
                    &path[part.clone()],
                    &path[part.end..]
                )),
                (_, None, Some((_, _, name)))
                    if name.contains('\u{1}') && !found_by_text.exists((&in_text, id))? =>
                {
                    Some(format!("{name}{}", &path[extension_at(path)..]))
                }
                _ => None,
            };
            let (context, marked_title) = match marked {
                Some((context, title, _)) => (context, Some(title)),
                None => (
                    matches
                        .iter()
                        .find_map(|found| found.get(path).cloned().flatten()),
                    None,
                ),
            };
            let context = context.filter(|_| matched_path.is_none());
            let note_tags = tags
                .query_map([path], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            let context = if context.is_none() && matched_path.is_none() && include_preview {
                let body: String = preview.query_row([id], |row| row.get(0))?;
                crate::markdown::body_title(&body).and_then(|title| {
                    let remaining = body
                        .split_inclusive('\n')
                        .skip(title.line + 1)
                        .collect::<String>();
                    crate::markdown::body_title(&remaining)
                        .map(|line| line.text.chars().take(180).collect())
                })
            } else {
                context
            };
            metadata.query_row([id], |row| {
                Ok(NoteMeta {
                    created_at: row.get(0)?,
                    folder: row.get(1)?,
                    matched_path,
                    path: row.get(2)?,
                    pinned: row.get(3)?,
                    snippet: context,
                    tags: note_tags,
                    title: marked_title.map_or_else(|| row.get(4), Ok)?,
                    updated_at: row.get(5)?,
                })
            })
        })
        .collect::<rusqlite::Result<_>>()
        .map_err(CommandError::from)
}

fn select_notes(
    view: &ReadView,
    filters: &NoteFilters,
    matches: &[HashMap<String, Option<String>>],
) -> Result<Vec<NoteMeta>, CommandError> {
    let text = filters
        .query
        .as_deref()
        .and_then(|query| view.text_match(query));
    let mut ranked = rank_notes(&view.conn, filters, text.as_ref(), matches, None, false)?;
    if let Some(limit) = filters.limit {
        ranked.truncate(limit as usize);
    }
    let include_preview = filters.include_preview == Some(true);
    read_notes(&view.conn, &ranked, text.as_ref(), matches, include_preview)
}

/// The lines of the note at `id` that hold a word `marks` matches.
fn marked_lines(conn: &Connection, id: i64, marks: &str) -> Result<Vec<FoundLine>, CommandError> {
    let highlighted: Option<(String, String, usize)> = conn
        .query_row(
            "SELECT content, highlight(note_fts, 2, char(1), char(2)), lines_above_body
         FROM note_fts JOIN note ON note.id = note_fts.rowid
         WHERE note_fts MATCH ?1 AND note_fts.rowid = ?2",
            (marks, id),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    // A note named as a file can hold none of the words.
    let Some((content, text, above)) = highlighted else {
        return Ok(Vec::new());
    };
    let numbers = crate::markdown::search_text_lines(&content);
    // One pair of marks holds a whole phrase, which can run over several lines.
    let mut inside = false;
    Ok(text
        .split('\n')
        .zip(numbers)
        .filter_map(|(marked, number)| {
            let at = if inside {
                Some(0)
            } else {
                marked.find('\u{1}')
            };
            if let Some(last) = marked.rfind(['\u{1}', '\u{2}']) {
                inside = marked[last..].starts_with('\u{1}');
            }
            let at = at?;
            let shown = marked.replace(['\u{1}', '\u{2}'], "");
            if shown.trim().is_empty() {
                return None;
            }
            Some(FoundLine {
                line: number + above,
                text: crate::markdown::around(&shown, at).0.to_owned(),
            })
        })
        .collect())
}

fn links_holding<'a>(links: &'a [NoteLink], text: &str) -> impl Iterator<Item = &'a NoteLink> + 'a {
    let wanted = text.to_lowercase();
    links
        .iter()
        .filter(move |link| link.target.to_lowercase().contains(&wanted))
}

fn select_links(conn: &Connection, destinations: bool) -> Result<Vec<NoteLink>, CommandError> {
    let mut statement = conn.prepare(
        "SELECT at, context, kind, line, path, shown_at, target FROM note_link
         WHERE ?1 OR kind IN ('link', 'wikilink') ORDER BY path, line, shown_at, rowid",
    )?;
    let rows = statement.query_map([destinations], |row| {
        Ok(NoteLink {
            at: row.get(0)?,
            context: row.get(1)?,
            kind: row.get(2)?,
            line: row.get(3)?,
            path: row.get(4)?,
            shown_at: row.get(5)?,
            target: row.get(6)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Every place a note names another by its title, its filename or its path.
fn select_mentions<'a>(
    view: &ReadView,
    notes: &'a [NoteMeta],
) -> Result<Vec<index::Mention<'a>>, CommandError> {
    let mut seen = HashSet::new();
    let titles = notes
        .iter()
        .map(|note| note.title.as_str())
        // A title with no letter or digit has no word boundary to respect.
        .filter(|title| title.chars().any(char::is_alphanumeric))
        .map(Phrase::Title);
    let files = notes.iter().flat_map(|note| file_phrases(&note.path));
    let phrases: Vec<Phrase> = titles
        .chain(files)
        .filter(|phrase| seen.insert(*phrase))
        .collect();
    let search = PhraseSearch::new(&phrases, &view.roots);
    Ok(index::scan_mentions(&view.conn, &search, false)?)
}

/// The notes `phrase` is the title of, or the filename or path, in any case.
fn named_by<'a>(notes: &'a [NoteMeta], phrase: &str) -> Vec<&'a NoteMeta> {
    let wanted = fold(phrase);
    notes
        .iter()
        .filter(|note| {
            fold(&note.title) == wanted
                || file_phrases(&note.path).any(|file| fold(file.text()) == wanted)
        })
        .collect()
}

/// Every place a note names `phrase`, or names one of `named` as a file, itself
/// included. When `phrase` names a note, it does not count inside a longer
/// filename, as in the graph. Otherwise it is text to look for, and a filename
/// can hold it.
fn select_phrase<'a>(
    view: &ReadView,
    notes: &'a [NoteMeta],
    phrase: &'a str,
    named: &[&'a NoteMeta],
    include_naming_line: bool,
) -> Result<Vec<index::Mention<'a>>, CommandError> {
    let is_title = named.is_empty() || named.iter().any(|note| fold(&note.title) == fold(phrase));
    let title = is_title.then_some(Phrase::Title(phrase));
    let wanted: HashSet<Phrase> = named
        .iter()
        .flat_map(|note| file_phrases(&note.path))
        .chain(title)
        .collect();
    // Another note's longer filename can hold a wanted phrase, so it is looked
    // for too.
    let others = notes
        .iter()
        .filter(|_| !named.is_empty())
        .flat_map(|note| file_phrases(&note.path));
    let phrases: HashSet<Phrase> = wanted.iter().copied().chain(others).collect();
    let phrases: Vec<Phrase> = phrases.into_iter().collect();
    let search = PhraseSearch::new(&phrases, &view.roots);
    let mut mentions = index::scan_mentions(&view.conn, &search, include_naming_line)?;
    mentions.retain(|mention| wanted.contains(&mention.phrase));
    Ok(mentions)
}

/// Each path with the first context found for it.
fn first_contexts(
    found: impl IntoIterator<Item = (String, String)>,
) -> HashMap<String, Option<String>> {
    let mut contexts = HashMap::new();
    for (path, context) in found {
        contexts.entry(path).or_insert(Some(context));
    }
    contexts
}

fn filter_matches(
    core: &ReadView,
    filter: &SearchFilter,
    notes: &[NoteMeta],
    links: &[NoteLink],
) -> Result<HashMap<String, Option<String>>, CommandError> {
    match filter {
        SearchFilter::Folder(value) => Ok(notes
            .iter()
            .filter(|note| note.folder == *value || note.folder.starts_with(&format!("{value}/")))
            .map(|note| (note.path.clone(), None))
            .collect()),
        SearchFilter::Tag(value) => Ok(notes
            .iter()
            .filter(|note| note.tags.contains(value))
            .map(|note| (note.path.clone(), None))
            .collect()),
        SearchFilter::Mention(value) => Ok(first_contexts(
            select_phrase(core, notes, value, &named_by(notes, value), true)?
                .into_iter()
                .map(|mention| (mention.path, mention.context)),
        )),
        SearchFilter::Link(value) => Ok(first_contexts(
            links_holding(links, value).map(|link| (link.path.clone(), link.context.clone())),
        )),
        SearchFilter::To(value) => {
            let mentions = select_mentions(core, notes)?;
            let mut connections = relationships::graph(notes, links, &mentions).connections;
            connections.retain(|connection| connection.to == *value);
            connections
                .sort_by_key(|connection| (connection.lines[0].line, connection.lines[0].shown_at));
            Ok(first_contexts(connections.into_iter().map(|connection| {
                (connection.from, connection.lines[0].context.clone())
            })))
        }
        SearchFilter::From(value) => {
            let Some(source) = notes.iter().find(|note| note.path == *value) else {
                return Ok(HashMap::new());
            };
            let connections = relationships::graph(notes, links, &[]).connections;
            Ok(first_contexts(
                connections
                    .into_iter()
                    .filter(|connection| connection.from == *value)
                    .map(|connection| {
                        let context = &connection.lines[0].context;
                        let from = format!("{} ({}): {context}", source.title, source.path);
                        (connection.to, from)
                    }),
            ))
        }
    }
}

/// The notes each filter of a [`LibrarySearch`] keeps, and the lines that made
/// it keep them.
fn filter_lines(
    view: &ReadView,
    search: &LibrarySearch,
) -> Result<Vec<HashMap<String, Vec<FoundLine>>>, CommandError> {
    fn by_note(
        found: impl IntoIterator<Item = (String, usize, String)>,
    ) -> HashMap<String, Vec<FoundLine>> {
        let mut lines: HashMap<String, Vec<FoundLine>> = HashMap::new();
        for (path, line, text) in found {
            lines
                .entry(path)
                .or_default()
                .push(FoundLine { line, text });
        }
        lines
    }

    let notes = select_notes(view, &NoteFilters::default(), &[])?;
    let links = select_links(&view.conn, true)?;
    let mut kept = Vec::new();
    for filter in &search.filters {
        kept.push(match filter {
            SearchFilter::Link(value) => by_note(
                links_holding(&links, value)
                    .map(|link| (link.path.clone(), link.line, link.context.clone())),
            ),
            _ => filter_matches(view, filter, &notes, &links)?
                .into_keys()
                .map(|path| (path, Vec::new()))
                .collect(),
        });
    }
    if !search.linking_to.is_empty() {
        let connections = relationships::graph(&notes, &links, &[]).connections;
        for path in &search.linking_to {
            let to_note = connections.iter().filter(|link| link.to == *path);
            kept.push(by_note(to_note.flat_map(|link| {
                link.lines
                    .iter()
                    .map(|line| (link.from.clone(), line.line, line.context.clone()))
            })));
        }
    }
    for phrase in &search.mentioning {
        let named = named_by(&notes, phrase);
        kept.push(by_note(
            select_phrase(view, &notes, phrase, &named, false)?
                .into_iter()
                // A note does not mention itself, but it can mention another
                // note that shares its name.
                .filter(|mention| {
                    named.is_empty()
                        || named.iter().any(|note| {
                            note.path != mention.path
                                && match mention.phrase {
                                    Phrase::Title(title) => fold(&note.title) == fold(title),
                                    file => file_phrases(&note.path).any(|own| own == file),
                                }
                        })
                })
                .map(|mention| (mention.path, mention.line, mention.context)),
        ));
    }
    Ok(kept)
}

impl ReadView {
    /// Read search text, where a path that opens with the library folder is a
    /// path in the library. Windows copies a path in quotes, so one pair around
    /// it is left out.
    fn text_match(&self, text: &str) -> Option<TextMatch> {
        let unquoted = text.trim();
        let unquoted = unquoted
            .strip_prefix('"')
            .and_then(|opened| opened.strip_suffix('"'))
            .filter(|inner| !inner.contains('"'))
            .unwrap_or(unquoted);
        let Some(at) = PhraseSearch::new(&[], &self.roots).path_after_root(unquoted) else {
            return text_match(text);
        };
        let typed = unquoted[at..].to_owned();
        if typed.is_empty() {
            return None;
        }
        // With its separator, a path that opens with a dash leaves nothing out.
        Some(match text_match(&unquoted[at - 1..]) {
            Some(words) => TextMatch { typed, ..words },
            // A filename can be all symbols. The empty phrase matches no text,
            // so only a note with that name is found.
            None => TextMatch {
                asked: Some("\"\"".into()),
                left_out: None,
                marks: None,
                title: None,
                typed,
            },
        })
    }

    pub fn list_notes(&self, filters: &NoteFilters) -> Result<Vec<NoteMeta>, CommandError> {
        select_notes(self, filters, &[])
    }

    /// Every folder a note could be filed in, empty ones included, by path.
    pub fn list_folders(&self) -> Result<Vec<String>, CommandError> {
        let mut statement = self.conn.prepare("SELECT path FROM folder ORDER BY path")?;
        let rows = statement.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn list_tags(&self) -> Result<Vec<CountedTag>, CommandError> {
        let mut statement = self
            .conn
            .prepare("SELECT count(*), tag FROM note_tag GROUP BY tag ORDER BY tag")?;
        let rows = statement.query_map([], |row| {
            Ok(CountedTag {
                count: row.get(0)?,
                tag: row.get(1)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// How the whole library connects.
    pub fn graph(&self) -> Result<NoteGraph, CommandError> {
        let notes = select_notes(self, &NoteFilters::default(), &[])?;
        let links = select_links(&self.conn, false)?;
        let mentions = select_mentions(self, &notes)?;
        Ok(relationships::graph(&notes, &links, &mentions))
    }

    pub fn search_notes(&self, search: NoteSearch) -> Result<Vec<NoteMeta>, CommandError> {
        if search.incomplete {
            return Ok(Vec::new());
        }
        let filters = NoteFilters {
            query: Some(search.query),
            limit: Some(30),
            ..Default::default()
        };
        if search.filters.is_empty() {
            return select_notes(self, &filters, &[]);
        }
        let notes = select_notes(self, &NoteFilters::default(), &[])?;
        let links = if search.filters.iter().any(|filter| {
            matches!(
                filter,
                SearchFilter::Link(_) | SearchFilter::To(_) | SearchFilter::From(_)
            )
        }) {
            select_links(&self.conn, true)?
        } else {
            Vec::new()
        };
        let matches = search
            .filters
            .iter()
            .map(|filter| filter_matches(self, filter, &notes, &links))
            .collect::<Result<Vec<_>, _>>()?;
        select_notes(self, &filters, &matches)
    }

    /// When a day like `2026-12-28` starts where the reader is, in Unix
    /// milliseconds. `None` when it is not a day.
    pub fn day_start(&self, day: &str) -> Result<Option<i64>, CommandError> {
        // SQLite reads 02-31 as 03-03, so the day has to come back unchanged.
        Ok(self.conn.query_row(
            "SELECT CASE WHEN date(?1) = ?1 THEN unixepoch(?1, 'utc') * 1000 END",
            [day],
            |row| row.get(0),
        )?)
    }

    /// The day a time falls on where the reader is, as `2026-12-28`.
    pub fn local_date(&self, millis: i64) -> Result<String, CommandError> {
        Ok(self.conn.query_row(
            "SELECT date(?1 / 1000, 'unixepoch', 'localtime')",
            [millis],
            |row| row.get(0),
        )?)
    }

    /// A time as `2026-12-28T17:08:00Z`.
    pub fn utc_time(&self, millis: i64) -> Result<String, CommandError> {
        Ok(self.conn.query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', ?1 / 1000, 'unixepoch')",
            [millis],
            |row| row.get(0),
        )?)
    }

    /// Search with every matching line and the count before the limit. Titles
    /// and lines carry no marks.
    pub fn search(&self, search: &LibrarySearch) -> Result<Found, CommandError> {
        let text = self.text_match(&search.text);
        let kept = filter_lines(self, search)?;
        let matches: Vec<HashMap<String, Option<String>>> = kept
            .iter()
            .map(|notes| notes.keys().map(|path| (path.clone(), None)).collect())
            .collect();
        let mut ranked = rank_notes(
            &self.conn,
            &NoteFilters::default(),
            text.as_ref(),
            &matches,
            search.since,
            search.newest_first,
        )?;
        let total = ranked.len();
        if let Some(limit) = search.limit {
            ranked.truncate(limit as usize);
        }
        let marks = text.as_ref().and_then(|found| found.marks.as_deref());
        let notes = read_notes(&self.conn, &ranked, None, &[], false)?
            .into_iter()
            .zip(&ranked)
            .map(|(note, RankedNote { id, path, .. })| {
                let mut lines = match marks {
                    Some(marks) => marked_lines(&self.conn, *id, marks)?,
                    None => Vec::new(),
                };
                lines.extend(
                    kept.iter()
                        .filter_map(|found| found.get(path))
                        .flatten()
                        .cloned(),
                );
                // A stable sort, so a line the text matched is cut around that match.
                lines.sort_by_key(|line| line.line);
                lines.dedup_by_key(|line| line.line);
                Ok(FoundNote { lines, note })
            })
            .collect::<Result<_, CommandError>>()?;
        Ok(Found { notes, total })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;

    fn library() -> (tempfile::TempDir, Library) {
        let directory = tempfile::tempdir().unwrap();
        let core = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        (directory, core)
    }

    /// The connections `end` picks: the path it picks, how they connect, and
    /// each line's number, where it starts and its context.
    fn rows(
        graph: &NoteGraph,
        end: impl Fn(&relationships::Connection) -> Option<&String>,
    ) -> Value {
        let picked = graph.connections.iter().filter_map(|connection| {
            let lines: Vec<_> = connection
                .lines
                .iter()
                .map(|line| json!([line.line, line.at, line.context]))
                .collect();
            Some(json!([end(connection)?, connection.kind, lines]))
        });
        json!(picked.collect::<Vec<_>>())
    }

    fn incoming(view: &ReadView, path: &str) -> Value {
        rows(&view.graph().unwrap(), |connection| {
            (connection.to == path).then_some(&connection.from)
        })
    }

    fn outgoing(view: &ReadView, path: &str) -> Value {
        rows(&view.graph().unwrap(), |connection| {
            (connection.from == path).then_some(&connection.to)
        })
    }

    fn save(core: &Library, path: &str, content: &str, updated_at: i64) {
        let absolute = core.notes_dir.join(path);
        fs::create_dir_all(absolute.parent().unwrap()).unwrap();
        fs::write(absolute, content).unwrap();
        index::index_note(&core.conn, &core.root, path, false).unwrap();
        core.conn
            .execute(
                "UPDATE note SET created_at = 0, updated_at = ?1 WHERE path = ?2",
                (updated_at, path),
            )
            .unwrap();
    }

    #[test]
    fn should_opt_into_readable_indexed_previews_without_changing_search_hits() {
        let (directory, core) = library();
        save(
            &core,
            "preview.md",
            "---\ntags: [work]\n---\n# Title\n\n```rs\nhidden\n```\n\nA **readable** preview.",
            2,
        );
        save(&core, "empty.md", "# Title only", 1);
        let view = core.read_view().unwrap();
        assert!(view
            .list_notes(&NoteFilters::default())
            .unwrap()
            .iter()
            .all(|note| note.snippet.is_none()));
        fs::remove_file(directory.path().join("preview.md")).unwrap();
        let notes = view
            .list_notes(&NoteFilters {
                include_preview: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(notes[0].snippet.as_deref(), Some("A readable preview."));
        assert_eq!(notes[1].snippet, None);
        let matched = view
            .list_notes(&NoteFilters {
                include_preview: Some(true),
                query: Some("readable".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(matched.len(), 1);
        assert!(matched[0]
            .snippet
            .as_ref()
            .unwrap()
            .contains("\u{1}readable\u{2}"));
    }

    #[test]
    fn should_keep_metadata_links_and_prose_in_one_read_view() {
        let (_directory, core) = library();
        save(&core, "ada.md", "# Ada", 1);
        save(&core, "grace.md", "# Grace", 2);
        save(
            &core,
            "source.md",
            "---\ntags: [old]\n---\n# Source\n[[Ada]]\nAda wrote this.",
            3,
        );
        let view = core.read_view().unwrap();

        let expected = core.read_note("source.md".into()).unwrap().revision;
        core.save_note(
            "source.md",
            "# Changed\n[[Grace]]\nGrace wrote this.",
            None,
            &expected,
        )
        .unwrap();

        assert!(view.conn.execute("DELETE FROM note", []).is_err());
        let graph = view.graph().unwrap();
        let source = graph.notes.iter().find(|note| note.path == "source.md");
        assert_eq!(source.unwrap().title, "Source");
        assert_eq!(source.unwrap().tags, ["old"]);
        assert_eq!(
            incoming(&view, "ada.md"),
            json!([
                ["source.md", "link", [[5, 0, "Ada"]]],
                ["source.md", "mention", [[6, 0, "Ada wrote this."]]]
            ])
        );
        assert_eq!(view.list_tags().unwrap()[0].tag, "old");
        let changed = core.read_view().unwrap();
        assert_eq!(incoming(&changed, "ada.md"), json!([]));
        assert_eq!(
            incoming(&changed, "grace.md"),
            json!([
                ["source.md", "link", [[2, 0, "Grace"]]],
                ["source.md", "mention", [[3, 0, "Grace wrote this."]]]
            ])
        );
        assert!(core.read_view().unwrap().list_tags().unwrap().is_empty());
    }

    #[test]
    fn should_keep_saved_prose_until_external_changes_are_indexed() {
        let (directory, core) = library();
        save(&core, "ada.md", "# Ada", 1);
        save(&core, "source.md", "# Source\nAda wrote this.", 2);

        fs::write(
            directory.path().join("source.md"),
            "# Source\nSomething else.",
        )
        .unwrap();

        assert_eq!(
            incoming(&core.read_view().unwrap(), "ada.md"),
            json!([["source.md", "mention", [[2, 0, "Ada wrote this."]]]])
        );
        let mut scan = core.begin_scan(true);
        while !core.advance_scan(&mut scan).unwrap() {}
        core.finish_scan(scan).unwrap();
        assert_eq!(incoming(&core.read_view().unwrap(), "ada.md"), json!([]));
    }

    #[test]
    fn should_find_neighbors_among_unrelated_links() {
        let (_directory, core) = library();
        core.conn.execute_batch("BEGIN").unwrap();
        for i in 0..1000 {
            core.conn
                .execute(
                    "INSERT INTO note (path, title, folder, pinned, created_at, updated_at) VALUES (?1, ?2, '', 0, 0, ?3)",
                    (format!("note-{i}.md"), format!("Note {i}"), i),
                )
                .unwrap();
            for offset in 1..=5 {
                core.conn
                    .execute(
                        "INSERT INTO note_link VALUES (?1, ?2, 'wikilink', ?3, 'context', 0, 0)",
                        (
                            format!("note-{i}.md"),
                            offset,
                            format!("Note {}", (i + offset) % 1000),
                        ),
                    )
                    .unwrap();
            }
        }
        core.conn.execute_batch("COMMIT").unwrap();
        let view = core.read_view().unwrap();
        assert_eq!(incoming(&view, "note-0.md").as_array().unwrap().len(), 5);
        assert_eq!(outgoing(&view, "note-0.md").as_array().unwrap().len(), 5);
    }

    #[test]
    fn should_list_saved_metadata_with_exact_filters_and_pins_first() {
        let (_directory, core) = library();
        save(
            &core,
            "work/pinned.md",
            "---\npinned: true\ntags: [z, a]\n---\n# Pinned",
            1,
        );
        save(&core, "work/pin2.md", "---\npinned: true\n---\n# Pin", 2);
        save(&core, "work/new.md", "---\ntags: [a]\n---\n# New", 3);
        save(&core, "work/deep/other.md", "# Other", 4);
        let notes = core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                folder: Some("work".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            notes
                .iter()
                .map(|note| note.path.as_str())
                .collect::<Vec<_>>(),
            ["work/pin2.md", "work/pinned.md", "work/new.md"]
        );
        assert_eq!(notes[1].tags, ["z", "a"]);
        let tagged = core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                tag: Some("a".into()),
                pinned_only: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(tagged.len(), 1);
        assert_eq!(tagged[0].path, "work/pinned.md");
        assert_eq!(
            json!(core.read_view().unwrap().list_tags().unwrap()),
            json!([{"count":2,"tag":"a"},{"count":1,"tag":"z"}])
        );
        assert!(core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                limit: Some(0),
                ..Default::default()
            })
            .unwrap()
            .is_empty());
    }

    #[test]
    fn should_return_no_results_for_incomplete_search_without_reading_the_index() {
        let (_directory, core) = library();
        core.conn.execute_batch("DROP TABLE note").unwrap();
        let result = core
            .read_view()
            .unwrap()
            .search_notes(NoteSearch {
                query: "needle".into(),
                filters: vec![],
                incomplete: true,
            })
            .unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn should_normalize_fts_terms_as_unicode_letters_numbers_and_underscores() {
        for (query, expected) in [
            ("  budget! q3? ", Some("\"budget\"* AND \"q3\"*")),
            (
                "é 中 Ⅳ ١ x_y",
                Some("\"é\"* AND \"中\"* AND \"Ⅳ\"* AND \"١\"* AND \"x_y\"*"),
            ),
            ("a\u{85}b\u{feff}c", Some("\"a\"* AND \"b c\"*")),
            ("budget-q3 plan", Some("\"budget q3\"* AND \"plan\"*")),
            ("a\u{301} \u{345}", Some("\"a\u{301}\"*")),
            ("nai\u{308}ve", Some("\"nai\u{308}ve\"*")),
            ("-- ! :", None),
        ] {
            let asked = text_match(query).and_then(|text| text.asked);
            assert_eq!(asked.as_deref(), expected);
        }
    }

    #[test]
    fn should_read_or_quotes_and_left_out_words() {
        let (_directory, core) = library();
        save(&core, "coffee.md", "# Coffee\nbeans for the morning", 6);
        save(&core, "tea.md", "# Tea\nleaves for the morning", 5);
        save(&core, "both.md", "# Drinks\ncoffee and tea", 4);
        save(&core, "team.md", "# Team\nthe line of command", 3);
        save(&core, "cli.md", "# Tool\na command line, or two", 2);
        let view = core.read_view().unwrap();
        let found = |query: &str| {
            let mut paths: Vec<_> = view
                .search_notes(NoteSearch {
                    filters: vec![],
                    incomplete: false,
                    query: query.into(),
                })
                .unwrap()
                .into_iter()
                .map(|note| note.path.trim_end_matches(".md").to_owned())
                .collect();
            paths.sort();
            paths.join(" ")
        };

        for (query, expected) in [
            ("beans OR leaves", "coffee tea"),
            ("coffee tea OR command two", "both cli"),
            ("coffee or", ""),
            ("two or", "cli"),
            ("coffee OR", "both coffee"),
            ("OR coffee", "both coffee"),
            ("coffee OR ??", "both coffee"),
            ("OR", "cli"),
            ("\"OR\"", "cli"),
            ("\"command line\"", "cli"),
            ("\"line command\"", ""),
            ("tea", "both tea team"),
            ("\"tea\"", "both tea"),
            ("\"command li", "cli"),
            ("\"command", "cli team"),
            ("morning -beans", "tea"),
            ("command -\"command line\"", "team"),
            ("command -\"command li", "team"),
            ("-morning", "both cli team"),
            ("-morning -coffee", "cli team"),
            ("beans OR leaves -coffee", "tea"),
            ("-coffee beans OR leaves", "tea"),
            ("beans OR -coffee", ""),
            ("OR -morning", "both cli team"),
            ("--beans", "coffee"),
            ("- beans", "coffee"),
        ] {
            assert_eq!(found(query), expected, "{query}");
        }
    }

    #[test]
    fn should_search_only_text_without_syntax_as_its_bare_words() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../fixtures/search-syntax.json")).unwrap();
        let read = |text: &str| {
            text_match(text)
                .map(|read| (read.asked.map(|asked| asked.to_lowercase()), read.left_out))
        };
        for case in cases {
            let text = case["text"].as_str().unwrap();
            // Lowercase, so an `OR` among the bare words is a word.
            let bare = text
                .split_whitespace()
                .map(|part| words(part).join("-"))
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            assert_eq!(
                read(text) != read(&bare),
                case["syntax"].as_bool().unwrap(),
                "{text}"
            );
        }
    }

    #[test]
    fn should_leave_out_a_hyphenated_word_only_where_its_parts_meet() {
        let (_directory, core) = library();
        save(&core, "a.md", "# A\nsend an e-mail", 2);
        save(&core, "b.md", "# B\nthe mail for e", 1);

        let found = core.read_view().unwrap().search(&LibrarySearch {
            text: "-e-mail".into(),
            ..Default::default()
        });

        let notes = found.unwrap().notes;
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note.path, "b.md");
    }

    #[test]
    fn should_put_a_quoted_exact_title_first() {
        let (_directory, core) = library();
        save(&core, "exact.md", "# Pour over", 1);
        save(
            &core,
            "longer.md",
            "# Pour over tips\npour over, pour over",
            9,
        );
        save(&core, "other.md", "---\npinned: true\n---\n# Kettle", 5);
        let paths = |query: &str| {
            let notes = core
                .read_view()
                .unwrap()
                .search_notes(NoteSearch {
                    filters: vec![],
                    incomplete: false,
                    query: query.into(),
                })
                .unwrap();
            notes.into_iter().map(|note| note.path).collect::<Vec<_>>()
        };

        assert_eq!(paths("\"pour over\""), ["exact.md", "longer.md"]);
    }

    #[test]
    fn should_put_an_exact_title_first_whatever_symbols_it_holds() {
        for (title, longer) in [
            ("Design - build", "Design build notes"),
            ("Q & A", "Q A session"),
            ("The \"big\" plan", "The big plan notes"),
        ] {
            let (_directory, core) = library();
            save(&core, "exact.md", &format!("# {title}"), 1);
            save(
                &core,
                "pinned.md",
                &format!("---\npinned: true\n---\n# {longer}"),
                9,
            );
            let notes = core
                .read_view()
                .unwrap()
                .search_notes(NoteSearch {
                    filters: vec![],
                    incomplete: false,
                    query: title.into(),
                })
                .unwrap();
            let paths: Vec<_> = notes.iter().map(|note| note.path.as_str()).collect();
            assert_eq!(paths, ["exact.md", "pinned.md"], "{title}");
        }
    }

    #[test]
    fn should_number_a_match_in_a_wrapped_code_span_by_its_own_line() {
        for (body, line) in [
            ("some `foo\nkettle` after", 1),
            ("some `foo\r\nkettle` after", 1),
            ("some `\nfoo kettle\n` after", 1),
            ("> some `a b\n> c\n> kettle on` after", 2),
            ("- some `foo  \n  kettle`", 1),
            ("some `foo kettle\nbar` after", 0),
        ] {
            let (_directory, core) = library();
            save(&core, "note.md", &format!("# Span\n\n{body}"), 1);
            let found = core
                .read_view()
                .unwrap()
                .search(&LibrarySearch {
                    text: "kettle".into(),
                    ..Default::default()
                })
                .unwrap();
            let lines: Vec<_> = found.notes[0]
                .lines
                .iter()
                .map(|found| found.line)
                .collect();
            assert_eq!(lines, [3 + line], "{body}");
        }
    }

    #[test]
    fn should_number_matching_lines_as_the_file_does() {
        let (_directory, core) = library();
        save(
            &core,
            "note.md",
            "---\ntags: [x]\n---\n\n# Kettle\n\nA **kettle**\nand a kettle.\n\n![kettle](kettle.png)\n\n```sh\nboil\nkettle --on\n```\n\n- one\n  - kettle two\n\n| a | b |\n| - | - |\n| c | kettle |\n\n<div>\nkettle\n</div>\n\n> [!NOTE]\n> kettle\n\n[kettle]: https://kettle.test\n",
            1,
        );

        let found = core
            .read_view()
            .unwrap()
            .search(&LibrarySearch {
                text: "kettle".into(),
                ..Default::default()
            })
            .unwrap();

        let lines: Vec<_> = found.notes[0]
            .lines
            .iter()
            .map(|line| (line.line, line.text.as_str()))
            .collect();
        assert_eq!(found.notes[0].note.title, "Kettle");
        assert_eq!(
            lines,
            [
                (7, "A kettle"),
                (8, "and a kettle."),
                (14, "kettle --on"),
                (18, "kettle two"),
                (22, "kettle"),
                (25, "kettle"),
                (29, "kettle")
            ]
        );
    }

    #[test]
    fn should_list_every_line_a_matched_phrase_runs_over() {
        for (body, expected) in [
            (
                "a command\nline here",
                &[(3, "a command"), (4, "line here")][..],
            ),
            ("command\n\nline", &[(3, "command"), (5, "line")]),
            (
                "command\nline, then command line\nafter",
                &[(3, "command"), (4, "line, then command line")],
            ),
        ] {
            let (_directory, core) = library();
            save(&core, "note.md", &format!("# Phrase\n\n{body}\n"), 1);
            let found = core
                .read_view()
                .unwrap()
                .search(&LibrarySearch {
                    text: "\"command line\"".into(),
                    ..Default::default()
                })
                .unwrap();
            let lines: Vec<_> = found.notes[0]
                .lines
                .iter()
                .map(|line| (line.line, line.text.as_str()))
                .collect();
            assert_eq!(lines, expected, "{body}");
        }
    }

    #[test]
    fn should_cut_a_long_matching_line_around_the_match() {
        let (_directory, core) = library();
        let gap = "é ".repeat(400);
        save(&core, "note.md", &format!("# Note\n{gap}kettle {gap}"), 1);

        let found = core.read_view().unwrap().search(&LibrarySearch {
            text: "kettle".into(),
            ..Default::default()
        });

        let line = &found.unwrap().notes[0].lines[0];
        assert!(line.text.contains("kettle"));
        assert!(line.text.len() < 600, "{}", line.text.len());
    }

    #[test]
    fn should_count_every_match_and_order_by_last_change_on_request() {
        let (_directory, core) = library();
        save(&core, "old.md", "---\npinned: true\n---\n# Old", 10);
        save(&core, "mid.md", "# Mid", 20);
        save(&core, "new.md", "# New", 30);
        let search = |search: LibrarySearch| {
            let found = core.read_view().unwrap().search(&search).unwrap();
            let paths: Vec<_> = found
                .notes
                .into_iter()
                .map(|found| found.note.path)
                .collect();
            (paths.join(" "), found.total)
        };

        assert_eq!(
            search(LibrarySearch::default()),
            ("old.md new.md mid.md".into(), 3)
        );
        assert_eq!(
            search(LibrarySearch {
                limit: Some(2),
                newest_first: true,
                ..Default::default()
            }),
            ("new.md mid.md".into(), 3)
        );
        assert_eq!(
            search(LibrarySearch {
                since: Some(20),
                ..Default::default()
            }),
            ("new.md mid.md".into(), 2)
        );
    }

    #[test]
    fn should_read_a_day_and_refuse_one_no_calendar_has() {
        let (_directory, core) = library();
        let view = core.read_view().unwrap();

        let start = view.day_start("2026-12-28").unwrap().unwrap();
        assert_eq!(view.local_date(start).unwrap(), "2026-12-28");
        assert_eq!(view.local_date(start - 1).unwrap(), "2026-12-27");
        assert_eq!(
            view.utc_time(1_798_477_680_000).unwrap(),
            "2026-12-28T17:08:00Z"
        );
        for wrong in ["2026-02-31", "yesterday", "now", "12:00", "", "2026-1-2"] {
            assert_eq!(view.day_start(wrong).unwrap(), None, "{wrong}");
        }
    }

    #[test]
    fn should_split_written_links_to_a_note_from_mentions_of_it() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas\nAtlas is big", 9);
        save(
            &core,
            "linked.md",
            "# Linked\n\n[[Atlas]] once\n[again](atlas.md)",
            8,
        );
        save(&core, "named.md", "# Named\nthe atlas", 7);
        save(&core, "titled.md", "# Atlas of maps\n`Atlas`", 6);
        let search = |search: LibrarySearch| {
            let found = core.read_view().unwrap().search(&search).unwrap();
            found
                .notes
                .into_iter()
                .map(|found| {
                    let lines = found.lines.iter().map(|line| line.line).collect::<Vec<_>>();
                    (found.note.path, lines)
                })
                .collect::<Vec<_>>()
        };

        assert_eq!(
            search(LibrarySearch {
                linking_to: vec!["atlas.md".into()],
                ..Default::default()
            }),
            [("linked.md".into(), vec![3, 4])]
        );
        assert_eq!(
            search(LibrarySearch {
                mentioning: vec!["ATLAS".into()],
                ..Default::default()
            }),
            [("named.md".into(), vec![2])]
        );
        assert_eq!(
            search(LibrarySearch {
                linking_to: vec!["atlas.md".into()],
                mentioning: vec!["again".into()],
                ..Default::default()
            }),
            []
        );
    }

    #[test]
    fn should_let_notes_that_share_a_title_mention_each_other() {
        let (_directory, core) = library();
        save(&core, "home/map.md", "# Map", 2);
        save(&core, "work/map.md", "# Map\nthis map", 1);

        let found = core.read_view().unwrap().search(&LibrarySearch {
            mentioning: vec!["map".into()],
            ..Default::default()
        });

        let notes = found.unwrap().notes;
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note.path, "work/map.md");
    }

    #[test]
    fn should_read_a_folder_without_saving_an_index() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("work")).unwrap();
        fs::write(directory.path().join("work/plan.md"), "# Plan\nship it").unwrap();

        let view =
            ReadView::of_folder(Utf8Path::from_path(directory.path()).unwrap(), None).unwrap();

        let notes = view.list_notes(&NoteFilters::default()).unwrap();
        assert_eq!(notes[0].path, "work/plan.md");
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn should_refuse_a_folder_that_is_missing_or_holds_an_unreadable_note() {
        let directory = tempfile::tempdir().unwrap();
        let absent = directory.path().join("absent");
        assert!(ReadView::of_folder(Utf8Path::from_path(&absent).unwrap(), None).is_err());
        assert!(!absent.exists());

        let broken = directory.path().join("broken.md");
        fs::write(&broken, [0xff]).unwrap();
        let failure = ReadView::of_folder(Utf8Path::from_path(directory.path()).unwrap(), None)
            .err()
            .unwrap();
        assert_eq!(
            failure.message,
            format!("This file is not UTF-8 text: {}", broken.display())
        );
    }

    #[test]
    fn should_find_notes_by_folder_and_filename_words() {
        let (_directory, core) = library();
        save(&core, "work/budget-q3.MD", "# Spending\nnumbers", 1);
        save(&core, "other.markdown", "# Other\nunrelated", 2);
        let view = core.read_view().unwrap();
        let palette = |query: &str| {
            view.search_notes(NoteSearch {
                filters: vec![],
                incomplete: false,
                query: query.into(),
            })
            .unwrap()
        };
        let browser = |query: &str| {
            view.list_notes(&NoteFilters {
                query: Some(query.into()),
                ..Default::default()
            })
            .unwrap()
        };

        for query in ["budget", "q3", "work budget", "budget-q3", "work/budget"] {
            for found in [palette(query), browser(query)] {
                let paths: Vec<_> = found.iter().map(|note| note.path.as_str()).collect();
                assert_eq!(paths, ["work/budget-q3.MD"], "{query}");
            }
        }
        for query in ["md", "markdown"] {
            assert!(palette(query).is_empty(), "{query}");
            assert!(browser(query).is_empty(), "{query}");
        }
    }

    fn found(core: &Library, query: &str) -> Vec<NoteMeta> {
        core.read_view()
            .unwrap()
            .search_notes(NoteSearch {
                filters: vec![],
                incomplete: false,
                query: query.into(),
            })
            .unwrap()
    }

    fn found_paths(core: &Library, query: &str) -> Vec<String> {
        found(core, query)
            .into_iter()
            .map(|note| note.path)
            .collect()
    }

    #[test]
    fn should_rank_a_title_with_every_word_above_a_title_with_some() {
        let (_directory, core) = library();
        save(
            &core,
            "some.md",
            "---\npinned: true\n---\n# Window the note browser\na test to end all",
            9,
        );
        save(
            &core,
            "every.md",
            &format!(
                "# The test note to end all notes\n{}",
                "filler ".repeat(500)
            ),
            1,
        );

        assert_eq!(
            found_paths(&core, "test note to end all"),
            ["every.md", "some.md"]
        );
    }

    #[test]
    fn should_match_words_joined_by_punctuation_only_side_by_side() {
        let (_directory, core) = library();
        save(&core, "joined.md", "# A\nthe settings window opens", 2);
        save(&core, "apart.md", "# B\na window for settings", 1);

        assert_eq!(found_paths(&core, "settings-window"), ["joined.md"]);
        assert_eq!(found_paths(&core, "settings-win"), ["joined.md"]);
        assert_eq!(
            found_paths(&core, "settings window"),
            ["joined.md", "apart.md"]
        );
    }

    #[test]
    fn should_put_the_note_a_filename_or_path_names_first() {
        let (_directory, core) = library();
        save(&core, "work/Budget Q3.md", "# Spending\nnumbers", 1);
        save(
            &core,
            "log.md",
            "---\npinned: true\n---\n# Budget Q3.md and work/budget q3.md\nread it",
            9,
        );
        save(&core, "apart.md", "# Q3\nbudget for md work", 9);
        let full = core.notes_dir.join("work/Budget Q3.md").to_string();

        for query in [
            "budget q3",
            "Budget Q3.",
            "Budget Q3.m",
            "Budget Q3.md",
            "work/budget q3",
            "work/Budget Q3.md",
            full.trim_end_matches(".md"),
            &full,
            &format!("\"{full}\""),
        ] {
            assert_eq!(found_paths(&core, query)[0], "work/Budget Q3.md", "{query}");
        }
    }

    #[test]
    fn should_order_notes_the_text_names_by_path_then_title_then_filename() {
        let (_directory, core) = library();
        save(&core, "plan.md", "# Plan\nbody", 1);
        save(&core, "other.md", "# Plan\nbody", 2);
        save(
            &core,
            "work/plan.md",
            "---\npinned: true\n---\n# Plan for work\nbody",
            9,
        );
        let full = core.notes_dir.join("plan.md").to_string();

        assert_eq!(
            found_paths(&core, "plan"),
            ["plan.md", "other.md", "work/plan.md"]
        );
        for query in ["plan.md", full.trim_end_matches(".md"), &full] {
            assert_eq!(found_paths(&core, query)[0], "plan.md", "{query}");
        }
    }

    #[test]
    fn should_put_a_named_note_first_whatever_the_case_of_its_letters() {
        let (_directory, core) = library();
        save(&core, "über.md", "# Über\nbody", 1);
        save(&core, "émile.md", "# Someone\nbody", 1);
        save(&core, "title.md", "# Öl\nbody", 1);
        save(
            &core,
            "log.md",
            "---\npinned: true\n---\n# Über rides, Émile and Öl\nbody",
            9,
        );

        for (query, expected) in [
            ("über", "über.md"),
            ("Über", "über.md"),
            ("Émile", "émile.md"),
            ("öl", "title.md"),
        ] {
            assert_eq!(found_paths(&core, query)[0], expected, "{query}");
        }
    }

    #[test]
    fn should_put_a_note_first_when_its_path_holds_quotes_or_symbols() {
        let (_directory, core) = library();
        save(&core, "work/it's [a] 100% plan.md", "# Atlas\nbody", 1);
        save(
            &core,
            "log.md",
            "---\npinned: true\n---\n# work/it's [a] 100% plan.md\nbody",
            9,
        );

        assert_eq!(
            found_paths(&core, "work/it's [a] 100% plan.md")[0],
            "work/it's [a] 100% plan.md"
        );
    }

    #[test]
    fn should_put_a_title_that_opens_with_a_slash_ahead_of_a_filename_without_it() {
        let (_directory, core) = library();
        save(&core, "work/commands.md", "# /loop\nbody", 1);
        save(&core, "loop.md", "# Repeat\nbody", 9);

        assert_eq!(found_paths(&core, "/loop")[0], "work/commands.md");
    }

    #[test]
    fn should_find_a_note_by_its_full_path_when_its_filename_starts_with_a_dash() {
        let (_directory, core) = library();
        save(&core, "-draft.md", "# Atlas\nbody", 1);
        save(&core, "log.md", "# Log\nbody", 9);
        let full = core.notes_dir.join("-draft.md").to_string();

        for query in [full.trim_end_matches(".md"), &full, &format!("\"{full}\"")] {
            assert_eq!(found_paths(&core, query), ["-draft.md"], "{query}");
        }
    }

    #[test]
    fn should_read_a_quoted_path_beside_another_phrase_as_two_phrases() {
        let (_directory, core) = library();
        save(&core, "work/a.md", "# A\nbody", 1);
        save(&core, "b.md", "# B plan\nbody", 1);
        let query = format!("\"{}\" OR \"plan\"", core.notes_dir.join("work"));

        assert_eq!(found_paths(&core, &query), ["b.md"]);
    }

    #[cfg(windows)]
    #[test]
    fn should_find_a_note_by_its_path_in_the_library_written_with_backslashes() {
        let (_directory, core) = library();
        save(&core, "work/plan.md", "# Atlas\nbody", 1);

        assert_eq!(found_paths(&core, r"work\plan.md"), ["work/plan.md"]);
    }

    #[test]
    fn should_find_only_the_note_at_a_path_no_other_note_writes() {
        let (_directory, core) = library();
        save(&core, "tests/the-note.md", "# Something else\nbody", 1);
        save(&core, "other.md", "# The tests\nthis note is not md", 9);
        let folder = core.notes_dir.to_string();

        for query in [
            "the-note.md".to_owned(),
            "the-note".to_owned(),
            "tests/the-note.md".to_owned(),
            format!("{folder}/tests/the-note.md"),
            format!("{folder}/tests/the-no"),
        ] {
            assert_eq!(found_paths(&core, &query), ["tests/the-note.md"], "{query}");
        }
    }

    #[test]
    fn should_keep_a_note_whose_whole_name_is_typed_whatever_dashes_it_holds() {
        let (_directory, core) = library();
        save(&core, "work/plan -later.md", "# Atlas\nbody", 1);
        save(&core, "draft.md", "# Pour over -Édité\nbody", 1);
        save(&core, "audit.md", "# -changes family audit\nbody", 1);
        save(&core, "-solo.md", "# Alone\nbody", 1);
        let full = core.notes_dir.join("work/plan -later").to_string();

        for (query, expected) in [
            ("plan -later", "work/plan -later.md"),
            ("plan -later.md", "work/plan -later.md"),
            ("work/plan -later", "work/plan -later.md"),
            (&full, "work/plan -later.md"),
            ("pour over -édité", "draft.md"),
            ("-changes family audit", "audit.md"),
        ] {
            assert_eq!(found_paths(&core, query), [expected], "{query}");
        }
        let solo = found(&core, "-solo");
        assert_eq!(solo[0].path, "-solo.md");
        assert_eq!(solo[0].matched_path.as_deref(), Some("\u{1}-solo\u{2}.md"));
    }

    #[test]
    fn should_put_a_note_the_whole_text_names_ahead_of_one_part_of_it_names() {
        let (_directory, core) = library();
        save(&core, "work/plan -later.md", "# Atlas\nbody", 1);
        save(&core, "plan.md", "# Roadmap\nbody", 9);
        save(&core, "work/titled.md", "# Draft -old\nbody", 1);
        save(&core, "draft.md", "# Other\nbody", 9);

        assert_eq!(
            found_paths(&core, "plan -later"),
            ["work/plan -later.md", "plan.md"]
        );
        assert_eq!(
            found_paths(&core, "draft -old"),
            ["work/titled.md", "draft.md"]
        );
    }

    #[test]
    fn should_order_notes_by_what_the_whole_text_names_before_its_bare_words() {
        let (_directory, core) = library();
        save(&core, "plan.md", "# Plan -later\nbody", 9);
        save(&core, "plan -later.md", "# Roadmap\nbody", 1);

        assert_eq!(
            found_paths(&core, "plan -later"),
            ["plan -later.md", "plan.md"]
        );
    }

    #[test]
    fn should_show_the_path_that_keeps_a_note_titled_by_the_bare_words_alone() {
        let (_directory, core) = library();
        save(&core, "plan -later.md", "# Plan\nbody", 1);
        let notes = found(&core, "plan -later");

        assert_eq!(notes.len(), 1);
        assert_eq!(
            notes[0].matched_path.as_deref(),
            Some("\u{1}plan -later\u{2}.md")
        );
        assert_eq!(notes[0].snippet, None);
    }

    #[test]
    fn should_find_only_the_note_at_a_full_path_whose_filename_is_all_symbols() {
        let (_directory, core) = library();
        save(&core, "+.md", "# Plus\nbody", 1);
        save(&core, "other.md", "# Other\nbody", 9);
        let folder = core.notes_dir.to_string();

        for query in [format!("{folder}/+"), format!("{folder}/+.md")] {
            assert_eq!(found_paths(&core, &query), ["+.md"], "{query}");
        }
        assert!(found_paths(&core, &format!("{folder}/?")).is_empty());
        assert_eq!(
            found_paths(&core, &format!("{folder}/")),
            ["other.md", "+.md"]
        );
    }

    #[test]
    fn should_leave_out_a_note_named_only_by_the_words_before_a_left_out_one() {
        let (_directory, core) = library();
        save(&core, "plan.md", "# Atlas\nnot later", 1);
        save(&core, "titled.md", "# Plan\nnot later", 1);
        save(&core, "kept.md", "# The plan\nnow", 1);

        assert_eq!(found_paths(&core, "plan -later"), ["kept.md"]);
    }

    #[test]
    fn should_leave_a_note_named_as_a_file_out_of_what_another_filter_drops() {
        let (_directory, core) = library();
        save(&core, "work/plan.md", "# Atlas\nbody", 1);
        let notes = core.read_view().unwrap().search_notes(NoteSearch {
            filters: vec![SearchFilter::Folder("home".into())],
            incomplete: false,
            query: "plan.md".into(),
        });

        assert!(notes.unwrap().is_empty());
    }

    #[test]
    fn should_show_the_marked_path_in_place_of_the_snippet_where_the_path_matched() {
        let (_directory, core) = library();
        save(&core, "work/budget-q3.md", "# Spending\nnumbers", 1);
        save(&core, "tea.md", "# Tea\nleaves", 1);

        for (query, expected) in [
            ("budget-q3.md", "work/\u{1}budget-q3.md\u{2}"),
            ("budget-q3", "work/\u{1}budget-q3\u{2}.md"),
            ("work/budget-q3.md", "\u{1}work/budget-q3.md\u{2}"),
            ("budget", "work/\u{1}budget\u{2}-q3.md"),
            ("work numbers", "\u{1}work\u{2}/budget-q3.md"),
            ("tea.md", "\u{1}tea.md\u{2}"),
        ] {
            let notes = found(&core, query);
            assert_eq!(notes[0].matched_path.as_deref(), Some(expected), "{query}");
            assert_eq!(notes[0].snippet, None, "{query}");
        }
        for (query, snippet) in [
            ("numbers", "\u{1}numbers\u{2}"),
            ("spending", "numbers"),
            ("tea", "leaves"),
        ] {
            let notes = found(&core, query);
            assert_eq!(notes[0].matched_path, None, "{query}");
            assert_eq!(notes[0].snippet.as_deref(), Some(snippet), "{query}");
        }
    }

    #[test]
    fn should_match_hyphenated_and_apostrophe_words_in_the_body() {
        let (_directory, core) = library();
        save(&core, "note.md", "# Note\nSend an e-mail, don't call.", 1);
        let view = core.read_view().unwrap();

        for query in ["e-mail", "don't"] {
            let found = view
                .list_notes(&NoteFilters {
                    query: Some(query.into()),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(found.len(), 1, "{query}");
        }
    }

    #[test]
    fn should_match_combining_marks_and_operator_words_as_the_note_spells_them() {
        let (_directory, core) = library();
        save(
            &core,
            "note.md",
            "# Note\nAn école, not a naïve हिंदी plan.",
            1,
        );
        let view = core.read_view().unwrap();

        for (query, expected) in [
            ("e\u{301}cole", 1),
            ("nai\u{308}ve", 1),
            ("हिंदी", 1),
            ("NOT", 1),
            ("plan-OR", 0),
        ] {
            let found = view
                .list_notes(&NoteFilters {
                    query: Some(query.into()),
                    ..Default::default()
                })
                .unwrap_or_else(|error| panic!("{query}: {error:?}"));
            assert_eq!(found.len(), expected, "{query}");
        }
    }

    #[test]
    fn should_search_what_a_reader_sees_and_leave_destinations_to_link_filters() {
        let (_directory, core) = library();
        save(
            &core,
            "linked.md",
            "# Linked\nSee the [roadmap](https://hidden.example/plan).",
            1,
        );
        let view = core.read_view().unwrap();
        let search = |query: &str, filters: Vec<SearchFilter>| {
            view.search_notes(NoteSearch {
                filters,
                incomplete: false,
                query: query.into(),
            })
            .unwrap()
        };

        assert!(search("hidden", vec![]).is_empty());
        assert_eq!(
            search("", vec![SearchFilter::Link("hidden.example".into())]).len(),
            1
        );
        let labelled = search("roadmap", vec![]);
        let snippet = labelled[0].snippet.as_deref().unwrap();
        assert!(snippet.contains("\u{1}roadmap\u{2}"), "{snippet}");
        assert!(!snippet.contains("hidden"), "{snippet}");
    }

    #[test]
    fn should_intersect_filters_before_the_cap_and_keep_fts_context() {
        let (_directory, core) = library();
        for i in 0..80 {
            let folder = if i < 40 { "other" } else { "work/2026" };
            save(&core, &format!("{folder}/{i}.md"), "---\ntags: [work, review]\n---\n# Budget\nneedle [code](https://GitHub.com/notras)", i);
        }
        let result = core
            .read_view()
            .unwrap()
            .search_notes(NoteSearch {
                query: "needle".into(),
                incomplete: false,
                filters: vec![
                    SearchFilter::Link("github.com".into()),
                    SearchFilter::Folder("work".into()),
                    SearchFilter::Tag("review".into()),
                    SearchFilter::Tag("work".into()),
                ],
            })
            .unwrap();
        assert_eq!(result.len(), 30);
        assert_eq!(result[0].path, "work/2026/79.md");
        assert_eq!(result[29].path, "work/2026/50.md");
        assert!(result.iter().all(|note| note
            .snippet
            .as_ref()
            .unwrap()
            .contains("\u{1}needle\u{2}")));
        assert!(core
            .read_view()
            .unwrap()
            .search_notes(NoteSearch {
                query: "needle".into(),
                filters: vec![],
                incomplete: true
            })
            .unwrap()
            .is_empty());
    }

    #[test]
    fn should_fill_the_cap_when_higher_ranked_notes_fail_each_filter() {
        let (_directory, core) = library();
        let destinations = (0..40)
            .map(|i| format!("[note](work/{i}.md)"))
            .collect::<Vec<_>>()
            .join("\n");
        save(&core, "source.md", &format!("# Source\n{destinations}"), 0);
        save(&core, "target.md", "# Atlas", 0);
        for i in 0..80 {
            if i < 40 {
                save(&core, &format!("work/{i}.md"), "---\ntags: [z, review]\n---\n# Note\nneedle Atlas [site](https://example.test)", i);
            } else {
                save(&core, &format!("other/{i}.md"), "# Note\nneedle", i);
            }
        }
        for filter in [
            SearchFilter::Folder("work".into()),
            SearchFilter::Tag("review".into()),
            SearchFilter::Mention("Atlas".into()),
            SearchFilter::Link("example.test".into()),
            SearchFilter::From("source.md".into()),
            SearchFilter::To("target.md".into()),
        ] {
            let notes = core
                .read_view()
                .unwrap()
                .search_notes(NoteSearch {
                    query: "needle".into(),
                    filters: vec![filter],
                    incomplete: false,
                })
                .unwrap();
            assert_eq!(
                notes
                    .iter()
                    .map(|note| note.path.clone())
                    .collect::<Vec<_>>(),
                (10..40)
                    .rev()
                    .map(|i| format!("work/{i}.md"))
                    .collect::<Vec<_>>()
            );
            assert!(notes.iter().all(|note| note.tags == ["z", "review"]
                && note.snippet.as_deref() == Some("\u{1}needle\u{2} Atlas site")));
        }
    }

    #[test]
    fn should_mark_a_title_only_hit_in_the_title_and_not_the_snippet() {
        let (_directory, core) = library();
        save(&core, "roadmap.md", "# Roadmap\nthe planning doc", 1);
        let notes = core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                query: Some("road".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].title, "\u{1}Roadmap\u{2}");
        assert_eq!(notes[0].snippet.as_deref(), Some("the planning doc"));
    }

    #[test]
    fn should_keep_search_results_current_after_edits_deletion_and_reopening() {
        let (directory, core) = library();
        save(&core, "removed.md", "# Removed\nobsolete", 1);
        save(
            &core,
            "kept.md",
            "---\ntags: [z, a]\n---\n# Kept\noriginal",
            2,
        );
        fs::write(
            directory.path().join("kept.md"),
            "---\ntags: [z, a]\n---\n# Kept\nreplacement",
        )
        .unwrap();
        index::reindex_file(&core.conn, &core.root, "kept.md").unwrap();
        fs::remove_file(directory.path().join("removed.md")).unwrap();
        let mut scan = core.begin_scan(false);
        while !core.advance_scan(&mut scan).unwrap() {}
        core.finish_scan(scan).unwrap();
        core.conn.execute_batch("VACUUM").unwrap();
        drop(core);
        let reopened = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut reopen_scan = reopened.begin_scan(false);
        while !reopened.advance_scan(&mut reopen_scan).unwrap() {}
        assert!(reopened.finish_scan(reopen_scan).unwrap().is_empty());
        for query in ["obsolete", "original"] {
            assert!(reopened
                .read_view()
                .unwrap()
                .list_notes(&NoteFilters {
                    query: Some(query.into()),
                    ..Default::default()
                })
                .unwrap()
                .is_empty());
        }
        let notes = reopened
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                query: Some("replacement".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].path, "kept.md");
        assert_eq!(notes[0].tags, ["z", "a"]);
        assert_eq!(notes[0].snippet.as_deref(), Some("\u{1}replacement\u{2}"));
    }

    #[test]
    fn should_rank_fts_by_exact_title_then_title_hit_then_pin_relevance_recency_and_path() {
        let (_directory, core) = library();
        save(&core, "exact.md", "# Needle\nfiller", 5);
        save(
            &core,
            "pinned-title.md",
            "---\npinned: true\n---\n# Needle work\nfiller",
            2,
        );
        save(&core, "titled.md", "# Needle list\nneedle", 6);
        save(
            &core,
            "pinned.md",
            "---\npinned: true\n---\n# Other\nneedle filler filler filler",
            0,
        );
        save(&core, "spam.md", "# Other\nneedle needle needle", 10);
        save(&core, "b.md", "# Other\nneedle", 10);
        save(&core, "a.md", "# Other\nneedle", 10);
        save(&core, "old.md", "# Other\nneedle", 1);
        save(
            &core,
            "verbose.md",
            "# Other\nneedle lots of additional content that lowers the relevance of this match",
            100,
        );
        let notes = core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                query: Some("needle".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            notes
                .iter()
                .map(|note| note.path.as_str())
                .collect::<Vec<_>>(),
            [
                "exact.md",
                "pinned-title.md",
                "titled.md",
                "pinned.md",
                "spam.md",
                "a.md",
                "b.md",
                "old.md",
                "verbose.md"
            ]
        );
        assert_eq!(notes[0].title, "\u{1}Needle\u{2}");
        assert_eq!(notes[3].title, "Other");
        assert!(core
            .read_view()
            .unwrap()
            .list_notes(&NoteFilters {
                query: Some("needle absent".into()),
                ..Default::default()
            })
            .unwrap()
            .is_empty());
    }

    #[test]
    fn should_resolve_relationship_filters_against_notes_outside_fts_results() {
        let (_directory, core) = library();
        save(&core, "projects/atlas.md", "# Atlas\n[[Budget]]", 1);
        save(
            &core,
            "projects/budget.md",
            "# Budget\nneedle [[Atlas]] [site](https://ÉXAMPLE.test)",
            3,
        );
        save(&core, "archive/budget.md", "# Budget\n[[Atlas]]", 2);
        for (query, filters, expected) in [
            (
                "needle",
                vec![
                    SearchFilter::From("projects/atlas.md".into()),
                    SearchFilter::Link("éxample".into()),
                ],
                vec!["projects/budget.md"],
            ),
            (
                "needle",
                vec![SearchFilter::To("projects/atlas.md".into())],
                vec!["projects/budget.md"],
            ),
            (
                "",
                vec![SearchFilter::To("projects/atlas.md".into())],
                vec!["projects/budget.md", "archive/budget.md"],
            ),
            (
                "",
                vec![SearchFilter::From("projects/atlas.md".into())],
                vec!["projects/budget.md"],
            ),
            ("", vec![SearchFilter::From("missing.md".into())], vec![]),
        ] {
            let result = core
                .read_view()
                .unwrap()
                .search_notes(NoteSearch {
                    query: query.into(),
                    filters,
                    incomplete: false,
                })
                .unwrap();
            assert_eq!(
                result
                    .iter()
                    .map(|note| note.path.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[test]
    fn should_use_saved_titles_and_original_lines_for_complete_mentions() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas", 1);
        save(
            &core,
            "source.md",
            "---\ntags: [x]\n---\n# Source\nAtlas in prose\n[[Atlas]] and [map](atlas.md)\n`Atlas`",
            2,
        );
        assert_eq!(
            incoming(&core.read_view().unwrap(), "atlas.md"),
            json!([
                [
                    "source.md",
                    "link",
                    [[6, 0, "Atlas and map"], [6, 10, "Atlas and map"]]
                ],
                ["source.md", "mention", [[5, 0, "Atlas in prose"]]]
            ])
        );
        save(&core, "atlas.md", "# Earth", 3);
        assert_eq!(
            incoming(&core.read_view().unwrap(), "atlas.md"),
            json!([[
                "source.md",
                "link",
                [[6, 0, "Atlas and map"], [6, 10, "Atlas and map"]]
            ]])
        );
    }

    #[test]
    fn should_place_a_mention_in_utf16_units_for_the_webview() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas", 1);
        save(
            &core,
            "source.md",
            "# Source\ncafé [[Atlas]]\ncafé Atlas",
            2,
        );

        assert_eq!(
            incoming(&core.read_view().unwrap(), "atlas.md"),
            json!([
                ["source.md", "link", [[2, 5, "café Atlas"]]],
                ["source.md", "mention", [[3, 5, "café Atlas"]]]
            ])
        );
    }

    #[test]
    fn should_list_links_and_mentions_with_their_lines_in_order() {
        let (_directory, core) = library();
        save(
            &core,
            "atlas.md",
            "# Atlas\nSee [[Café]] and [[Nowhere]].\nThen [café](cafe.md) again, plus [[Atlas]].",
            5,
        );
        save(&core, "cafe.md", "# Café", 4);
        save(
            &core,
            "log.md",
            "# Log\nAtlas before [[Atlas]] here\ncafé twice, Café",
            3,
        );
        save(&core, "plan.md", "# Plan\nthe atlas is old", 2);
        save(&core, "trip.md", "# Trip\n[[atlas]]", 1);
        let view = core.read_view().unwrap();
        let from_atlas = json!([
            [2, 4, "See Café and Nowhere."],
            [3, 5, "Then café again, plus Atlas."]
        ]);

        assert_eq!(
            incoming(&view, "atlas.md"),
            json!([
                ["log.md", "link", [[2, 13, "Atlas before Atlas here"]]],
                ["log.md", "mention", [[2, 0, "Atlas before Atlas here"]]],
                ["plan.md", "mention", [[2, 4, "the atlas is old"]]],
                ["trip.md", "link", [[2, 0, "atlas"]]]
            ])
        );
        assert_eq!(
            incoming(&view, "cafe.md"),
            json!([
                ["atlas.md", "link", from_atlas],
                [
                    "log.md",
                    "mention",
                    [[3, 0, "café twice, Café"], [3, 12, "café twice, Café"]]
                ]
            ])
        );
        assert_eq!(
            outgoing(&view, "atlas.md"),
            json!([["cafe.md", "link", from_atlas]])
        );
        assert_eq!(
            outgoing(&view, "plan.md"),
            json!([["atlas.md", "mention", [[2, 4, "the atlas is old"]]]])
        );
        assert_eq!(
            json!(view.graph().unwrap().missing),
            json!([{
                "from": "atlas.md",
                "lines": [{
                    "at": 13,
                    "context": "See Café and Nowhere.",
                    "line": 2
                }],
                "name": "Nowhere"
            }])
        );

        for (filter, expected) in [
            (
                SearchFilter::To("atlas.md".into()),
                json!([
                    ["log.md", "Atlas before Atlas here"],
                    ["plan.md", "the atlas is old"],
                    ["trip.md", "atlas"]
                ]),
            ),
            (
                SearchFilter::To("cafe.md".into()),
                json!([
                    ["atlas.md", "See Café and Nowhere."],
                    ["log.md", "café twice, Café"]
                ]),
            ),
            (
                SearchFilter::From("atlas.md".into()),
                json!([["cafe.md", "Atlas (atlas.md): See Café and Nowhere."]]),
            ),
            (SearchFilter::From("plan.md".into()), json!([])),
        ] {
            let found = view
                .search_notes(NoteSearch {
                    filters: vec![filter],
                    incomplete: false,
                    query: String::new(),
                })
                .unwrap();
            assert_eq!(
                json!(found
                    .iter()
                    .map(|note| json!([note.path, note.snippet]))
                    .collect::<Vec<_>>()),
                expected
            );
        }
    }

    #[test]
    fn should_choose_the_first_filter_context_unless_fts_provides_one() {
        let (_directory, core) = library();
        save(
            &core,
            "source.md",
            "# Source\nFirst phrase\n[site](https://example.test)\nFirst phrase later",
            1,
        );
        let mention_first = core
            .read_view()
            .unwrap()
            .search_notes(NoteSearch {
                query: "".into(),
                incomplete: false,
                filters: vec![
                    SearchFilter::Mention("First phrase".into()),
                    SearchFilter::Link("example.test".into()),
                ],
            })
            .unwrap();
        assert_eq!(mention_first[0].snippet.as_deref(), Some("First phrase"));
        let link_first = core
            .read_view()
            .unwrap()
            .search_notes(NoteSearch {
                query: "".into(),
                incomplete: false,
                filters: vec![
                    SearchFilter::Link("example.test".into()),
                    SearchFilter::Mention("First phrase".into()),
                ],
            })
            .unwrap();
        assert_eq!(link_first[0].snippet.as_deref(), Some("site"));
    }

    #[test]
    fn should_show_the_first_line_that_matches_a_link_or_mention_filter() {
        let (_directory, core) = library();
        let gap = "word ".repeat(60);
        save(
            &core,
            "source.md",
            &format!(
                "# Source\n\nplain\n\nfirst phrase, [[phrase one]] {gap} [two](https://phrase.test)\n\nlater phrase, [[phrase three]]"
            ),
            1,
        );
        for filter in [
            SearchFilter::Link("phrase".into()),
            SearchFilter::Mention("phrase".into()),
        ] {
            let found = core
                .read_view()
                .unwrap()
                .search_notes(NoteSearch {
                    query: "".into(),
                    incomplete: false,
                    filters: vec![filter],
                })
                .unwrap();
            let snippet = found[0].snippet.as_deref().unwrap();
            assert!(snippet.starts_with("first phrase, phrase one"), "{snippet}");
        }
    }

    #[test]
    fn should_recover_a_dirty_index_and_reject_incomplete_recovery_without_blocking_file_reads() {
        let (_directory, core) = library();
        fs::write(
            core.notes_dir.join("fresh.md"),
            "---\npinned: true\ntags: [z, a]\n---\n# Fresh",
        )
        .unwrap();
        core.index_dirty.set(true);
        assert!(core.read_view().is_err());
        let mut scan = core.begin_scan(true);
        while !core.advance_scan(&mut scan).unwrap() {}
        core.finish_scan(scan).unwrap();
        assert_eq!(
            core.read_view()
                .unwrap()
                .list_notes(&NoteFilters::default())
                .unwrap()[0]
                .title,
            "Fresh"
        );
        assert!(!core.index_dirty.get());
        fs::write(core.notes_dir.join("bad.md"), [0xff]).unwrap();
        core.index_dirty.set(true);
        assert!(core.read_view().is_err());
        let mut failing_scan = core.begin_scan(true);
        while !core.advance_scan(&mut failing_scan).unwrap() {}
        assert!(core.finish_scan(failing_scan).is_err());
        assert!(core.read_view().is_err());
        let file = core.read_note("fresh.md".into()).unwrap();
        assert_eq!(
            file.content,
            "---\npinned: true\ntags: [z, a]\n---\n# Fresh"
        );
    }

    #[test]
    fn should_fail_the_graph_when_saved_lines_cannot_be_read() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas\n[[Source]]", 1);
        save(&core, "source.md", "# Source\nAtlas", 2);
        core.conn
            .execute(
                "UPDATE note_line SET prose = 'unreadable' WHERE path = 'source.md'",
                [],
            )
            .unwrap();

        assert_eq!(
            core.read_view().unwrap().graph().unwrap_err().message,
            "The index holds a line that cannot be read"
        );
    }

    #[test]
    fn should_give_one_note_its_part_of_the_whole_graph() {
        let (_directory, core) = library();
        save(&core, "a.md", "# A\n[[B]] and [[Gone]]", 1);
        save(&core, "b.md", "# B\n[[C]] near D", 2);
        save(&core, "c.md", "# C\n[[D]] and [[Lost]]", 3);
        save(&core, "d.md", "# D", 4);

        let part = core.read_view().unwrap().graph().unwrap().around("b.md");

        assert_eq!(
            rows(&part, |connection| Some(&connection.from)),
            json!([
                ["a.md", "link", [[2, 0, "B and Gone"]]],
                ["b.md", "link", [[2, 0, "C near D"]]],
                ["b.md", "mention", [[2, 7, "C near D"]]]
            ])
        );
        assert!(part.missing.is_empty());
        let mut near: Vec<_> = part.notes.iter().map(|note| note.path.as_str()).collect();
        near.sort_unstable();
        assert_eq!(near, ["a.md", "b.md", "c.md", "d.md"]);
    }

    #[test]
    fn should_list_both_kinds_of_link_on_a_line_in_reading_order() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas", 1);
        save(&core, "log.md", "# Log\n[one](atlas.md) [[Atlas|two]]", 2);

        assert_eq!(
            incoming(&core.read_view().unwrap(), "atlas.md"),
            json!([["log.md", "link", [[2, 0, "one two"], [2, 4, "one two"]]]])
        );
    }

    #[test]
    fn should_list_the_notes_a_line_links_to_in_reading_order() {
        let (_directory, core) = library();
        save(&core, "a.md", "# A", 1);
        save(&core, "b.md", "# B", 1);
        save(&core, "log.md", "# Log\n[one](a.md) then [[B]]", 2);

        assert_eq!(
            outgoing(&core.read_view().unwrap(), "log.md"),
            json!([
                ["a.md", "link", [[2, 0, "one then B"]]],
                ["b.md", "link", [[2, 9, "one then B"]]]
            ])
        );
    }

    #[test]
    fn should_keep_reading_order_when_a_long_line_cuts_each_context() {
        let (_directory, core) = library();
        let gap = "é ".repeat(200);
        save(&core, "atlas.md", "# Atlas", 1);
        save(
            &core,
            "log.md",
            &format!("# Log\n{gap}ONE [[Atlas]] {gap}TWO [[Atlas]]"),
            2,
        );

        let graph = core.read_view().unwrap().graph().unwrap();
        let lines = &graph.connections[0].lines;

        assert_eq!(lines.len(), 2);
        assert!(lines[0].context.contains("ONE Atlas"));
        assert!(!lines[1].context.contains("ONE Atlas"));
    }

    #[test]
    fn should_show_the_first_match_on_a_long_line() {
        let (_directory, core) = library();
        let gap = "word ".repeat(200);
        save(&core, "atlas.md", "# Atlas", 1);
        save(
            &core,
            "named.md",
            &format!("# Named\nFIRST Atlas {gap}[[Atlas]]"),
            2,
        );
        save(
            &core,
            "linked.md",
            &format!("# Linked\nFIRST [one](phrase.md) {gap}[[phrase two]]"),
            3,
        );
        let snippet = |filter: SearchFilter| {
            let view = core.read_view().unwrap();
            let notes = view.list_notes(&Default::default()).unwrap();
            let links = select_links(&core.conn, true).unwrap();
            filter_matches(&view, &filter, &notes, &links)
                .unwrap()
                .into_values()
                .next()
                .flatten()
                .unwrap()
        };

        assert!(snippet(SearchFilter::To("atlas.md".into())).starts_with("FIRST"));
        assert!(snippet(SearchFilter::Link("phrase".into())).starts_with("FIRST"));
    }

    #[test]
    fn should_show_a_link_before_a_later_mention_whatever_its_line_hides() {
        let hidden = "a".repeat(2000);
        let gap = "word ".repeat(200);
        for link in ["[[Atlas]]", "[one](atlas.md)"] {
            let (_directory, core) = library();
            save(&core, "atlas.md", "# Atlas", 1);
            save(
                &core,
                "log.md",
                &format!("# Log\n[x](https://example.com/{hidden}) FIRST {link} {gap}Atlas"),
                2,
            );
            let view = core.read_view().unwrap();
            let notes = view.list_notes(&Default::default()).unwrap();
            let links = select_links(&core.conn, true).unwrap();
            let filter = SearchFilter::To("atlas.md".into());
            let found = filter_matches(&view, &filter, &notes, &links).unwrap();

            assert!(
                found["log.md"].as_ref().unwrap().contains("FIRST"),
                "{link}"
            );
        }
    }

    #[test]
    fn should_not_connect_a_note_to_itself() {
        let (_directory, core) = library();
        save(&core, "atlas.md", "# Atlas\nAtlas again, and [[Atlas]]", 1);

        assert!(core
            .read_view()
            .unwrap()
            .graph()
            .unwrap()
            .connections
            .is_empty());
    }

    #[test]
    fn should_connect_a_mention_to_every_other_note_with_its_title() {
        let (_directory, core) = library();
        save(&core, "home/map.md", "# Map", 1);
        save(&core, "work/map.md", "# map\nthis map", 2);
        save(&core, "old/map.md", "# Atlas", 3);
        save(&core, "trip.md", "# Trip\nthe map", 4);
        save(&core, "play/map.md", "# Map", 5);
        let view = core.read_view().unwrap();

        assert_eq!(
            incoming(&view, "home/map.md"),
            json!([
                ["trip.md", "mention", [[2, 4, "the map"]]],
                ["work/map.md", "mention", [[2, 5, "this map"]]]
            ])
        );
        assert_eq!(
            incoming(&view, "work/map.md"),
            json!([["trip.md", "mention", [[2, 4, "the map"]]]])
        );
        assert_eq!(
            incoming(&view, "play/map.md"),
            incoming(&view, "home/map.md")
        );
        assert_eq!(incoming(&view, "old/map.md"), json!([]));
    }

    #[test]
    fn should_count_a_filename_or_a_path_as_a_mention() {
        let (_directory, core) = library();
        save(&core, "recipes/pour-over.md", "# Pour over", 1);
        save(&core, "titled.md", "# Titled\nbrew a Pour over", 2);
        save(&core, "plain.md", "# Plain\nsee pour-over.md", 3);
        save(&core, "coded.md", "# Coded\nsee `pour-over.md`", 4);
        save(
            &core,
            "pathed.md",
            "# Pathed\nsee `recipes/pour-over.md`",
            5,
        );
        save(&core, "quoted.md", "# Quoted\nsee `Pour over`", 6);
        save(&core, "longer.md", "# Longer\nsee my-pour-over.md", 7);
        save(&core, "fenced.md", "# Fenced\n```\npour-over.md\n```", 8);
        save(
            &core,
            "linked.md",
            "# Linked\n[pour-over.md](https://example.test)",
            9,
        );

        assert_eq!(
            incoming(&core.read_view().unwrap(), "recipes/pour-over.md"),
            json!([
                ["coded.md", "mention", [[2, 4, "see pour-over.md"]]],
                ["pathed.md", "mention", [[2, 4, "see recipes/pour-over.md"]]],
                ["plain.md", "mention", [[2, 4, "see pour-over.md"]]],
                ["titled.md", "mention", [[2, 7, "brew a Pour over"]]]
            ])
        );
    }

    #[test]
    fn should_reach_each_note_with_a_filename_and_the_one_note_at_a_path() {
        let (_directory, core) = library();
        save(&core, "home/map.md", "# Home", 1);
        save(&core, "work/map.md", "# Work\nnot `map.md` itself", 2);
        save(
            &core,
            "trip.md",
            "# Trip\nsee `map.md` and `work/map.md`",
            3,
        );
        let view = core.read_view().unwrap();

        assert_eq!(
            incoming(&view, "home/map.md"),
            json!([
                ["trip.md", "mention", [[2, 4, "see map.md and work/map.md"]]],
                ["work/map.md", "mention", [[2, 4, "not map.md itself"]]]
            ])
        );
        assert_eq!(
            incoming(&view, "work/map.md"),
            json!([[
                "trip.md",
                "mention",
                [
                    [2, 4, "see map.md and work/map.md"],
                    [2, 15, "see map.md and work/map.md"]
                ]
            ]])
        );
    }

    #[test]
    fn should_count_a_filename_in_prose_once_and_for_the_note_it_names() {
        let (_directory, core) = library();
        save(&core, "taste.md", "# Taste", 1);
        save(&core, "flavor.md", "# taste", 2);
        save(&core, "log.md", "# Log\nread taste.md first", 3);
        let view = core.read_view().unwrap();

        assert_eq!(
            incoming(&view, "taste.md"),
            json!([["log.md", "mention", [[2, 5, "read taste.md first"]]]])
        );
        assert_eq!(incoming(&view, "flavor.md"), json!([]));
    }

    #[test]
    fn should_write_the_library_folder_in_full_and_from_home() {
        for (folder, home, roots) in [
            (
                "/Users/ada/notes",
                Some("/Users/ada"),
                &["/Users/ada/notes", "~/notes"][..],
            ),
            (
                "/Users/ada/notes/",
                Some("/Users/ada/"),
                &["/Users/ada/notes", "~/notes"],
            ),
            ("/Users/ada", Some("/Users/ada"), &["/Users/ada", "~"]),
            ("/srv/notes", Some("/Users/ada"), &["/srv/notes"]),
            (
                "/Users/adamant/notes",
                Some("/Users/ada"),
                &["/Users/adamant/notes"],
            ),
            ("/Users/ada/notes", None, &["/Users/ada/notes"]),
            (
                "C:\\Users\\ada\\notes",
                Some("C:\\Users\\ada"),
                &[
                    "C:\\Users\\ada\\notes",
                    "C:/Users/ada/notes",
                    "~\\notes",
                    "~/notes",
                ],
            ),
        ] {
            assert_eq!(
                written_roots([Path::new(folder); 2], home.map(Path::new)),
                roots,
                "{folder}"
            );
        }
    }

    #[test]
    fn should_count_a_path_written_from_the_library_folder_as_a_mention() {
        let (_directory, core) = library();
        let folder = core.notes_dir.as_str();
        save(&core, "recipes/pour-over.md", "# Pour over", 1);
        let full = format!("see `{folder}/recipes/pour-over.md`");
        save(&core, "full.md", &format!("# Full\n{full}"), 2);
        save(
            &core,
            "copied.md",
            &format!("# Copied\nsee `/backup{folder}/recipes/pour-over.md`"),
            3,
        );
        save(
            &core,
            "missing.md",
            &format!("# Missing\nsee `{folder}/pour-over.md`"),
            4,
        );

        assert_eq!(
            incoming(&core.read_view().unwrap(), "recipes/pour-over.md"),
            json!([["full.md", "mention", [[2, 4, full.replace('`', "")]]]])
        );
    }

    #[test]
    fn should_count_a_path_written_from_home_as_a_mention() {
        let directory = tempfile::tempdir().unwrap();
        let home = Utf8Path::from_path(directory.path()).unwrap();
        let notes = home.join("notes");
        let separator = std::path::MAIN_SEPARATOR;
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("map.md"), "# Home").unwrap();
        fs::write(notes.join("slashed.md"), "# Slashed\n`~/notes/map.md`").unwrap();
        fs::write(
            notes.join("native.md"),
            format!("# Native\n`~{separator}notes{separator}map.md`"),
        )
        .unwrap();
        let core = Library::open(notes.as_std_path(), &directory.path().join(".index"))
            .unwrap()
            .with_home(home.as_std_path().to_owned());
        for path in ["map.md", "native.md", "slashed.md"] {
            index::index_note(&core.conn, &core.root, path, false).unwrap();
        }

        for view in [
            core.read_view().unwrap(),
            ReadView::of_folder(&notes, Some(home.as_std_path())).unwrap(),
        ] {
            let connections = view.graph().unwrap().connections;
            let from: Vec<_> = connections.iter().map(|row| row.from.as_str()).collect();
            assert_eq!(from, ["native.md", "slashed.md"]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn should_count_a_path_written_from_a_symlinked_home() {
        let directory = tempfile::tempdir().unwrap();
        let parent =
            camino::Utf8PathBuf::from_path_buf(directory.path().canonicalize().unwrap()).unwrap();
        let (real, link) = (parent.join("real"), parent.join("link"));
        fs::create_dir_all(real.join("notes")).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        fs::write(real.join("notes/a.md"), "# Alpha").unwrap();
        fs::write(real.join("notes/log.md"), "# Log\n`~/notes/a.md`").unwrap();

        for (home, folder) in [(&link, &real), (&link, &link), (&real, &link)] {
            let view =
                ReadView::of_folder(&folder.join("notes"), Some(home.as_std_path())).unwrap();
            assert_eq!(
                incoming(&view, "a.md"),
                json!([["log.md", "mention", [[2, 0, "~/notes/a.md"]]]]),
                "{folder} from {home}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn should_count_both_spellings_of_a_symlinked_library_folder() {
        let directory = tempfile::tempdir().unwrap();
        let parent =
            camino::Utf8PathBuf::from_path_buf(directory.path().canonicalize().unwrap()).unwrap();
        let (real, link) = (parent.join("real"), parent.join("link"));
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        fs::write(real.join("a.md"), "# Alpha").unwrap();
        fs::write(real.join("chosen.md"), format!("# Chosen\n`{link}/a.md`")).unwrap();
        fs::write(
            real.join("resolved.md"),
            format!("# Resolved\n`{real}/a.md`"),
        )
        .unwrap();
        let core = Library::open(link.as_std_path(), &directory.path().join(".index")).unwrap();
        for path in ["a.md", "chosen.md", "resolved.md"] {
            index::index_note(&core.conn, &core.root, path, false).unwrap();
        }

        for view in [
            core.read_view().unwrap(),
            ReadView::of_folder(&link, None).unwrap(),
        ] {
            let connections = view.graph().unwrap().connections;
            let from: Vec<_> = connections.iter().map(|row| row.from.as_str()).collect();
            assert_eq!(from, ["chosen.md", "resolved.md"]);
        }
    }

    #[test]
    fn should_find_a_note_named_as_a_file_through_the_mention_filters() {
        let (_directory, core) = library();
        save(
            &core,
            "recipes/pour-over.md",
            "# Pour over\nthis is `pour-over.md`",
            1,
        );
        save(&core, "coded.md", "# Coded\nsee `pour-over.md`", 2);
        save(
            &core,
            "longer.md",
            "# Longer\nmy-pour-over.md, other/pour-over.md, pour-over.md.bak",
            3,
        );
        let view = core.read_view().unwrap();

        for phrase in ["Pour over", "pour-over.md", "RECIPES/pour-over.md"] {
            let searched = view
                .search(&LibrarySearch {
                    mentioning: vec![phrase.into()],
                    ..Default::default()
                })
                .unwrap();
            let lines: Vec<_> = searched
                .notes
                .iter()
                .map(|found| {
                    let lines: Vec<_> = found.lines.iter().map(|line| line.line).collect();
                    (found.note.path.as_str(), lines)
                })
                .collect();
            assert_eq!(lines, [("coded.md", vec![2])], "{phrase}");

            let mut filtered: Vec<_> = view
                .search_notes(NoteSearch {
                    query: "".into(),
                    incomplete: false,
                    filters: vec![SearchFilter::Mention(phrase.into())],
                })
                .unwrap()
                .into_iter()
                .map(|note| note.path)
                .collect();
            filtered.sort();
            assert_eq!(filtered, ["coded.md", "recipes/pour-over.md"], "{phrase}");
        }
    }

    #[test]
    fn should_filter_mentions_by_the_note_a_filename_names() {
        let (_directory, core) = library();
        save(&core, "taste.md", "# My bar", 1);
        save(&core, "flavor.md", "# taste", 2);
        save(&core, "notes.md", "# Scraps", 3);
        save(&core, "meeting notes.md", "# Meeting", 4);
        save(&core, "log.md", "# Log\ntaste.md and meeting notes.md", 5);
        save(&core, "plain.md", "# Plain\na taste of `notes.md`", 6);
        let view = core.read_view().unwrap();
        let graph = view.graph().unwrap();

        for (phrase, path, from) in [
            ("taste", "flavor.md", "plain.md"),
            ("My bar", "taste.md", "log.md"),
            ("notes.md", "notes.md", "plain.md"),
            ("meeting notes.md", "meeting notes.md", "log.md"),
        ] {
            let connected: Vec<_> = graph
                .connections
                .iter()
                .filter(|connection| connection.to == path)
                .map(|connection| connection.from.as_str())
                .collect();
            assert_eq!(connected, [from], "{phrase}");

            let searched = view
                .search(&LibrarySearch {
                    mentioning: vec![phrase.into()],
                    ..Default::default()
                })
                .unwrap();
            let found: Vec<_> = searched
                .notes
                .iter()
                .map(|found| found.note.path.as_str())
                .collect();
            assert_eq!(found, [from], "{phrase}");
        }
    }

    #[test]
    fn should_leave_out_a_note_that_names_only_itself_where_a_name_is_shared() {
        let (_directory, core) = library();
        save(&core, "notes.md", "# Scraps", 1);
        save(&core, "work/notes.md", "# Work\nthis is work/notes.md", 2);
        save(&core, "a.md", "# Plan\nthis is a.md", 3);
        save(&core, "b.md", "# Plan\nthe other plan", 4);
        let view = core.read_view().unwrap();
        let mentioning = |phrase: &str| -> Vec<String> {
            view.search(&LibrarySearch {
                mentioning: vec![phrase.into()],
                ..Default::default()
            })
            .unwrap()
            .notes
            .into_iter()
            .map(|found| found.note.path)
            .collect()
        };

        assert_eq!(incoming(&view, "work/notes.md"), json!([]));
        assert_eq!(mentioning("notes.md"), [""; 0]);
        assert_eq!(
            incoming(&view, "a.md"),
            json!([["b.md", "mention", [[2, 10, "the other plan"]]]])
        );
        assert_eq!(incoming(&view, "b.md"), json!([]));
        assert_eq!(mentioning("Plan"), ["b.md"]);
    }

    #[test]
    fn should_leave_out_a_note_that_names_only_itself_beside_a_title_with_another_final_sigma() {
        let (_directory, core) = library();
        save(&core, "low.md", "# οδος", 1);
        save(&core, "up.md", "# ΟΔΟΣ\nsee ΟΔΟΣ", 2);
        save(&core, "other.md", "# Other\nthe ΟΔΟΣ here", 3);

        let searched = core
            .read_view()
            .unwrap()
            .search(&LibrarySearch {
                mentioning: vec!["ΟΔΟΣ".into()],
                ..Default::default()
            })
            .unwrap();

        let found: Vec<_> = searched
            .notes
            .iter()
            .map(|found| found.note.path.as_str())
            .collect();
        assert_eq!(found, ["other.md"]);
    }

    #[test]
    fn should_find_text_beside_a_name_that_differs_only_in_its_final_sigma() {
        for (path, title, phrase) in [
            ("titled.md", "οδος", "ΟΔΟΣ"),
            ("titled.md", "ΟΔΟΣ", "οδος"),
            ("titled.md", "ΟΔΟΣ", "οδοσ"),
            ("οδος-2.md", "Road", "ΟΔΟΣ-2.md"),
        ] {
            let (_directory, core) = library();
            save(&core, path, &format!("# {title}\nsee {title}"), 1);
            save(&core, "other.md", &format!("# Other\nthe {phrase} here"), 2);

            let searched = core
                .read_view()
                .unwrap()
                .search(&LibrarySearch {
                    mentioning: vec![phrase.into()],
                    ..Default::default()
                })
                .unwrap();

            let found: Vec<_> = searched
                .notes
                .iter()
                .map(|found| found.note.path.as_str())
                .collect();
            assert_eq!(found, ["other.md"], "{phrase} beside {title} at {path}");
        }
    }

    #[test]
    fn should_find_a_phrase_that_names_no_note_inside_a_filename() {
        let (_directory, core) = library();
        save(&core, "pour-over.md", "# Coffee", 1);
        save(&core, "log.md", "# Log\nsee pour-over.md", 2);

        let searched = core
            .read_view()
            .unwrap()
            .search(&LibrarySearch {
                mentioning: vec!["pour".into()],
                ..Default::default()
            })
            .unwrap();

        assert_eq!(searched.notes.len(), 1);
        assert_eq!(searched.notes[0].note.path, "log.md");
    }

    #[test]
    fn should_keep_a_mention_of_each_title_that_differs_in_its_final_sigma() {
        for (upper, lower) in [(1, 2), (2, 1)] {
            let (_directory, core) = library();
            save(&core, "a.md", "# ΟΔΟΣ", upper);
            save(&core, "b.md", "# οδος", lower);
            save(&core, "low.md", "# Low\nthe οδος here", 3);
            save(&core, "up.md", "# Up\nthe ΟΔΟΣ here", 4);
            let view = core.read_view().unwrap();

            assert_eq!(
                incoming(&view, "a.md"),
                json!([["up.md", "mention", [[2, 4, "the ΟΔΟΣ here"]]]])
            );
            assert_eq!(
                incoming(&view, "b.md"),
                json!([["low.md", "mention", [[2, 4, "the οδος here"]]]])
            );
        }
    }

    #[test]
    fn should_preserve_the_recorded_search_filter_results() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../fixtures/search-queries.json")).unwrap();
        for case in cases {
            let (_directory, core) = library();
            let args = &case["args"];
            if case["operation"] == "searchFilterMatches" {
                let notes: Vec<NoteMeta> = serde_json::from_value(args[1].clone()).unwrap();
                let links: Vec<NoteLink> = serde_json::from_value(args[2].clone()).unwrap();
                for note in &notes {
                    save(&core, &note.path, "", 0);
                }
                for bare in args[3].as_array().unwrap() {
                    let line = bare["line"].as_u64().unwrap() as usize;
                    let title = notes
                        .iter()
                        .find(|note| note.path == bare["path"].as_str().unwrap())
                        .unwrap();
                    let content = format!(
                        "# {}{}{}",
                        title.title,
                        "\n".repeat(line - 1),
                        bare["context"].as_str().unwrap()
                    );
                    save(&core, bare["path"].as_str().unwrap(), &content, 1);
                    index::reindex_file(&core.conn, &core.root, bare["path"].as_str().unwrap())
                        .unwrap();
                }
                let filter = serde_json::from_value(args[0].clone()).unwrap();
                let expected: HashMap<String, Option<String>> =
                    serde_json::from_value::<Vec<(String, Option<String>)>>(
                        case["expected"].clone(),
                    )
                    .unwrap()
                    .into_iter()
                    .collect();
                assert_eq!(
                    filter_matches(&core.read_view().unwrap(), &filter, &notes, &links).unwrap(),
                    expected,
                    "{case}"
                );
            } else {
                let notes: Vec<NoteMeta> = serde_json::from_value(args[0].clone()).unwrap();
                for (i, note) in notes.iter().enumerate() {
                    let tags = note.tags.join(", ");
                    save(
                        &core,
                        &note.path,
                        &format!("---\ntags: [{tags}]\n---\n# {}", note.title),
                        (notes.len() - i) as i64,
                    );
                }
                let result = core
                    .read_view()
                    .unwrap()
                    .search_notes(serde_json::from_value(args[1].clone()).unwrap())
                    .unwrap();
                assert_eq!(
                    result
                        .iter()
                        .map(|note| json!(note.path))
                        .collect::<Vec<_>>(),
                    case["expected"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|note| note["path"].clone())
                        .collect::<Vec<_>>(),
                    "{case}"
                );
            }
        }
    }
}

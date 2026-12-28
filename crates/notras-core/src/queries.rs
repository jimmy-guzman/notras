use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::{Connection, OpenFlags, ToSql};
use serde::{Deserialize, Serialize};

use crate::application::CommandError;
use crate::index;
use crate::relationships::{self, NoteGraph, NoteLink};
use crate::Library;

/// A read-only transaction containing one complete indexed library version.
/// Its connection is independent of the writer and is released when dropped.
pub struct ReadView {
    conn: Connection,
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
        Ok(ReadView { conn })
    }
}

/// One indexed note. In a search result, `title` and `snippet` wrap matched tokens in U+0001 and U+0002, which no markdown file carries.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteMeta {
    #[cfg_attr(feature = "bindings", specta(type = crate::UnixMillis))]
    pub created_at: i64,
    pub folder: String,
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

fn fts_match(query: &str) -> Option<String> {
    static NON_WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"[^\p{L}\p{N}\p{M}_]+").expect("valid FTS normalization pattern")
    });
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_]").expect("valid word pattern"));
    // unicode61 splits `budget-q3` into two tokens, so the query must too.
    // Combining marks stay in the term: unicode61 folds Latin accents into
    // their letter but splits on other marks, and only FTS5 tokenizing the
    // quoted term the way it tokenized the note agrees with both.
    let terms: Vec<_> = NON_WORD
        .split(query)
        .filter(|term| WORD.is_match(term))
        // Quoted, so a term like `NOT` reads as a word and not an operator.
        .map(|term| format!("\"{term}\"*"))
        .collect();
    (!terms.is_empty()).then(|| terms.join(" AND "))
}

fn select_notes(
    conn: &Connection,
    filters: &NoteFilters,
    matches: &[HashMap<String, Option<String>>],
) -> Result<Vec<NoteMeta>, CommandError> {
    let matched = filters.query.as_deref().and_then(fts_match);
    let (source, condition) = if matched.is_some() {
        (
            "note JOIN note_fts ON note_fts.rowid = note.id",
            "note_fts MATCH :query",
        )
    } else {
        ("note", ":query IS NULL")
    };
    // bm25 is negative on a hit and 0 without one, so weighting only the
    // title column makes a title-hit tier.
    let order = if matched.is_some() {
        "lower(note.title) = lower(:text) DESC, bm25(note_fts, 0, 1, 0, 0, 0) < 0 DESC, note.pinned DESC,
         bm25(note_fts), note.updated_at DESC, note.path"
    } else {
        "note.pinned DESC, note.updated_at DESC"
    };
    let sql = format!(
        "SELECT note.id, note.path FROM {source}
         WHERE (:folder IS NULL OR note.folder = :folder)
         AND (:pinned = 0 OR note.pinned = 1)
         AND (:tag IS NULL OR note.path IN (SELECT path FROM note_tag WHERE tag = :tag))
         AND {condition}
         ORDER BY {order} LIMIT :limit"
    );
    let mut statement = conn.prepare(&sql)?;
    let mut metadata = conn.prepare(
        "SELECT created_at, folder, path, pinned, title, updated_at FROM note WHERE id = ?1",
    )?;
    let mut tags = conn.prepare("SELECT tag FROM note_tag WHERE path = ?1 ORDER BY rowid")?;
    let mut preview = conn.prepare("SELECT content FROM note_fts WHERE rowid = ?1")?;
    // The row shows about nine tokens on one line, and FTS5 centres the hit
    // in the window or starts it at a sentence, so 8 keeps the mark visible.
    let mut snippet = conn.prepare(
        "SELECT snippet(note_fts, 2, char(1), char(2), '...', 8),
                highlight(note_fts, 1, char(1), char(2))
         FROM note_fts WHERE note_fts MATCH ?1 AND rowid = ?2",
    )?;
    let pinned_only = filters.pinned_only.unwrap_or(false);
    let limit = filters
        .limit
        .filter(|_| matches.is_empty())
        .map_or(-1, i64::from);
    let mut params: Vec<(&str, &dyn ToSql)> = vec![
        (":query", &matched),
        (":folder", &filters.folder),
        (":pinned", &pinned_only),
        (":tag", &filters.tag),
        (":limit", &limit),
    ];
    if matched.is_some() {
        params.push((":text", &filters.query));
    }
    let rows = statement.query_map(params.as_slice(), |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.filter(|row| match row {
        Ok((_, path)) => matches.iter().all(|found| found.contains_key(path)),
        Err(_) => true,
    })
    .take(filters.limit.map_or(usize::MAX, |max| max as usize))
    .map(|found_row| {
        let (id, path) = found_row?;
        let (context, marked_title) = match &matched {
            Some(query) => {
                snippet.query_row((query, id), |row| Ok((row.get(0)?, Some(row.get(1)?))))?
            }
            None => (
                matches
                    .iter()
                    .find_map(|found| found.get(&path).cloned().flatten()),
                None,
            ),
        };
        let note_tags = tags
            .query_map([&path], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let context = if context.is_none() && filters.include_preview == Some(true) {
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

/// Every place a note's prose names a note by its title.
fn select_mentions<'a>(
    conn: &Connection,
    notes: &'a [NoteMeta],
) -> Result<Vec<index::Mention<'a>>, CommandError> {
    let mut seen = HashSet::new();
    let titles: Vec<&str> = notes
        .iter()
        .map(|note| note.title.as_str())
        // A title with no letter or digit has no word boundary to respect.
        .filter(|title| title.chars().any(char::is_alphanumeric))
        .filter(|title| seen.insert(*title))
        .collect();
    Ok(index::scan_mentions(conn, &titles, false)?)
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
            index::scan_mentions(&core.conn, &[value], true)?
                .into_iter()
                .map(|mention| (mention.path, mention.context)),
        )),
        SearchFilter::Link(value) => Ok(first_contexts(
            links
                .iter()
                .filter(|link| link.target.to_lowercase().contains(&value.to_lowercase()))
                .map(|link| (link.path.clone(), link.context.clone())),
        )),
        SearchFilter::To(value) => {
            let mentions = select_mentions(&core.conn, notes)?;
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

impl ReadView {
    pub fn list_notes(&self, filters: &NoteFilters) -> Result<Vec<NoteMeta>, CommandError> {
        select_notes(&self.conn, filters, &[])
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
        let notes = select_notes(&self.conn, &NoteFilters::default(), &[])?;
        let links = select_links(&self.conn, false)?;
        let mentions = select_mentions(&self.conn, &notes)?;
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
            return select_notes(&self.conn, &filters, &[]);
        }
        let notes = select_notes(&self.conn, &NoteFilters::default(), &[])?;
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
        select_notes(&self.conn, &filters, &matches)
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
            ("a\u{85}b\u{feff}c", Some("\"a\"* AND \"b\"* AND \"c\"*")),
            ("a\u{301} \u{345}", Some("\"a\u{301}\"*")),
            ("nai\u{308}ve", Some("\"nai\u{308}ve\"*")),
            ("-- ! :", None),
        ] {
            assert_eq!(fts_match(query).as_deref(), expected);
        }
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

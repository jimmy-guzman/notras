//! The `notras` command: read-only answers about the notes folder, for people
//! and agents, and a way to open a note in the app. It reads every note on each
//! run and saves nothing.

use std::collections::HashSet;
use std::ffi::OsString;
use std::io::{self, Write as _};
use std::path::{Component, Path, PathBuf};
use std::process::{ExitCode, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Args, CommandFactory as _, Parser, Subcommand};
use notras_core::{
    has_search_words, host_path, relative_path, CommandError, ConnectionKind, ConnectionLine,
    FoundLine, LibrarySearch, NoteFilters, NoteGraph, NoteMeta, ReadView, SearchFilter,
    Utf8PathBuf,
};
use serde_json::{json, Value};

use crate::settings;

const LINES_SHOWN: usize = 3;
const DAY_MILLIS: i64 = 24 * 60 * 60 * 1000;

/// Stands in front of a search word like `-draft`, so clap does not read it as
/// a flag. clap can allow such words, but then takes every later flag as text.
const LEFT_OUT: char = '\u{1}';

const EXAMPLES: &str = r#"Examples:
  notras search                          every note, pinned first, then newest
  notras search pour over                notes with both words
  notras search '"pour over"'            the exact phrase
  notras search coffee OR tea -draft     either one, but never draft
  notras search --tag work --since 7d    tagged work, changed this week
  notras search --link "Pour over"       notes that link to a note
  notras links "Pour over"               what connects to a note, both ways
  notras open "Pour over"                open a note in the app
  notras graph --broken                  links to notes that don't exist"#;

/// Search your notes, see how they connect and open one in the app. Writes nothing.
#[derive(Parser)]
#[command(
    name = "notras",
    before_help = EXAMPLES,
    disable_help_subcommand = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
    /// Print JSON, with every line
    #[arg(long, global = true)]
    json: bool,
    /// Read this folder instead of the one the app uses
    #[arg(long, global = true, value_name = "FOLDER")]
    notes: Option<PathBuf>,
}

#[derive(Subcommand)]
enum Command {
    /// List the notes that match, or every note, with the matching lines
    Search(SearchArgs),
    /// Show the links and mentions of one note, both ways
    Links(LinksArgs),
    /// Print every connection as a row: kind, from, to and line numbers
    Graph(GraphArgs),
    /// Open one note in the app, starting the app when it is not running
    Open(OpenArgs),
}

#[derive(Args)]
#[command(
    before_help = EXAMPLES,
    after_help = "A note passes when it has every word. OR in capitals splits the whole search, \
                  so 'a b OR c' is a and b, or c. \
                  '\"two words\"' finds the exact phrase, and -word leaves notes out of the whole search. \
                  A word matches from its start, so tea finds team. \
                  Words joined like pour-over have to be side by side, \
                  and a note whose path, title or filename is the whole search comes first. \
                  A note has to pass every filter."
)]
struct SearchArgs {
    text: Vec<String>,
    /// Notes with this tag
    #[arg(long)]
    tag: Vec<String>,
    /// Notes in this folder or below it
    #[arg(long)]
    folder: Vec<String>,
    /// Notes that link to this note, or whose links contain this text
    #[arg(long, value_name = "NOTE")]
    link: Vec<String>,
    /// Notes that name this in their text, outside links and code. A note's filename or path counts in inline code too
    #[arg(long, value_name = "TEXT")]
    mention: Vec<String>,
    /// Notes changed since a date like 2026-12-28, or in the last days, like 7d
    #[arg(long, value_name = "DATE")]
    since: Option<String>,
    /// Put the newest first, ignoring pins and how well a note matches
    #[arg(long, value_parser = ["modified"])]
    sort: Option<String>,
    /// How many notes to list
    #[arg(long, default_value_t = 30)]
    limit: u32,
    /// Show every matching line, not only the first few per note
    #[arg(long)]
    all: bool,
}

#[derive(Args)]
struct LinksArgs {
    /// The note's title, filename or path
    note: String,
    /// Show every line, not only the first few per note
    #[arg(long)]
    all: bool,
}

#[derive(Args)]
struct OpenArgs {
    /// The note's title, filename or path
    note: String,
}

#[derive(Args)]
struct GraphArgs {
    /// List the notes with no links in or out
    #[arg(long, conflicts_with = "broken")]
    orphans: bool,
    /// List only the links to notes that don't exist
    #[arg(long)]
    broken: bool,
}

/// Why a run ended without an answer.
enum Failure {
    Failed(String),
    Usage(String),
}

impl From<CommandError> for Failure {
    fn from(error: CommandError) -> Self {
        // The message can name a file, whose name can hold anything.
        Self::Failed(flat(&error.message))
    }
}

type Answered<T> = Result<T, Failure>;

#[derive(Default)]
struct Answer {
    /// What goes to stdout.
    results: String,
    /// What goes to stderr, for a person or agent and not a parser.
    message: Option<String>,
}

fn config_text(config: &str, key: &str) -> String {
    serde_json::from_str::<Value>(config)
        .ok()
        .and_then(|config| Some(config[key].as_str()?.to_owned()))
        .expect("the bundled config names it")
}

fn version() -> String {
    config_text(include_str!("../../package.json"), "version")
}

/// The app's settings file, where the app's `app_data_dir` puts it.
fn settings_path() -> Option<PathBuf> {
    let identifier = config_text(include_str!("../tauri.conf.json"), "identifier");
    Some(dirs::data_dir()?.join(identifier).join("settings.json"))
}

/// One line of output, whatever a title or a link's name holds.
fn flat(text: &str) -> String {
    text.replace(char::is_control, " ").trim().to_owned()
}

/// `path` without `.` and `..`, read as text since it may not exist.
fn normalized(path: &Path) -> PathBuf {
    let mut kept = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                kept.pop();
            }
            _ => kept.push(part),
        }
    }
    kept
}

/// The notes folder a run reads.
struct Notes {
    all: Vec<NoteMeta>,
    folder: Utf8PathBuf,
    view: ReadView,
}

impl Notes {
    fn open(chosen: Option<PathBuf>) -> Answered<Self> {
        let home = dirs::home_dir();
        let requested = match chosen {
            Some(folder) => folder,
            None => {
                let missing = || Failure::Failed("Your home folder could not be found".into());
                let saved = settings::saved_notes_dir(&settings_path().ok_or_else(missing)?)?;
                crate::notes_dir_or_default(saved, home.as_deref().ok_or_else(missing)?)
            }
        };
        let folder = std::path::absolute(&requested)
            .map_err(|error| Failure::Failed(CommandError::io_reason(&error)))?;
        let folder = Utf8PathBuf::from_path_buf(folder).map_err(|folder| {
            Failure::Failed(format!(
                "The path to the notes folder is not UTF-8 text: {}",
                flat(&folder.display().to_string())
            ))
        })?;
        let shown = flat(folder.as_str());
        if matches!(folder.try_exists(), Ok(false)) {
            return Err(Failure::Failed(format!(
                "There is no notes folder at {shown}. Pass another with --notes."
            )));
        }
        let view = ReadView::of_folder(&folder, home.as_deref())?;
        let all = view.list_notes(&NoteFilters::default())?;
        Ok(Self { all, folder, view })
    }

    fn full_path(&self, path: &str) -> String {
        host_path(&self.folder, path).into_string()
    }

    /// `path` as the index names it, when it is in the notes folder. Only the
    /// file system knows where `..` leads after a link, so a path is read as
    /// text only when nothing is there.
    fn relative(&self, path: &Path) -> Option<String> {
        match (path.canonicalize(), self.folder.canonicalize()) {
            (Ok(path), Ok(folder)) => relative_path(&folder, &path),
            _ => relative_path(&normalized(self.folder.as_std_path()), &normalized(path)),
        }
    }

    /// The note at `path`, or every note whose path differs only by case.
    fn at_path(&self, path: &str) -> Vec<&NoteMeta> {
        if let Some(note) = self.all.iter().find(|note| note.path == path) {
            return vec![note];
        }
        let wanted = path.to_lowercase();
        self.all
            .iter()
            .filter(|note| note.path.to_lowercase() == wanted)
            .collect()
    }

    /// The note `name` is a path, a title or a filename of, in that order.
    /// `None` when there is none, and a failure when several fit.
    fn named(&self, name: &str) -> Answered<Option<&NoteMeta>> {
        let ambiguous = |found: &[&NoteMeta]| {
            let mut paths: Vec<_> = found
                .iter()
                .map(|note| format!("\n  {}", flat(&self.full_path(&note.path))))
                .collect();
            paths.sort();
            Failure::Failed(format!(
                "{} notes are named \"{}\". Use a path:{}",
                found.len(),
                flat(name),
                paths.concat()
            ))
        };
        let here = std::env::current_dir().map(|dir| dir.join(name)).ok();
        for path in here.into_iter().chain([self.folder.join(name).into()]) {
            let Some(relative) = self.relative(&path) else {
                continue;
            };
            match self.at_path(&relative).as_slice() {
                [] => {}
                [note] => return Ok(Some(note)),
                several => return Err(ambiguous(several)),
            }
        }

        let wanted = name.trim().to_lowercase();
        let titled: Vec<_> = self
            .all
            .iter()
            .filter(|note| note.title.to_lowercase() == wanted)
            .collect();
        let fits = if titled.is_empty() {
            self.all
                .iter()
                .filter(|note| {
                    let file = Path::new(&note.path);
                    [file.file_name(), file.file_stem()]
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part.to_str())
                        .any(|part| part.to_lowercase() == wanted)
                })
                .collect()
        } else {
            titled
        };
        match fits.as_slice() {
            [] => Ok(None),
            [note] => Ok(Some(note)),
            several => Err(ambiguous(several)),
        }
    }

    /// A folder as the index names it, or `None` for the notes folder itself.
    fn folder_named(&self, name: &str) -> Answered<Option<String>> {
        let folders = self.view.list_folders()?;
        let relative = self.relative(self.folder.join(name).as_std_path());
        if relative.as_deref() == Some("") {
            return Ok(None);
        }
        relative
            .and_then(|wanted| {
                let lower = wanted.to_lowercase();
                folders
                    .iter()
                    .find(|folder| **folder == wanted)
                    .or_else(|| folders.iter().find(|folder| folder.to_lowercase() == lower))
                    .cloned()
            })
            .map(Some)
            .ok_or_else(|| {
                Failure::Failed(format!(
                    "There is no folder \"{}\" in {}",
                    flat(name),
                    flat(self.folder.as_str())
                ))
            })
    }

    fn note_json(&self, note: &NoteMeta, lines: &[FoundLine]) -> Answered<Value> {
        Ok(json!({
            "created": self.view.utc_time(note.created_at)?,
            "lines": lines
                .iter()
                .map(|line| json!({ "line": line.line, "text": flat(&line.text) }))
                .collect::<Vec<_>>(),
            "modified": self.view.utc_time(note.updated_at)?,
            "path": self.full_path(&note.path),
            "pinned": note.pinned,
            "tags": note.tags,
            "title": flat(&note.title),
        }))
    }

    /// A note's path, then its title, last change and tags.
    fn note_text(&self, note: &NoteMeta) -> Answered<String> {
        let tags = note.tags.iter().map(|tag| format!("  #{}", flat(tag)));
        Ok(format!(
            "{}\n  {}  {}{}\n",
            flat(&self.full_path(&note.path)),
            flat(&note.title),
            self.view.local_date(note.updated_at)?,
            tags.collect::<String>()
        ))
    }
}

fn lines_text(lines: &[FoundLine], all: bool) -> String {
    let shown = if all { lines.len() } else { LINES_SHOWN };
    let mut text: String = lines
        .iter()
        .take(shown)
        .map(|line| format!("    {}: {}\n", line.line, flat(&line.text)))
        .collect();
    if lines.len() > shown {
        let more = lines.len() - shown;
        let noun = if more == 1 { "line" } else { "lines" };
        text.push_str(&format!("    {more} more {noun}, shown with --all\n"));
    }
    text
}

/// A JSON array with one row per line, so part of it still reads.
fn json_text(rows: &[Value]) -> String {
    let rows: Vec<_> = rows.iter().map(Value::to_string).collect();
    if rows.is_empty() {
        "[]\n".into()
    } else {
        format!("[\n{}\n]\n", rows.join(",\n"))
    }
}

/// The start of `--since`, in Unix milliseconds.
fn since(view: &ReadView, value: &str) -> Answered<i64> {
    let days: Option<u32> = value.strip_suffix('d').and_then(|days| days.parse().ok());
    let start = match days {
        Some(days) => {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| Failure::Failed("The system clock is set before 1970".into()))?
                .as_millis() as i64;
            Some(now - i64::from(days) * DAY_MILLIS)
        }
        None => view.day_start(value)?,
    };
    start.ok_or_else(|| {
        Failure::Usage(format!(
            "\"{}\" is not a date. Use one like 2026-12-28, or days like 7d.",
            flat(value)
        ))
    })
}

/// What to try after a search that found nothing.
fn next_step(args: &SearchArgs, text: &str, notes: &Notes) -> String {
    if notes.all.is_empty() {
        return format!("There are no notes in {}.", flat(notes.folder.as_str()));
    }
    let written_filter = [
        ("tag:", "--tag"),
        ("path:", "--folder"),
        ("folder:", "--folder"),
        ("link:", "--link"),
        ("mention:", "--mention"),
    ]
    .into_iter()
    .find(|(written, _)| {
        text.split_whitespace()
            .any(|word| word.trim_start_matches('-').starts_with(written))
    });
    let filtered = !(args.tag.is_empty()
        && args.folder.is_empty()
        && args.link.is_empty()
        && args.mention.is_empty()
        && args.since.is_none());
    if let Some((written, flag)) = written_filter {
        format!("{written} is not read in a search. Use {flag} instead.")
    } else if text.split_whitespace().count() > 1 && !text.contains(" OR ") {
        "Try fewer words, or OR between them.".into()
    } else if filtered {
        "Try fewer filters.".into()
    } else {
        "Try another word.".into()
    }
}

fn searched_for(args: &SearchArgs, text: &str) -> String {
    let filters = [
        ("--tag", &args.tag),
        ("--folder", &args.folder),
        ("--link", &args.link),
        ("--mention", &args.mention),
    ];
    let filters = filters.into_iter().flat_map(|(flag, values)| {
        values
            .iter()
            .map(move |value| format!("{flag} \"{}\"", flat(value)))
    });
    let since = args.since.iter().map(|since| format!("--since {since}"));
    (!text.is_empty())
        .then(|| flat(text))
        .into_iter()
        .chain(filters)
        .chain(since)
        .collect::<Vec<_>>()
        .join(" ")
}

fn library_search(args: &SearchArgs, text: &str, notes: &Notes) -> Answered<LibrarySearch> {
    let mut search = LibrarySearch {
        limit: Some(args.limit),
        mentioning: args
            .mention
            .iter()
            .map(|phrase| phrase.trim().to_owned())
            .collect(),
        newest_first: args.sort.is_some(),
        since: args
            .since
            .as_deref()
            .map(|value| since(&notes.view, value))
            .transpose()?,
        text: text.to_owned(),
        ..LibrarySearch::default()
    };
    for tag in &args.tag {
        let tag = tag.trim_start_matches('#').trim().to_lowercase();
        search.filters.push(SearchFilter::Tag(tag));
    }
    for folder in &args.folder {
        let folder = notes.folder_named(folder)?.map(SearchFilter::Folder);
        search.filters.extend(folder);
    }
    for link in &args.link {
        match notes.named(link)? {
            Some(note) => search.linking_to.push(note.path.clone()),
            None => search
                .filters
                .push(SearchFilter::Link(link.trim().to_owned())),
        }
    }
    Ok(search)
}

fn search(args: &SearchArgs, notes: &Notes, json: bool) -> Answered<Answer> {
    let text = args.text.join(" ").replace(LEFT_OUT, "");
    let found = notes.view.search(&library_search(args, &text, notes)?)?;
    let results = if json {
        let rows: Vec<_> = found
            .notes
            .iter()
            .map(|found| notes.note_json(&found.note, &found.lines))
            .collect::<Answered<_>>()?;
        json_text(&rows)
    } else {
        found
            .notes
            .iter()
            .map(|found| {
                let lines = lines_text(&found.lines, args.all);
                Ok(notes.note_text(&found.note)? + &lines)
            })
            .collect::<Answered<_>>()?
    };
    let message = if found.total == 0 {
        let wanted = searched_for(args, &text);
        let next = next_step(args, &text, notes);
        Some(if wanted.is_empty() {
            next
        } else {
            format!("No notes match {wanted}. {next}")
        })
    } else {
        (found.total > found.notes.len()).then(|| {
            format!(
                "{} of {} shown. Add --tag or raise --limit.",
                found.notes.len(),
                found.total
            )
        })
    };
    Ok(Answer { message, results })
}

/// Refuse a search that cannot mean anything, before reading any note.
fn check_search(args: &SearchArgs) -> Answered<()> {
    let text = args.text.join(" ").replace(LEFT_OUT, "");
    if !args.text.is_empty() && !has_search_words(&text) {
        return Err(Failure::Usage(
            "The search has no letter or digit in it. Leave the text out to list every note."
                .into(),
        ));
    }
    for (flag, values) in [
        ("--tag", &args.tag),
        ("--folder", &args.folder),
        ("--link", &args.link),
        ("--mention", &args.mention),
    ] {
        if values
            .iter()
            .any(|value| value.trim_start_matches('#').trim().is_empty())
        {
            return Err(Failure::Usage(format!("{flag} needs a value")));
        }
    }
    Ok(())
}

/// A row of the graph: one way two notes connect, or a link to a missing note.
struct Row {
    from: String,
    kind: &'static str,
    lines: Vec<FoundLine>,
    to: String,
}

impl Row {
    fn json(&self) -> Value {
        json!({
            "from": self.from,
            "kind": self.kind,
            "lines": self
                .lines
                .iter()
                .map(|line| json!({ "line": line.line, "text": flat(&line.text) }))
                .collect::<Vec<_>>(),
            "to": self.to,
        })
    }

    fn text(&self) -> String {
        let numbers: Vec<_> = self
            .lines
            .iter()
            .map(|line| line.line.to_string())
            .collect();
        let from = flat(&self.from);
        let to = flat(&self.to);
        format!("{}\t{from}\t{to}\t{}\n", self.kind, numbers.join(","))
    }
}

/// Each line once, though a line can connect two notes twice.
fn distinct_lines(lines: &[ConnectionLine]) -> Vec<FoundLine> {
    let mut distinct: Vec<_> = lines
        .iter()
        .map(|line| FoundLine {
            line: line.line,
            text: line.context.clone(),
        })
        .collect();
    distinct.dedup_by_key(|line| line.line);
    distinct
}

fn rows(notes: &Notes, graph: &NoteGraph) -> Vec<Row> {
    let connected = graph.connections.iter().map(|connection| Row {
        from: notes.full_path(&connection.from),
        kind: match connection.kind {
            ConnectionKind::Link => "link",
            ConnectionKind::Mention => "mention",
        },
        lines: distinct_lines(&connection.lines),
        to: notes.full_path(&connection.to),
    });
    let missing = graph.missing.iter().map(|missing| Row {
        from: notes.full_path(&missing.from),
        kind: "missing",
        lines: distinct_lines(&missing.lines),
        to: missing.name.clone(),
    });
    connected.chain(missing).collect()
}

fn links(args: &LinksArgs, notes: &Notes, json: bool) -> Answered<Answer> {
    let name = args.note.replace(LEFT_OUT, "");
    let note = notes.named(&name)?.ok_or_else(|| {
        Failure::Failed(format!(
            "No note is named \"{}\". Find it with notras search.",
            flat(&name)
        ))
    })?;
    let path = notes.full_path(&note.path);
    let rows = rows(notes, &notes.view.graph()?.around(&note.path));
    let message = rows
        .is_empty()
        .then(|| format!("Nothing links to or mentions {}.", flat(&note.title)));
    if json {
        let rows: Vec<_> = rows.iter().map(Row::json).collect();
        return Ok(Answer {
            message,
            results: json_text(&rows),
        });
    }

    let mut results = format!("{}\n", flat(&path));
    for (heading, kind, incoming) in [
        ("links here", "link", true),
        ("mentioned in", "mention", true),
        ("links to", "link", false),
        ("mentions", "mention", false),
        ("links to no note", "missing", false),
    ] {
        let section: Vec<_> = rows
            .iter()
            .filter(|row| row.kind == kind && (row.from != path) == incoming)
            .collect();
        if section.is_empty() {
            continue;
        }
        results.push_str(&format!("\n{heading} ({})\n", section.len()));
        for row in section {
            let other = if incoming { &row.from } else { &row.to };
            results.push_str(&format!("  {}\n", flat(other)));
            results.push_str(&lines_text(&row.lines, args.all));
        }
    }
    Ok(Answer { message, results })
}

fn orphans(notes: &Notes, graph: &NoteGraph, json: bool) -> Answered<Answer> {
    let linked: HashSet<&str> = graph
        .connections
        .iter()
        .filter(|connection| connection.kind == ConnectionKind::Link)
        .flat_map(|connection| [connection.from.as_str(), connection.to.as_str()])
        .chain(graph.missing.iter().map(|missing| missing.from.as_str()))
        .collect();
    let alone: Vec<_> = notes
        .all
        .iter()
        .filter(|note| !linked.contains(note.path.as_str()))
        .collect();
    let results = if json {
        let rows: Vec<_> = alone
            .iter()
            .map(|note| notes.note_json(note, &[]))
            .collect::<Answered<_>>()?;
        json_text(&rows)
    } else {
        alone
            .iter()
            .map(|note| notes.note_text(note))
            .collect::<Answered<_>>()?
    };
    Ok(Answer {
        message: alone
            .is_empty()
            .then(|| "Every note has a link in or out.".into()),
        results,
    })
}

fn graph(args: &GraphArgs, notes: &Notes, json: bool) -> Answered<Answer> {
    if notes.all.is_empty() {
        return Ok(Answer {
            message: Some(format!(
                "There are no notes in {}.",
                flat(notes.folder.as_str())
            )),
            results: if json { json_text(&[]) } else { String::new() },
        });
    }
    let graph = notes.view.graph()?;
    if args.orphans {
        return orphans(notes, &graph, json);
    }
    let mut rows = rows(notes, &graph);
    if args.broken {
        rows.retain(|row| row.kind == "missing");
    }
    let results = if json {
        json_text(&rows.iter().map(Row::json).collect::<Vec<_>>())
    } else {
        rows.iter().map(Row::text).collect()
    };
    let message = rows.is_empty().then(|| {
        if args.broken {
            "Every link leads to a note.".into()
        } else {
            "No notes connect.".into()
        }
    });
    Ok(Answer { message, results })
}

/// What starts the app that `command` ships with and opens `note` in it.
fn app_launch(command: &Path, note: &str) -> Answered<std::process::Command> {
    let missing = || Failure::Failed("The notras app is not beside this command".into());
    // macOS opens a file through the app's bundle, which also reaches a
    // running app. A program started straight from a terminal would ask for
    // folder access in the terminal's name.
    if cfg!(target_os = "macos") {
        let bundle = command
            .ancestors()
            .nth(3)
            .filter(|bundle| bundle.extension().is_some_and(|kind| kind == "app"))
            .ok_or_else(missing)?;
        let mut launch = std::process::Command::new("open");
        launch.arg("-a").arg(bundle).arg(note);
        return Ok(launch);
    }
    let app = command.with_file_name(format!("notras-app{}", std::env::consts::EXE_SUFFIX));
    if !app.is_file() {
        return Err(missing());
    }
    let mut launch = std::process::Command::new(app);
    launch.arg(note);
    Ok(launch)
}

fn open_in_app(args: &OpenArgs, notes: &Notes) -> Answered<Answer> {
    let name = args.note.replace(LEFT_OUT, "");
    let note = notes.named(&name)?.ok_or_else(|| {
        Failure::Failed(format!(
            "No note is named \"{}\". Find it with notras search.",
            flat(&name)
        ))
    })?;
    let io_failure = |error: std::io::Error| Failure::Failed(CommandError::io_reason(&error));
    let command = std::env::current_exe()
        .and_then(|command| command.canonicalize())
        .map_err(io_failure)?;
    let mut launch = app_launch(&command, &notes.full_path(&note.path))?;
    if cfg!(target_os = "macos") {
        let opened = launch.output().map_err(io_failure)?;
        if !opened.status.success() {
            let report = String::from_utf8_lossy(&opened.stderr);
            // `open` has a sentence for most failures and an error number for
            // the rest.
            let numbered = [" with error -", ", error="]
                .iter()
                .any(|mark| report.contains(mark));
            return Err(Failure::Failed(if numbered {
                "macOS could not start the notras app".into()
            } else {
                flat(&report)
            }));
        }
    } else {
        // A group of its own, so ^C in the terminal that ran a script with
        // this command in it does not end the app.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut launch, 0);
        launch
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(io_failure)?;
    }
    Ok(Answer::default())
}

/// Mark each search word that starts with one dash, unless it is the value of
/// the flag before it.
fn mark_left_out_words(args: impl Iterator<Item = OsString>) -> Vec<OsString> {
    let command = Cli::command();
    let takes_value: HashSet<String> = command
        .get_subcommands()
        .chain([&command])
        .flat_map(clap::Command::get_arguments)
        .filter(|arg| arg.get_action().takes_values())
        .filter_map(|arg| Some(format!("--{}", arg.get_long()?)))
        .collect();
    let mut after_flag = false;
    args.map(|arg| {
        let is_value = after_flag;
        let text = arg.to_str().unwrap_or_default();
        after_flag = !is_value && takes_value.contains(text);
        let one_dash = text.len() > 1 && text.starts_with('-') && !text.starts_with("--");
        if one_dash && !is_value && !matches!(text, "-h" | "-V") {
            format!("{LEFT_OUT}{text}").into()
        } else {
            arg
        }
    })
    .collect()
}

/// clap's report as one sentence, without its usage block.
fn usage_failure(error: &clap::Error) -> Failure {
    let report = error.to_string().replace(LEFT_OUT, "");
    let first = report.split("\n\n").next().unwrap_or_default();
    let reason = first.trim_start_matches("error: ").split_whitespace();
    let mut reason = reason.collect::<Vec<_>>().join(" ");
    if let Some(initial) = reason.get_mut(..1) {
        initial.make_ascii_uppercase();
    }
    Failure::Usage(format!("{reason}. See notras --help."))
}

fn answer(args: impl Iterator<Item = OsString>) -> Answered<Answer> {
    use clap::error::ErrorKind::{
        DisplayHelp, DisplayHelpOnMissingArgumentOrSubcommand, DisplayVersion,
    };

    let parsed = Cli::command()
        .version(version())
        .try_get_matches_from(mark_left_out_words(args))
        .and_then(|matches| <Cli as clap::FromArgMatches>::from_arg_matches(&matches));
    let cli = match parsed {
        Ok(cli) => cli,
        Err(error)
            if matches!(
                error.kind(),
                DisplayHelp | DisplayHelpOnMissingArgumentOrSubcommand | DisplayVersion
            ) =>
        {
            return Ok(Answer {
                message: None,
                results: error.to_string(),
            });
        }
        Err(error) => return Err(usage_failure(&error)),
    };
    if let Command::Search(search_args) = &cli.command {
        check_search(search_args)?;
    }
    let notes = Notes::open(cli.notes)?;
    match &cli.command {
        Command::Search(search_args) => search(search_args, &notes, cli.json),
        Command::Links(links_args) => links(links_args, &notes, cli.json),
        Command::Graph(graph_args) => graph(graph_args, &notes, cli.json),
        Command::Open(open_args) => open_in_app(open_args, &notes),
    }
}

/// Run the `notras` command with this process's arguments. Exits 0 when it
/// answered, 1 when it could not and 2 when it was asked wrongly.
pub fn run() -> ExitCode {
    let (message, code) = match answer(std::env::args_os()) {
        Ok(Answer { message, results }) => {
            let mut stdout = io::stdout().lock();
            let written = stdout
                .write_all(results.as_bytes())
                .and_then(|()| stdout.flush());
            match written {
                Ok(()) => (message, 0),
                // The reader has what it wanted, as `head` does.
                Err(error) if error.kind() == io::ErrorKind::BrokenPipe => (None, 0),
                Err(error) => (Some(CommandError::io_reason(&error)), 1),
            }
        }
        Err(Failure::Failed(reason)) => (Some(reason), 1),
        Err(Failure::Usage(reason)) => (Some(reason), 2),
    };
    if let Some(message) = message {
        // Nothing is left to report a closed stderr to.
        let _ = writeln!(io::stderr(), "{message}");
    }
    ExitCode::from(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn should_open_a_note_through_the_bundle_the_command_sits_in() {
        let command = Path::new("/Applications/notras.app/Contents/MacOS/notras");

        let Ok(launch) = app_launch(command, "/notes/tea.md") else {
            panic!("a command in a bundle has an app to open");
        };

        assert_eq!(launch.get_program(), "open");
        assert_eq!(
            launch.get_args().collect::<Vec<_>>(),
            ["-a", "/Applications/notras.app", "/notes/tea.md"]
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn should_open_a_note_with_the_app_beside_the_command() {
        let folder = tempfile::tempdir().unwrap();
        let app = folder
            .path()
            .join(format!("notras-app{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&app, "").unwrap();

        let Ok(launch) = app_launch(&folder.path().join("notras"), "/notes/tea.md") else {
            panic!("a command with the app beside it has an app to start");
        };

        assert_eq!(launch.get_program(), app.as_os_str());
        assert_eq!(launch.get_args().collect::<Vec<_>>(), ["/notes/tea.md"]);
    }
}

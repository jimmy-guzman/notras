use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::{
    frontmatter, images::is_image_path, index, markdown, markdown::Phrase, queries::NoteMeta,
};

#[derive(Clone, Debug, Deserialize)]
pub struct NoteLink {
    /// The byte in `context` where the link starts.
    pub at: usize,
    pub context: String,
    pub kind: String,
    pub line: usize,
    pub path: String,
    /// The byte in the whole line as shown where the link starts, which orders
    /// it on its line. `at` cannot, since each context is cut on its own.
    pub shown_at: usize,
    pub target: String,
}

#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionKind {
    /// Written as a link.
    Link,
    /// A note's title in another note's prose, or its filename or path there
    /// or in inline code.
    Mention,
}

/// A line of a note that connects it to another.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
pub struct ConnectionLine {
    /// Where the link or mention starts in `context`, in UTF-16 code units,
    /// which is how the webview indexes a string.
    pub at: usize,
    pub context: String,
    pub line: usize,
    /// The byte in the whole line as shown, for ordering.
    #[serde(skip)]
    pub(crate) shown_at: usize,
}

/// Every line on which one note connects to another in one way.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
pub struct Connection {
    pub from: String,
    pub kind: ConnectionKind,
    /// In reading order, and never empty.
    pub lines: Vec<ConnectionLine>,
    pub to: String,
}

/// A link to a note nobody has written.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
pub struct MissingNote {
    pub from: String,
    /// In reading order, and never empty.
    pub lines: Vec<ConnectionLine>,
    /// The target as written, before any alias.
    pub name: String,
}

/// Notes and how they connect. Everything that shows links reads this.
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[derive(Clone, Debug, Serialize)]
pub struct NoteGraph {
    /// By the path of `from`, its links before its mentions, each in the order
    /// the note first makes them. One per pair, direction and kind.
    pub connections: Vec<Connection>,
    pub missing: Vec<MissingNote>,
    pub notes: Vec<NoteMeta>,
}

impl NoteGraph {
    /// The part of the graph that touches the note at `path`: the note, the
    /// notes it connects with, and the links it leaves unanswered.
    pub fn around(mut self, path: &str) -> Self {
        self.connections
            .retain(|connection| connection.from == path || connection.to == path);
        self.missing.retain(|missing| missing.from == path);
        let near: HashSet<&str> = self
            .connections
            .iter()
            .flat_map(|connection| [connection.from.as_str(), connection.to.as_str()])
            .chain([path])
            .collect();
        self.notes.retain(|note| near.contains(note.path.as_str()));
        self
    }
}

fn folder(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

/// What names the note at `path` as a file: its path, and its filename where
/// a folder holds it. Outside a folder the path is the filename.
pub(crate) fn file_phrases(path: &str) -> impl Iterator<Item = Phrase<'_>> {
    let name = path.rsplit_once('/').map(|(_, name)| Phrase::File(name));
    name.into_iter().chain([Phrase::Path(path)])
}

fn escaped_byte(bytes: &[u8]) -> Option<u8> {
    if bytes.first() != Some(&b'%') {
        return None;
    }
    let high = (*bytes.get(1)? as char).to_digit(16)?;
    let low = (*bytes.get(2)? as char).to_digit(16)?;
    Some((high * 16 + low) as u8)
}

// mdurl replaces each byte of an invalid scalar separately, but consumes a
// structurally complete sequence together. Rust's lossy decoder groups them differently.
fn decode_run(bytes: &[u8], kept: &[u8]) -> String {
    let mut decoded = String::new();
    let mut at = 0;
    while at < bytes.len() {
        let first = bytes[at];
        if first < 0x80 {
            if kept.contains(&first) {
                decoded.push_str(&format!("%{first:02X}"));
            } else {
                decoded.push(first as char);
            }
            at += 1;
            continue;
        }
        let (length, mask, minimum) = match first {
            0xc0..=0xdf => (2, 0x1f, 0x80),
            0xe0..=0xef => (3, 0x0f, 0x800),
            0xf0..=0xf7 => (4, 0x07, 0x10000),
            _ => (1, 0, 0),
        };
        let sequence = bytes
            .get(at..at + length)
            .filter(|seq| length > 1 && seq[1..].iter().all(|byte| byte & 0xc0 == 0x80));
        if let Some(sequence) = sequence {
            let scalar = sequence[1..]
                .iter()
                .fold(u32::from(first & mask), |n, byte| {
                    (n << 6) | u32::from(byte & 0x3f)
                });
            if let Some(ch) = char::from_u32(scalar).filter(|_| scalar >= minimum) {
                decoded.push(ch);
            } else {
                decoded.extend(std::iter::repeat_n('\u{fffd}', length));
            }
            at += length;
        } else {
            decoded.push('\u{fffd}');
            at += 1;
        }
    }
    decoded
}

fn decode_destination(input: &str, kept: &[u8]) -> String {
    let mut decoded = String::new();
    let mut at = 0;
    while at < input.len() {
        if escaped_byte(&input.as_bytes()[at..]).is_some() {
            let mut run = Vec::new();
            while let Some(byte) = escaped_byte(&input.as_bytes()[at..]) {
                run.push(byte);
                at += 3;
            }
            decoded.push_str(&decode_run(&run, kept));
        } else {
            let ch = input[at..].chars().next().expect("at is before the end");
            decoded.push(ch);
            at += ch.len_utf8();
        }
    }
    decoded
}

/// The escapes mdurl leaves in place, so a note link resolves here the way
/// the editor resolves it.
const LINK_ESCAPES_KEPT: &[u8] = b";/?:@&=+$,#";

pub fn resolve_path(destination: &str, from: &str) -> Option<String> {
    fold_destination(destination, from, LINK_ESCAPES_KEPT)
}

/// A file destination folded onto the note's folder, decoded whole.
///
/// An attachment path is encoded whole on the way in, so decoding whole here
/// lets `%23` reach the `#` in the name on disk.
pub fn resolve_file_path(destination: &str, from: &str) -> Option<String> {
    fold_destination(destination, from, b"")
}

/// A file destination without its fragment or query, decoded whole.
pub(crate) fn bare_file_destination(destination: &str) -> String {
    decode_destination(
        destination.split(['#', '?']).next().unwrap_or_default(),
        b"",
    )
}

fn fold_destination(destination: &str, from: &str, kept: &[u8]) -> Option<String> {
    let bare = decode_destination(
        destination.split(['#', '?']).next().unwrap_or_default(),
        kept,
    );
    let mut segments = Vec::new();
    for segment in folder(from).split('/').chain(bare.split('/')) {
        match segment {
            "" | "." => (),
            ".." => {
                segments.pop()?;
            }
            part => segments.push(part),
        }
    }
    Some(segments.join("/"))
}

pub struct Resolver<'a> {
    by_name: HashMap<String, Vec<&'a NoteMeta>>,
    by_path: HashMap<&'a str, &'a NoteMeta>,
    by_phrase: HashMap<Phrase<'a>, Vec<&'a NoteMeta>>,
    by_lower_path: HashMap<String, &'a NoteMeta>,
}

impl<'a> Resolver<'a> {
    pub fn new(notes: &'a [NoteMeta]) -> Self {
        let mut by_name: HashMap<String, Vec<&NoteMeta>> = HashMap::new();
        let mut by_phrase: HashMap<Phrase, Vec<&NoteMeta>> = HashMap::new();
        for note in notes {
            let title = note.title.to_lowercase();
            let stem = markdown::title_of(&note.path).to_lowercase();
            if stem != title {
                by_name.entry(stem).or_default().push(note);
            }
            by_name.entry(title).or_default().push(note);
            for phrase in file_phrases(&note.path).chain([Phrase::Title(&note.title)]) {
                by_phrase.entry(phrase).or_default().push(note);
            }
        }
        Self {
            by_name,
            by_phrase,
            by_path: notes
                .iter()
                .map(|note| (note.path.as_str(), note))
                .collect(),
            by_lower_path: notes
                .iter()
                .map(|note| (note.path.to_lowercase(), note))
                .collect(),
        }
    }

    /// The note titled or named `name`, preferring a title, then a note in
    /// `from`'s folder, then path order.
    fn named(&self, name: &str, from: &str) -> Option<&'a NoteMeta> {
        let wanted = name.trim_matches(frontmatter::is_space).to_lowercase();
        self.by_name
            .get(&wanted)?
            .iter()
            .copied()
            .min_by_key(|note| {
                (
                    note.title.to_lowercase() != wanted,
                    folder(&note.path) != folder(from),
                    &note.path,
                )
            })
    }

    /// Every note `phrase` is exactly the title of, or the filename in a
    /// folder, or the path.
    fn mentioned<'s>(&'s self, phrase: Phrase<'s>) -> impl Iterator<Item = &'a NoteMeta> + 's {
        self.by_phrase.get(&phrase).into_iter().flatten().copied()
    }

    pub fn resolve(&self, link: &NoteLink) -> Option<&'a NoteMeta> {
        match link.kind.as_str() {
            // The whole name first, so a title holding `#` keeps its links,
            // then the name before each `#` from the last, so
            // `C# tips#Overview` finds `C# tips`. An image's name is never
            // cut: `shot #1.png` is the image, not a heading in `shot`.
            "wikilink" => self.named(&link.target, &link.path).or_else(|| {
                if is_image_path(link.target.trim_matches(frontmatter::is_space)) {
                    return None;
                }
                link.target
                    .rmatch_indices('#')
                    .find_map(|(at, _)| self.named(&link.target[..at], &link.path))
            }),
            "link" => {
                let joined = resolve_path(&link.target, &link.path)?;
                self.by_path
                    .get(joined.as_str())
                    .or_else(|| self.by_lower_path.get(&joined.to_lowercase()))
                    .copied()
            }
            _ => None,
        }
    }
}

fn connection_line(line: usize, context: &str, at: usize, shown_at: usize) -> ConnectionLine {
    ConnectionLine {
        at: context[..at].encode_utf16().count(),
        context: context.to_owned(),
        line,
        shown_at,
    }
}

/// Lines gathered under what they share, in the order each key first appears.
struct Gathered<K> {
    at: HashMap<K, usize>,
    groups: Vec<(K, Vec<ConnectionLine>)>,
}

impl<K: Clone + Eq + std::hash::Hash> Gathered<K> {
    fn new() -> Self {
        Self {
            at: HashMap::new(),
            groups: Vec::new(),
        }
    }

    fn add(&mut self, key: K, line: ConnectionLine) {
        let group = *self.at.entry(key.clone()).or_insert_with(|| {
            self.groups.push((key, Vec::new()));
            self.groups.len() - 1
        });
        self.groups[group].1.push(line);
    }
}

/// How `notes` connect, from their links and mentions, each by path and in
/// reading order. A mention connects to every other note its phrase names.
pub fn graph(notes: &[NoteMeta], links: &[NoteLink], mentions: &[index::Mention]) -> NoteGraph {
    let resolver = Resolver::new(notes);
    let mut connected = Gathered::new();
    let mut missing = Gathered::new();
    let line_of =
        |link: &NoteLink| connection_line(link.line, &link.context, link.at, link.shown_at);

    for link in links {
        if let Some(note) = resolver.resolve(link) {
            if note.path != link.path {
                let key = (link.path.as_str(), note.path.as_str(), ConnectionKind::Link);
                connected.add(key, line_of(link));
            }
            continue;
        }
        // An image is a file the link shows, `[[#heading]]` points into the
        // note itself, and a destination leads out of the library: none is a
        // note waiting to be written.
        let image = is_image_path(link.target.trim_matches(frontmatter::is_space));
        let heading = link.target.starts_with('#');
        if !image && !heading && link.kind != "destination" {
            let key = (link.path.as_str(), link.target.as_str());
            missing.add(key, line_of(link));
        }
    }
    for mention in mentions {
        for note in resolver
            .mentioned(mention.phrase)
            .filter(|note| note.path != mention.path)
        {
            let key = (
                mention.path.as_str(),
                note.path.as_str(),
                ConnectionKind::Mention,
            );
            let line =
                connection_line(mention.line, &mention.context, mention.at, mention.shown_at);
            connected.add(key, line);
        }
    }

    let mut connections: Vec<_> = connected
        .groups
        .into_iter()
        .map(|((from, to, kind), lines)| Connection {
            from: from.to_owned(),
            kind,
            lines,
            to: to.to_owned(),
        })
        .collect();
    connections.sort_by(|left, right| left.from.cmp(&right.from));
    let missing = missing
        .groups
        .into_iter()
        .map(|((from, name), lines)| MissingNote {
            from: from.to_owned(),
            lines,
            name: name.to_owned(),
        })
        .collect();

    NoteGraph {
        connections,
        missing,
        notes: notes.to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    /// The notes connected with one another way, as the recorded cases list
    /// them: each once, with the lines of its links and mentions together.
    fn related(graph: &NoteGraph, near: impl Fn(&Connection) -> Option<&str>) -> Value {
        let mut rows: Vec<(&str, Vec<&ConnectionLine>)> = Vec::new();
        for connection in &graph.connections {
            let Some(path) = near(connection) else {
                continue;
            };
            match rows.iter_mut().find(|(known, _)| *known == path) {
                Some((_, lines)) => lines.extend(&connection.lines),
                None => rows.push((path, connection.lines.iter().collect())),
            }
        }
        json!(rows
            .into_iter()
            .map(|(path, mut lines)| {
                lines.sort_by_key(|line| line.line);
                let note = graph.notes.iter().find(|note| note.path == path);
                json!({ "lines": lines, "note": note })
            })
            .collect::<Vec<_>>())
    }

    #[test]
    fn should_preserve_the_recorded_links_and_mentions() {
        for source in [
            include_str!("../../../fixtures/graph-queries.json"),
            include_str!("../../../fixtures/links-queries.json"),
        ] {
            let cases: Vec<Value> = serde_json::from_str(source).unwrap();
            for case in cases {
                let args = &case["args"];
                let path = args[0].as_str().unwrap();
                let links: Vec<NoteLink> = serde_json::from_value(args[1].clone()).unwrap();
                let notes: Vec<NoteMeta> = serde_json::from_value(args[2].clone()).unwrap();
                let title = notes
                    .iter()
                    .find(|note| note.path == path)
                    .map_or(String::new(), |note| note.title.clone());
                let mentions: Vec<index::Mention> = args[3]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| index::Mention {
                        at: row["at"].as_u64().unwrap() as usize,
                        context: row["context"].as_str().unwrap().to_owned(),
                        line: row["line"].as_u64().unwrap() as usize,
                        path: row["path"].as_str().unwrap().to_owned(),
                        phrase: Phrase::Title(&title),
                        shown_at: row["at"].as_u64().unwrap() as usize,
                    })
                    .collect();
                let part = graph(&notes, &links, &mentions).around(path);
                let incoming = related(&part, |connection| {
                    (connection.to == path).then_some(&connection.from)
                });
                let actual = match case["operation"].as_str().unwrap() {
                    "graphOf" => json!({
                        "dangling": part.missing.iter().map(|missing| &missing.name).collect::<Vec<_>>(),
                        "incoming": incoming,
                        "outgoing": related(&part, |connection| {
                            (connection.from == path).then_some(&connection.to)
                        }),
                    }),
                    "mentionsOf" => incoming,
                    operation => panic!("unknown fixture operation: {operation}"),
                };
                assert_eq!(actual, case["expected"], "{case}");
            }
        }
    }

    #[test]
    fn should_choose_duplicate_titles_in_unicode_scalar_path_order() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/note-queries.json")).unwrap();
        for case in fixture["titles"].as_array().unwrap() {
            let mut notes: Vec<NoteMeta> = case["notes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|note| NoteMeta {
                    created_at: 0,
                    folder: folder(note["path"].as_str().unwrap()).into(),
                    matched_path: None,
                    path: note["path"].as_str().unwrap().into(),
                    pinned: false,
                    snippet: None,
                    tags: vec![],
                    title: note["title"].as_str().unwrap().into(),
                    updated_at: 0,
                })
                .collect();
            let link = NoteLink {
                at: 0,
                context: String::new(),
                kind: "wikilink".into(),
                line: 1,
                path: case["from"].as_str().unwrap().into(),
                shown_at: 0,
                target: case["target"].as_str().unwrap().into(),
            };
            assert_eq!(
                json!(Resolver::new(&notes).resolve(&link).map(|note| &note.path)),
                case["expected"]
            );
            notes.reverse();
            assert_eq!(
                json!(Resolver::new(&notes).resolve(&link).map(|note| &note.path)),
                case["expected"]
            );
        }
    }

    #[test]
    fn should_leave_an_image_and_a_heading_out_of_the_links_with_no_note() {
        let link = |target: &str| NoteLink {
            at: 0,
            context: String::new(),
            kind: "wikilink".into(),
            line: 1,
            path: "a.md".into(),
            shown_at: 0,
            target: target.into(),
        };

        let found = graph(
            &[],
            &[
                link("photo.png"),
                link(" Cover.JPG "),
                link("#Part"),
                link("Nowhere"),
            ],
            &[],
        );

        assert_eq!(
            found
                .missing
                .iter()
                .map(|missing| missing.name.as_str())
                .collect::<Vec<_>>(),
            ["Nowhere"]
        );
    }

    #[test]
    fn should_decode_relative_paths_like_the_editor_including_malformed_escapes() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/note-queries.json")).unwrap();
        for case in fixture["paths"].as_array().unwrap() {
            assert_eq!(
                json!(resolve_path(
                    case["destination"].as_str().unwrap(),
                    case["from"].as_str().unwrap()
                )),
                case["expected"],
                "{case}"
            );
        }
    }
}

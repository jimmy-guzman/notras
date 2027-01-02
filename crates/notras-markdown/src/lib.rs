//! Reads a note's Markdown into one syntax tree, for the editor and the index.
//!
//! The tree is the note as the app shows it: comrak's reading of GitHub
//! Flavored Markdown, wikilinks and embeds, with the app's own rules applied.

mod html;
mod words;

use comrak::arena_tree::NodeEdge;
use comrak::nodes::{
    ListDelimType, ListType, Node, NodeHtmlBlock, NodeValue, Sourcepos, TableAlignment,
};
use comrak::{parse_document, Arena, Options};
use serde::Serialize;
use std::ops::Range;

/// A node with where its source sits in the Markdown: in bytes from [`read`],
/// and in UTF-16 code units, as JavaScript indexes a string, from
/// [`read_in_utf16`].
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct Spanned<T> {
    pub end: u32,
    #[serde(flatten)]
    pub node: T,
    pub start: u32,
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Inline {
    Code {
        /// The code on the lines the source writes it on.
        lines: String,
        /// The code the app shows: `lines` less a line ending that pads both
        /// ends, which Markdown leaves out as it does a space there.
        literal: String,
    },
    Emph {
        inlines: Vec<Spanned<Inline>>,
    },
    /// A tag, or a pair of tags with what sits between them, which the app
    /// shows as written.
    HtmlInline {
        /// Whether the app draws the tag as an image: one complete `<img>`
        /// carrying only `src`, `alt`, `title` and a whole positive `width`.
        image: bool,
        /// A pair's two tags and what sits between them, and nothing for a
        /// lone tag.
        inlines: Vec<Spanned<Inline>>,
        literal: String,
    },
    Image {
        alt: String,
        title: String,
        url: String,
    },
    LineBreak,
    Link {
        inlines: Vec<Spanned<Inline>>,
        title: String,
        url: String,
    },
    SoftBreak,
    Strikethrough {
        inlines: Vec<Spanned<Inline>>,
    },
    Strong {
        inlines: Vec<Spanned<Inline>>,
    },
    Text {
        /// The words the text shows. A named character reference other than
        /// `lt`, `gt`, `quot` and `amp` stays as written.
        literal: String,
    },
    /// A `[[title]]`, or an `![[title]]` embed, whose title reads back whole.
    /// Any other is text.
    WikiLink {
        embed: bool,
        /// What the brackets hold, with the pipe a table cell writes as `\|`.
        title: String,
    },
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct Item {
    pub blocks: Vec<Spanned<Block>>,
    /// Whether the checkbox is ticked, for an item written with one.
    pub checked: Option<bool>,
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum Alignment {
    Center,
    Left,
    None,
    Right,
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct Cell {
    pub inlines: Vec<Spanned<Inline>>,
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct Row {
    pub cells: Vec<Spanned<Cell>>,
    pub header: bool,
}

/// The marker a quote opens on as a callout, `[!NOTE]`.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
pub struct Callout {
    /// The callout's type, in lowercase.
    pub kind: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "bindings", derive(specta::Type))]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Block {
    BlockQuote {
        /// What the quote holds, less the marker's line of a callout.
        blocks: Vec<Spanned<Block>>,
        callout: Option<Spanned<Callout>>,
    },
    CodeBlock {
        fenced: bool,
        info: String,
        literal: String,
    },
    Heading {
        inlines: Vec<Spanned<Inline>>,
        level: u8,
    },
    /// HTML, or a block that nests past `MAX_DEPTH`, as the file writes it.
    HtmlBlock {
        /// Whether the app draws the block as an image, as an inline tag.
        image: bool,
        literal: String,
    },
    LinkReferenceDefinition {
        /// The definition as written, each line without the indent and quote
        /// markers it opens on inside a list item or a quote.
        literal: String,
    },
    List {
        /// The number an ordered list opens on.
        first: u32,
        items: Vec<Spanned<Item>>,
        /// The bullet, or the delimiter after an ordered item's number.
        marker: char,
        ordered: bool,
        tight: bool,
    },
    /// No inlines for the `&nbsp;` an empty paragraph is saved as.
    Paragraph {
        inlines: Vec<Spanned<Inline>>,
    },
    Table {
        alignments: Vec<Alignment>,
        rows: Vec<Spanned<Row>>,
    },
    ThematicBreak,
}

const CALLOUTS: [&str; 5] = ["note", "tip", "important", "warning", "caution"];

/// How far a block nests, and how far pairs of tags nest in it. Every reader
/// of the tree walks it by recursion, and a walk about 2,000 levels down
/// overflows a 2 MB stack.
const MAX_DEPTH: usize = 100;

/// Comrak reads no wikilink whose target or label runs past this many bytes.
const WIKILINK_PART_BYTES: usize = 1000;

fn options() -> Options<'static> {
    let mut options = Options::default();
    options.extension.autolink = true;
    options.extension.strikethrough = true;
    options.extension.table = true;
    options.extension.tasklist = true;
    options.extension.wikilinks_title_after_pipe = true;
    options.parse.leave_link_reference_definitions = true;
    options
}

fn spanned<T>(bytes: Range<usize>, node: T) -> Spanned<T> {
    let at = |byte| u32::try_from(byte).expect("a note is shorter than 4 GB");

    Spanned {
        end: at(bytes.end),
        node,
        start: at(bytes.start),
    }
}

fn span<T>(node: &Spanned<T>) -> Range<usize> {
    node.start as usize..node.end as usize
}

/// Maps comrak's 1-based line and byte column onto bytes of the Markdown.
struct Offsets<'a> {
    /// The byte each line starts at.
    lines: Vec<usize>,
    markdown: &'a str,
}

impl<'a> Offsets<'a> {
    fn of(markdown: &'a str) -> Self {
        let bytes = markdown.as_bytes();
        let breaks = bytes.iter().enumerate().filter_map(|(at, byte)| {
            let ends = *byte == b'\n' || (*byte == b'\r' && bytes.get(at + 1) != Some(&b'\n'));
            ends.then_some(at + 1)
        });

        Self {
            lines: std::iter::once(0).chain(breaks).collect(),
            markdown,
        }
    }

    /// Comrak names a node's last byte, so the byte after it ends the node.
    fn bytes(&self, sourcepos: Sourcepos) -> Range<usize> {
        self.lines[sourcepos.start.line - 1] + sourcepos.start.column - 1
            ..self.lines[sourcepos.end.line - 1] + sourcepos.end.column
    }
}

/// The byte a text starts at. Comrak leaves out of a text the backslash that
/// escapes its first character: one inside the node that holds the text, which
/// no node above the text ends on.
fn text_start(text: Node<'_>, offsets: &Offsets) -> usize {
    let start_of = |node: Node<'_>| offsets.bytes(node.data.borrow().sourcepos).start;
    let start = start_of(text);
    let above = text
        .previous_sibling()
        .map(|above| offsets.bytes(above.data.borrow().sourcepos).end);
    let escaped = text.parent().is_some_and(|parent| start_of(parent) < start)
        && offsets.markdown.as_bytes()[start - 1] == b'\\'
        && above != Some(start);

    start - usize::from(escaped)
}

/// Source that runs past one line, without the indent and quote markers its
/// later lines open on inside a list item or a quote.
fn on_its_own_lines(source: &str) -> String {
    let mut lines = source.split('\n');
    let mut text = lines.next().unwrap_or_default().to_owned();

    for line in lines {
        text.push('\n');
        text.push_str(line.trim_start_matches([' ', '\t', '>']));
    }

    text
}

/// `code` with the line breaks of its `source`, which comrak reads as spaces.
fn with_line_breaks(code: &str, source: &str) -> String {
    let mut text = String::new();
    let mut rest = code;
    for line in source.lines().take(source.matches('\n').count()) {
        // The line can open with a quote or list marker that `code` leaves out.
        let end = rest
            .match_indices(' ')
            .map(|(at, _)| at)
            .chain([rest.len()])
            .take_while(|&at| at <= line.len())
            .filter(|&at| line.ends_with(&rest[..at]))
            .max();
        if let Some(end) = end {
            text.push_str(&rest[..end]);
            rest = rest.get(end + 1..).unwrap_or_default();
        }
        text.push('\n');
    }
    text + rest
}

/// `lines` less the line endings at its ends that `code`, comrak's reading of
/// it, leaves out as padding.
fn without_padding<'a>(lines: &'a str, code: &str) -> &'a str {
    let opened = lines
        .strip_prefix('\n')
        .filter(|_| !code.starts_with(' '))
        .unwrap_or(lines);

    opened
        .strip_suffix('\n')
        .filter(|_| opened.len() > code.len())
        .unwrap_or(opened)
}

/// The sibling that closes the pair the tag at `at` opens, or `at` for a tag
/// that opens none or that nothing closes.
fn pair_end(siblings: &[Node<'_>], at: usize, tag: &str) -> usize {
    if !html::opens_pair(tag) {
        return at;
    }
    let name = html::tag_name(tag);
    let mut depth = 1_usize;

    for (index, sibling) in siblings.iter().enumerate().skip(at + 1) {
        let ast = sibling.data.borrow();
        let NodeValue::HtmlInline(other) = &ast.value else {
            continue;
        };
        if html::tag_name(other) != name || other.ends_with("/>") {
            continue;
        }
        if other.starts_with("</") {
            depth -= 1;
        } else {
            depth += 1;
        }
        if depth == 0 {
            return index;
        }
    }

    at
}

/// A run of siblings from one tag to another as the file spells it. A tag is
/// comrak's text for it, since a `>` that opens one of its later lines is its
/// own and no quote marker.
fn written(run: &[Node<'_>], offsets: &Offsets) -> String {
    let mut text = String::new();
    let mut above = None;

    for node in run.iter().flat_map(|sibling| sibling.descendants()) {
        let ast = node.data.borrow();
        let NodeValue::HtmlInline(tag) = &ast.value else {
            continue;
        };
        let bytes = offsets.bytes(ast.sourcepos);

        if let Some(end) = above {
            text.push_str(&on_its_own_lines(&offsets.markdown[end..bytes.start]));
        }
        text.push_str(tag);
        above = Some(bytes.end);
    }

    text
}

/// The text an image stands for, as comrak reads its label.
fn alt(image: Node<'_>) -> String {
    image
        .children()
        .map(|child| match &child.data.borrow().value {
            NodeValue::Code(code) => code.literal.clone(),
            NodeValue::HtmlInline(literal) => literal.clone(),
            NodeValue::LineBreak | NodeValue::SoftBreak => "\n".to_owned(),
            NodeValue::Text(literal) => literal.to_string(),
            _ => alt(child),
        })
        .collect()
}

/// Why `title` does not read back whole as a wikilink's or an embed's title,
/// in the words the app shows. One reads back with no line ending or bracket,
/// one bare `|` at most, and a backslash that escapes the character after it,
/// so one that closes the title would escape the bracket. A carriage return is
/// a line ending, since a note is read with line feeds. Each side of the `|`
/// is as long as comrak reads one.
#[must_use]
pub fn wikilink_title_refusal(title: &str) -> Option<&'static str> {
    const BRACKET: &str = "A link's title cannot hold [ or ]";
    const LINE_ENDING: &str = "A link's title cannot hold a line break";

    let mut characters = title.chars();
    let mut bars = 0;
    let mut part = 0;

    while let Some(character) = characters.next() {
        part += character.len_utf8();

        let refusal = match character {
            '\n' | '\r' => Some(LINE_ENDING),
            '[' | ']' => Some(BRACKET),
            '|' => {
                bars += 1;
                part = 0;
                (bars > 1).then_some("A link's title cannot hold a second |")
            }
            '\\' => match characters.next() {
                None => Some(r"A link's title cannot end in \"),
                Some('\n' | '\r') => Some(LINE_ENDING),
                Some('[' | ']') => Some(BRACKET),
                Some(escaped) => {
                    part += escaped.len_utf8();
                    None
                }
            },
            _ => None,
        };
        if refusal.is_some() {
            return refusal;
        }
        if part > WIKILINK_PART_BYTES {
            return Some("A link's title is too long");
        }
    }

    title.is_empty().then_some("A link's title cannot be empty")
}

/// Whether `title` reads back whole as a wikilink's or an embed's title.
#[must_use]
pub fn is_wikilink_title(title: &str) -> bool {
    wikilink_title_refusal(title).is_none()
}

/// The node `written`, a `[[title]]` with the `!` of an embed, reads as.
fn wikilink(written: &str, embed: bool, in_cell: bool) -> Inline {
    let title = &written[usize::from(embed) + 2..written.len() - 2];

    if !is_wikilink_title(title) {
        return Inline::Text {
            literal: on_its_own_lines(written),
        };
    }

    Inline::WikiLink {
        embed,
        title: if in_cell {
            title.replace("\\|", "|")
        } else {
            title.to_owned()
        },
    }
}

/// The lone tag `node` holds as `tag`.
fn lone_tag(node: Node<'_>, tag: &str, offsets: &Offsets) -> Spanned<Inline> {
    spanned(
        offsets.bytes(node.data.borrow().sourcepos),
        Inline::HtmlInline {
            image: html::is_image_tag(tag),
            inlines: Vec::new(),
            literal: tag.to_owned(),
        },
    )
}

/// The pair of tags `run` opens and closes on, with what sits between them,
/// `nested` pairs down.
fn pair(run: &[Node<'_>], offsets: &Offsets, in_cell: bool, nested: usize) -> Vec<Spanned<Inline>> {
    let tag = |node: Node<'_>| match &node.data.borrow().value {
        NodeValue::HtmlInline(tag) => lone_tag(node, tag, offsets),
        other => unreachable!("a pair opens and closes on a tag, not {other:?}"),
    };
    let (Some((&opening, held)), Some(&closing)) = (run.split_first(), run.last()) else {
        unreachable!("a pair holds its two tags");
    };

    std::iter::once(tag(opening))
        .chain(inlines_of(
            &held[..held.len() - 1],
            offsets,
            in_cell,
            nested,
        ))
        .chain(std::iter::once(tag(closing)))
        .collect()
}

fn inlines(
    parent: Node<'_>,
    offsets: &Offsets,
    in_cell: bool,
    nested: usize,
) -> Vec<Spanned<Inline>> {
    let children: Vec<Node<'_>> = parent.children().collect();

    inlines_of(&children, offsets, in_cell, nested)
}

/// `children` as the app shows them, inside `nested` pairs of tags. A tag past
/// `MAX_DEPTH` pairs stands alone.
fn inlines_of(
    children: &[Node<'_>],
    offsets: &Offsets,
    in_cell: bool,
    nested: usize,
) -> Vec<Spanned<Inline>> {
    let mut read = Vec::with_capacity(children.len());
    let mut at = 0;

    while let Some(&child) = children.get(at) {
        let ast = child.data.borrow();
        let whole = offsets.bytes(ast.sourcepos);
        let mut last = at;
        let (bytes, inline) = match &ast.value {
            NodeValue::Code(code) => {
                // Past the fence, whose backticks can match the code's own.
                let inside = whole.start + code.num_backticks..whole.end;
                let lines = with_line_breaks(&code.literal, &offsets.markdown[inside]);

                (
                    whole,
                    Inline::Code {
                        literal: without_padding(&lines, &code.literal).to_owned(),
                        lines,
                    },
                )
            }
            NodeValue::Emph(_) => (
                whole,
                Inline::Emph {
                    inlines: inlines(child, offsets, in_cell, nested),
                },
            ),
            NodeValue::HtmlInline(tag) => {
                if nested < MAX_DEPTH {
                    last = pair_end(children, at, tag);
                }

                if last == at {
                    read.push(lone_tag(child, tag, offsets));
                    at += 1;
                    continue;
                }

                let closes = offsets.bytes(children[last].data.borrow().sourcepos).end;
                let run = &children[at..=last];

                (
                    whole.start..closes,
                    Inline::HtmlInline {
                        image: false,
                        inlines: pair(run, offsets, in_cell, nested + 1),
                        literal: written(run, offsets),
                    },
                )
            }
            NodeValue::Image(link) => (
                whole,
                Inline::Image {
                    alt: alt(child),
                    title: link.title.clone(),
                    url: link.url.clone(),
                },
            ),
            NodeValue::LineBreak => (whole, Inline::LineBreak),
            NodeValue::Link(link) => (
                whole,
                Inline::Link {
                    inlines: inlines(child, offsets, in_cell, nested),
                    title: link.title.clone(),
                    url: link.url.clone(),
                },
            ),
            NodeValue::SoftBreak => (whole, Inline::SoftBreak),
            NodeValue::Strikethrough(_) => (
                whole,
                Inline::Strikethrough {
                    inlines: inlines(child, offsets, in_cell, nested),
                },
            ),
            NodeValue::Strong(_) => (
                whole,
                Inline::Strong {
                    inlines: inlines(child, offsets, in_cell, nested),
                },
            ),
            NodeValue::Text(literal) => {
                let from_escape = text_start(child, offsets)..whole.end;
                let words = words::words_of(literal, &offsets.markdown[from_escape.clone()]);

                (from_escape, Inline::Text { literal: words })
            }
            NodeValue::WikiLink(link) => {
                let node = wikilink(&offsets.markdown[whole.clone()], link.embed, in_cell);

                (whole, node)
            }
            other => unreachable!("comrak read {other:?} in a line of text"),
        };

        read.push(spanned(bytes, inline));
        at = last + 1;
    }

    read
}

/// A paragraph's inlines: none for the `&nbsp;` an empty paragraph is saved
/// as, where a blank line would not read back as one.
fn paragraph(node: Node<'_>, offsets: &Offsets) -> Vec<Spanned<Inline>> {
    let read = inlines(node, offsets, false, 0);
    let blank = matches!(
        read.as_slice(),
        [only] if matches!(only.node, Inline::Text { .. })
            && matches!(&offsets.markdown[span(only)], "&nbsp;" | "\u{a0}")
    );

    if blank {
        Vec::new()
    } else {
        read
    }
}

/// The type of the callout marker `source` holds as its whole first line, as
/// GitHub reads an alert.
fn callout_kind(source: &str) -> Option<String> {
    let (name, after) = source.strip_prefix("[!")?.split_once(']')?;
    let kind = name.to_ascii_lowercase();
    let line_end = after.trim_start_matches([' ', '\t']);

    (CALLOUTS.contains(&kind.as_str())
        && (line_end.is_empty() || line_end.starts_with('\n') || line_end.starts_with("\r\n")))
    .then_some(kind)
}

/// Takes the marker's line off the quote that starts at byte `start` and
/// holds `blocks`, when the quote is a callout: a marker on its first line
/// that opens its first paragraph as text. An escaped bracket is no marker,
/// and a reference definition can make one a link.
fn take_callout(
    start: usize,
    blocks: &mut Vec<Spanned<Block>>,
    markdown: &str,
) -> Option<Spanned<Callout>> {
    let first = blocks.first_mut()?;
    let opens = span(first).start;
    let Block::Paragraph { inlines } = &mut first.node else {
        return None;
    };
    let marker = inlines
        .first()
        .filter(|inline| matches!(inline.node, Inline::Text { .. }))?;
    let kind = callout_kind(&markdown[opens..first.end as usize])?;

    if markdown[start..opens].contains('\n') {
        return None;
    }

    let callout = spanned(span(marker), Callout { kind });
    let line_end = inlines
        .iter()
        .position(|inline| matches!(inline.node, Inline::SoftBreak | Inline::LineBreak));

    inlines.drain(..line_end.map_or(inlines.len(), |end| end + 1));
    match inlines.first() {
        Some(under) => first.start = under.start,
        None => {
            blocks.remove(0);
        }
    }

    Some(callout)
}

fn items(list: Node<'_>, offsets: &Offsets) -> Vec<Spanned<Item>> {
    list.children()
        .map(|child| {
            let ast = child.data.borrow();
            let checked = match &ast.value {
                NodeValue::Item(_) => None,
                NodeValue::TaskItem(task) => Some(task.symbol.is_some()),
                other => unreachable!("comrak read {other:?} as a list item"),
            };

            spanned(
                offsets.bytes(ast.sourcepos),
                Item {
                    blocks: blocks(child, offsets),
                    checked,
                },
            )
        })
        .collect()
}

fn alignment(alignment: TableAlignment) -> Alignment {
    match alignment {
        TableAlignment::Center => Alignment::Center,
        TableAlignment::Left => Alignment::Left,
        TableAlignment::None => Alignment::None,
        TableAlignment::Right => Alignment::Right,
    }
}

/// A cell is one line, so a `<br>` tag is the only line break it can hold.
/// One between a pair of tags stays part of the pair.
fn break_lines(line: Vec<Spanned<Inline>>) -> Vec<Spanned<Inline>> {
    line.into_iter()
        .map(|Spanned { end, node, start }| {
            let node = match node {
                Inline::HtmlInline {
                    inlines: held,
                    literal,
                    ..
                } if held.is_empty() && html::is_break_tag(&literal) => Inline::LineBreak,
                Inline::Emph { inlines: held } => Inline::Emph {
                    inlines: break_lines(held),
                },
                Inline::Link {
                    inlines: held,
                    title,
                    url,
                } => Inline::Link {
                    inlines: break_lines(held),
                    title,
                    url,
                },
                Inline::Strikethrough { inlines: held } => Inline::Strikethrough {
                    inlines: break_lines(held),
                },
                Inline::Strong { inlines: held } => Inline::Strong {
                    inlines: break_lines(held),
                },
                other => other,
            };

            Spanned { end, node, start }
        })
        .collect()
}

fn cells(row: Node<'_>, offsets: &Offsets) -> Vec<Spanned<Cell>> {
    row.children()
        .map(|child| {
            let ast = child.data.borrow();

            match &ast.value {
                NodeValue::TableCell => spanned(
                    offsets.bytes(ast.sourcepos),
                    Cell {
                        inlines: break_lines(inlines(child, offsets, true, 0)),
                    },
                ),
                other => unreachable!("comrak read {other:?} as a table cell"),
            }
        })
        .collect()
}

fn rows(table: Node<'_>, offsets: &Offsets) -> Vec<Spanned<Row>> {
    table
        .children()
        .map(|child| {
            let ast = child.data.borrow();

            match &ast.value {
                NodeValue::TableRow(row) => spanned(
                    offsets.bytes(ast.sourcepos),
                    Row {
                        cells: cells(child, offsets),
                        header: row.header,
                    },
                ),
                other => unreachable!("comrak read {other:?} as a table row"),
            }
        })
        .collect()
}

fn blocks(parent: Node<'_>, offsets: &Offsets) -> Vec<Spanned<Block>> {
    parent
        .children()
        .map(|child| {
            let ast = child.data.borrow();
            let bytes = offsets.bytes(ast.sourcepos);
            let block = match &ast.value {
                NodeValue::BlockQuote => {
                    let mut held = blocks(child, offsets);
                    let callout = take_callout(bytes.start, &mut held, offsets.markdown);

                    Block::BlockQuote {
                        blocks: held,
                        callout,
                    }
                }
                NodeValue::CodeBlock(code) => Block::CodeBlock {
                    fenced: code.fenced,
                    info: code.info.clone(),
                    literal: code.literal.clone(),
                },
                NodeValue::Heading(heading) => Block::Heading {
                    inlines: inlines(child, offsets, false, 0),
                    level: heading.level,
                },
                NodeValue::HtmlBlock(block) => Block::HtmlBlock {
                    image: html::is_image_tag(block.literal.trim_end()),
                    literal: block.literal.clone(),
                },
                NodeValue::LinkReferenceDefinition(_) => Block::LinkReferenceDefinition {
                    literal: on_its_own_lines(&offsets.markdown[bytes.clone()]),
                },
                NodeValue::List(list) => Block::List {
                    first: u32::try_from(list.start)
                        .expect("comrak reads a list number of nine digits"),
                    items: items(child, offsets),
                    marker: match (list.list_type, list.delimiter) {
                        (ListType::Bullet, _) => char::from(list.bullet_char),
                        (ListType::Ordered, ListDelimType::Paren) => ')',
                        (ListType::Ordered, ListDelimType::Period) => '.',
                    },
                    ordered: list.list_type == ListType::Ordered,
                    tight: list.tight,
                },
                NodeValue::Paragraph => Block::Paragraph {
                    inlines: paragraph(child, offsets),
                },
                NodeValue::Table(table) => Block::Table {
                    alignments: table.alignments.iter().copied().map(alignment).collect(),
                    rows: rows(child, offsets),
                },
                NodeValue::ThematicBreak(_) => Block::ThematicBreak,
                other => unreachable!("comrak read {other:?} as a block"),
            };

            spanned(bytes, block)
        })
        .collect()
}

/// Whether a node sits more than `MAX_DEPTH` levels below `block`.
fn nests_too_deep(block: Node<'_>) -> bool {
    let mut depth = 0_usize;

    block.traverse().any(|edge| match edge {
        NodeEdge::Start(_) => {
            depth += 1;
            depth > MAX_DEPTH
        }
        NodeEdge::End(_) => {
            depth -= 1;
            false
        }
    })
}

/// Turns each block of `root` that nests too deep into an HTML block of its
/// source, the block the app shows and saves as the file writes it.
fn keep_deep_blocks_as_written(root: Node<'_>, offsets: &Offsets) {
    let deep: Vec<Node<'_>> = root
        .children()
        .filter(|block| nests_too_deep(block))
        .collect();

    for block in deep {
        let held: Vec<Node<'_>> = block.children().collect();

        for child in held {
            child.detach();
        }

        let mut ast = block.data.borrow_mut();
        let source = &offsets.markdown[offsets.bytes(ast.sourcepos)];

        ast.value = NodeValue::HtmlBlock(NodeHtmlBlock::new(source));
    }
}

/// The blocks of a note's Markdown as the app shows them, each node placed by
/// its bytes. A link definition stays among the blocks where it was written.
///
/// # Panics
///
/// Panics on Markdown longer than `u32::MAX` bytes.
#[must_use]
pub fn read(markdown: &str) -> Vec<Spanned<Block>> {
    let arena = Arena::new();
    let root = parse_document(&arena, markdown, &options());
    let offsets = Offsets::of(markdown);

    keep_deep_blocks_as_written(root, &offsets);
    blocks(root, &offsets)
}

/// The UTF-16 offset of every byte of `markdown`, and of its end.
fn utf16_offsets(markdown: &str) -> Vec<u32> {
    let mut units = Vec::with_capacity(markdown.len() + 1);
    let mut unit = 0;

    for character in markdown.chars() {
        units.extend(std::iter::repeat_n(unit, character.len_utf8()));
        unit += u32::try_from(character.len_utf16()).expect("one or two code units");
    }

    units.push(unit);
    units
}

fn place<T>(node: &mut Spanned<T>, units: &[u32]) {
    node.start = units[node.start as usize];
    node.end = units[node.end as usize];
}

fn place_inlines(inlines: &mut [Spanned<Inline>], units: &[u32]) {
    for inline in inlines {
        place(inline, units);
        match &mut inline.node {
            Inline::Emph { inlines: held }
            | Inline::HtmlInline { inlines: held, .. }
            | Inline::Link { inlines: held, .. }
            | Inline::Strikethrough { inlines: held }
            | Inline::Strong { inlines: held } => place_inlines(held, units),
            Inline::Code { .. }
            | Inline::Image { .. }
            | Inline::LineBreak
            | Inline::SoftBreak
            | Inline::Text { .. }
            | Inline::WikiLink { .. } => {}
        }
    }
}

fn place_blocks(blocks: &mut [Spanned<Block>], units: &[u32]) {
    for block in blocks {
        place(block, units);
        match &mut block.node {
            Block::BlockQuote {
                blocks: held,
                callout,
            } => {
                if let Some(marker) = callout {
                    place(marker, units);
                }
                place_blocks(held, units);
            }
            Block::Heading { inlines, .. } | Block::Paragraph { inlines } => {
                place_inlines(inlines, units);
            }
            Block::List { items, .. } => {
                for item in items {
                    place(item, units);
                    place_blocks(&mut item.node.blocks, units);
                }
            }
            Block::Table { rows, .. } => {
                for row in rows {
                    place(row, units);
                    for cell in &mut row.node.cells {
                        place(cell, units);
                        place_inlines(&mut cell.node.inlines, units);
                    }
                }
            }
            Block::CodeBlock { .. }
            | Block::HtmlBlock { .. }
            | Block::LinkReferenceDefinition { .. }
            | Block::ThematicBreak => {}
        }
    }
}

/// [`read`], with each node placed by UTF-16 code units.
///
/// # Panics
///
/// Panics on Markdown longer than `u32::MAX` bytes.
#[must_use]
pub fn read_in_utf16(markdown: &str) -> Vec<Spanned<Block>> {
    let mut tree = read(markdown);

    place_blocks(&mut tree, &utf16_offsets(markdown));
    tree
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen(typescript_custom_section)]
    const SYNTAX_TYPES: &str = r#"import type { Block, Spanned } from "./syntax";
export type * from "./syntax";"#;

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = console)]
        fn error(message: &str);

        #[wasm_bindgen(catch, js_name = reportError)]
        fn report_error(error: &js_sys::Error) -> Result<(), JsValue>;
    }

    /// A panic aborts as a trap that carries no message, so the message is
    /// reported first. `reportError` fires the window's `error` event, where
    /// the app logs it. Node has no `reportError`, so there the console takes
    /// the message.
    #[wasm_bindgen(start)]
    fn report_panics() {
        std::panic::set_hook(Box::new(|panic| {
            let message = panic.to_string();

            if report_error(&js_sys::Error::new(&message)).is_err() {
                error(&message);
            }
        }));
    }

    #[wasm_bindgen(js_name = readMarkdown, unchecked_return_type = "Spanned<Block>[]")]
    pub fn read_markdown(markdown: &str) -> JsValue {
        let json = serde_json::to_string(&crate::read_in_utf16(markdown))
            .expect("a syntax tree holds nothing JSON cannot");

        js_sys::JSON::parse(&json).expect("serde_json writes JSON")
    }

    #[wasm_bindgen(js_name = isWikilinkTitle)]
    pub fn is_wikilink_title(title: &str) -> bool {
        crate::is_wikilink_title(title)
    }

    #[wasm_bindgen(js_name = wikilinkTitleRefusal)]
    pub fn wikilink_title_refusal(title: &str) -> Option<String> {
        crate::wikilink_title_refusal(title).map(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(row: &[Spanned<Inline>]) -> String {
        let outlined: Vec<String> = row
            .iter()
            .map(|inline| match &inline.node {
                Inline::Code { literal, .. } => format!("code {literal:?}"),
                Inline::Emph { inlines } => format!("emph({})", line(inlines)),
                Inline::HtmlInline {
                    image,
                    inlines,
                    literal,
                } => format!(
                    "{} {literal:?}({})",
                    if *image { "image tag" } else { "html" },
                    line(inlines)
                ),
                Inline::Image { alt, url, .. } => format!("image {url:?} {alt:?}"),
                Inline::LineBreak => "break".to_owned(),
                Inline::Link { inlines, url, .. } => format!("link {url:?}({})", line(inlines)),
                Inline::SoftBreak => "soft".to_owned(),
                Inline::Strikethrough { inlines } => format!("strike({})", line(inlines)),
                Inline::Strong { inlines } => format!("strong({})", line(inlines)),
                Inline::Text { literal } => format!("{literal:?}"),
                Inline::WikiLink { embed, title } => {
                    format!("{} {title:?}", if *embed { "embed" } else { "wikilink" })
                }
            })
            .collect();

        outlined.join(", ")
    }

    fn outline(column: &[Spanned<Block>]) -> String {
        let outlined: Vec<String> = column
            .iter()
            .map(|block| match &block.node {
                Block::BlockQuote { blocks, callout } => match callout {
                    Some(marker) => format!("{}({})", marker.node.kind, outline(blocks)),
                    None => format!("quote({})", outline(blocks)),
                },
                Block::LinkReferenceDefinition { literal } => format!("definition {literal:?}"),
                Block::Table { rows, .. } => {
                    let outlined_cells: Vec<String> = rows
                        .iter()
                        .flat_map(|row| &row.node.cells)
                        .map(|cell| format!("cell({})", line(&cell.node.inlines)))
                        .collect();

                    format!("table({})", outlined_cells.join(", "))
                }
                Block::List { items, marker, .. } => {
                    let outlined_items: Vec<String> = items
                        .iter()
                        .map(|item| {
                            format!(
                                "item {:?}({})",
                                item.node.checked,
                                outline(&item.node.blocks)
                            )
                        })
                        .collect();

                    format!("list {marker}({})", outlined_items.join(", "))
                }
                Block::Paragraph { inlines } => format!("paragraph({})", line(inlines)),
                other => format!("{other:?}"),
            })
            .collect();

        outlined.join(", ")
    }

    fn source<'a, T>(markdown: &'a str, node: &Spanned<T>) -> &'a str {
        &markdown[node.start as usize..node.end as usize]
    }

    fn utf16_source<T>(markdown: &str, node: &Spanned<T>) -> String {
        let units: Vec<u16> = markdown.encode_utf16().collect();

        String::from_utf16(&units[node.start as usize..node.end as usize]).unwrap()
    }

    fn first_line(block: &Spanned<Block>) -> &[Spanned<Inline>] {
        match &block.node {
            Block::Paragraph { inlines } => inlines,
            Block::List { items, .. } => first_line(&items[0].node.blocks[0]),
            other => panic!("{other:?} opens on no line of text"),
        }
    }

    #[test]
    fn should_read_delimiters_beside_a_strikethrough_as_text() {
        assert_eq!(
            outline(&read("*(a)*~~b~~")),
            r#"paragraph("*(a)*", strike("b"))"#
        );
        assert_eq!(
            outline(&read("_(a)_~~b~~")),
            r#"paragraph("_(a)_", strike("b"))"#
        );
    }

    #[test]
    fn should_read_italic_before_a_strikethrough_that_opens_on_a_character_reference() {
        assert_eq!(
            outline(&read("*(a)*~~&#x62;~~")),
            r#"paragraph(emph("(a)"), strike("b"))"#
        );
    }

    #[test]
    fn should_read_italic_that_opens_on_punctuation_around_bold() {
        assert_eq!(
            outline(&read("*.**a**a.*")),
            r#"paragraph(emph(".", strong("a"), "a."))"#
        );
    }

    #[test]
    fn should_read_a_link_whose_label_holds_a_backtick() {
        assert_eq!(
            outline(&read("[x ``a`b`` y](https://e.com)")),
            r#"paragraph(link "https://e.com"("x ", code "a`b", " y"))"#
        );
        assert_eq!(
            outline(&read("[a ` b](u)")),
            r#"paragraph(link "u"("a ` b"))"#
        );
    }

    #[test]
    fn should_keep_the_source_lines_of_a_code_span() {
        let code = |markdown: &str| match &first_line(&read(markdown)[0])[0].node {
            Inline::Code { lines, literal } => (literal.clone(), lines.clone()),
            other => panic!("{other:?} is no code span"),
        };
        let read_as = |literal: &str, lines: &str| (literal.to_owned(), lines.to_owned());

        assert_eq!(code("`a  b`"), read_as("a  b", "a  b"));
        assert_eq!(code("`a\nb  c` d"), read_as("a\nb  c", "a\nb  c"));
        assert_eq!(code("``a  \n`b``"), read_as("a  \n`b", "a  \n`b"));
        assert_eq!(code("- `a\n  b`"), read_as("a\nb", "a\nb"));
        assert_eq!(code("`\na\nb\n`"), read_as("a\nb", "\na\nb\n"));
        assert_eq!(code("`\na b`"), read_as("\na b", "\na b"));
        assert_eq!(code("`\na \n`"), read_as("a ", "\na \n"));
        assert_eq!(code("``\n` a\n``"), read_as("` a", "\n` a\n"));
    }

    #[test]
    fn should_read_an_underscore_run_inside_literal_asterisks() {
        assert_eq!(
            outline(&read("a*_b_*")),
            r#"paragraph("a*", emph("b"), "*")"#
        );
    }

    #[test]
    fn should_leave_a_bare_address_in_brackets_unlinked() {
        assert_eq!(
            outline(&read("see [www.github.com] now")),
            r#"paragraph("see [www.github.com] now")"#
        );
    }

    #[test]
    fn should_read_an_empty_box_as_a_task() {
        assert_eq!(outline(&read("- [ ]")), "list -(item Some(false)())");
    }

    #[test]
    fn should_read_the_marker_a_list_opens_with() {
        assert_eq!(
            outline(&read("* a\n\n2) b")),
            r#"list *(item None(paragraph("a"))), list )(item None(paragraph("b")))"#
        );
    }

    #[test]
    fn should_read_wikilinks_and_embeds() {
        assert_eq!(
            outline(&read("[[a|b]] ![[c.png]]")),
            r#"paragraph(wikilink "a|b", " ", embed "c.png")"#
        );
    }

    #[test]
    fn should_read_a_wikilink_whose_title_does_not_read_back_as_text() {
        assert_eq!(
            outline(&read("a [[b\nc]] d")),
            r#"paragraph("a ", "[[b\nc]]", " d")"#
        );
    }

    #[test]
    fn should_read_the_pipe_a_table_cell_escapes_in_a_wikilink() {
        assert_eq!(
            outline(&read("| a |\n| - |\n| *[[b\\|c]]* |\n\n[[b\\|c]]")),
            r#"table(cell("a"), cell(emph(wikilink "b|c"))), paragraph(wikilink "b\\|c")"#
        );
    }

    #[test]
    fn should_read_a_break_tag_in_a_table_cell_as_a_line_break() {
        assert_eq!(
            outline(&read(
                "| a |\n| - |\n| b<br>c **d<BR />e** <i>f<br>g</i> |\n\nh<br>i"
            )),
            concat!(
                r#"table(cell("a"), cell("b", break, "c ", strong("d", break, "e"), " ", "#,
                r#"html "<i>f<br>g</i>"(html "<i>"(), "f", html "<br>"(), "g", html "</i>"()))), "#,
                r#"paragraph("h", html "<br>"(), "i")"#
            )
        );
    }

    #[test]
    fn should_tell_whether_a_wikilink_title_reads_back_whole() {
        for title in ["a", "a#b|c", r"a\|b|c", r"a\\", "\u{2028}a", "a\u{2029}b"] {
            assert!(is_wikilink_title(title), "{title:?}");
        }
        for title in [
            "", "a|b|c", "a\nb", "a[b", "a]b", r"a\", r"a\]b", "\ra", "a\rb", "a\\\rb",
        ] {
            assert!(!is_wikilink_title(title), "{title:?}");
        }
    }

    #[test]
    fn should_say_why_a_wikilink_title_does_not_read_back() {
        let too_long = "a".repeat(1001);

        for (title, reason) in [
            ("a", None),
            ("", Some("A link's title cannot be empty")),
            ("a]b", Some("A link's title cannot hold [ or ]")),
            (r"a\[b", Some("A link's title cannot hold [ or ]")),
            ("a\nb", Some("A link's title cannot hold a line break")),
            ("a\\\rb", Some("A link's title cannot hold a line break")),
            ("a|b|c", Some("A link's title cannot hold a second |")),
            (r"a\", Some(r"A link's title cannot end in \")),
            (too_long.as_str(), Some("A link's title is too long")),
        ] {
            assert_eq!(wikilink_title_refusal(title), reason, "{title:?}");
        }
    }

    #[test]
    fn should_take_a_wikilink_title_only_as_long_as_the_reader_reads_one() {
        let longest = "a".repeat(1000);

        for title in [
            longest.clone(),
            format!("{longest}|{longest}"),
            "é".repeat(500),
        ] {
            assert!(is_wikilink_title(&title), "{} bytes", title.len());
            assert!(
                matches!(
                    read(&format!("[[{title}]]"))[0].node,
                    Block::Paragraph { ref inlines } if matches!(inlines[0].node, Inline::WikiLink { .. })
                ),
                "{} bytes",
                title.len()
            );
        }
        for title in [
            format!("{longest}a"),
            format!("a|{longest}a"),
            "é".repeat(501),
        ] {
            assert!(!is_wikilink_title(&title), "{} bytes", title.len());
            assert_eq!(
                outline(&read(&format!("[[{title}]]"))),
                format!("paragraph({:?})", format!("[[{title}]]")),
                "{} bytes",
                title.len()
            );
        }
    }

    #[test]
    fn should_read_a_refused_wikilink_without_the_markers_its_later_lines_open_on() {
        assert_eq!(
            outline(&read("> [[a\n> b]]\n\n- [[c\n  d]]")),
            r#"quote(paragraph("[[a\nb]]")), list -(item None(paragraph("[[c\nd]]")))"#
        );
    }

    #[test]
    fn should_pair_tags_only_so_deep() {
        let nested = 3 * MAX_DEPTH;
        let tree = read(&format!(
            "{}x{}",
            "<b>".repeat(nested),
            "</b>".repeat(nested)
        ));
        let Block::Paragraph { inlines } = &tree[0].node else {
            panic!("{:?} is no paragraph", tree[0].node);
        };
        let mut depth = 0;
        let mut row = inlines;

        while let Some(Inline::HtmlInline { inlines: held, .. }) = row
            .iter()
            .map(|inline| &inline.node)
            .find(|node| matches!(node, Inline::HtmlInline { inlines: within, .. } if !within.is_empty()))
        {
            depth += 1;
            row = held;
        }

        assert_eq!(depth, MAX_DEPTH);
        assert_eq!(
            row.iter()
                .filter(|inline| matches!(inline.node, Inline::HtmlInline { .. }))
                .count(),
            2 + 2 * (nested - MAX_DEPTH)
        );
    }

    #[test]
    fn should_read_a_block_nested_too_deep_as_its_source() {
        let deep = format!("{}a{}", "*a _b ".repeat(1000), " b_ a*".repeat(1000));
        let quoted = format!("{}a", "> ".repeat(5000));

        let tree = read(&format!("x\n\n{deep}\n\n{quoted}\n\n*y*"));

        assert_eq!(outline(&tree[..1]), r#"paragraph("x")"#);
        for (block, source) in tree[1..3].iter().zip([&deep, &quoted]) {
            assert!(
                matches!(&block.node, Block::HtmlBlock { image: false, literal } if literal == source)
            );
        }
        assert_eq!(outline(&tree[3..]), r#"paragraph(emph("y"))"#);
    }

    #[test]
    fn should_read_a_text_as_the_words_it_shows() {
        assert_eq!(
            outline(&read(r"&copy; &amp; &#65; \&lt; *&nbsp;*")),
            r#"paragraph("&copy; & A &lt; ", emph("&nbsp;"))"#
        );
    }

    #[test]
    fn should_read_no_inlines_in_the_paragraph_an_empty_one_is_saved_as() {
        assert_eq!(
            outline(&read("&nbsp;\n\n\u{a0}\n\n\\&nbsp;\n\na &nbsp;")),
            r#"paragraph(), paragraph(), paragraph("&nbsp;"), paragraph("a &nbsp;")"#
        );
    }

    #[test]
    fn should_read_a_pair_of_tags_and_what_sits_between_as_one_node() {
        let markdown = "a <b>*x* <i>y</i></b> <br> </b>";
        let tree = read(markdown);

        assert_eq!(
            outline(&tree),
            concat!(
                r#"paragraph("a ", html "<b>*x* <i>y</i></b>"(html "<b>"(), emph("x"), " ", "#,
                r#"html "<i>y</i>"(html "<i>"(), "y", html "</i>"()), html "</b>"()), "#,
                r#"" ", html "<br>"(), " ", html "</b>"())"#
            )
        );
        assert_eq!(
            source(markdown, &first_line(&tree[0])[1]),
            "<b>*x* <i>y</i></b>"
        );
    }

    #[test]
    fn should_read_a_pair_over_two_quoted_lines_without_the_quote_marker() {
        assert_eq!(
            outline(&read("> <b>x\n> y</b>")),
            r#"quote(paragraph(html "<b>x\ny</b>"(html "<b>"(), "x", soft, "y", html "</b>"())))"#
        );
    }

    #[test]
    fn should_mark_the_image_tag_the_app_draws() {
        assert_eq!(
            outline(&read(
                "a <img src=\"x.png\" width=\"3\"> <img src=\"x.png\" height=\"3\">"
            )),
            r#"paragraph("a ", image tag "<img src=\"x.png\" width=\"3\">"(), " ", html "<img src=\"x.png\" height=\"3\">"())"#
        );
        assert_eq!(
            read("<img src=\"x.png\">\n\n<div>\n")[..2]
                .iter()
                .map(|block| matches!(block.node, Block::HtmlBlock { image: true, .. }))
                .collect::<Vec<_>>(),
            [true, false]
        );
    }

    #[test]
    fn should_read_the_text_an_image_stands_for() {
        assert_eq!(
            outline(&read("![a *b* `c` &copy;](x.png)")),
            r#"paragraph(image "x.png" "a b c ©")"#
        );
    }

    #[test]
    fn should_take_the_marker_line_off_a_callout() {
        let markdown = "> [!Note]  \n> *body*\n>\n> more";
        let tree = read(markdown);
        let Block::BlockQuote { blocks, callout } = &tree[0].node else {
            panic!("{:?} is no quote", tree[0]);
        };

        assert_eq!(
            outline(&tree),
            r#"note(paragraph(emph("body")), paragraph("more"))"#
        );
        assert_eq!(source(markdown, callout.as_ref().unwrap()), "[!Note]");
        assert_eq!(source(markdown, &blocks[0]), "*body*");
    }

    #[test]
    fn should_leave_no_paragraph_where_a_callout_holds_only_its_marker() {
        assert_eq!(outline(&read("> [!TIP]")), "tip()");
        assert_eq!(
            outline(&read("> [!TIP]\n>\n> - a")),
            r#"tip(list -(item None(paragraph("a"))))"#
        );
        assert_eq!(
            outline(&read("> [!TIP]\r\n> a\r\n")),
            r#"tip(paragraph("a"))"#
        );
    }

    #[test]
    fn should_read_a_quote_as_a_callout_only_on_a_marker_alone_on_its_first_line() {
        for markdown in [
            "> [!NOTE] body",
            ">\n> [!NOTE]\n> body",
            "> \\[!NOTE]\n> body",
            "> [!NOTE]\n> body\n\n[!note]: https://example.com",
            "> [!OTHER]\n> body",
            "> [!NOTE]\\\n> body",
        ] {
            assert!(
                matches!(
                    &read(markdown)[0].node,
                    Block::BlockQuote { callout: None, .. }
                ),
                "{markdown:?}"
            );
        }
    }

    #[test]
    fn should_keep_a_link_definition_among_the_blocks() {
        assert_eq!(
            outline(&read("[a]\n\n[a]: https://e.com")),
            r#"paragraph(link "https://e.com"("a")), definition "[a]: https://e.com""#
        );
    }

    #[test]
    fn should_read_a_definition_over_two_quoted_lines_without_the_quote_marker() {
        assert_eq!(
            outline(&read("> [a]:\n> https://e.com")),
            r#"quote(definition "[a]:\nhttps://e.com")"#
        );
    }

    #[test]
    fn should_place_a_node_past_characters_of_two_code_units() {
        let markdown = "😀 é *a*\n\n- [x] 😀 **b**";
        let tree = read_in_utf16(markdown);
        let emph = &first_line(&tree[0])[1];
        let strong = &first_line(&tree[1])[1];

        assert_eq!(utf16_source(markdown, emph), "*a*");
        assert_eq!(utf16_source(markdown, strong), "**b**");
        assert_eq!(utf16_source(markdown, &tree[1]), "- [x] 😀 **b**");
    }

    #[test]
    fn should_place_what_a_callout_and_a_table_hold_past_characters_of_two_code_units() {
        let markdown = "> [!NOTE]\n> 😀 *a*\n\n| 😀 `b` |\n| - |";
        let tree = read_in_utf16(markdown);
        let Block::BlockQuote { blocks, callout } = &tree[0].node else {
            panic!("{:?} is no quote", tree[0]);
        };
        let Block::Table { rows, .. } = &tree[1].node else {
            panic!("{:?} is no table", tree[1]);
        };

        assert_eq!(utf16_source(markdown, callout.as_ref().unwrap()), "[!NOTE]");
        assert_eq!(utf16_source(markdown, &first_line(&blocks[0])[1]), "*a*");
        assert_eq!(
            utf16_source(markdown, &rows[0].node.cells[0].node.inlines[1]),
            "`b`"
        );
    }

    #[test]
    fn should_place_a_node_by_its_bytes() {
        let markdown = "😀 é *a*\n\n- [x] 😀 **b**";
        let tree = read(markdown);

        assert_eq!(source(markdown, &first_line(&tree[0])[1]), "*a*");
        assert_eq!(source(markdown, &first_line(&tree[1])[1]), "**b**");
    }

    #[test]
    fn should_place_text_on_the_backslash_that_escapes_its_first_character() {
        let markdown = r"\\*x and *\*y* [[z]]\!";
        let tree = read(markdown);
        let line = first_line(&tree[0]);
        let Inline::Emph { inlines } = &line[1].node else {
            panic!("{:?} is no emphasis", line[1]);
        };

        assert_eq!(source(markdown, &line[0]), r"\\*x and ");
        assert_eq!(source(markdown, &inlines[0]), r"\*y");
        assert_eq!(source(markdown, &line[4]), r"\!");
    }

    #[test]
    fn should_place_a_bare_address_after_an_escaped_backslash() {
        let markdown = r"\\http://x.co";
        let tree = read(markdown);
        let line = first_line(&tree[0]);
        let Inline::Link { inlines, .. } = &line[1].node else {
            panic!("{:?} is no link", line[1]);
        };

        assert_eq!(source(markdown, &line[0]), r"\\");
        assert_eq!(source(markdown, &inlines[0]), "http://x.co");
    }

    #[test]
    fn should_place_a_node_after_each_kind_of_line_ending() {
        let markdown = "a\r\n\r\n*b*\r\rc\n\n`d`";
        let tree = read(markdown);

        assert_eq!(source(markdown, &first_line(&tree[1])[0]), "*b*");
        assert_eq!(source(markdown, &tree[2]), "c");
        assert_eq!(source(markdown, &first_line(&tree[3])[0]), "`d`");
    }

    #[test]
    fn should_read_an_empty_note_as_no_blocks() {
        assert_eq!(read(""), vec![]);
    }

    #[cfg(feature = "bindings")]
    #[test]
    fn should_export_the_syntax_types() {
        let directory = tempfile::tempdir().unwrap();
        let path = std::env::var_os("NOTRAS_SYNTAX_PATH")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| directory.path().join("syntax.ts"));

        specta_typescript::Typescript::default()
            .export_to(
                &path,
                &specta::Types::default().register::<Spanned<Block>>(),
                specta_serde::Format,
            )
            .unwrap();

        assert!(!std::fs::read_to_string(path).unwrap().is_empty());
    }
}

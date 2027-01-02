use std::borrow::Cow;
use std::collections::HashMap;
use std::ops::Range;

use crate::frontmatter;
use notras_markdown::{Block, Inline, Spanned};

/// The bytes of the note that `node` was read from.
fn span<T>(node: &Spanned<T>) -> Range<usize> {
    node.start as usize..node.end as usize
}

/// `strip_suffix`, ignoring ASCII case, so `.MD` strips the way `.md` does.
fn strip_suffix_ignore_case<'a>(name: &'a str, suffix: &str) -> Option<&'a str> {
    let split = name.len().checked_sub(suffix.len())?;

    if !name.is_char_boundary(split) {
        return None;
    }

    let (head, tail) = name.split_at(split);

    tail.eq_ignore_ascii_case(suffix).then_some(head)
}

/// The filename stem, which is the last source `resolve_title` falls back to.
///
/// The extension is stripped case-insensitively, matching `noteTitle` in
/// `src/core/notes.ts`. The two must agree or the same file gets one title in
/// the index and another in the open note.
pub(crate) fn title_of(rel_path: &str) -> String {
    let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    strip_suffix_ignore_case(name, ".markdown")
        .or_else(|| strip_suffix_ignore_case(name, ".md"))
        .unwrap_or(name)
        .to_string()
}

/// `line` is 1-based, `target` is the link before any `|alias`, `at` is the
/// byte in `context` where the link's shown text starts, and `shown_at` the
/// byte in the whole line as shown.
pub(crate) struct Wikilink {
    pub(crate) at: usize,
    pub(crate) context: String,
    pub(crate) line: usize,
    pub(crate) shown_at: usize,
    pub(crate) target: String,
}

/// Kept in parity with `isNotePath` in `src/core/links.ts`.
pub(crate) fn is_note_path(destination: &str) -> bool {
    if destination.starts_with('#') || destination.starts_with('/') {
        return false;
    }
    if let Some((head, _)) = destination.split_once(':') {
        let scheme = head.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && head
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
        if scheme {
            return false;
        }
    }
    let path = destination.split(['#', '?']).next().unwrap_or("");
    let name = path.rsplit('/').next().unwrap_or("");
    !name.starts_with('.')
        && (strip_suffix_ignore_case(name, ".md").is_some()
            || strip_suffix_ignore_case(name, ".markdown").is_some())
}

/// A `[[target]]`, or an `![[target]]` embed when `embed` is set, whose bytes
/// `span` holds, the embed's `!` included. `target` is the link before any
/// alias.
struct DrawnWikilink {
    embed: bool,
    span: Range<usize>,
    target: String,
}

/// The link a wikilink's `title` names, before any alias, and the text its
/// pill shows: the alias, or the link without one. An embed shows no alias,
/// since an image embed's `|400` is its width. Kept in parity with
/// `wikilinkParts` in `src/core/notes.ts`.
fn wikilink_parts(title: &str, embed: bool) -> (&str, &str) {
    match title.split_once('|') {
        Some((link, alias)) if !embed && !alias.is_empty() => (link, alias),
        Some((link, _)) => (link, link),
        None => (title, title),
    }
}

/// The part of the code span at `span` the editor draws: inside its backtick
/// runs, less the one space CommonMark strips from each side of padded code.
fn code_content(body: &str, span: &Range<usize>) -> Range<usize> {
    let ticks = body[span.clone()]
        .bytes()
        .take_while(|&byte| byte == b'`')
        .count();
    let inner = &body[span.start + ticks..span.end - ticks];
    let padded = inner.starts_with([' ', '\n'])
        && inner.ends_with([' ', '\n'])
        && !inner.bytes().all(|byte| matches!(byte, b' ' | b'\n'));
    let pad = usize::from(padded);

    span.start + ticks + pad..span.end - ticks - pad
}

/// A stretch of source a context reads as `text`.
struct Shown {
    span: Range<usize>,
    text: String,
}

/// A link the editor draws, which starts at byte `at`.
struct FoundLink {
    at: usize,
    target: String,
}

/// What a byte of a note reads as, which decides the mentions it can hold.
#[derive(Clone, Copy, Default, PartialEq)]
enum Reads {
    /// Inline code outside a link, less its backticks.
    Code,
    /// Anything else: HTML, an image, a link, a callout's marker, a block's
    /// own markup.
    #[default]
    Neither,
    /// Text outside all of those. An emphasis delimiter is prose, so emphasis
    /// inside a word leaves the word whole.
    Prose,
}

/// What a note shows, from the tree the editor reads it into.
struct Scan<'a> {
    body: &'a str,
    /// Each link in order, the outer one alone where a link holds another.
    links: Vec<FoundLink>,
    reads: Vec<Reads>,
    /// Each wikilink as the text its pill shows, each text that holds an
    /// escape or a character reference as its words, and as nothing each
    /// image, each link's brackets and destination, each emphasis delimiter
    /// and each code span's backticks, since the editor draws no text for
    /// them. In order.
    shown: Vec<Shown>,
    wikilinks: Vec<DrawnWikilink>,
}

/// The stretch of `span` its `inlines` cover, between its delimiters.
fn content_of(span: &Range<usize>, inlines: &[Spanned<Inline>]) -> Range<usize> {
    match (inlines.first(), inlines.last()) {
        (Some(first), Some(last)) => first.start as usize..last.end as usize,
        _ => span.start + 1..span.start + 1,
    }
}

impl Scan<'_> {
    /// Draws no text for `span`.
    fn hide(&mut self, span: Range<usize>) {
        if !span.is_empty() {
            self.shown.push(Shown {
                span,
                text: String::new(),
            });
        }
    }

    /// Reads the `inlines` that `span` holds between delimiters that draw no
    /// text.
    fn delimited(&mut self, span: &Range<usize>, inlines: &[Spanned<Inline>], in_link: bool) {
        let content = content_of(span, inlines);

        self.hide(span.start..content.start);
        self.inlines(inlines, in_link);
        self.hide(content.end..span.end);
    }

    fn inlines(&mut self, inlines: &[Spanned<Inline>], in_link: bool) {
        let body = self.body;
        let prose = if in_link {
            Reads::Neither
        } else {
            Reads::Prose
        };

        for inline in inlines {
            let at = span(inline);

            match &inline.node {
                Inline::Text { literal } => {
                    self.reads[at.clone()].fill(prose);
                    if *literal != body[at.clone()] {
                        self.shown.push(Shown {
                            span: at,
                            text: literal.clone(),
                        });
                    }
                }
                Inline::LineBreak => match body[at.clone()].find('\n') {
                    Some(line_end) => self.hide(at.start..at.start + line_end),
                    // A table cell's `<br>` ends no line, and the words on
                    // its two sides are apart.
                    None => self.shown.push(Shown {
                        span: at,
                        text: " ".to_owned(),
                    }),
                },
                Inline::SoftBreak => {}
                Inline::Code { .. } => {
                    let content = code_content(body, &at);

                    self.reads[at.clone()].fill(Reads::Neither);
                    if !in_link {
                        self.reads[content.clone()].fill(Reads::Code);
                    }
                    self.hide(at.start..content.start);
                    self.hide(content.end..at.end);
                }
                Inline::Emph { inlines: held }
                | Inline::Strikethrough { inlines: held }
                | Inline::Strong { inlines: held } => {
                    self.reads[at.clone()].fill(prose);
                    self.delimited(&at, held, in_link);
                }
                Inline::Link {
                    inlines: label,
                    url,
                    ..
                } => {
                    self.reads[at.clone()].fill(Reads::Neither);
                    // A link inside a link is part of the outer one's label,
                    // and an empty label draws nothing to follow.
                    if !in_link && !label.is_empty() {
                        self.links.push(FoundLink {
                            at: at.start,
                            target: url.clone(),
                        });
                    }
                    self.delimited(&at, label, true);
                }
                Inline::HtmlInline { image: true, .. } | Inline::Image { .. } => {
                    self.reads[at.clone()].fill(Reads::Neither);
                    self.hide(at);
                }
                Inline::HtmlInline { image: false, .. } => self.reads[at].fill(Reads::Neither),
                Inline::WikiLink { embed, title } => {
                    let (target, shown) = wikilink_parts(title, *embed);

                    self.reads[at.clone()].fill(Reads::Neither);
                    self.shown.push(Shown {
                        span: at.clone(),
                        text: shown.to_owned(),
                    });
                    self.wikilinks.push(DrawnWikilink {
                        embed: *embed,
                        span: at,
                        target: target.to_owned(),
                    });
                }
            }
        }
    }

    fn blocks(&mut self, blocks: &[Spanned<Block>]) {
        for block in blocks {
            match &block.node {
                // The `&nbsp;` an empty paragraph is saved as.
                Block::Paragraph { inlines } if inlines.is_empty() => self.hide(span(block)),
                Block::Heading { inlines, .. } | Block::Paragraph { inlines } => {
                    self.inlines(inlines, false);
                }
                Block::BlockQuote { blocks: quoted, .. } => self.blocks(quoted),
                Block::List { items, .. } => {
                    for item in items {
                        self.blocks(&item.node.blocks);
                    }
                }
                Block::Table { rows, .. } => {
                    for cell in rows.iter().flat_map(|row| &row.node.cells) {
                        self.inlines(&cell.node.inlines, false);
                    }
                }
                Block::CodeBlock { .. }
                | Block::HtmlBlock { .. }
                | Block::LinkReferenceDefinition { .. }
                | Block::ThematicBreak => {}
            }
        }
    }
}

/// What the editor draws of `body`.
fn scan(body: &str) -> Scan<'_> {
    let mut scan = Scan {
        body,
        links: Vec::new(),
        reads: vec![Reads::Neither; body.len()],
        shown: Vec::new(),
        wikilinks: Vec::new(),
    };

    scan.blocks(&notras_markdown::read(body));
    scan
}

/// The byte offset each line of `body` starts at, so a note with thousands of
/// links counts its newlines once rather than once per link.
fn line_starts(body: &str) -> Vec<usize> {
    std::iter::once(0)
        .chain(body.match_indices('\n').map(|(at, _)| at + 1))
        .collect()
}

/// How much of a long line a link keeps around itself as its context. Storing
/// the whole line for each of thousands of links on one line grows the index
/// as links times line length, and the mentions row shows 32 characters before
/// a link and what fits after it.
const CONTEXT_BEFORE: usize = 160;
const CONTEXT_AFTER: usize = 400;

/// `body[range]` with each of `shown`, the pieces inside it in order, read as
/// its text.
fn read_as_shown(body: &str, range: Range<usize>, shown: &[Shown]) -> String {
    let mut text = String::new();
    let mut cursor = range.start;

    for piece in shown {
        text.push_str(&body[cursor..piece.span.start]);
        text.push_str(&piece.text);
        cursor = piece.span.end;
    }
    text.push_str(&body[cursor..range.end]);

    text
}

/// Where each piece starts once the whole body is read as shown, so a line with
/// thousands of links is measured once rather than once per link.
struct Columns<'a> {
    pieces: &'a [Shown],
    starts: Vec<usize>,
}

impl<'a> Columns<'a> {
    fn new(pieces: &'a [Shown]) -> Self {
        let mut read = 0;
        let mut cursor = 0;
        let starts = pieces
            .iter()
            .map(|piece| {
                let start = read + piece.span.start - cursor;
                read = start + piece.text.len();
                cursor = piece.span.end;
                start
            })
            .collect();
        Self { pieces, starts }
    }

    /// The byte source byte `at`, or the piece holding it, is shown at.
    fn shown(&self, at: usize) -> usize {
        let Some(last) = self
            .pieces
            .partition_point(|piece| piece.span.start <= at)
            .checked_sub(1)
        else {
            return at;
        };
        let piece = &self.pieces[last];
        if at < piece.span.end {
            self.starts[last]
        } else {
            self.starts[last] + piece.text.len() + at - piece.span.end
        }
    }

    /// How many bytes are shown from source byte `from` to source byte `to`.
    fn between(&self, from: usize, to: usize) -> usize {
        self.shown(to) - self.shown(from)
    }
}

/// Where a window before `at` starts so that it shows `CONTEXT_BEFORE` bytes,
/// not counting what `before`, the pieces ending at or before `at`, hides. A
/// long destination would otherwise fill the lead and push its label out. The
/// window starts no earlier than `line_start`.
fn lead_start(before: &[Shown], at: usize, line_start: usize) -> usize {
    let mut from = at.saturating_sub(CONTEXT_BEFORE);
    // Counting pieces rather than bytes still crosses one long destination
    // whole. Without a bound, a line of pieces with nothing shown between them
    // walks back over every one for each link on it: 1.6s against 0.3s for
    // 20k image links on one line.
    for piece in before.iter().rev().take(CONTEXT_BEFORE) {
        if piece.span.end <= from {
            break;
        }
        from = from.saturating_sub(piece.span.len().saturating_sub(piece.text.len()));
    }
    from.max(line_start)
}

/// The 1-based line holding byte `at`, that line's text with each of `shown`
/// read as its text, and the byte in that text where `at`, or the piece
/// holding it, now starts. A long line is cut to a window around `at`, keeping
/// whole any piece the window cuts. Unlike the note browser's preview, an
/// embed keeps its target, since the row may be the embed's own.
fn line_at(
    body: &str,
    starts: &[usize],
    columns: &Columns<'_>,
    at: usize,
) -> (usize, String, usize) {
    let shown = columns.pieces;
    let line = starts.partition_point(|&start| start <= at);
    let line_end = starts.get(line).map_or(body.len(), |next| next - 1);
    let before = &shown[..shown.partition_point(|piece| piece.span.end <= at)];
    let from = body.floor_char_boundary(lead_start(before, at, starts[line - 1]));
    let to = body.ceil_char_boundary((at + CONTEXT_AFTER).min(line_end));
    let inside = &shown[shown.partition_point(|piece| piece.span.end <= from)
        ..shown.partition_point(|piece| piece.span.start < to)];
    let from = inside
        .first()
        .map_or(from, |piece| piece.span.start.min(from));
    let to = inside.last().map_or(to, |piece| piece.span.end.max(to));
    let text = read_as_shown(body, from..to, inside);

    (
        line,
        text.trim_end_matches('\r').to_owned(),
        columns.between(from, at),
    )
}

pub(crate) struct BodyTitle {
    pub text: String,
    pub line: usize,
}

/// The text a title takes from `inlines`, a line for each line of the source.
/// It reads through a pair of tags, and takes a wikilink's label and nothing
/// for an embed.
fn inline_title(inlines: &[Spanned<Inline>], source: &str) -> String {
    inlines
        .iter()
        .map(|inline| match &inline.node {
            Inline::HtmlInline { inlines: held, .. } if held.is_empty() => {
                Cow::Owned("\n".repeat(source[span(inline)].matches('\n').count()))
            }
            Inline::Image { .. } => {
                Cow::Owned("\n".repeat(source[span(inline)].matches('\n').count()))
            }
            Inline::LineBreak | Inline::SoftBreak => Cow::Borrowed("\n"),
            // A line feed written as a character reference ends no source line.
            Inline::Text { literal } if !source[span(inline)].contains('\n') => {
                Cow::Owned(literal.replace('\n', " "))
            }
            Inline::Code { lines: text, .. } | Inline::Text { literal: text } => {
                Cow::Borrowed(text.as_str())
            }
            Inline::WikiLink { embed: true, .. } => Cow::Borrowed(""),
            Inline::WikiLink {
                embed: false,
                title,
            } => Cow::Borrowed(wikilink_parts(title, false).1),
            Inline::Emph { inlines: held }
            | Inline::HtmlInline { inlines: held, .. }
            | Inline::Link { inlines: held, .. }
            | Inline::Strikethrough { inlines: held }
            | Inline::Strong { inlines: held } => Cow::Owned(inline_title(held, source)),
        })
        .collect()
}

/// The first readable line of `inlines`, whose block starts at byte `start` of
/// `source`.
fn line_title(inlines: &[Spanned<Inline>], start: usize, source: &str) -> Option<BodyTitle> {
    let text = inline_title(inlines, source);
    let (at, line) = text
        .split('\n')
        .enumerate()
        .find(|(_, line)| !line.chars().all(frontmatter::is_space))?;

    Some(BodyTitle {
        text: line
            .split(frontmatter::is_space)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        line: source[..start].matches('\n').count() + at,
    })
}

/// The title in `blocks`. Code, HTML and tables hold no title.
fn block_title(blocks: &[Spanned<Block>], source: &str) -> Option<BodyTitle> {
    blocks.iter().find_map(|block| match &block.node {
        Block::Heading { inlines, .. } | Block::Paragraph { inlines } => {
            line_title(inlines, span(block).start, source)
        }
        Block::List { items, .. } => items
            .iter()
            .find_map(|item| block_title(&item.node.blocks, source)),
        Block::BlockQuote { blocks: quoted, .. } => block_title(quoted, source),
        Block::CodeBlock { .. }
        | Block::HtmlBlock { .. }
        | Block::LinkReferenceDefinition { .. }
        | Block::Table { .. }
        | Block::ThematicBreak => None,
    })
}

/// The first readable source line of `text`.
fn readable_line(text: &str) -> Option<BodyTitle> {
    block_title(&notras_markdown::read(text), text)
}

/// Enough for a title and the block after it in nearly every note.
const TITLE_WINDOW: usize = 2048;

/// Whether a `[label]: destination` sits anywhere in `body`, which can resolve
/// a `[label]` above it.
fn has_link_definition(body: &str) -> bool {
    body.match_indices("]:").any(|(at, _)| {
        body[..at]
            .rfind(['[', ']', '\n'])
            .is_some_and(|open| body.as_bytes()[open] == b'[')
    })
}

/// Whether `line` ends a paragraph above it whatever follows: a blank line, or
/// an ATX heading, a fence or a non-empty list item at most three spaces in:
/// some of the starts CommonMark lets interrupt a paragraph. A quote, a rule
/// or an HTML start also interrupts one, and leaving them out only widens the
/// window. `PARAGRAPH_BREAK` in `src/core/notes.ts` is the same test.
fn breaks_paragraph(line: &str) -> bool {
    let line = line.trim_end_matches('\r');
    let rest = line.trim_start_matches(' ');
    if rest.bytes().all(|byte| matches!(byte, b' ' | b'\t')) {
        return true;
    }
    if line.len() - rest.len() > 3 {
        return false;
    }
    let hashes = rest.bytes().take_while(|&byte| byte == b'#').count();
    let heading = (1..=6).contains(&hashes)
        && rest[hashes..]
            .chars()
            .next()
            .is_none_or(|ch| matches!(ch, ' ' | '\t'));
    let ticks = rest.bytes().take_while(|&byte| byte == b'`').count();
    let fence = (ticks >= 3 && !rest[ticks..].contains('`')) || rest.starts_with("~~~");
    let item = rest
        .strip_prefix(['-', '+', '*'])
        .or_else(|| rest.strip_prefix("1."))
        .or_else(|| rest.strip_prefix("1)"))
        .is_some_and(|after| {
            after.starts_with([' ', '\t']) && !after.trim_matches([' ', '\t']).is_empty()
        });

    heading || fence || item
}

/// Whether a whole line after line `line` of `window` ends the title's
/// paragraph, so no later line can close a link or code span the title line
/// opens, or turn it into a table header or a setext heading.
fn ends_title_paragraph(window: &str, line: usize) -> bool {
    window
        .rsplit_once('\n')
        .is_some_and(|(whole, _)| whole.split('\n').skip(line + 1).any(breaks_paragraph))
}

/// The first readable source line, matching `bodyTitle` in TypeScript.
///
/// A title sits near the top of a note, so like `bodyTitle` this reads a
/// window from the start that doubles until it holds the answer: the title,
/// with a line after it that ends its paragraph.
pub(crate) fn body_title(body: &str) -> Option<BodyTitle> {
    std::iter::successors(Some(TITLE_WINDOW), |end| end.checked_mul(2))
        .take_while(|end| *end < body.len())
        .find_map(|end| {
            let window = &body[..body.floor_char_boundary(end)];

            // An unresolved reference keeps its brackets, and a definition
            // further down would resolve it.
            readable_line(window).filter(|found| {
                ends_title_paragraph(window, found.line)
                    && !(found.text.contains('[') && has_link_definition(body))
            })
        })
        .or_else(|| readable_line(body))
}

/// Readable body title, imported title, then filename stem, matching TypeScript.
pub(crate) fn resolve_title(parsed: &frontmatter::Parsed<'_>, rel_path: &str) -> String {
    body_title(parsed.body)
        .map(|title| title.text)
        .or_else(|| parsed.frontmatter.title.clone())
        .unwrap_or_else(|| title_of(rel_path))
}

/// The body text search indexes: what rich mode shows less the title line,
/// which the index already holds as the title. A hit there is a title hit, and
/// counting it again would mark every title search as a body hit too.
pub(crate) fn search_text(body: &str) -> String {
    readable_text(body, body_title(body).map(|title| title.line)).text
}

/// The line of `body`, from 1, that each line of its [`search_text`] starts on.
pub(crate) fn search_text_lines(body: &str) -> Vec<usize> {
    readable_text(body, body_title(body).map(|title| title.line)).lines
}

/// Text put together from parts of a body.
struct ReadableText {
    /// The line of the body each line of `text` starts on, from 1.
    lines: Vec<usize>,
    text: String,
}

impl ReadableText {
    /// Add `part`, which starts on `line` of the body.
    fn push(&mut self, part: &str, line: usize) {
        for (passed, piece) in part.split_inclusive('\n').enumerate() {
            if self.text.is_empty() || self.text.ends_with('\n') {
                self.lines.push(line + passed);
            }
            self.text.push_str(piece);
        }
    }

    fn trimmed(mut self) -> Self {
        let blank = self.text.len() - self.text.trim_start_matches('\n').len();
        self.lines.drain(..blank);
        self.text = self.text.trim_matches('\n').to_owned();
        self.lines.truncate(self.text.split('\n').count());
        self
    }
}

/// Reads a body into the text rich mode shows.
struct Reading<'a> {
    body: &'a str,
    skip_line: Option<usize>,
    /// The byte each line of the body starts at.
    starts: Vec<usize>,
    text: ReadableText,
}

impl Reading<'_> {
    /// The line of the body, from 1, that holds byte `at`.
    fn line_of(&self, at: usize) -> usize {
        self.starts.partition_point(|&start| start <= at)
    }

    /// Adds `part`, read from byte `at` of the body.
    fn push(&mut self, part: &str, at: usize) {
        let line = self.line_of(at);

        self.text.push(part, line);
    }

    /// Adds `part`, read from byte `at` of the body with a line for each
    /// source line it runs over, less the line that `skip_line` leaves out.
    fn push_lines(&mut self, part: &str, at: usize) {
        let first = self.line_of(at);

        for (passed, piece) in part.split_inclusive('\n').enumerate() {
            if self.skip_line != Some(first + passed - 1) {
                self.text.push(piece, first + passed);
            }
        }
    }

    fn inlines(&mut self, inlines: &[Spanned<Inline>]) {
        let body = self.body;

        for inline in inlines {
            let at = span(inline);
            let skipped = self.skip_line == Some(self.line_of(at.start) - 1);

            match &inline.node {
                Inline::Emph { inlines: held }
                | Inline::Link { inlines: held, .. }
                | Inline::Strikethrough { inlines: held }
                | Inline::Strong { inlines: held } => self.inlines(held),
                // Find reads an image as a line break, so it splits words here too.
                Inline::HtmlInline { image: true, .. }
                | Inline::Image { .. }
                | Inline::LineBreak
                | Inline::SoftBreak => self.push("\n", at.start),
                Inline::Code { lines: text, .. } | Inline::HtmlInline { literal: text, .. } => {
                    self.push_lines(text, at.start);
                }
                Inline::Text { literal } if body[at.clone()].contains('\n') => {
                    self.push_lines(literal, at.start);
                }
                // A line feed written as a character reference ends no source line.
                Inline::Text { literal } if !skipped => {
                    for piece in literal.split_inclusive('\n') {
                        self.push(piece, at.start);
                    }
                }
                Inline::WikiLink { .. } if !skipped => self.push(&body[at.clone()], at.start),
                Inline::Text { .. } | Inline::WikiLink { .. } => {}
            }
        }
    }

    fn blocks(&mut self, blocks: &[Spanned<Block>]) {
        let body = self.body;

        for block in blocks {
            let at = span(block).start;

            match &block.node {
                Block::Heading { inlines, .. } | Block::Paragraph { inlines } => {
                    self.inlines(inlines);
                }
                Block::BlockQuote {
                    blocks: quoted,
                    callout,
                } => {
                    // Rich mode draws a callout's marker as its type's label.
                    if let Some(marker) = callout {
                        self.push(&marker.node.kind, span(marker).start);
                        self.push("\n", span(marker).start);
                    }
                    self.blocks(quoted);
                }
                Block::CodeBlock {
                    fenced, literal, ..
                } => {
                    // A fence sits on the line above its code.
                    let code = if *fenced {
                        body[at..].find('\n').map_or(at, |end| at + end + 1)
                    } else {
                        at
                    };

                    self.push(literal, code);
                }
                Block::HtmlBlock { image, literal } => {
                    if !image {
                        self.push(literal, at);
                    }
                }
                Block::List { items, .. } => {
                    for item in items {
                        self.blocks(&item.node.blocks);
                        self.push("\n", span(item).start);
                    }
                }
                Block::Table { rows, .. } => {
                    for row in rows {
                        for cell in &row.node.cells {
                            self.inlines(&cell.node.inlines);
                            self.push("\n", span(cell).start);
                        }
                        self.push("\n", span(row).start);
                    }
                }
                Block::LinkReferenceDefinition { .. } | Block::ThematicBreak => continue,
            }
            self.push("\n", at);
        }
    }
}

/// The body text rich mode shows, less reference definitions and the text on
/// `skip_line`. Link destinations and images show as no text in the editor,
/// so a hit on them could never be found in the note. A definition shows as
/// code, but it holds a link's destination, so it is left out the way an inline
/// link's destination is. `link:` finds the destinations links use.
fn readable_text(body: &str, skip_line: Option<usize>) -> ReadableText {
    let mut reading = Reading {
        body,
        skip_line,
        starts: line_starts(body),
        text: ReadableText {
            lines: Vec::new(),
            text: String::new(),
        },
    };

    reading.blocks(&notras_markdown::read(body));
    reading.text.trimmed()
}

/// Kept in parity with the editor's reader: `should_find_the_wikilinks_the_editor_renders`
/// below and `src/components/editor/wikilink.spec.ts` assert one table of cases.
pub(crate) fn wikilinks(body: &str) -> Vec<Wikilink> {
    let starts = line_starts(body);
    let Scan {
        shown, wikilinks, ..
    } = scan(body);
    let columns = Columns::new(&shown);

    wikilinks
        .into_iter()
        .filter(|link| !link.target.is_empty())
        .map(|link| {
            let open = link.span.start + usize::from(link.embed);
            let (line, context, at) = line_at(body, &starts, &columns, open);

            Wikilink {
                at,
                context,
                line,
                shown_at: columns.between(starts[line - 1], open),
                target: link.target,
            }
        })
        .collect()
}

/// `at` is the byte in `context` where the link starts, and `shown_at` the
/// byte in the whole line as shown.
pub(crate) struct MarkdownLink {
    pub(crate) at: usize,
    pub(crate) context: String,
    pub(crate) line: usize,
    pub(crate) shown_at: usize,
    pub(crate) target: String,
}

/// Kept in parity with the editor's parser the way `wikilinks` is:
/// `should_find_the_markdown_note_links_the_editor_renders` below and
/// `src/components/editor/markdown-link.spec.ts` assert one table of cases.
pub(crate) fn destinations(body: &str) -> Vec<MarkdownLink> {
    let starts = line_starts(body);
    let Scan { links, shown, .. } = scan(body);
    let columns = Columns::new(&shown);

    links
        .into_iter()
        .map(|link| {
            let (line, context, at) = line_at(body, &starts, &columns, link.at);

            MarkdownLink {
                at,
                context,
                line,
                shown_at: columns.between(starts[line - 1], link.at),
                target: link.target,
            }
        })
        .collect()
}

#[cfg(test)]
pub(crate) fn markdown_links(body: &str) -> Vec<MarkdownLink> {
    destinations(body)
        .into_iter()
        .filter(|link| is_note_path(&link.target))
        .collect()
}

/// Byte length of the prefix that folds to `needle`. Both sides fold char by
/// char, so a dotted I or a final sigma cannot fold one way in the title and
/// another in the text.
fn case_insensitive_prefix(text: &str, needle: &[char]) -> Option<usize> {
    let mut wanted = needle.iter();
    let mut consumed = 0;

    for ch in text.chars() {
        if wanted.len() == 0 {
            break;
        }
        for lower in ch.to_lowercase() {
            if wanted.next() != Some(&lower) {
                return None;
            }
        }
        consumed += ch.len_utf8();
    }

    (wanted.len() == 0 && consumed > 0).then_some(consumed)
}

/// A line of a note as the editor shows it.
#[derive(Default)]
pub(crate) struct ShownLine {
    /// The bytes of `text` that are inline code outside a link.
    pub(crate) code: Vec<Range<usize>>,
    pub(crate) line: usize,
    /// Whether this is the readable line that names the note.
    pub(crate) names_note: bool,
    /// The bytes of `text` that are prose, so outside code, HTML and links.
    /// Emphasis inside a word leaves the word whole.
    pub(crate) prose: Vec<Range<usize>>,
    pub(crate) text: String,
    /// What the text so far ends in, which more of the same continues.
    open: Reads,
}

impl ShownLine {
    fn push(&mut self, text: &str, reads: Reads) {
        let start = self.text.len();
        self.text.push_str(text);
        let runs = match reads {
            Reads::Code => &mut self.code,
            Reads::Neither => {
                self.open = Reads::Neither;
                return;
            }
            Reads::Prose => &mut self.prose,
        };
        if text.is_empty() {
            return;
        }
        match runs.last_mut() {
            Some(last) if self.open == reads => last.end = self.text.len(),
            _ => runs.push(start..self.text.len()),
        }
        self.open = reads;
    }
}

/// Each line of `body` that shows prose or inline code, which is where a
/// note can be mentioned. A name inside `[[...]]` or a markdown link is a
/// link already.
pub(crate) fn shown_lines(body: &str) -> Vec<ShownLine> {
    let Scan { reads, shown, .. } = scan(body);
    let title = body_title(body).map(|title| title.line);
    let starts = line_starts(body);
    let mut pieces = shown.iter().peekable();
    let mut lines = Vec::new();

    for (at, &start) in starts.iter().enumerate() {
        let end = starts.get(at + 1).map_or(body.len(), |next| next - 1);
        let mut line = ShownLine {
            line: at + 1,
            names_note: title == Some(at),
            ..ShownLine::default()
        };
        let mut cursor = start;

        while cursor < end {
            while pieces.next_if(|piece| piece.span.end <= cursor).is_some() {}
            let piece = pieces.peek().filter(|piece| piece.span.start < end);
            let stop = piece.map_or(end, |piece| piece.span.start.max(cursor));
            while cursor < stop {
                let read = reads[cursor];
                let to = (cursor..stop)
                    .find(|&byte| reads[byte] != read)
                    .unwrap_or(stop);
                line.push(&body[cursor..to], read);
                cursor = to;
            }
            if let Some(piece) = piece {
                line.push(&piece.text, reads[piece.span.start]);
                cursor = piece.span.end;
            }
        }
        if !(line.prose.is_empty() && line.code.is_empty()) {
            lines.push(line);
        }
    }

    lines
}

/// `text` cut to a window around `at`, and where `at` falls in it.
pub(crate) fn around(text: &str, at: usize) -> (&str, usize) {
    let from = text.floor_char_boundary(at.saturating_sub(CONTEXT_BEFORE));
    let to = text.ceil_char_boundary(at + CONTEXT_AFTER);

    (&text[from..to], at - from)
}

fn is_word(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

/// The first character of `text`, and the rest of the word it starts, folded.
fn first_word(text: &str) -> String {
    let mut folded = text.chars().flat_map(char::to_lowercase);
    folded
        .next()
        .into_iter()
        .chain(folded.take_while(|&ch| is_word(ch)))
        .collect()
}

/// Whether `ch` beside a filename makes it part of a longer name or path.
fn joins_name(ch: char) -> bool {
    is_word(ch) || matches!(ch, '-' | '.' | '/' | '\\' | '+' | '@' | '~')
}

/// Whether `rest` carries on the filename it follows. Full stops end a
/// sentence unless more of a name follows them.
fn continues_name(rest: &str) -> bool {
    rest.trim_start_matches('.')
        .chars()
        .next()
        .is_some_and(joins_name)
}

/// What a note can be mentioned by.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Phrase<'a> {
    /// A filename, named whole in prose or inline code.
    File(&'a str),
    /// A path in the library, named whole in prose or inline code, alone or
    /// after the library folder.
    Path(&'a str),
    /// A title, named as whole words in prose.
    Title(&'a str),
}

impl<'a> Phrase<'a> {
    pub(crate) fn text(self) -> &'a str {
        match self {
            Self::File(text) | Self::Path(text) | Self::Title(text) => text,
        }
    }
}

pub(crate) fn fold(text: &str) -> Vec<char> {
    text.chars().flat_map(char::to_lowercase).collect()
}

/// `found` in reading order, without each phrase inside a longer file or path,
/// where it is part of that name. A title as long as the file is left out too.
fn outside_longer_names<'a>(
    mut found: Vec<(Phrase<'a>, Range<usize>)>,
) -> Vec<(Phrase<'a>, Range<usize>)> {
    found.sort_by_key(|(_, at)| at.start);
    let files: Vec<Range<usize>> = found
        .iter()
        .filter(|(phrase, _)| !matches!(phrase, Phrase::Title(_)))
        .map(|(_, at)| at.clone())
        .collect();
    found.retain(|(phrase, at)| {
        let is_title = matches!(phrase, Phrase::Title(_));
        !files.iter().any(|file| {
            file.start <= at.start && at.end <= file.end && (is_title || at.len() < file.len())
        })
    });
    found
}

/// Phrases to look for together, folded and grouped by first word, so a place
/// in a line is tried against only the phrases that could start there.
pub(crate) struct PhraseSearch<'a> {
    by_first_word: HashMap<String, Vec<(Vec<char>, Phrase<'a>)>>,
    roots: Vec<Vec<char>>,
}

impl<'a> PhraseSearch<'a> {
    /// `roots` is each way a note can write the library folder, with no
    /// separator at its end.
    pub(crate) fn new(phrases: &[Phrase<'a>], roots: &[String]) -> Self {
        let mut by_first_word: HashMap<String, Vec<(Vec<char>, Phrase)>> = HashMap::new();
        for phrase in phrases {
            let folded = fold(phrase.text());
            if !folded.is_empty() {
                let entry = by_first_word.entry(first_word(phrase.text())).or_default();
                entry.push((folded, *phrase));
            }
        }
        Self {
            by_first_word,
            roots: roots.iter().map(|root| fold(root)).collect(),
        }
    }

    /// The byte of `text` after the library folder and one separator, where
    /// `text` opens with them.
    pub(crate) fn path_after_root(&self, text: &str) -> Option<usize> {
        self.roots.iter().find_map(|root| {
            let len = case_insensitive_prefix(text, root)?;
            text[len..].starts_with(['/', '\\']).then_some(len + 1)
        })
    }

    /// Each phrase `text` names, with the byte it starts at, in the order they
    /// appear. A path after the library folder starts at the folder. A phrase
    /// that repeats itself is not found inside its own mention. A title
    /// overlapping another is found too, but nothing is found inside a longer
    /// file or path, where it is part of that name.
    pub(crate) fn find(
        &self,
        text: &str,
        prose: &[Range<usize>],
        code: &[Range<usize>],
    ) -> Vec<(Phrase<'a>, usize)> {
        let mut runs: Vec<(&Range<usize>, bool)> = prose
            .iter()
            .map(|run| (run, false))
            .chain(code.iter().map(|run| (run, true)))
            .collect();
        runs.sort_by_key(|(run, _)| run.start);
        let mut ends: HashMap<Phrase, usize> = HashMap::new();
        let mut found: Vec<(Phrase, Range<usize>)> = Vec::new();

        for (range, in_code) in runs {
            let run = &text[range.clone()];
            let mut before = None;
            let mut path_and_folder_at = None;

            for (at, ch) in run.char_indices() {
                let starts_word = !before.is_some_and(is_word);
                let starts_name = !before.is_some_and(joins_name);
                before = Some(ch);
                if starts_name {
                    if let Some(len) = self.path_after_root(&run[at..]) {
                        path_and_folder_at = Some((at + len, at));
                    }
                }
                let root = path_and_folder_at
                    .filter(|(path, _)| *path == at)
                    .map(|(_, root)| root);
                // A library path is kept with `/`, whatever the folder is written with.
                let slashed = root.map(|_| run[at..].replace('\\', "/"));
                let candidates = starts_word
                    .then(|| self.by_first_word.get(&first_word(&run[at..])))
                    .flatten();
                let start = range.start + at;

                for (folded, phrase) in candidates.into_iter().flatten() {
                    let read = match (phrase, &slashed) {
                        (Phrase::Path(_), Some(slashed)) => slashed,
                        _ => &run[at..],
                    };
                    let Some(len) = case_insensitive_prefix(read, folded) else {
                        continue;
                    };
                    let rest = &run[at + len..];
                    let (whole, from) = match phrase {
                        Phrase::File(_) => (starts_name && !continues_name(rest), at),
                        Phrase::Path(_) => (
                            (starts_name || root.is_some()) && !continues_name(rest),
                            root.unwrap_or(at),
                        ),
                        Phrase::Title(_) => {
                            (!in_code && !rest.chars().next().is_some_and(is_word), at)
                        }
                    };
                    if !whole || ends.get(phrase).is_some_and(|&end| start < end) {
                        continue;
                    }
                    ends.insert(*phrase, start + len);
                    found.push((*phrase, range.start + from..start + len));
                }
            }
        }

        outside_longer_names(found)
            .into_iter()
            .map(|(phrase, at)| (phrase, at.start))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;
    use proptest::prelude::*;

    /// Each of `phrases` in `body`: the phrase, its line, the context, and
    /// where the phrase starts in it.
    fn mentions<'a>(
        body: &str,
        phrases: &[Phrase<'a>],
        exclude_title_line: bool,
    ) -> Vec<(Phrase<'a>, usize, String, usize)> {
        rooted_mentions(body, phrases, &[], exclude_title_line)
    }

    /// As `mentions`, in a library whose folder a note can write as `roots`.
    fn rooted_mentions<'a>(
        body: &str,
        phrases: &[Phrase<'a>],
        roots: &[&str],
        exclude_title_line: bool,
    ) -> Vec<(Phrase<'a>, usize, String, usize)> {
        let roots: Vec<String> = roots.iter().copied().map(String::from).collect();
        let search = PhraseSearch::new(phrases, &roots);
        shown_lines(body)
            .iter()
            .filter(|line| !(exclude_title_line && line.names_note))
            .flat_map(|line| {
                search
                    .find(&line.text, &line.prose, &line.code)
                    .into_iter()
                    .map(|(phrase, at)| {
                        let (context, at) = around(&line.text, at);
                        (phrase, line.line, context.to_owned(), at)
                    })
            })
            .collect()
    }

    fn title_mentions<'a>(
        body: &str,
        titles: &[&'a str],
        exclude_title_line: bool,
    ) -> Vec<(&'a str, usize, String, usize)> {
        let phrases: Vec<_> = titles.iter().copied().map(Phrase::Title).collect();
        mentions(body, &phrases, exclude_title_line)
            .into_iter()
            .map(|(phrase, line, context, at)| (phrase.text(), line, context, at))
            .collect()
    }

    fn bare_mentions(
        body: &str,
        title: &str,
        exclude_title_line: bool,
    ) -> Vec<(usize, String, usize)> {
        title_mentions(body, &[title], exclude_title_line)
            .into_iter()
            .map(|(_, line, context, at)| (line, context, at))
            .collect()
    }

    proptest! {
        #[test]
        fn should_find_many_titles_as_each_is_found_alone(
            pieces in prop::collection::vec(
                prop::sample::select(vec![
                    "atlas", "Atlas", "ATLAS map", "map", "map map", "café", "CAFÉ", "a", "b_a",
                    "İ", "ς", "ß", "&amp;", "[[atlas]]", "[map](a.md)", "[[", "]]", "`atlas`",
                    "**", "*", "_", "\\", "# ", "- ", "> ", "|", "<b>", "</b>", "```\n",
                    " ", " ", " ", "\n", "\n\n", ".", "c++", "https://a.co/map",
                ]),
                0..40,
            ),
            exclude_title_line: bool,
        ) {
            let titles = [
                "atlas", "Atlas map", "map", "map map", "Café", "a", "amp", "İ", "Σ", "ß",
                "c++", "+", "", "b_a",
            ];
            let body = pieces.concat();
            let together = title_mentions(&body, &titles, exclude_title_line);
            for title in titles {
                let among: Vec<_> = together
                    .iter()
                    .filter(|(found, ..)| *found == title)
                    .map(|(_, line, context, at)| (*line, context.clone(), *at))
                    .collect();
                prop_assert_eq!(&among, &bare_mentions(&body, title, exclude_title_line));
            }
        }
    }

    proptest! {
        #[test]
        fn should_read_a_note_of_any_shape(
            pieces in prop::collection::vec(
                prop::sample::select(vec![
                    "a", "b c", " ", "  ", "\n", "\n\n", "\r\n", "\t", "*", "**", "_", "~~", "`",
                    "[", "]", "(", ")", "!", "|", "\\", "<", ">", "&amp;", "&#x80;", "&copy;",
                    "&nbsp;", "# ", "- ", "1. ", "> ", "- [ ] ", "http://x.co", "www.a.b", "a@b.co",
                    "[[", "]]", "![[", "<b>", "</b>", "<br>", "<img src=\"x\">", "```\n", "    ",
                    "é", "😀", "|-|", "[!NOTE]", "---", "===", "[x]: y", "<!--", "-->", "\u{a0}",
                ]),
                0..60,
            ),
        ) {
            let body = pieces.concat();
            let search = PhraseSearch::new(
                &[
                    Phrase::Title("a"),
                    Phrase::Title("b c"),
                    Phrase::File("x.co"),
                    Phrase::Path("b c"),
                ],
                &["a".to_owned(), "<b>".to_owned()],
            );

            for line in shown_lines(&body) {
                search.find(&line.text, &line.prose, &line.code);
            }
            wikilinks(&body);
            destinations(&body);
            let text = search_text(&body);
            if !text.is_empty() {
                prop_assert_eq!(search_text_lines(&body).len(), text.split('\n').count());
            }
        }
    }

    /// Whether the index read `read`, each a target, its line as shown, the
    /// byte its link starts at there and its line, where the editor draws
    /// `drawn`, each a target, what its line shows before it and from it on,
    /// and for a link the text it draws linked.
    fn reads_as_drawn(read: &[(String, String, usize, usize)], drawn: &Value, lines: bool) -> bool {
        let mut read = read.iter().peekable();

        let drawn_as_read = drawn.as_array().unwrap().iter().all(|link| {
            let Some((target, context, at, line)) = read.next() else {
                return false;
            };
            let label = link[3].as_str().unwrap_or_default();

            // The editor draws links to one place with nothing between them
            // as one link, so the index's later ones start inside its text.
            while read
                .next_if(|(next, _, start, on)| {
                    next == target && on == line && *start < at + label.len()
                })
                .is_some()
            {}

            let (lead, rest) = context.split_at(*at);

            target == link[0].as_str().unwrap()
                && (!lines
                    || lead.ends_with(link[1].as_str().unwrap())
                        && rest.starts_with(link[2].as_str().unwrap()))
        });

        drawn_as_read && read.next().is_none()
    }

    /// `src/components/editor/index-parity.spec.ts` writes what the editor
    /// draws for the same corpus, so the two sides are held to one file.
    #[test]
    fn should_read_the_links_of_a_fuzzed_note_as_the_editor_draws_them() {
        let corpus = include_str!("../../../fixtures/index-parity.jsonl");
        let mut differences = Vec::new();

        for line in corpus.lines() {
            let case: Value = serde_json::from_str(line).unwrap();
            let markdown = case["markdown"].as_str().unwrap();
            let lines = case["lines"].as_bool().unwrap();
            let wikilinks: Vec<_> = wikilinks(markdown)
                .into_iter()
                .map(|link| (link.target, link.context, link.at, link.line))
                .collect();
            let links: Vec<_> = destinations(markdown)
                .into_iter()
                .map(|link| (link.target, link.context, link.at, link.line))
                .collect();

            for (kind, read) in [("wikilinks", &wikilinks), ("links", &links)] {
                if !reads_as_drawn(read, &case[kind], lines) {
                    differences.push(format!(
                        "{kind} of {markdown:?}: read {read:?}, drawn {}",
                        case[kind]
                    ));
                }
            }
        }

        assert!(
            differences.is_empty(),
            "{} readings differ:\n{}",
            differences.len(),
            differences.join("\n")
        );
    }

    #[test]
    fn should_show_no_text_for_what_writes_a_line_break() {
        for body in ["[[Atlas]] b\\\nc", "[[Atlas]] b  \nc"] {
            assert_eq!(wikilinks(body)[0].context, "Atlas b", "{body:?}");
        }
    }

    #[test]
    fn should_show_a_line_break_in_a_table_cell_as_a_space() {
        let body = "| a |\n| - |\n| b<br>[[Atlas]] |";
        let found = wikilinks(body);

        assert_eq!((found[0].context.as_str(), found[0].at), ("| b Atlas |", 4));
        assert_eq!(search_text(body), "a\n\nb\n[[Atlas]]");
    }

    #[test]
    fn should_mention_a_title_only_where_the_note_shows_it() {
        for (body, title, shows) in [
            ("AT&amp;T called", "amp", false),
            ("AT&amp;T called", "AT&T", true),
            ("foo*bar* baz", "bar", false),
            ("At*las* here", "Atlas", true),
            ("the **graph** view", "graph view", true),
            ("snake\\_case", "snake_case", true),
            ("snake\\_case", "snake", false),
            ("Atlas![x](y.png)s", "Atlas", true),
            ("`Atlas` <b title=\"Atlas\">", "Atlas", false),
            ("> [!NOTE]\n> body", "note", false),
            ("> \\[!NOTE]\n> body", "note", true),
        ] {
            assert_eq!(
                !bare_mentions(body, title, false).is_empty(),
                shows,
                "{title} in {body}"
            );
        }
    }

    #[test]
    fn should_mention_a_file_by_its_whole_name_in_prose_and_inline_code() {
        let files = [
            Phrase::File("pour-over.md"),
            Phrase::Path("recipes/pour-over.md"),
        ];

        for (body, named) in [
            ("brew with pour-over.md.", &["pour-over.md"][..]),
            ("`pour-over.md`", &["pour-over.md"]),
            ("`Pour-Over.MD`", &["pour-over.md"]),
            ("`cat pour-over.md | wc`", &["pour-over.md"]),
            ("`to:pour-over.md`", &["pour-over.md"]),
            ("pour-over.md:12 and (pour-over.md)", &["pour-over.md"; 2]),
            ("`recipes/pour-over.md`", &["recipes/pour-over.md"]),
            ("in recipes/pour-over.md, twice", &["recipes/pour-over.md"]),
            ("# `pour-over.md`", &["pour-over.md"]),
            ("my-pour-over.md", &[]),
            ("`my_pour-over.md` and `my.pour-over.md`", &[]),
            ("`other/pour-over.md` and `..\\pour-over.md`", &[]),
            ("`old/recipes/pour-over.md`", &[]),
            ("pour-over.mdx and pour-over.md.bak", &[]),
            ("`pour-over.md-old` and `pour-over.md/notes`", &[]),
            ("see pour-over.md...", &["pour-over.md"]),
            ("`old+pour-over.md` and `user@pour-over.md`", &[]),
            ("`~pour-over.md` and `pour-over.md~`", &[]),
            ("`pour-over.md.~1~` and `pour-over.md.-old`", &[]),
            ("`pour-over`", &[]),
            ("[pour-over.md](x.md) and [`pour-over.md`](x.md)", &[]),
            ("[[pour-over.md]]", &[]),
            ("```\npour-over.md\n```", &[]),
            ("    pour-over.md", &[]),
        ] {
            let found: Vec<_> = mentions(body, &files, false)
                .into_iter()
                .map(|(phrase, ..)| phrase.text())
                .collect();
            assert_eq!(found, named, "{body}");
        }
    }

    #[test]
    fn should_mention_only_the_longest_file_where_names_hold_spaces() {
        let files = [
            Phrase::File("notes.md"),
            Phrase::Path("notes.md"),
            Phrase::Path("work/notes.md"),
            Phrase::Path("meeting notes.md"),
            Phrase::Path("home work/notes.md"),
        ];

        for (body, named) in [
            (
                "`meeting notes.md`",
                &[Phrase::Path("meeting notes.md")][..],
            ),
            (
                "in home work/notes.md",
                &[Phrase::Path("home work/notes.md")],
            ),
            ("`work/notes.md`", &[Phrase::Path("work/notes.md")]),
            (
                "`notes.md`",
                &[Phrase::File("notes.md"), Phrase::Path("notes.md")],
            ),
            (
                "meeting notes.md, notes.md",
                &[
                    Phrase::Path("meeting notes.md"),
                    Phrase::File("notes.md"),
                    Phrase::Path("notes.md"),
                ],
            ),
        ] {
            let found: Vec<_> = mentions(body, &files, false)
                .into_iter()
                .map(|(phrase, ..)| phrase)
                .collect();
            assert_eq!(found, named, "{body}");
        }
    }

    #[test]
    fn should_count_a_title_inside_a_file_the_line_names_as_the_file() {
        let taste = [Phrase::Title("taste"), Phrase::Path("taste.md")];
        let found: Vec<_> = mentions("taste.md is my taste, in `taste.md`", &taste, false)
            .into_iter()
            .map(|(phrase, _, _, at)| (phrase, at))
            .collect();
        assert_eq!(
            found,
            [
                (Phrase::Path("taste.md"), 0),
                (Phrase::Title("taste"), 15),
                (Phrase::Path("taste.md"), 25),
            ]
        );

        assert_eq!(bare_mentions("taste.md", "taste", false).len(), 1);
    }

    #[test]
    fn should_mention_a_path_written_from_the_library_folder() {
        let phrases = [
            Phrase::File("pour-over.md"),
            Phrase::Path("recipes/pour-over.md"),
            Phrase::Path("taste.md"),
            Phrase::Title("notes"),
        ];
        let unix = &["/Users/ada/notes", "~/notes"][..];
        let windows = &["C:\\Users\\ada\\notes", "~\\notes"][..];

        for (roots, body, named) in [
            (
                unix,
                "`/Users/ada/notes/recipes/pour-over.md`",
                &[(Phrase::Path("recipes/pour-over.md"), 0)][..],
            ),
            (
                unix,
                "in ~/notes/recipes/pour-over.md.",
                &[(Phrase::Path("recipes/pour-over.md"), 3)],
            ),
            (unix, "`~/Notes/taste.md`", &[(Phrase::Path("taste.md"), 0)]),
            (unix, "`~/notes/pour-over.md`", &[]),
            (unix, "`/Users/ada/other/notes/recipes/pour-over.md`", &[]),
            (unix, "`/backup/Users/ada/notes/recipes/pour-over.md`", &[]),
            (unix, "`/Users/ada/notes-old/recipes/pour-over.md`", &[]),
            (unix, "`~/notes/old/recipes/pour-over.md`", &[]),
            (
                windows,
                "`C:\\Users\\ada\\notes\\recipes\\pour-over.md`",
                &[(Phrase::Path("recipes/pour-over.md"), 0)],
            ),
            (
                windows,
                "`~\\notes\\taste.md`",
                &[(Phrase::Path("taste.md"), 0)],
            ),
            (windows, "`D:\\Users\\ada\\notes\\taste.md`", &[]),
        ] {
            let found: Vec<_> = rooted_mentions(body, &phrases, roots, false)
                .into_iter()
                .map(|(phrase, _, _, at)| (phrase, at))
                .collect();
            assert_eq!(found, named, "{body}");
        }
    }

    #[test]
    fn should_keep_a_line_that_shows_only_inline_code() {
        let lines = shown_lines("# Brew\n\n`pour-over.md`\n\n```\nfenced\n```\n\n[`linked`](a.md)");

        assert_eq!(
            lines
                .iter()
                .map(|line| {
                    let code: Vec<_> = line.code.iter().map(|run| (run.start, run.end)).collect();
                    (line.line, line.text.as_str(), code)
                })
                .collect::<Vec<_>>(),
            [(1, "# Brew", vec![]), (3, "pour-over.md", vec![(0, 12)])]
        );
    }

    #[test]
    fn should_count_a_repeating_title_once_and_keep_titles_that_overlap_it() {
        let found = title_mentions("map map map", &["map map", "map"], false);
        let places: Vec<_> = found.iter().map(|(title, .., at)| (*title, *at)).collect();

        assert_eq!(places, [("map map", 0), ("map", 0), ("map", 4), ("map", 8)]);
    }

    #[test]
    fn should_resolve_the_shared_readable_title_cases() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../fixtures/note-titles.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let content = crate::note_file::in_line_feeds(case["content"].as_str().unwrap());
            let parsed = frontmatter::parse(&content);
            assert_eq!(
                resolve_title(&parsed, case["path"].as_str().unwrap()),
                case["expected"].as_str().unwrap(),
                "{}",
                case["name"]
            );
            assert_eq!(
                body_title(parsed.body).map(|title| title.line as u64),
                case["line"].as_u64(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn should_leave_destinations_images_and_definitions_out_of_readable_text() {
        let text = readable_text(
            "See the [roadmap](https://hidden.example/plan) and ![diagram alt](hidden.png).\n\n\
             word![inline](x.png)next\n\n\
             [ref]: https://also.hidden/definition\n",
            None,
        )
        .text;

        assert!(text.contains("roadmap"));
        assert!(!text.contains("wordnext"), "{text:?}");
        for hidden in ["hidden", "diagram", "definition"] {
            assert!(!text.contains(hidden), "{hidden} in {text:?}");
        }
    }

    #[test]
    fn should_leave_out_of_readable_text_the_image_tags_rich_mode_draws() {
        let text = readable_text(
            "<img src=\"attachments/shot.png\" alt=\"shot\" width=\"400\">\n\n\
             word<img src=\"x.png\">next\n\n\
             <img src=\"y.png\">\ncaption\n\n\
             <img src=\"z.png\" style=\"width: 1px\">\n",
            None,
        )
        .text;

        assert!(!text.contains("shot") && !text.contains("400"), "{text:?}");
        assert!(!text.contains("wordnext"), "{text:?}");
        assert!(text.contains("<img src=\"y.png\">\ncaption"), "{text:?}");
        assert!(text.contains("<img src=\"z.png\" style"), "{text:?}");
    }

    #[test]
    fn should_keep_in_readable_text_what_rich_mode_shows() {
        let text = readable_text(
            "Ada **Lovelace** wrote `notes` and [[Atlas]].\n\n\
             | left | right |\n| --- | --- |\n| cell | other |\n\n\
             <kbd>raw</kbd>\n\n```ts\nconst fenced = 1;\n```\n",
            None,
        )
        .text;

        assert!(text.contains("Ada Lovelace"), "{text:?}");
        for shown in ["notes", "[[Atlas]]", "<kbd>raw</kbd>", "const fenced = 1;"] {
            assert!(text.contains(shown), "{shown} missing from {text:?}");
        }
        assert!(!text.contains("leftright") && !text.contains("cellother"));
    }

    #[test]
    fn should_keep_a_tight_list_item_apart_from_the_block_nested_in_it() {
        for (body, expected) in [
            ("- one\n  - two\n", "one\ntwo"),
            ("- one\n  > two\n", "one\ntwo"),
            ("- one\n  ```\n  two\n  ```\n", "one\ntwo"),
            ("- one\n  # two\n", "one\ntwo"),
        ] {
            assert_eq!(readable_text(body, None).text, expected, "{body}");
        }
    }

    #[test]
    fn should_show_nothing_for_the_paragraph_an_empty_one_is_saved_as() {
        let body = "title\n\na\n\n&nbsp;\n\nb &nbsp;";

        assert_eq!(search_text(body), "a\n\nb &nbsp;");
        assert_eq!(
            shown_lines(body)
                .iter()
                .map(|line| (line.line, line.text.as_str()))
                .collect::<Vec<_>>(),
            [(1, "title"), (3, "a"), (7, "b &nbsp;")]
        );
    }

    #[test]
    fn should_read_a_callout_marker_as_its_label() {
        assert_eq!(
            readable_text("> [!WARNING]\n> body\n\n> \\[!TIP\\]\n> kept\n", None).text,
            "warning\nbody\n\n[!TIP]\nkept"
        );
        assert_eq!(
            readable_text("> [!NOTE]\n> body\n\n[!note]: https://example.com", None).text,
            "!NOTE\nbody"
        );
    }

    #[test]
    fn should_leave_only_the_title_line_out_of_search_text() {
        assert_eq!(
            search_text("```\nabove\n```\n# Road *map*\nThe road ahead\n"),
            "above\n\n\nThe road ahead"
        );
        assert_eq!(
            search_text("Road map\n===\n\nThe road ahead\n"),
            "The road ahead"
        );
        assert_eq!(search_text("- Road map\n- road two\n"), "road two");
    }

    #[test]
    fn should_leave_a_line_feed_written_as_a_reference_on_the_title_line() {
        assert_eq!(search_text("&#10;Title\nBody"), "Body");
        assert_eq!(
            shown_lines("&#10;Title\nBody")
                .iter()
                .map(|line| line.names_note)
                .collect::<Vec<_>>(),
            [true, false]
        );
    }

    #[test]
    fn should_number_the_text_after_a_line_feed_written_as_a_reference_by_its_source_line() {
        let body = "# T\n\na&#10;b\nc";

        assert_eq!(search_text(body), "a\nb\nc");
        assert_eq!(search_text_lines(body), [3, 3, 4]);
    }

    #[test]
    fn should_keep_the_later_lines_of_what_opens_on_the_title_line_in_search_text() {
        assert_eq!(search_text("> <b>x\n> y</b>"), "y</b>");
        assert_eq!(search_text("`a\nb` c\nd"), "b c\nd");
        assert_eq!(search_text("![[x\ny]] z"), "y]] z");
    }

    /// The extension strips case-insensitively, the same way `noteTitle` does in
    /// TypeScript, so the index and the open note cannot disagree.
    #[test]
    fn should_strip_the_markdown_extension_case_insensitively() {
        let parsed = frontmatter::parse("");
        assert_eq!(resolve_title(&parsed, "NOTE.MD"), "NOTE");
        assert_eq!(resolve_title(&parsed, "note.md"), "note");
        assert_eq!(resolve_title(&parsed, "Note.Markdown"), "Note");
        assert_eq!(resolve_title(&parsed, "note.markdown"), "note");
        // Not an extension, so nothing is stripped.
        assert_eq!(resolve_title(&parsed, "notes.txt"), "notes.txt");
        assert_eq!(resolve_title(&parsed, ".md"), "");
    }

    #[test]
    fn should_keep_a_window_of_a_long_line_as_a_link_context() {
        let long = format!("{}[[a]]{}\nnext", "x ".repeat(1000), " y".repeat(1000));
        let links = wikilinks(&long);

        assert_eq!(links[0].line, 1);
        assert!(links[0].context.contains("x a y"));
        assert!(links[0].context.len() <= CONTEXT_BEFORE + CONTEXT_AFTER);
        assert_eq!(wikilinks("see [[a]] here\r\n")[0].context, "see a here");
    }

    #[test]
    fn should_read_each_link_in_a_context_as_the_editor_draws_it() {
        let links = wikilinks("the [[Pour-over]] at 15g ![[cup.png]] and `[[code]]`\n");
        assert_eq!(
            links[0].context,
            "the Pour-over at 15g cup.png and [[code]]"
        );
        assert_eq!((links[0].at, links[1].at), (4, 21));

        let embedded = wikilinks("![[B]]\nsee ![[B]] here\n");
        assert_eq!(embedded[0].context, "B");
        assert_eq!(
            (embedded[1].context.as_str(), embedded[1].at),
            ("see B here", 4)
        );

        let mention = bare_mentions("Beans go in the [[Pour-over]], beans", "beans", false);
        assert_eq!(
            mention[1],
            (1, "Beans go in the Pour-over, beans".to_owned(), 27)
        );

        let link = destinations("[[Grinder]] then [map](atlas.md)");
        assert_eq!(
            (link[0].context.as_str(), link[0].at),
            ("Grinder then map", 13)
        );

        let forms = destinations(
            "[see `a`](x), [**r**][ref], [](e.md), <https://y> and www.z.dev\n\n[ref]: r.md",
        );
        assert_eq!(
            forms
                .iter()
                .map(|found| (found.context.as_str(), found.at))
                .collect::<Vec<_>>(),
            [
                ("see a, r, , https://y and www.z.dev", 0),
                ("see a, r, , https://y and www.z.dev", 7),
                ("see a, r, , https://y and www.z.dev", 12),
                ("see a, r, , https://y and www.z.dev", 26),
            ]
        );
        let beside_link = bare_mentions("[map](atlas.md) on the Atlas", "atlas", false);
        assert_eq!(beside_link[0], (1, "map on the Atlas".to_owned(), 11));

        let nested = destinations("[see <https://q> here](d.md) Atlas");
        assert_eq!(
            (nested[0].context.as_str(), nested[0].at),
            ("see https://q here Atlas", 0)
        );

        let pictured = destinations(
            "[![x](i.png)](a.md), ![y [z](b.md)](j.png) <img src=\"p.png\"> [k](c.md)",
        );
        assert_eq!(
            pictured
                .iter()
                .map(|found| (found.context.as_str(), found.at))
                .collect::<Vec<_>>(),
            [(",   k", 0), (",   k", 4)]
        );

        let cut = format!(
            "[[{}]]{}[[a]]",
            "long ".repeat(40),
            "x".repeat(CONTEXT_BEFORE - 10)
        );
        let cut_link = &wikilinks(&cut)[1];
        assert!(
            cut_link.context.starts_with(&"long ".repeat(40)),
            "{}",
            cut_link.context
        );
        assert_eq!(&cut_link.context[cut_link.at..], "a");
    }

    #[test]
    fn should_read_a_character_reference_as_the_editor_shows_it() {
        let links = wikilinks("&copy; &amp; &#65;&#x80; \\\\&lt; [[Atlas]]");

        assert_eq!(links[0].context, "&copy; & A\u{20ac} \\< Atlas");
        assert_eq!(links[0].at, 17);
    }

    #[test]
    fn should_drop_emphasis_code_and_escape_markers_from_a_context() {
        let marked = bare_mentions("**Atlas** and _b_ ~~c~~ \\*d\\\\ Atlas", "atlas", false);
        assert_eq!(
            marked
                .iter()
                .map(|(_, context, at)| (context.as_str(), *at))
                .collect::<Vec<_>>(),
            [
                ("Atlas and b c *d\\ Atlas", 0),
                ("Atlas and b c *d\\ Atlas", 18)
            ]
        );

        let opening = bare_mentions("[\\[draft\\] notes](a.md) and *\\*c* Atlas", "atlas", false);
        assert_eq!(opening[0], (1, "[draft] notes and *c Atlas".to_owned(), 21));

        let left_open = bare_mentions("*a(b)*~~c~~ Atlas", "atlas", false);
        assert_eq!(left_open[0], (1, "*a(b)*c Atlas".to_owned(), 8));

        let unpaired = bare_mentions("*a(b)*~~c~~ and (d)*e Atlas", "atlas", false);
        assert_eq!(unpaired[0], (1, "*a(b)*c and (d)*e Atlas".to_owned(), 18));

        let coded = bare_mentions("`` a`b `` and [`c`](x.md) Atlas", "atlas", false);
        assert_eq!(coded[0], (1, "a`b and c Atlas".to_owned(), 10));
    }

    #[test]
    fn should_keep_a_link_label_in_the_lead_past_a_long_destination() {
        let body = format!(
            "{} [the doc](https://example.test/{}) mentions Atlas",
            "x".repeat(300),
            "y".repeat(2000)
        );
        let mention = &bare_mentions(&body, "atlas", false)[0];

        assert!(
            mention.1.ends_with("xx the doc mentions Atlas"),
            "{}",
            mention.1
        );
        assert_eq!(&mention.1[mention.2..], "Atlas");
    }

    #[test]
    fn should_find_each_mention_on_a_line_that_opens_with_code() {
        let mentions = bare_mentions("`x` Ada, Ada", "ada", false);

        assert_eq!(
            mentions
                .iter()
                .map(|(_, _, offset)| *offset)
                .collect::<Vec<_>>(),
            [2, 7]
        );
    }

    #[test]
    fn should_read_a_wikilink_over_two_lines_as_text() {
        let found = wikilinks("[[a\nb]] and ![[c\nd]] [[e]]");

        assert_eq!(
            found
                .iter()
                .map(|link| (link.target.as_str(), link.context.as_str()))
                .collect::<Vec<_>>(),
            [("e", "d]] e")]
        );
    }

    #[test]
    fn should_read_the_alias_a_table_cell_writes_behind_an_escaped_pipe() {
        let found = wikilinks("|a|\n|-|\n|see [[b\\|c]] and [[d\\|e\\|f]]|");

        assert_eq!(
            found
                .iter()
                .map(|link| (link.target.as_str(), link.context.as_str(), link.at))
                .collect::<Vec<_>>(),
            [("b", "|see c and [[d|e|f]]|", 5)]
        );
    }

    #[test]
    fn should_read_a_wikilink_as_the_alias_its_pill_shows() {
        let found = wikilinks("see [[a#h|b]] here");

        assert_eq!(
            found
                .iter()
                .map(|link| (link.target.as_str(), link.context.as_str(), link.at))
                .collect::<Vec<_>>(),
            [("a#h", "see b here", 4)]
        );
        assert_eq!(
            body_title("[[a|b]] c").map(|title| title.text),
            Some("b c".to_owned())
        );
    }

    /// The wikilink parity table. `src/components/editor/wikilink.spec.ts`
    /// asserts the same cases in the same order against the editor's reader,
    /// so what the index records and what the editor renders as a pill can be
    /// diffed by eye.
    #[test]
    fn should_find_the_wikilinks_the_editor_renders() {
        // Held one-per-line against rustfmt so this table stays diffable by eye
        // against its twin in `src/components/editor/wikilink.spec.ts`.
        #[rustfmt::skip]
        let cases: &[(&str, &[&str])] = &[
            ("see [[a]] here", &["a"]),
            ("[[a]] and [[b]]", &["a", "b"]),
            ("[[a]] [[a]]", &["a", "a"]),
            ("[[a]]\nnext line [[b]]", &["a", "b"]),
            ("[[a]]\n\n[[b]]", &["a", "b"]),
            ("a [[b]]  \nc", &["b"]),
            // The target is the link before an alias.
            ("[[a|alias]]", &["a"]),
            ("[[a#h]]", &["a#h"]),
            ("[[a#h|b]]", &["a#h"]),
            ("[[a|b|c]]", &[]),
            ("[[#h]]", &["#h"]),
            ("![[x.png|400]]", &["x.png"]),
            ("[[ spaced ]]", &[" spaced "]),
            // A space keeps a destination invalid, so the wikilink inside it is drawn.
            ("*[a]([[b c]])*", &["b c"]),
            ("*[a]([[b c]])* [[d]]", &["b c", "d"]),
            ("_[a]([[b c]])_ [[d]]", &["b c", "d"]),
            ("[label]([[Some Note]])", &["Some Note"]),
            ("[a]([[b]])", &[]),
            ("[a]([[b]]) [[c]]", &["c"]),
            ("[[**a**]]", &["**a**"]),
            ("[[a\\]]", &[]),
            // A line separator is text inside its line, so a title can open on one.
            (
                "[[\u{2028}a]] [[b\u{2029}c]]",
                &["\u{2028}a", "b\u{2029}c"],
            ),
            // An embed links to its note, and an escaped `!` leaves a plain wikilink.
            ("![[a]]", &["a"]),
            ("\\![[a]]", &["a"]),
            // A bracket inside the target, or nothing inside, opens no link.
            ("[[a]b]]", &[]),
            ("[[[a]]]", &["a"]),
            ("[[a]]]", &["a"]),
            ("[[]]", &[]),
            // A wikilink takes its bytes before a link or code span opens in them.
            ("[[a]](u)", &["a"]),
            ("[[`a`]]", &["`a`"]),
            ("[[a`]] [[b]] `c`", &["a`", "b"]),
            // A bare URL that runs into a wikilink takes it.
            ("http://x[[a]]", &[]),
            ("http://x**y**[[a]]", &[]),
            ("http://x`y`[[a]]", &[]),
            // `www.x` names no host, so it is no URL.
            ("www.x*y*[[a]]", &["a"]),
            // A bare URL runs to the next space, through the delimiter that would
            // close emphasis.
            ("*http://x*[[a]]", &[]),
            ("**http://x**[[a]]", &[]),
            ("~~http://x~~[[a]]", &[]),
            // An underscore in the host leaves no URL, so the emphasis closes.
            ("_http://x_[[a]]", &["a"]),
            ("a *b http://x*[[c]]", &[]),
            ("x*http://y*[[a]]", &[]),
            ("*http://x*~~[[a]]~~", &[]),
            ("*http://x*_[[a]]_", &[]),
            ("**http://x**__[[a]]__", &[]),
            ("*http://x(a)*~~c[[b]]~~", &[]),
            ("*http://x(a)*~~[[b]]~~", &[]),
            ("***http://x(a)***~~[[b]]~~", &[]),
            ("_http://x(a)_~~[[b]]~~", &[]),
            ("*http://xe\u{301}*~~[[b]]~~", &[]),
            ("*http://x$*~~[[b]]~~", &[]),
            ("*http://x(a)*~~\u{85}[[b]]~~", &[]),
            ("*http://x(a)*~~\u{feff}[[b]]~~", &[]),
            // The editor's table unescapes `\|` before reading a cell, so the `|` it leaves starts no `www.` URL and the wikilink stands.
            ("|a|\n|-|\n|\\|www.github.com[[b]]|", &["b"]),
            // A bracket behind an odd run of backslashes is text.
            ("a\\[[b]]", &[]),
            ("\\\\[[a]]", &["a"]),
            ("# see [[a]]", &["a"]),
            ("> [[a]]", &["a"]),
            ("| [[a]] |\n| --- |\n| x |", &["a"]),
            ("1. [[a]]", &["a"]),
            ("- [ ] [[a]]", &["a"]),
            ("- [[a]]\n  - [[b]]", &["a", "b"]),
            ("**[[a]]**", &["a"]),
            ("*[[a]]*", &["a"]),
            ("[see [[a]]](http://x)", &["a"]),
            ("[see [[**a**]]](x)", &["**a**"]),
            // An image's description is not prose.
            ("![see [[a]]](x)", &[]),
            // A link destination is not prose.
            ("[t]([[a]])", &[]),
            ("[x]: http://y\n[[a]]", &["a"]),
            ("`[[a]]`", &[]),
            ("`` ` [[a]] ``", &[]),
            ("` unclosed [[a]]", &["a"]),
            ("`` [[a]] `", &["a"]),
            ("text `code` [[a]] `more`", &["a"]),
            ("[[a]] `[[b]]`", &["a"]),
            ("`[[a]]` and [[b]]", &["b"]),
            ("```\n[[a]]\n```", &[]),
            ("~~~\n[[a]]\n~~~", &[]),
            ("```js\n[[a]]\n```\n[[b]]", &["b"]),
            ("````\n```\n[[a]]\n```\n````", &[]),
            ("~~~\n```\n[[a]]\n~~~", &[]),
            ("```\n[[a]]\n````", &[]),
            ("   ```\n[[a]]\n   ```", &[]),
            ("```\n[[a]]", &[]),
            ("[[a]]\n```\n[[b]]\n```", &["a"]),
            ("``` [[a]]\n```", &[]),
            // Backticks in the info string make it a paragraph, not a fence.
            ("```inline``` [[a]]", &["a"]),
            ("> ```\n> [[a]]\n> ```", &[]),
            ("- ```\n  [[a]]\n  ```", &[]),
            // Indented code, which CommonMark measures from the container.
            ("    [[a]]", &[]),
            ("\t[[a]]", &[]),
            ("para\n\n    [[a]]", &[]),
            ("para\n    [[a]]", &["a"]),
            ("- item\n    [[a]]", &["a"]),
            ("- item\n\n      [[a]]", &[]),
            // HTML blocks and comments are opaque.
            ("<!-- [[a]] -->", &[]),
            ("[[a]]<!-- [[b]] -->", &["a"]),
            ("<div>[[a]]</div>", &[]),
            ("line\n<div>\n[[a]]\n</div>", &[]),
            ("<span>\n[[a]]\n</span>", &[]),
            // A matching pair of inline tags hides what sits between them.
            ("<span>[[a]]</span>", &[]),
            ("x <span>[[a]]</span> y", &[]),
            ("<span>y</span> [[a]]", &["a"]),
            ("[[a]] <span>y</span>", &["a"]),
            ("<span>x</span>[[a]]<span>y</span>", &["a"]),
            ("<b>[[a]]</b> [[c]]", &["c"]),
            ("<span>x [[a]]</span> [[b]] <i>[[c]]</i>", &["b"]),
            ("<span>[[a]] <b>x</b></span>", &[]),
            ("<span title=\"[[a]]\">x</span>", &[]),
            // An unmatched tag hides only itself.
            ("<span>[[a]]", &["a"]),
            ("[[a]]</span>", &["a"]),
            ("a <br> [[b]]", &["b"]),
            ("<kbd>k</kbd> [[a]]", &["a"]),
            ("<em>x</em>[[a]]", &["a"]),
        ];

        for (markdown, expected) in cases {
            let links = wikilinks(markdown);
            let found: Vec<&str> = links.iter().map(|link| link.target.as_str()).collect();
            assert_eq!(&found, expected, "scanning {markdown:?}");
        }
    }

    /// The markdown-link parity table. `src/components/editor/markdown-link.spec.ts`
    /// asserts the same cases in the same order against the editor's parser and
    /// `isNotePath`, so what the index records and what the editor opens on
    /// ⌘-click can be diffed by eye.
    #[test]
    fn should_find_the_markdown_note_links_the_editor_renders() {
        #[rustfmt::skip]
        let cases: &[(&str, &[&str])] = &[
            ("[a](b.md)", &["b.md"]),
            ("[a](./b.md)", &["./b.md"]),
            ("[a](../b.md)", &["../b.md"]),
            ("[a](B.MD)", &["B.MD"]),
            ("[a](b.md#h)", &["b.md#h"]),
            ("[a](sub/b%20c.md)", &["sub/b%20c.md"]),
            ("[a](b.md \"title\")", &["b.md"]),
            ("[a](b.md 'single')", &["b.md"]),
            ("[a](<b c.md>)", &["b c.md"]),
            ("[a](  b.md  )", &["b.md"]),
            ("[a](b\\(1\\).md)", &["b(1).md"]),
            ("[a][r]\n\n[r]: b.md", &["b.md"]),
            ("[b.md][]\n\n[b.md]: b.md", &["b.md"]),
            // A URL, an anchor, an absolute path, or another kind of file is not a note.
            ("<http://x>", &[]),
            ("[a](http://x/b.md)", &[]),
            ("[a](file:///x/b.md)", &[]),
            ("[a](mailto:x@y.z)", &[]),
            ("[a](#h)", &[]),
            ("[a](/abs/b.md)", &[]),
            ("[a](b.txt)", &[]),
            ("[a](b.md.txt)", &[]),
            ("[a](.md)", &[]),
            // The extension is the last one, and case does not matter.
            ("[a](b.MD.md)", &["b.MD.md"]),
            ("[a](b.markdown)", &["b.markdown"]),
            ("[a](b.md?x=1)", &["b.md?x=1"]),
            ("[a](b.md#^block)", &["b.md#^block"]),
            ("[a](b.md#h?x)", &["b.md#h?x"]),
            ("[a](notes/../b.md)", &["notes/../b.md"]),
            // Where the editor renders no link, the index records none.
            ("![i](b.md)", &[]),
            ("```\n[a](b.md)\n```", &[]),
            ("`[a](b.md)`", &[]),
            ("<span>[a](b.md)</span>", &[]),
            // Inline containers.
            ("# [a](b.md)", &["b.md"]),
            ("- [a](b.md)", &["b.md"]),
            ("[**a**](b.md)", &["b.md"]),
            ("[a](b.md) and [c](b.md)", &["b.md", "b.md"]),
            ("[a](b.md)[c](d.md)", &["b.md", "d.md"]),
            ("[a](b.md \"t\") x [[b]]", &["b.md"]),
            ("[[a]](b.md)", &[]),
            // A wikilink in a label leaves the brackets around it as text.
            ("[see [[a]]](b.md)", &[]),
            ("see http://x[a](b.md)", &[]),
            // A link with nothing in its label draws nothing to follow.
            ("[](b.md)", &[]),
            ("[![c](d.png)](b.md)", &["b.md"]),
        ];

        for (markdown, expected) in cases {
            let links = markdown_links(markdown);
            let found: Vec<&str> = links
                .iter()
                .filter(|link| is_note_path(&link.target))
                .map(|link| link.target.as_str())
                .collect();
            assert_eq!(&found, expected, "scanning {markdown:?}");
        }
    }
}

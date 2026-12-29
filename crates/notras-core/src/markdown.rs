use std::borrow::Cow;
use std::collections::HashMap;
use std::ops::Range;
use std::sync::LazyLock;

use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use regex::Regex;
use unicode_properties::general_category::{GeneralCategoryGroup, UnicodeGeneralCategory};

use crate::frontmatter;

/// GFM as the editor reads it, short of its bare autolinks, which `autolinks`
/// finds in prose.
const OPTIONS: Options = Options::ENABLE_TABLES
    .union(Options::ENABLE_TASKLISTS)
    .union(Options::ENABLE_STRIKETHROUGH);

/// GitHub reads a quote as an alert when its first line holds only this.
/// pulldown-cmark's own alerts read a marker over `---` as an alert, where
/// marked reads a setext heading, so this follows `CALLOUT_MARKER` in
/// `src/core/notes.ts` instead.
static CALLOUT_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)")
        .expect("valid callout marker pattern")
});

/// Reads the callout markers a parse passes: a marker on the first line of a
/// quote, opening its first paragraph as text.
#[derive(Default)]
struct CalloutMarkers {
    quote_start: Option<usize>,
    /// The label and end of an opening marker, held until the paragraph's
    /// first inline event shows it is text: a reference definition can make
    /// it a link, which the editor reads as a plain quote.
    pending: Option<(String, usize)>,
    label: Option<String>,
    end: usize,
}

impl CalloutMarkers {
    /// Moves past `event`, recording the marker it confirms.
    fn pass(&mut self, event: &Event<'_>, range: &Range<usize>, source: &str) {
        let quote_start = self.quote_start.take();
        let pending = self.pending.take();
        self.label = None;
        match event {
            Event::Start(Tag::BlockQuote(_)) => self.quote_start = Some(range.start),
            Event::Start(Tag::Paragraph) => {
                self.pending = quote_start
                    .filter(|start| !source[*start..range.start].contains('\n'))
                    .and_then(|_| CALLOUT_MARKER.captures(&source[range.clone()]))
                    .map(|found| (found[1].to_lowercase(), range.start + found[0].len()));
            }
            Event::Text(_) => {
                if let Some((label, end)) = pending {
                    self.label = Some(label);
                    self.end = end;
                }
            }
            _ => {}
        }
    }

    /// The label of the marker the last event passed confirmed.
    fn label(&self) -> Option<&str> {
        self.label.as_deref()
    }

    /// Whether `range` lies inside the last marker confirmed.
    fn covers(&self, range: &Range<usize>) -> bool {
        range.end <= self.end
    }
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
pub(crate) struct Wikilink<'a> {
    pub(crate) at: usize,
    pub(crate) context: String,
    pub(crate) line: usize,
    pub(crate) shown_at: usize,
    pub(crate) target: &'a str,
}

enum HtmlTag {
    Open(String),
    Close(String),
}

/// Elements that never take a closing tag, per the HTML standard.
const VOID_ELEMENTS: [&str; 13] = [
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];

/// The element an inline HTML token opens or closes. A comment, a void element
/// and a self-closing tag pair with nothing.
fn html_tag(html: &str) -> Option<HtmlTag> {
    let rest = html.strip_prefix('<')?;
    let (closing, rest) = match rest.strip_prefix('/') {
        Some(rest) => (true, rest),
        None => (false, rest),
    };
    let name: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect::<String>()
        .to_ascii_lowercase();

    if name.is_empty() {
        return None;
    }
    if closing {
        return Some(HtmlTag::Close(name));
    }
    if html.trim_end().ends_with("/>") || VOID_ELEMENTS.contains(&name.as_str()) {
        return None;
    }

    Some(HtmlTag::Open(name))
}

/// The value an attribute carries and what follows it, per CommonMark's
/// attribute grammar: double-quoted, single-quoted, or a bare run.
fn attribute_value(html: &str) -> Option<(&str, &str)> {
    for quote in ['"', '\''] {
        if let Some(rest) = html.strip_prefix(quote) {
            let end = rest.find(quote)?;
            return Some((&rest[..end], &rest[end + 1..]));
        }
    }
    let end = html
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '=' | '<' | '>' | '`'))
        .unwrap_or(html.len());
    (end > 0).then(|| (&html[..end], &html[end..]))
}

/// Kept in parity with `imageTagAttrs` in `src/components/editor/image-tag.ts`,
/// which `fixtures/image-tags.json` checks on both sides: one complete `<img>`
/// tag carrying only `src`, `alt`, `title` and a whole positive `width`. Rich
/// mode draws that tag as an image rather than code, so the search body leaves
/// it out the way it leaves out a markdown image.
pub(crate) fn is_image_tag(html: &str) -> bool {
    let Some(rest) = html.strip_prefix('<') else {
        return false;
    };
    let tag_len = rest.chars().take_while(char::is_ascii_alphanumeric).count();
    if !rest[..tag_len].eq_ignore_ascii_case("img") {
        return false;
    }
    let mut rest = &rest[tag_len..];
    let mut has_src = false;
    loop {
        let trimmed = rest.trim_start();
        if let Some(after) = trimmed
            .strip_prefix("/>")
            .or_else(|| trimmed.strip_prefix('>'))
        {
            return has_src && after.is_empty();
        }
        if trimmed.len() == rest.len() {
            return false;
        }
        let name_len = trimmed
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'))
            .count();
        if name_len == 0 {
            return false;
        }
        let name = trimmed[..name_len].to_ascii_lowercase();
        let after_name = &trimmed[name_len..];
        let (value, after_value) = match after_name.trim_start().strip_prefix('=') {
            Some(after_equals) => match attribute_value(after_equals.trim_start()) {
                Some((value, after_value)) => (Some(value), after_value),
                None => return false,
            },
            None => (None, after_name),
        };
        match name.as_str() {
            "src" => has_src = true,
            "alt" | "title" => {}
            "width" => {
                // Six digits at most, the ceiling `WIDTH` in image-tag.ts sets.
                let whole = value.is_some_and(|value| {
                    !value.starts_with('0')
                        && !value.is_empty()
                        && value.len() <= 6
                        && value.bytes().all(|b| b.is_ascii_digit())
                });
                if !whole {
                    return false;
                }
            }
            _ => return false,
        }
        rest = after_value;
    }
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

/// A byte mask over `len` bytes that holds inside any of `spans`.
fn span_mask(len: usize, spans: impl IntoIterator<Item = Range<usize>>) -> Vec<bool> {
    let mut mask = vec![false; len];
    for span in spans {
        mask[span].fill(true);
    }
    mask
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

/// A link the editor draws as `label`, the bytes of `span` between its opening
/// `[` or `<` and its closing `]` or `>`. A bare URL is its own label.
struct FoundLink {
    label: Range<usize>,
    span: Range<usize>,
    target: String,
}

/// A stretch of source a context reads as `text`.
struct Shown<'a> {
    span: Range<usize>,
    text: Cow<'a, str>,
}

struct Scan<'a> {
    link_spans: Vec<Range<usize>>,
    links: Vec<FoundLink>,
    prose: Vec<bool>,
    /// Each wikilink as its target, each entity as its character, and as
    /// nothing each image, each link's brackets and destination, each emphasis
    /// delimiter, each code span's backticks and each escaping backslash, since
    /// the editor draws no text for them. In order.
    shown: Vec<Shown<'a>>,
    wikilinks: Vec<DrawnWikilink<'a>>,
}

/// What the editor draws, byte by byte: true for prose, false for what its
/// parser reads as code, HTML, a link destination, or an image, which it draws
/// without its description. Wikilinks and embeds come from `masked_wikilinks`,
/// and one counts where its first byte is prose.
///
/// CommonMark decides the blocks, so a fence, an indented block and a backtick
/// span are opaque on both sides. Emphasis delimiters are prose, since the
/// editor's tokenizer takes `[[**a**]]` whole. Text between a matching pair of
/// inline tags is opaque too, because the editor parses that stretch as HTML
/// rather than markdown, while an unmatched tag hides only itself.
fn scan(body: &str) -> Scan<'_> {
    let (drawn, masked) = masked_wikilinks(body);
    let mut prose = vec![false; body.len()];
    let mut opaque: Vec<Range<usize>> = Vec::new();
    let mut open_tags: Vec<(String, usize)> = Vec::new();
    let mut links: Vec<FoundLink> = Vec::new();
    let mut images: Vec<Range<usize>> = Vec::new();
    let mut cells: Vec<Range<usize>> = Vec::new();
    let mut link_spans: Vec<Range<usize>> = drawn.iter().map(|link| link.span.clone()).collect();
    // Each link and emphasis span still open, with the stretch its content
    // covers so far. An autolink can open inside a link's label.
    let mut unclosed: Vec<(Range<usize>, Option<Range<usize>>)> = Vec::new();
    // Each emphasis span, code span and escape, with the stretch the editor
    // draws as text.
    let mut marks: Vec<(Range<usize>, Range<usize>)> = Vec::new();
    let mut entities: Vec<(Range<usize>, String)> = Vec::new();
    let mut text_end = 0;

    for (event, range) in Parser::new_ext(&masked, OPTIONS).into_offset_iter() {
        // A span's content starts at the backslash of an escape that opens it,
        // or its opening delimiter would overlap the escape's.
        let escaped = matches!(event, Event::Text(_))
            && range.start > 0
            && body.as_bytes()[range.start - 1] == b'\\';
        let drawn_range = range.start - usize::from(escaped)..range.end;
        for (span, content) in &mut unclosed {
            if span.start < drawn_range.start && drawn_range.end < span.end {
                let seen = content.get_or_insert_with(|| drawn_range.clone());
                seen.end = seen.end.max(drawn_range.end);
            }
        }
        match event {
            Event::Text(text) => {
                prose[range.clone()].fill(true);
                if masked[range.clone()].starts_with('&') && *text != masked[range.clone()] {
                    entities.push((range.clone(), text.into_string()));
                }
                // An escaped character arrives as its own text event with the
                // backslash left out of its range. The backslash is prose to
                // the editor's tokenizer, which counts them to decide whether
                // the bracket after them is escaped.
                if escaped {
                    prose[range.start - 1] = true;
                    // An escaped backslash ends the text before it, so the
                    // backslash it leaves shown is no escape of its own.
                    if range.start > text_end {
                        marks.push((range.start - 1..range.end, range.clone()));
                    }
                }
                text_end = range.end;
            }
            Event::Code(_) => {
                opaque.push(range.clone());
                marks.push((range.clone(), code_content(body, &range)));
            }
            Event::Html(_) => opaque.push(range),
            Event::InlineHtml(html) => {
                opaque.push(range.clone());
                if is_image_tag(&html) {
                    images.push(range.clone());
                }
                match html_tag(&html) {
                    Some(HtmlTag::Open(name)) => open_tags.push((name, range.start)),
                    Some(HtmlTag::Close(name)) => {
                        if let Some(at) = open_tags.iter().rposition(|(open, _)| *open == name) {
                            opaque.push(open_tags[at].1..range.end);
                            open_tags.truncate(at);
                        }
                    }
                    None => {}
                }
            }
            Event::Start(tag) => match tag {
                Tag::Emphasis | Tag::Strong | Tag::Strikethrough => {
                    prose[range.clone()].fill(true);
                    unclosed.push((range, None));
                }
                Tag::Link { dest_url, .. } => {
                    link_spans.push(range.clone());
                    unclosed.push((range.clone(), None));
                    links.push(FoundLink {
                        label: range.start + 1..range.start + 1,
                        span: range,
                        target: dest_url.to_string(),
                    });
                }
                Tag::Image { .. } => {
                    opaque.push(range.clone());
                    images.push(range.clone());
                    link_spans.push(range);
                }
                Tag::Superscript | Tag::Subscript => {}
                Tag::TableCell => {
                    cells.push(range);
                    open_tags.clear();
                }
                Tag::CodeBlock(_) | Tag::HtmlBlock => {
                    opaque.push(range);
                    open_tags.clear();
                }
                _ => open_tags.clear(),
            },
            Event::End(
                end @ (TagEnd::Link | TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough),
            ) => {
                let (span, content) = unclosed.pop().expect("pulldown closes each tag it opens");
                let content = content.unwrap_or(span.start + 1..span.start + 1);
                if end == TagEnd::Link {
                    links
                        .iter_mut()
                        .rfind(|link| link.span == span)
                        .expect("a link ends after it starts")
                        .label = content;
                } else if !editor_keeps_open(&masked, &span) {
                    marks.push((span, content));
                }
            }
            _ => {}
        }
    }

    for range in &opaque {
        prose[range.clone()].fill(false);
    }

    let bare = autolinks(body, &masked, &prose, &link_spans, &cells);
    let swallowed = span_mask(body.len(), bare.iter().map(|(at, _, end)| *at..*end));
    // A code span or image is opaque itself, so only what starts past an
    // opaque range's first byte is inside it. Testing each span against every
    // range took 2.4s for a note of 80k code spans.
    let inside_opaque = span_mask(
        body.len(),
        opaque
            .iter()
            .filter(|outer| !outer.is_empty())
            .map(|outer| outer.start + 1..outer.end),
    );
    // Whether the editor draws what `span` holds on its own: not inside code,
    // HTML or an image, and not run into by a bare URL before it with no space,
    // which the editor then draws as part of the URL.
    let stands_alone = |span: &Range<usize>| !swallowed[span.start] && !inside_opaque[span.start];
    links.retain(|link| stands_alone(&link.span));
    marks.retain(|(span, _)| stands_alone(span));
    images.retain(|image| stands_alone(image));
    entities.retain(|(span, _)| stands_alone(span));
    for (at, target, end) in bare {
        links.push(FoundLink {
            label: at..end,
            span: at..end,
            target,
        });
        link_spans.push(at..end);
    }
    links.sort_by_key(|link| link.span.start);

    let wikilinks: Vec<_> = drawn
        .into_iter()
        .filter(|link| prose[link.span.start])
        .collect();
    let mut shown: Vec<_> = wikilinks
        .iter()
        .map(|link| Shown {
            span: link.span.clone(),
            text: link.shown.into(),
        })
        .chain(entities.into_iter().map(|(span, text)| Shown {
            span,
            text: text.into(),
        }))
        .chain(
            links
                .iter()
                .map(|link| (link.span.clone(), link.label.clone()))
                .chain(marks)
                .flat_map(|(span, content)| [span.start..content.start, content.end..span.end])
                .filter(|span| !span.is_empty())
                .chain(images)
                .map(|span| Shown {
                    span,
                    text: "".into(),
                }),
        )
        .collect();
    shown.sort_by_key(|piece| piece.span.start);

    Scan {
        link_spans,
        links,
        prose,
        shown,
        wikilinks,
    }
}

/// `raw` less what GFM leaves out of the end of a bare URL: punctuation, an
/// entity reference, and each `)` the URL opens no `(` for.
fn trim_autolink(raw: &str) -> &str {
    let mut unopened = raw
        .matches(')')
        .count()
        .saturating_sub(raw.matches('(').count());
    let mut url = raw;
    while let Some(last) = url.chars().next_back() {
        let rest = &url[..url.len() - last.len_utf8()];
        url = match last {
            ')' if unopened > 0 => {
                unopened -= 1;
                rest
            }
            ';' => {
                let before_name = rest.trim_end_matches(|c: char| c.is_ascii_alphanumeric());
                before_name
                    .strip_suffix('&')
                    .filter(|_| before_name.len() < rest.len())
                    .unwrap_or(rest)
            }
            '?' | '!' | '.' | ',' | ':' | '*' | '_' | '\'' | '"' | '~' => rest,
            _ => break,
        };
    }
    url
}

fn bare_email(raw: &str) -> Option<&str> {
    // The same byte class as `email_local_ends`, which `autolinks` reads to
    // skip a run whose `@` already failed.
    let local = raw
        .bytes()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'+' | b'-'))
        .count();
    if local == 0 || raw.as_bytes().get(local) != Some(&b'@') {
        return None;
    }
    let domain_char = |c: &u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-');
    let first = raw[local + 1..].bytes().take_while(domain_char).count();
    if first == 0 {
        return None;
    }
    let mut at = local + 1 + first;
    let mut end = None;
    while raw.as_bytes().get(at) == Some(&b'.') {
        let length = raw[at + 1..].bytes().take_while(domain_char).count();
        if length == 0 || !raw.as_bytes()[at + length].is_ascii_alphanumeric() {
            break;
        }
        at += 1 + length;
        end = Some(at);
    }
    end.map(|end| &raw[..end])
}

/// The `mailto:` or `xmpp:` address `raw` starts with, after `before`. The
/// editor reads the prefix in lowercase only and never right after a letter or
/// digit, and lets an `xmpp:` address carry a `/resource`.
fn protocol_email(raw: &str, before: Option<char>) -> Option<&str> {
    let protocol = ["mailto:", "xmpp:"]
        .into_iter()
        .find(|protocol| raw.starts_with(protocol))?;
    if before.is_some_and(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let address = protocol.len() + bare_email(&raw[protocol.len()..])?.len();
    let resource = raw[address..]
        .strip_prefix('/')
        .filter(|_| protocol == "xmpp:")
        .map(|rest| {
            rest.bytes()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'@' | b'.'))
                .count()
        })
        .filter(|length| *length > 0)
        .map_or(0, |length| length + 1);

    Some(trim_autolink(&raw[..address + resource]))
}

/// The bare URL `raw` starts with, after `before`, and the target it links
/// to. The editor starts no scheme right after an ASCII letter, which would
/// read that letter as part of the scheme, and starts `www.` only where
/// `before` is `None`, whitespace as JavaScript's `\s` reads it, `*`, `_`,
/// `~` or `(`.
fn bare_url(raw: &str, before: Option<char>) -> Option<(&str, String)> {
    let prefix = ["https://", "http://", "ftp://", "www."]
        .into_iter()
        .find(|prefix| {
            raw.get(..prefix.len()).is_some_and(|start| {
                if *prefix == "www." {
                    start == *prefix
                } else {
                    start.eq_ignore_ascii_case(prefix)
                }
            })
        })?;
    let starts = if prefix == "www." {
        before.is_none_or(|c| {
            (c.is_whitespace() && c != '\u{85}') || matches!(c, '\u{feff}' | '*' | '_' | '~' | '(')
        })
    } else {
        !before.is_some_and(|c| c.is_ascii_alphabetic())
    };
    if !starts {
        return None;
    }
    if !raw
        .as_bytes()
        .get(prefix.len())
        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'-')
    {
        return None;
    }
    let value = trim_autolink(raw);
    let target = if prefix == "www." {
        format!("http://{value}")
    } else {
        value.to_string()
    };

    Some((value, target))
}

/// Whether the editor leaves open an emphasis span that CommonMark closes at
/// `range.end`. GFM in the editor's parser looks past a `~` run after a `*`
/// run to decide whether it can close, so a `*` run with Unicode punctuation
/// or a symbol other than `~` before it, and anything after the `~` run but
/// punctuation, a symbol or whitespace as JavaScript's `\s` reads it, closes
/// nothing there, as in `*a(b)*~~c~~`. A `_` run closes there in both
/// parsers. A nested span ends inside the run, so the whole run is read on
/// both sides.
fn editor_keeps_open(text: &str, range: &Range<usize>) -> bool {
    let span = &text[range.start..range.end];
    let before = span.trim_end_matches('*').chars().next_back();
    let after = text[range.end..].trim_start_matches('*');
    let is_punctuation = |ch: char| {
        matches!(
            ch.general_category_group(),
            GeneralCategoryGroup::Punctuation | GeneralCategoryGroup::Symbol
        )
    };

    span.ends_with('*')
        && after.starts_with('~')
        && after
            .trim_start_matches('~')
            .chars()
            .next()
            .is_some_and(|ch| {
                let js_whitespace = (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}';
                !js_whitespace && !is_punctuation(ch)
            })
        && before.is_some_and(|ch| ch != '~' && is_punctuation(ch))
}

/// An emphasis span the editor draws too, and the content its delimiters hold.
struct Emphasis {
    content: Range<usize>,
    span: Range<usize>,
}

impl Emphasis {
    /// Where a destination starting at `at`, inside the span, has to end. An
    /// email can start with `_`, so a delimiter ends apart from the text beside
    /// it.
    fn end_from(&self, at: usize) -> usize {
        if at < self.content.start {
            self.content.start
        } else if at < self.content.end {
            self.content.end
        } else {
            self.span.end
        }
    }
}

/// Where a bare URL starting at each byte of `text` has to end whatever the
/// emphasis around it: at whitespace as JavaScript's `\s` reads it, `<`, or the
/// end of its block. The editor's URL rule, `[^\s<]*`, runs on through code,
/// escapes and emphasis that opens after the URL starts, while emphasis around
/// the URL lexes its content on its own, so the spans come back beside the
/// ends, an outer one before those inside it.
fn link_bounds(text: &str) -> (Vec<usize>, Vec<Emphasis>) {
    let mut in_block = vec![false; text.len()];
    let mut emphasis = Vec::new();
    for (event, span) in Parser::new_ext(text, OPTIONS).into_offset_iter() {
        match event {
            Event::Start(Tag::Paragraph | Tag::Heading { .. } | Tag::TableCell | Tag::Item) => {
                in_block[span].fill(true);
            }
            Event::Start(tag @ (Tag::Emphasis | Tag::Strong | Tag::Strikethrough))
                if !editor_keeps_open(text, &span) =>
            {
                let double = tag == Tag::Strong || text[span.clone()].starts_with("~~");
                let delimiter = if double { 2 } else { 1 };
                emphasis.push(Emphasis {
                    content: span.start + delimiter..span.end - delimiter,
                    span,
                });
            }
            _ => {}
        }
    }

    let mut ends = vec![text.len(); text.len()];
    let mut stop = text.len();
    for (at, ch) in text.char_indices().rev() {
        let js_whitespace = (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}';
        if !in_block[at] || js_whitespace || ch == '<' {
            stop = at;
        }
        ends[at] = stop;
    }

    (ends, emphasis)
}

/// Each byte's offset of the end of the email local part it starts, the run
/// of bytes `bare_email` accepts before an `@`.
fn email_local_ends(body: &str) -> Vec<usize> {
    let mut ends = vec![body.len(); body.len() + 1];
    for (at, byte) in body.bytes().enumerate().rev() {
        let local = byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-');
        ends[at] = if local { ends[at + 1] } else { at };
    }
    ends
}

/// Each byte the editor reads as an escaped character: ASCII punctuation
/// behind a backslash that is not escaped itself. A `|` in a table cell is not
/// one, since the editor's table unescapes `\|` before it reads the cell.
fn escaped_bytes(body: &str, cells: &[Range<usize>]) -> Vec<bool> {
    let in_cell = span_mask(body.len(), cells.iter().cloned());
    let mut escaped = vec![false; body.len()];
    let mut behind_backslash = false;
    for (at, byte) in body.bytes().enumerate() {
        escaped[at] =
            behind_backslash && byte.is_ascii_punctuation() && !(byte == b'|' && in_cell[at]);
        behind_backslash = byte == b'\\' && !escaped[at];
    }
    escaped
}

/// The character before `at` within the editor's token at `at`: `None` where
/// the editor starts a token there, which is wherever the byte before is not
/// prose, belongs to a link, or is an escaped character.
fn char_before_in_token(
    body: &str,
    at: usize,
    prose: &[bool],
    linked: &[bool],
    escaped: &[bool],
) -> Option<char> {
    let ch = body[..at].chars().next_back()?;
    let prev = at - ch.len_utf8();

    (prose[prev] && !linked[prev] && !escaped[prev]).then_some(ch)
}

/// GFM bare destinations that start inside parser-approved prose, at a
/// character no backslash escapes. Each ends no later than where `link_bounds`
/// reads it in `parsed`, the text CommonMark parsed, or where the innermost
/// emphasis open around it ends. Explicit links and wikilinks own their spans,
/// so their labels never produce nested links. `cells` holds the table cells
/// CommonMark found.
///
/// A long run with no space would cost a scan per byte, so each byte's end,
/// email local part and escape are found once, and an `@` that fails as an
/// email is not read again from the same run.
fn autolinks(
    body: &str,
    parsed: &str,
    prose: &[bool],
    spans: &[Range<usize>],
    cells: &[Range<usize>],
) -> Vec<(usize, String, usize)> {
    // Every bare URL holds `://` or `www.` and every email an `@`, so a body
    // with none of them skips the parse `link_bounds` makes. On a 188 KB note
    // with no address that parse cost about a quarter of the scan.
    if !(body.contains("://") || body.contains("www.") || body.contains('@')) {
        return Vec::new();
    }
    let linked = span_mask(body.len(), spans.iter().cloned());
    let bytes = body.as_bytes();
    let (ends, emphasis) = link_bounds(parsed);
    let mut unopened = emphasis.into_iter().peekable();
    let mut open: Vec<Emphasis> = Vec::new();
    let local_ends = email_local_ends(body);
    let escaped = escaped_bytes(body, cells);
    let mut failed_email = None;
    let mut found = Vec::new();
    let mut until = 0;
    for (at, _) in body.char_indices() {
        // A bare link takes a delimiter inside it as its own text, so a span
        // that opens there never opens in the editor.
        while let Some(next) = unopened.next_if(|next| next.span.start <= at) {
            if next.span.start >= until {
                open.push(next);
            }
        }
        if at < until || !prose[at] || linked[at] || escaped[at] {
            continue;
        }
        let at_sign = local_ends[at];
        let email = at_sign > at && bytes.get(at_sign) == Some(&b'@');
        while open.pop_if(|inner| inner.span.end <= at).is_some() {}
        let end = open
            .last()
            .map_or(ends[at], |inner| ends[at].min(inner.end_from(at)));
        let raw = &body[at..end];
        let before = char_before_in_token(body, at, prose, &linked, &escaped);
        let destination = match bare_url(raw, before)
            .or_else(|| protocol_email(raw, before).map(|value| (value, value.to_string())))
        {
            Some(link) => Some(link),
            None if email && failed_email != Some((at_sign, end)) => {
                let value = bare_email(raw);
                if value.is_none() {
                    failed_email = Some((at_sign, end));
                }
                value.map(|value| (value, format!("mailto:{value}")))
            }
            None => None,
        };
        if let Some((value, target)) = destination {
            until = at + value.len();
            found.push((at, target, until));
        }
    }
    found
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
fn read_as_shown(body: &str, range: Range<usize>, shown: &[Shown<'_>]) -> String {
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
    pieces: &'a [Shown<'a>],
    starts: Vec<usize>,
}

impl<'a> Columns<'a> {
    fn new(pieces: &'a [Shown<'a>]) -> Self {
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
fn lead_start(before: &[Shown<'_>], at: usize, line_start: usize) -> usize {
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

/// Every `[[target]]` in `body`, read the way the editor's tokenizer reads it:
/// the target holds no bracket and no newline, a `[[` that opens nothing is
/// text, and a bracket behind an odd run of backslashes is escaped. Yields each
/// target with the byte offset of its `[[`.
fn wikilink_targets(body: &str) -> Vec<(usize, &str)> {
    let mut found = Vec::new();
    let mut at = 0;

    while let Some(offset) = body[at..].find("[[") {
        let open = at + offset;
        let inner = open + 2;
        let escaped = body[..open]
            .bytes()
            .rev()
            .take_while(|&byte| byte == b'\\')
            .count()
            % 2
            == 1;
        let target = body[inner..]
            .find(['[', ']', '\n'])
            .filter(|&end| body[inner + end..].starts_with("]]"))
            .map(|end| &body[inner..inner + end])
            .filter(|target| !target.is_empty());

        match target {
            Some(target) if !escaped => {
                found.push((open, target));
                at = inner + target.len() + 2;
            }
            _ => at = open + 1,
        }
    }

    found
}

/// A `[[target]]`, or an `![[target]]` embed when `embed` is set, whose bytes
/// `span` holds, the embed's `!` included. `target` is the link before any
/// alias and `shown` the text the editor draws for it.
struct DrawnWikilink<'a> {
    embed: bool,
    shown: &'a str,
    span: Range<usize>,
    target: &'a str,
}

/// `note#heading|alias` as the link before the alias and the text a pill
/// shows: the alias, or the link without one. An embed shows no alias, since an
/// image embed's `|400` is its width. Kept in parity with `wikilinkParts` in
/// `src/core/notes.ts`.
fn split_wikilink(raw: &str, embed: bool) -> (&str, &str) {
    let (link, alias) = raw.split_once('|').unwrap_or((raw, ""));

    (
        link,
        if embed || alias.is_empty() {
            link
        } else {
            alias
        },
    )
}

/// Every wikilink and embed the editor's grammar reads, before CommonMark has
/// a say. A `!` behind an odd run of backslashes is text, and the wikilink
/// after it stays a wikilink.
fn wikilink_candidates(body: &str) -> Vec<DrawnWikilink<'_>> {
    wikilink_targets(body)
        .into_iter()
        .map(|(open, target)| {
            let embed = body[..open].strip_suffix('!').is_some_and(|before| {
                before
                    .bytes()
                    .rev()
                    .take_while(|&byte| byte == b'\\')
                    .count()
                    % 2
                    == 0
            });

            let (link, shown) = split_wikilink(target, embed);

            DrawnWikilink {
                embed,
                shown,
                span: open - usize::from(embed)..open + target.len() + 4,
                target: link,
            }
        })
        .collect()
}

/// Which of `candidates` the editor draws, given how CommonMark parses `text`.
/// The editor's tokenizer tries a `[[` before anything else at its byte, so a
/// link, image or code span that opens there or inside it loses to it. Code,
/// HTML, an image, an autolink or a bare URL that opens before it hides it, and
/// none is drawn in a link destination, in a definition, or across a table
/// cell.
fn editor_draws(text: &str, candidates: &[DrawnWikilink<'_>]) -> Vec<bool> {
    let mut visible = vec![false; text.len()];
    let mut opens = vec![false; text.len()];
    let mut hidden = vec![false; text.len()];
    let mut cells = Vec::new();
    let mut explicit = Vec::new();

    for (event, range) in Parser::new_ext(text, OPTIONS).into_offset_iter() {
        let hides = match &event {
            Event::Text(_) => {
                visible[range.clone()].fill(true);
                false
            }
            Event::Code(_) | Event::InlineHtml(_) => {
                opens[range.start] = true;
                true
            }
            Event::Html(_)
            | Event::Start(
                Tag::CodeBlock(_)
                | Tag::HtmlBlock
                | Tag::Link {
                    link_type: LinkType::Autolink | LinkType::Email,
                    ..
                },
            ) => true,
            Event::Start(Tag::Image { .. }) => {
                opens[range.start] = true;
                explicit.push(range.clone());
                true
            }
            Event::Start(Tag::Link { .. }) => {
                opens[range.start] = true;
                explicit.push(range.clone());
                false
            }
            Event::Start(Tag::Emphasis | Tag::Strong | Tag::Strikethrough) => {
                opens[range.start] = true;
                false
            }
            Event::Start(Tag::TableCell) => {
                cells.push(range.clone());
                false
            }
            _ => false,
        };
        if hides {
            hidden[range.start + 1..range.end].fill(true);
        }
    }
    for (at, _, end) in autolinks(text, text, &visible, &explicit, &cells) {
        hidden[at + 1..end].fill(true);
    }

    candidates
        .iter()
        .map(|link| {
            let start = link.span.start;
            let last = link.span.end - 1;
            let reached = visible[start] || opens[link.span.clone()].contains(&true);
            let split = cells
                .iter()
                .any(|cell| cell.contains(&start) != cell.contains(&last));

            reached && !hidden[start] && !split
        })
        .collect()
}

/// The wikilinks and embeds the editor draws in `text`, and `text` with each
/// of their bytes but spaces turned to `%`, so CommonMark reads them as plain
/// text and opens no link, image or code span inside one. `%` is punctuation
/// like the brackets it replaces, so emphasis beside a wikilink flanks the same
/// way.
/// Masking a wikilink can end a code span that hid a later one, so the
/// decisions repeat until they settle.
fn masked_wikilinks(text: &str) -> (Vec<DrawnWikilink<'_>>, String) {
    let candidates = wikilink_candidates(text);
    if candidates.is_empty() {
        return (candidates, text.to_owned());
    }
    let mut kept = vec![false; candidates.len()];
    let mut dropped = vec![false; candidates.len()];
    let mut masked = text.to_owned();

    // A mask can build what hides its own wikilink, a definition's label for
    // one, and the wikilink reads as drawn again once unmasked. A wikilink
    // dropped once stays dropped, so every note settles. Only a settled round
    // keeps no wikilink inside a link, where their spans would overlap.
    loop {
        let next: Vec<_> = editor_draws(&masked, &candidates)
            .into_iter()
            .zip(&dropped)
            .map(|(draws, gone)| draws && !gone)
            .collect();
        if next == kept {
            break;
        }
        for ((gone, was), now) in dropped.iter_mut().zip(&kept).zip(&next) {
            *gone |= *was && !*now;
        }
        kept = next;
        let mut bytes = text.as_bytes().to_vec();
        for (link, _) in candidates.iter().zip(&kept).filter(|(_, kept)| **kept) {
            // A space stays: it is what keeps `[a]([[b c]])` from being a link.
            bytes[link.span.clone()]
                .iter_mut()
                .filter(|byte| !byte.is_ascii_whitespace())
                .for_each(|byte| *byte = b'%');
        }
        masked = String::from_utf8(bytes).expect("a span starts and ends on an ASCII bracket");
    }

    let drawn = candidates
        .into_iter()
        .zip(kept)
        .filter_map(|(link, kept)| kept.then_some(link))
        .collect();

    (drawn, masked)
}

pub(crate) struct BodyTitle {
    pub text: String,
    pub line: usize,
}

/// `text[range]` with each wikilink inside it read as the text its pill shows,
/// and each embed as nothing.
fn titled(text: &str, range: Range<usize>, wikilinks: &[DrawnWikilink<'_>]) -> String {
    let mut titled = String::new();
    let mut at = range.start;

    for link in wikilinks
        .iter()
        .filter(|link| range.contains(&link.span.start))
    {
        titled.push_str(&text[at..link.span.start]);
        if !link.embed {
            titled.push_str(link.shown);
        }
        at = link.span.end;
    }
    titled.push_str(&text[at..range.end]);

    titled
}

/// The first readable source line of `text`.
fn readable_line(text: &str) -> Option<BodyTitle> {
    let (wikilinks, masked) = masked_wikilinks(text);
    let mut excluded = 0;
    let mut title = String::new();
    let mut title_line = None;
    let mut markers = CalloutMarkers::default();
    for (event, range) in Parser::new_ext(&masked, OPTIONS).into_offset_iter() {
        markers.pass(&event, &range, &masked);
        if markers.covers(&range) {
            continue;
        }
        if excluded > 0 {
            match event {
                Event::Start(_) => excluded += 1,
                Event::End(_) => excluded -= 1,
                _ => {}
            }
            continue;
        }
        let part = match event {
            Event::Start(
                Tag::CodeBlock(_) | Tag::HtmlBlock | Tag::Table(_) | Tag::Image { .. },
            ) => {
                excluded = 1;
                continue;
            }
            Event::Text(part) => {
                if wikilinks
                    .iter()
                    .any(|link| range.contains(&link.span.start))
                {
                    titled(text, range.clone(), &wikilinks).into()
                } else {
                    part
                }
            }
            Event::Code(part) => part,
            Event::SoftBreak
            | Event::HardBreak
            | Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item) => {
                if title_line.is_some() {
                    break;
                }
                continue;
            }
            _ => continue,
        };
        let line = text[..range.start]
            .bytes()
            .filter(|byte| *byte == b'\n')
            .count();
        if title_line.is_some_and(|previous| previous != line) {
            break;
        }
        if part.chars().any(|ch| !frontmatter::is_space(ch)) {
            title_line = Some(line);
        }
        title.push_str(&part);
    }
    title_line.map(|line| BodyTitle {
        text: title
            .split(frontmatter::is_space)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        line,
    })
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
/// Reading wikilinks parses the text more than once, so like `bodyTitle` this
/// reads a window from the start that doubles until it holds the answer: the
/// title, with a line after it that ends its paragraph.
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

/// `code` with the line breaks of its `source`, which the parser reads as spaces.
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

/// The body text rich mode shows, less reference definitions and the text on
/// `skip_line`. Link destinations and images show as no text in the editor,
/// so a hit on them could never be found in the note. A definition shows as
/// code, but it holds a link's destination, so it is left out the way an inline
/// link's destination is. `link:` finds the destinations links use.
fn readable_text(body: &str, skip_line: Option<usize>) -> ReadableText {
    let starts = line_starts(body);
    let line_of = |at: usize| starts.partition_point(|&start| start <= at);
    let on_skip_line = |at: usize| skip_line == Some(line_of(at) - 1);
    let mut text = ReadableText {
        lines: Vec::new(),
        text: String::new(),
    };
    let mut images = 0_usize;
    // An HTML block arrives one line per event, and whether rich mode draws it
    // as an image is a question about the whole block.
    let mut html_block: Option<String> = None;
    let mut markers = CalloutMarkers::default();
    for (event, range) in Parser::new_ext(body, OPTIONS).into_offset_iter() {
        // Rich mode draws a callout's marker as its type's label.
        markers.pass(&event, &range, body);
        if let Some(label) = markers.label() {
            text.push(label, line_of(range.start));
            text.push("\n", line_of(range.start));
        }
        if markers.covers(&range) {
            continue;
        }
        // A tight list item has no paragraph to end before the block nested in it.
        if matches!(
            event,
            Event::Start(
                Tag::BlockQuote(_)
                    | Tag::CodeBlock(_)
                    | Tag::Heading { .. }
                    | Tag::HtmlBlock
                    | Tag::List(_)
                    | Tag::Table(_)
            )
        ) && !text.text.is_empty()
            && !text.text.ends_with('\n')
        {
            text.push("\n", line_of(range.start));
        }
        match event {
            Event::InlineHtml(_) | Event::Text(_) | Event::Code(_) if on_skip_line(range.start) => {
            }
            Event::Start(Tag::Image { .. }) => images += 1,
            // Find reads an image as a line break, so it splits words here too.
            Event::End(TagEnd::Image) => {
                images -= 1;
                text.push("\n", line_of(range.start));
            }
            Event::Start(Tag::HtmlBlock) => html_block = Some(String::new()),
            Event::End(TagEnd::HtmlBlock) => {
                let block = html_block.take().unwrap_or_default();
                if !is_image_tag(block.trim_end()) {
                    text.push(&block, line_of(range.start));
                }
                text.push("\n", line_of(range.start));
            }
            Event::Html(part) => {
                if let Some(block) = html_block.as_mut() {
                    block.push_str(&part);
                }
            }
            Event::InlineHtml(part) if images == 0 => {
                if is_image_tag(&part) {
                    text.push("\n", line_of(range.start));
                } else {
                    text.push(&part, line_of(range.start));
                }
            }
            Event::Text(part) if images == 0 => text.push(&part, line_of(range.start)),
            Event::Code(part) if images == 0 => {
                let line = line_of(range.start);
                text.push(&with_line_breaks(&part, &body[range]), line);
            }
            Event::End(
                TagEnd::Emphasis
                | TagEnd::Strong
                | TagEnd::Strikethrough
                | TagEnd::Link
                | TagEnd::Superscript
                | TagEnd::Subscript,
            ) => {}
            Event::SoftBreak | Event::HardBreak | Event::End(_) => {
                text.push("\n", line_of(range.start));
            }
            _ => {}
        }
    }
    text.trimmed()
}

/// Kept in parity with the editor's tokenizer: `should_find_the_wikilinks_the_editor_renders`
/// below and `src/components/editor/wikilink.spec.ts` assert one table of cases.
pub(crate) fn wikilinks(body: &str) -> Vec<Wikilink<'_>> {
    let starts = line_starts(body);
    let Scan {
        shown, wikilinks, ..
    } = scan(body);
    let columns = Columns::new(&shown);

    wikilinks
        .iter()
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
            let (line, context, at) = line_at(body, &starts, &columns, link.span.start);

            MarkdownLink {
                at,
                context,
                line,
                shown_at: columns.between(starts[line - 1], link.span.start),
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
    pub(crate) line: usize,
    /// Whether this is the readable line that names the note.
    pub(crate) names_note: bool,
    /// The bytes of `text` that are prose, so outside code, HTML and links.
    /// Emphasis inside a word leaves the word whole.
    pub(crate) prose: Vec<Range<usize>>,
    pub(crate) text: String,
    /// Whether the text so far ends in prose that the next prose continues.
    open: bool,
}

impl ShownLine {
    fn push(&mut self, text: &str, is_prose: bool) {
        let start = self.text.len();
        self.text.push_str(text);
        if !is_prose {
            self.open = false;
        } else if !text.is_empty() {
            match self.prose.last_mut() {
                Some(last) if self.open => last.end = self.text.len(),
                _ => self.prose.push(start..self.text.len()),
            }
            self.open = true;
        }
    }
}

/// Each line of `body` that shows prose, which is where a title can be
/// mentioned. A title inside `[[...]]` or a markdown link is a link already.
pub(crate) fn shown_lines(body: &str) -> Vec<ShownLine> {
    let Scan {
        link_spans,
        mut prose,
        shown,
        ..
    } = scan(body);
    for span in link_spans {
        prose[span].fill(false);
    }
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
                let is_prose = prose[cursor];
                let to = (cursor..stop)
                    .find(|&byte| prose[byte] != is_prose)
                    .unwrap_or(stop);
                line.push(&body[cursor..to], is_prose);
                cursor = to;
            }
            if let Some(piece) = piece {
                line.push(&piece.text, prose[piece.span.start]);
                cursor = piece.span.end;
            }
        }
        if !line.prose.is_empty() {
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

/// Titles to look for together, folded and grouped by first word, so a place
/// in a line is tried against only the titles that could start there.
pub(crate) struct TitleSearch<'a> {
    by_first_word: HashMap<String, Vec<(Vec<char>, &'a str)>>,
}

impl<'a> TitleSearch<'a> {
    pub(crate) fn new(titles: &[&'a str]) -> Self {
        let mut by_first_word: HashMap<String, Vec<(Vec<char>, &str)>> = HashMap::new();
        for title in titles {
            let folded: Vec<char> = title.chars().flat_map(char::to_lowercase).collect();
            if !folded.is_empty() {
                let entry = by_first_word.entry(first_word(title)).or_default();
                entry.push((folded, title));
            }
        }
        Self { by_first_word }
    }

    /// Each title named as whole words in the `prose` of `text`, with the byte
    /// it starts at, in the order they appear. A title that repeats itself is
    /// not found inside its own mention, and never hides another that overlaps
    /// it.
    pub(crate) fn find(&self, text: &str, prose: &[Range<usize>]) -> Vec<(&'a str, usize)> {
        let mut ends: HashMap<&str, usize> = HashMap::new();
        let mut found = Vec::new();

        for range in prose {
            let run = &text[range.clone()];
            let mut inside_word = false;

            for (at, ch) in run.char_indices() {
                let starts_word = !inside_word;
                inside_word = is_word(ch);
                let candidates = starts_word
                    .then(|| self.by_first_word.get(&first_word(&run[at..])))
                    .flatten();
                let start = range.start + at;

                for (folded, title) in candidates.into_iter().flatten() {
                    let Some(len) = case_insensitive_prefix(&run[at..], folded) else {
                        continue;
                    };
                    let ends_word = !run[at + len..].chars().next().is_some_and(is_word);
                    if !ends_word || ends.get(title).is_some_and(|&end| start < end) {
                        continue;
                    }
                    ends.insert(title, start + len);
                    found.push((*title, start));
                }
            }
        }

        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// Each of `titles` in `body`: the title, its line, the context, and where
    /// the title starts in it.
    fn title_mentions<'a>(
        body: &str,
        titles: &[&'a str],
        exclude_title_line: bool,
    ) -> Vec<(&'a str, usize, String, usize)> {
        let search = TitleSearch::new(titles);
        shown_lines(body)
            .iter()
            .filter(|line| !(exclude_title_line && line.names_note))
            .flat_map(|line| {
                search
                    .find(&line.text, &line.prose)
                    .into_iter()
                    .map(|(title, at)| {
                        let (context, at) = around(&line.text, at);
                        (title, line.line, context.to_owned(), at)
                    })
            })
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
        ] {
            assert_eq!(
                !bare_mentions(body, title, false).is_empty(),
                shows,
                "{title} in {body}"
            );
        }
    }

    #[test]
    fn should_count_a_repeating_title_once_and_keep_titles_that_overlap_it() {
        let found = title_mentions("map map map", &["map map", "map"], false);
        let places: Vec<_> = found.iter().map(|(title, .., at)| (*title, *at)).collect();

        assert_eq!(places, [("map map", 0), ("map", 0), ("map", 4), ("map", 8)]);
    }

    #[test]
    fn should_resolve_the_shared_readable_title_cases() {
        let cases: serde_json::Value =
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
    fn should_recognize_the_image_tags_the_editor_draws() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/image-tags.json")).unwrap();
        for case in cases.as_array().unwrap() {
            assert_eq!(
                is_image_tag(case["html"].as_str().unwrap()),
                case["image"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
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
            "[see [[a]]](x), [**r**][ref], [](e.md), <https://y> and www.z.dev\n\n[ref]: r.md",
        );
        assert_eq!(
            forms
                .iter()
                .map(|found| (found.context.as_str(), found.at))
                .collect::<Vec<_>>(),
            [
                ("see a, r, , https://y and www.z.dev", 0),
                ("see a, r, , https://y and www.z.dev", 7),
                ("see a, r, , https://y and www.z.dev", 10),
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
    fn should_window_a_line_whose_entity_shows_longer_than_it_is_written() {
        let lead = "x ".repeat(200);
        let body = format!("{lead}&nGt; [[Atlas]]");
        let links = wikilinks(&body);

        assert!(links[0].context.ends_with("≫⃒ Atlas"));
        assert!(links[0].context.len() < lead.len());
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

    /// The wikilink parity table. `src/components/editor/wikilink.spec.ts`
    /// asserts the same cases in the same order against the editor's parser,
    /// so what the index records and what the editor renders as a pill can be
    /// diffed by eye.
    #[test]
    fn should_keep_the_rest_of_a_note_whose_mask_hides_a_wikilink() {
        // `(` leaves the destination invalid until the mask covers it, so this
        // wikilink never settles as drawn.
        let body = "*[a]([[b(c]])* [[d]]";

        let found: Vec<&str> = wikilinks(body).iter().map(|link| link.target).collect();

        assert_eq!(found, ["d"]);
    }

    #[test]
    fn should_read_a_wikilink_as_the_alias_its_pill_shows() {
        let found = wikilinks("see [[a#h|b]] here");

        assert_eq!(
            found
                .iter()
                .map(|link| (link.target, link.context.as_str(), link.at))
                .collect::<Vec<_>>(),
            [("a#h", "see b here", 4)]
        );
        assert_eq!(
            body_title("[[a|b]] c").map(|title| title.text),
            Some("b c".to_owned())
        );
    }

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
            ("[[a|b|c]]", &["a"]),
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
            ("[[a\\]]", &["a\\"]),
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
            ("www.x*y*[[a]]", &[]),
            // A bare URL inside emphasis ends where the emphasis closes.
            ("*http://x*[[a]]", &["a"]),
            ("**http://x**[[a]]", &["a"]),
            ("~~http://x~~[[a]]", &["a"]),
            ("_http://x_[[a]]", &["a"]),
            ("a *b http://x*[[c]]", &["c"]),
            ("x*http://y*[[a]]", &["a"]),
            ("*http://x*~~[[a]]~~", &["a"]),
            ("*http://x*_[[a]]_", &["a"]),
            ("**http://x**__[[a]]__", &["a"]),
            // The editor closes no emphasis at a `*` between punctuation and `~` then anything but whitespace, punctuation or a symbol.
            ("*http://x(a)*~~c[[b]]~~", &[]),
            ("*http://x(a)*~~[[b]]~~", &["b"]),
            ("***http://x(a)***~~[[b]]~~", &["b"]),
            ("_http://x(a)_~~[[b]]~~", &["b"]),
            ("*http://xe\u{301}*~~[[b]]~~", &["b"]),
            ("*http://x$*~~[[b]]~~", &["b"]),
            ("*http://x(a)*~~\u{85}[[b]]~~", &[]),
            ("*http://x(a)*~~\u{feff}[[b]]~~", &["b"]),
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
            let found: Vec<&str> = wikilinks(markdown).iter().map(|link| link.target).collect();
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
            ("<http://x>", &[]),
            ("[a](http://x/b.md)", &[]),
            ("[a](file:///x/b.md)", &[]),
            ("[a](mailto:x@y.z)", &[]),
            ("[a](#h)", &[]),
            ("[a](/abs/b.md)", &[]),
            ("[a](b.txt)", &[]),
            ("[a](b.md.txt)", &[]),
            ("[a](.md)", &[]),
            ("[a](b.MD.md)", &["b.MD.md"]),
            ("[a](b.markdown)", &["b.markdown"]),
            ("[a](b.md?x=1)", &["b.md?x=1"]),
            ("[a](b.md#^block)", &["b.md#^block"]),
            ("[a](b.md#h?x)", &["b.md#h?x"]),
            ("[a](notes/../b.md)", &["notes/../b.md"]),
            ("![i](b.md)", &[]),
            ("```\n[a](b.md)\n```", &[]),
            ("`[a](b.md)`", &[]),
            ("<span>[a](b.md)</span>", &[]),
            ("# [a](b.md)", &["b.md"]),
            ("- [a](b.md)", &["b.md"]),
            ("[**a**](b.md)", &["b.md"]),
            ("[a](b.md) and [c](b.md)", &["b.md", "b.md"]),
            ("[a](b.md)[c](d.md)", &["b.md", "d.md"]),
            ("[a](b.md \"t\") x [[b]]", &["b.md"]),
            ("[[a]](b.md)", &[]),
            ("see http://x[a](b.md)", &[]),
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

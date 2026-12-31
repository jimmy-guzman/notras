import { readMarkdown } from "@notras/markdown";
import type { Block, Inline, Spanned } from "@notras/markdown";

import { parseNote } from "./frontmatter";

export interface NoteMeta {
  createdAt: Date;
  folder: string;
  path: string;
  pinned: boolean;
  snippet: null | string;
  tags: string[];
  title: string;
  updatedAt: Date;
}

export interface NoteFilters {
  folder?: string;
  includePreview?: boolean;
  limit?: number;
  pinnedOnly?: boolean;
  query?: string;
  tag?: string;
}

const TRAILING_SURROGATE = /\p{Surrogate}$/u;

/** UTF-16 units a title's filename keeps, so a pasted paragraph does not become the whole name. */
const SLUG_LIMIT = 60;

const MARKDOWN_EXTENSION = /\.(?:md|markdown)$/iu;

export function noteTitle(path: string) {
  const name = path.replaceAll("\\", "/").split("/").at(-1) ?? path;
  const stem = name.replace(MARKDOWN_EXTENSION, "");

  // A draft has no path yet; Rust names a note with no title the same way.
  return stem === "" ? "untitled" : stem;
}

/**
 * CommonMark's ATX level-1 shape: up to three spaces of indent, one `#`, then a
 * space, a tab, or end of line. `##` never matches, and a tab indent makes the
 * line a code block rather than a heading.
 */
export const ATX_HEADING = /^ {0,3}#(?:[ \t]|$)/u;

const LEADING_DOTS_OR_HYPHENS = /^[.-]+/u;

const TRAILING_DOTS_OR_HYPHENS = /[.-]+$/u;

/**
 * A filesystem-safe filename for `title`, without its extension.
 *
 * Illegal and control characters join whitespace as separators, so any run of
 * them collapses to one hyphen. Keeps at most `SLUG_LIMIT` UTF-16 units,
 * dropping a word the limit cuts short unless it is the only word. The result
 * always satisfies the native filename validation: no separators, no leading
 * dot, never blank.
 */
export function filenameFromTitle(title: string) {
  const separated = title
    .toLowerCase()
    .replaceAll(/[\s"*/:<>?\\|\p{Cc}]+/gu, "-")
    .replaceAll(/-{2,}/gu, "-")
    .replace(LEADING_DOTS_OR_HYPHENS, "");

  const cut = separated.slice(0, SLUG_LIMIT).replace(TRAILING_SURROGATE, "");
  const next = separated.charAt(cut.length);
  const boundary = cut.lastIndexOf("-");

  const kept =
    next !== "" && next !== "-" && boundary !== -1
      ? cut.slice(0, boundary)
      : cut;

  const slug = kept.replace(TRAILING_DOTS_OR_HYPHENS, "");

  return slug === "" ? "untitled" : slug;
}

/**
 * A wikilink's `note#heading|alias` the way Obsidian writes it: the note it
 * names, the heading inside that note, the alias, the link before the alias,
 * and the label a pill shows, which is the alias or else the link. Kept in
 * parity with `wikilink_parts` in `crates/notras-core/src/markdown.rs`.
 */
export function wikilinkParts(title: string) {
  const bar = title.indexOf("|");
  const link = bar === -1 ? title : title.slice(0, bar);
  const alias = bar === -1 ? "" : title.slice(bar + 1);
  const hash = link.indexOf("#");

  return {
    alias,
    heading: hash === -1 ? "" : link.slice(hash + 1),
    label: alias === "" ? link : alias,
    link,
    note: hash === -1 ? link : link.slice(0, hash),
  };
}

const TITLE_SPACE = /\s+/gu;
const FRONTMATTER_TITLE = /^title\s*:/u;
const CODE_LINE_BREAK = /\r?\n/u;

/** How many line breaks `text` holds, in line feeds alone as the native side hands a note over. */
export function lineBreaks(text: string) {
  return text.split("\n").length - 1;
}

/** The code literal with the line breaks the Markdown reader turned into spaces. */
function codeWithLineBreaks(literal: string, source: string) {
  let rest = literal;
  const lines = [];

  for (const line of source.split(CODE_LINE_BREAK).slice(0, -1)) {
    // Match the suffix: the source can start with ticks or a quote or list marker.
    let end =
      rest.length <= line.length
        ? rest.length
        : rest.lastIndexOf(" ", line.length);

    while (end > 0 && !line.endsWith(rest.slice(0, end))) {
      end = rest.lastIndexOf(" ", end - 1);
    }

    if (end < 0) {
      lines.push("");
    } else {
      lines.push(rest.slice(0, end));
      rest = rest.slice(end + 1);
    }
  }

  lines.push(rest);

  return lines.join("\n");
}

/**
 * The text a title takes from each inline, a line for each line of the
 * source. It reads through a pair of tags, and takes a wikilink's label and
 * nothing for an embed.
 */
function inlineTitle(inlines: Spanned<Inline>[], source: string): string {
  return inlines
    .map((inline) => {
      switch (inline.type) {
        case "htmlInline": {
          return inline.inlines.length === 0
            ? "\n".repeat(lineBreaks(source.slice(inline.start, inline.end)))
            : inlineTitle(inline.inlines, source);
        }

        case "image": {
          return "\n".repeat(
            lineBreaks(source.slice(inline.start, inline.end))
          );
        }

        case "lineBreak":
        case "softBreak": {
          return "\n";
        }

        case "code": {
          const span = source.slice(inline.start, inline.end);

          return span.includes("\n")
            ? codeWithLineBreaks(inline.literal, span)
            : inline.literal;
        }

        case "text": {
          // A line feed written as a character reference ends no source line.
          return source.slice(inline.start, inline.end).includes("\n")
            ? inline.literal
            : inline.literal.replaceAll("\n", " ");
        }

        case "wikiLink": {
          return inline.embed ? "" : wikilinkParts(inline.title).label;
        }

        case "emph":
        case "link":
        case "strikethrough":
        case "strong": {
          return inlineTitle(inline.inlines, source);
        }

        default: {
          return inline satisfies never;
        }
      }
    })
    .join("");
}

interface TitleAt {
  depth?: number;
  line: number;
  title: string;
}

export const CALLOUTS = [
  "note",
  "tip",
  "important",
  "warning",
  "caution",
] as const;

/** The blocks a list or a quote holds. */
function nestedIn(block: Spanned<Block>) {
  if (block.type === "list") {
    return block.items.flatMap((item) => item.blocks);
  }

  return block.type === "blockQuote" ? block.blocks : undefined;
}

/** The first readable line of a heading or a paragraph. */
function lineTitle(block: Spanned<Block>, source: string): TitleAt | undefined {
  if (block.type !== "heading" && block.type !== "paragraph") {
    return undefined;
  }

  const lines = inlineTitle(block.inlines, source).split("\n");
  const first = [...lines.entries()].find(([, text]) => text.trim() !== "");

  return first === undefined
    ? undefined
    : {
        depth: block.type === "heading" ? block.level : undefined,
        line: lineBreaks(source.slice(0, block.start)) + first[0],
        title: first[1].trim().replaceAll(TITLE_SPACE, " "),
      };
}

/** The title in `blocks`. */
function blockTitle(
  blocks: Spanned<Block>[],
  source: string
): TitleAt | undefined {
  for (const block of blocks) {
    const nested = nestedIn(block);

    const found =
      nested === undefined
        ? lineTitle(block, source)
        : blockTitle(nested, source);

    if (found !== undefined) {
      return found;
    }
  }

  return undefined;
}

/** Enough for a title and the block after it in nearly every note. */
const TITLE_WINDOW = 2048;

/** A `[label]: destination` anywhere in the note resolves a `[label]` above it. */
const LINK_DEFINITION = /\[[^\]\n]*\]:/u;

/**
 * A line that ends a paragraph above it whatever follows: a blank line, or an
 * ATX heading, a fence or a non-empty list item at most three spaces in: some
 * of the starts CommonMark lets interrupt a paragraph. A quote, a rule or an
 * HTML start also interrupts one, and leaving them out only widens the window.
 * `breaks_paragraph` in `crates/notras-core/src/markdown.rs` is the same test.
 */
const PARAGRAPH_BREAK =
  /^(?:[ \t]*\r?$| {0,3}(?:#{1,6}(?:[ \t]|\r?$)|`{3,}[^`]*$|~~~|(?:[-+*]|1[.)])[ \t]+[^ \t\r]))/u;

/**
 * The title in the first `end` characters, or undefined until a whole line
 * after it there ends its paragraph, so no later line can close a link or code
 * span the title line opens, or turn it into a table header or a setext
 * heading.
 */
function windowTitle(body: string, end: number) {
  const window = body.slice(0, end);
  const found = blockTitle(readMarkdown(window), window);
  const whole = window.split("\n").slice(0, -1);

  return found !== undefined &&
    whole.slice(found.line + 1).some((text) => PARAGRAPH_BREAK.test(text))
    ? found
    : undefined;
}

/**
 * The first readable source line, excluding code, images, embeds, HTML and
 * tables.
 *
 * Reading a 440 KB note takes 38ms and this runs on every keystroke, so the
 * parser reads a window that doubles until it holds the answer.
 */
export function bodyTitle(body: string) {
  for (let end = TITLE_WINDOW; end < body.length; end *= 2) {
    const found = windowTitle(body, end);

    // An unresolved reference keeps its brackets, and a definition further
    // down would resolve it.
    if (
      found !== undefined &&
      !(found.title.includes("[") && LINK_DEFINITION.test(body))
    ) {
      return found;
    }
  }

  return blockTitle(readMarkdown(body), body);
}

/** The content supplying a title and its complete source-line range. */
export function titleSource(content: string) {
  const parsed = parseNote(content);
  const candidate = bodyTitle(parsed.body);
  const lines = content.split("\n");
  const prefix = content.slice(0, content.length - parsed.body.length);

  const line =
    candidate === undefined
      ? prefix.split("\n").findLastIndex((text) => FRONTMATTER_TITLE.test(text))
      : lineBreaks(prefix) + candidate.line;

  const title = candidate?.title ?? parsed.frontmatter.title;
  const titleLine = lines[line];
  const from = lines.slice(0, line).join("\n").length + (line === 0 ? 0 : 1);

  return title === undefined || titleLine === undefined
    ? undefined
    : { from, title, to: from + titleLine.length };
}

/** Readable body title, imported title, then filename stem, matching Rust. */
export function resolveTitle(
  path: string,
  body: string,
  frontmatterTitle?: string
) {
  return bodyTitle(body)?.title ?? frontmatterTitle ?? noteTitle(path);
}

export function noteFolder(path: string) {
  const index = path.lastIndexOf("/");

  return index === -1 ? "" : path.slice(0, index);
}

import type {
  CommandProps,
  Editor,
  Extensions,
  JSONContent,
} from "@tiptap/core";
import {
  Extension,
  findChildren,
  getMarkType,
  InputRule,
  markInputRule,
  mergeAttributes,
  PasteRule,
} from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { Image } from "@tiptap/extension-image";
import type { ImageOptions } from "@tiptap/extension-image";
import { Link } from "@tiptap/extension-link";
import { TaskItem } from "@tiptap/extension-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Strike } from "@tiptap/extension-strike";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { extractAbsorbedBlankLines, Markdown } from "@tiptap/markdown";
import type { MarkdownExtensionOptions } from "@tiptap/markdown";
import { DOMSerializer } from "@tiptap/pm/model";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorState } from "@tiptap/pm/state";
import { Mapping, StepMap } from "@tiptap/pm/transform";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import type { Marked } from "marked";
import { encode } from "mdurl";

import { isRelativeDestination } from "@/core/links";
import type {
  ReadClipboardSource,
  ReadClipboardText,
} from "@/lib/ui/clipboard-source";
import {
  escapeMarkdownLabel,
  escapeMarkdownTitle,
} from "@/lib/utils/attachments";

import { AtomCaret } from "./atom-caret";
import { contentOf, converterOf, hasNumber, hasString } from "./attrs";
import { BoundedTable } from "./bounded-tokenizers";
import { NoteBlockquote } from "./callout";
import { CaretAfterBreak } from "./caret-after-break";
import { codeBlockNodeView, editingCodeBlock } from "./code-block-node-view";
import { CodeBlockSyntax } from "./code-block-syntax";
import { CodeBlockTab } from "./code-block-tab";
import { DragSelection } from "./drag-selection";
import { Embed, embedNodeView } from "./embed";
import type { WatchEmbed } from "./embed";
import { HtmlBlock, HtmlInline } from "./html-literal";
import { imageNodeView } from "./image-resize";
import type { ImageSource } from "./image-resize";
import { imageTag, imageTagAt } from "./image-tag";
import { LinkDefinition } from "./link-definition";
import {
  NoteBulletList,
  NoteListItem,
  NoteOrderedList,
  NoteTaskList,
} from "./lists";
import { MarkdownPaste } from "./markdown-paste";
import type { SaveImage } from "./markdown-paste";
import { createNoteMarked } from "./marked-blocks";
import { MoveSelectionKeys } from "./move-selection-keys";
import { SelectionHighlight } from "./selection-highlight";
import { SENTINEL } from "./sentinel";
import { SlashMenu } from "./slash-menu";
import { carriedSpellings, keepsRowIndents } from "./source-change";
import { TableNodeView } from "./table-node-view";
import { isSafeUrl } from "./urls";
import { Wikilink } from "./wikilink";

export interface EditorExtensionOptions {
  getTitles?: () => string[];
  onHistory?: (direction: "undo" | "redo", execute: boolean) => boolean;
  openDiagram?: (svg: SVGSVGElement) => void;
  openImage?: (image: HTMLImageElement) => void;
  placeholderText?: string;
  readClipboardSource?: ReadClipboardSource;
  readClipboardText?: ReadClipboardText;
  resolveImageSrc?: (src: string) => ImageSource;
  saveImage?: SaveImage;
  watchEmbed?: WatchEmbed;
}

/**
 * TipTap's `excludes: "_"` refuses a text node holding `code` beside any other
 * mark, which markdown writes freely and the parser builds. Its `Mod-e` is the
 * app's markdown source chord, and both would run.
 */
const NoteCode = Code.extend({
  addKeyboardShortcuts: () => ({}),
  excludes: "",
});

/** `Mod-Alt-1` to `Mod-Alt-4` are the app's browse chords, and both would run. */
const NoteHeading = Heading.extend({
  addKeyboardShortcuts() {
    return {
      "Mod-Alt-5": () => this.editor.commands.toggleHeading({ level: 5 }),
      "Mod-Alt-6": () => this.editor.commands.toggleHeading({ level: 6 }),
    };
  },
  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("Heading has no markdown renderer to extend");
    }

    // Upstream writes nothing for an empty heading, which loses it.
    if (node.content === undefined) {
      return "#".repeat(Number(node.attrs?.level));
    }

    // marked splits a heading at a carriage return, and reads none on a line
    // with a Unicode line separator.
    return this.parent(node, helpers, context).replaceAll(
      /[\r\u2028\u2029]/gu,
      " "
    );
  },
});

/** marked's GFM `del` takes one tilde or two; TipTap's rules take only two. */
const SINGLE_TILDE = /(?<mark>~(?=[^\s~])(?<text>[^~]*[^\s~])~(?!~))$/u;

const NoteStrike = Strike.extend({
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      markInputRule({ find: SINGLE_TILDE, type: this.type }),
    ];
  },
});

/**
 * A paragraph line that would read back as a heading, a bullet, a thematic
 * break, a setext underline or a table delimiter row. Upstream escapes a `*`
 * and `_` marker already.
 */
const BLOCK_MARKER =
  /^(?=#{1,6}(?:[ \t]|$)|[-+](?:[ \t]|$)|-[ \t-]*$|=+[ \t]*$|(?=[^\n]*[:|])(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$)/u;

const ORDERED_MARKER = /^(?<number>\d{1,9})(?=[.)](?:[ \t]|$))/u;

/**
 * The spaces that open a paragraph's line, around the caret's sentinel. A parse
 * drops them, or reads them as code or as a list item's indent.
 */
const OPENING_SPACES = new RegExp(`^[ \\t]*(?<caret>${SENTINEL}?)[ \\t]*`, "u");

/** The line endings that close a paragraph, around the caret's sentinel. */
const CLOSING_LINES = new RegExp(
  `\\n[ \\t\\n]*(?<caret>${SENTINEL}?)[ \\t\\n]*$`,
  "u"
);

/** A line with nothing on it but the caret's sentinel. */
const BLANK_LINE = new RegExp(`(?<=^|\\n)(?<caret>${SENTINEL}?)(?=\\n)`, "gu");

const BLANK_TEXT = new RegExp(`^[ \\t\\n${SENTINEL}]*$`, "u");

/** A private-use character the paragraph never holds. */
function freeCharacter(node: JSONContent) {
  const held = new Set(JSON.stringify(node));

  for (let code = 0xf_00_00; code <= 0x10_ff_fd; code += 1) {
    const char = String.fromCodePoint(code);

    if (!held.has(char)) {
      return char;
    }
  }

  throw new Error("The paragraph holds every private-use character");
}

/**
 * Raw HTML and an image's label keep their line endings as written. Other
 * inline nodes stay in place, since upstream escapes text by what follows it.
 */
function keepsOwnLines(child: JSONContent) {
  return child.type === "htmlInline" || child.type === "image";
}

/**
 * The paragraph's content up to the breaks that close it, which markdown has no
 * syntax for. The caret's sentinel moves to the end of what is left.
 */
function withoutClosingBreaks(content: JSONContent[]) {
  const end =
    content.findLastIndex(
      (child) =>
        child.type !== "hardBreak" &&
        (child.text === undefined || !BLANK_TEXT.test(child.text))
    ) + 1;

  const closing = content.slice(end);

  if (closing.every((child) => child.type !== "hardBreak")) {
    return content;
  }

  const kept = content.slice(0, end);

  return closing.some((child) => child.text?.includes(SENTINEL) === true)
    ? [...kept, { text: SENTINEL, type: "text" }]
    : kept;
}

/**
 * Write a paragraph with each line's opening spaces dropped and its block
 * markers escaped. A blank line would end the paragraph, so one inside it is
 * written as a backslash break and the ones that close it are dropped.
 *
 * A line inside a node that keeps its own lines is not one the paragraph can
 * escape. Each such node holds one character in an HTML node while the escapes
 * go in, carrying its marks so they close around it as they would around the
 * original, and is then written on its own. A code span reads a line ending as
 * a space, so its text is written with spaces.
 */
function renderParagraphLines(
  node: JSONContent,
  render: (paragraph: JSONContent) => string
) {
  const content = withoutClosingBreaks(node.content ?? []);

  const atoms = content.filter(keepsOwnLines);

  const held = freeCharacter(node);

  const escaped = render({
    ...node,
    content: content.map((child) => {
      if (keepsOwnLines(child)) {
        return {
          content: [{ text: held, type: "text" }],
          marks: child.marks,
          type: "htmlInline",
        };
      }

      return child.marks?.some((mark) => mark.type === "code") === true
        ? { ...child, text: child.text?.replaceAll("\n", " ") }
        : child;
    }),
  })
    .replace(CLOSING_LINES, "$<caret>")
    .replaceAll(/[^\r\n]+/gu, (line) =>
      line
        .replace(OPENING_SPACES, "$<caret>")
        .replace(BLOCK_MARKER, "\\")
        .replace(ORDERED_MARKER, "$<number>\\")
    )
    .replaceAll(BLANK_LINE, "$<caret>\\");

  return escaped
    .split(held)
    .map((piece, index) => {
      const atom = atoms[index];

      return atom === undefined
        ? piece
        : piece + render({ ...node, content: [{ ...atom, marks: [] }] });
    })
    .join("");
}

/**
 * Keep the paragraph around an image alone in one, and hand every other
 * paragraph to upstream. Write a line that opens on a block marker escaped.
 *
 * TODO: drop `parseMarkdown` once `@tiptap/extension-paragraph` stops unwrapping. Through
 * 3.35.1 its `parseMarkdown` returns the bare image for a paragraph holding
 * only one, which suits the block image TipTap ships.
 */
const NoteParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    const tokens = token.tokens ?? [];

    if (tokens.length === 1 && tokens[0]?.type === "image") {
      return helpers.createNode(
        "paragraph",
        undefined,
        helpers.parseInline(tokens)
      );
    }

    if (!this.parent) {
      throw new Error("Paragraph has no markdown parser to extend");
    }

    return this.parent(token, helpers);
  },

  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("Paragraph has no markdown renderer to extend");
    }

    const { parent } = this;

    // A cell holds no block, and an escape there widens its column.
    return context.parentType === "table"
      ? parent(node, helpers, context)
      : renderParagraphLines(node, (paragraph) =>
          parent(paragraph, helpers, context)
        );
  },
});

/**
 * Escape what cannot sit in a bare destination. mdurl's default set keeps the
 * URL syntax and rewrites non-ASCII.
 */
function bareDestination(url: string) {
  return encode(url);
}

function passImageSrc(src: string): ImageSource {
  return { failure: `No image is at ${src}`, src };
}

interface NoteImageOptions extends Partial<ImageOptions> {
  HTMLAttributes: ImageOptions["HTMLAttributes"];
  /** Shows the image bigger; null leaves the image without its open button. */
  openImage: ((image: HTMLImageElement) => void) | null;
  resolveSrc: (src: string) => ImageSource;
}

const NoteImage = Image.extend<NoteImageOptions>({
  // A width alone keeps the ratio in every renderer, so nothing writes a height.
  addAttributes() {
    const { height: _height, ...attributes } = this.parent?.() ?? {};

    return attributes;
  },
  addNodeView() {
    return imageNodeView(this.options.resolveSrc, this.options.openImage);
  },
  addOptions() {
    return {
      HTMLAttributes: {},
      ...this.parent?.(),
      openImage: null,
      resolveSrc: passImageSrc,
    };
  },
  // The rendered element's URL only loads inside this app and names the home
  // folder, so a copy carries the note's own destination instead.
  addProseMirrorPlugins() {
    const serializer = DOMSerializer.fromSchema(this.editor.schema);

    return [
      new Plugin({
        key: new PluginKey("imageClipboard"),
        props: {
          clipboardSerializer: new DOMSerializer(
            { ...serializer.nodes, image: (node) => ["img", node.attrs] },
            serializer.marks
          ),
        },
      }),
    ];
  },
  // An `<img>` tag the editor can draw is an image token too, so a width
  // written as HTML reads back the way GitHub and Obsidian read it.
  markdownTokenizer: {
    level: "inline",
    name: "imageTag",
    start: (src: string) => src.search(/<img/iu),
    tokenize: (src: string) => {
      const found = imageTagAt(src);

      return found === null
        ? undefined
        : {
            href: found.image.src,
            raw: found.raw,
            text: found.image.alt,
            title: found.image.title,
            type: "image",
            width: found.image.width,
          };
    },
  },
  parseMarkdown: (token, helpers) =>
    helpers.createNode("image", {
      alt: token.text ?? "",
      src: hasString(token, "href") ? token.href : "",
      title: hasString(token, "title") ? token.title : null,
      width: hasNumber(token, "width") ? token.width : null,
    }),
  renderHTML({ HTMLAttributes }) {
    const src = hasString(HTMLAttributes, "src") ? HTMLAttributes.src : "";

    // The doc attribute keeps the relative path so markdown serialization
    // stays faithful; only the rendered element gets the resolved URL.
    return [
      "img",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        src: this.options.resolveSrc(src).src ?? "",
      }),
    ];
  },
  // Markdown has no size syntax, so a width makes the image an `<img>` tag,
  // the form every renderer honours. The destination is escaped either way.
  renderMarkdown(node) {
    const src = hasString(node.attrs, "src") ? node.attrs.src : "";
    const alt = hasString(node.attrs, "alt") ? node.attrs.alt : "";
    const title = hasString(node.attrs, "title") ? node.attrs.title : "";
    const destination = bareDestination(src);

    if (hasNumber(node.attrs, "width")) {
      return imageTag({
        alt,
        src: destination,
        title: title === "" ? null : title,
        width: node.attrs.width,
      });
    }

    const label = escapeMarkdownLabel(alt);

    return title
      ? `![${label}](${destination} "${escapeMarkdownTitle(title)}")`
      : `![${label}](${destination})`;
  },
  renderText: ({ node }) =>
    hasString(node.attrs, "alt") ? node.attrs.alt : "",
});

// A line that is an `<img>` tag followed only by spaces opens an HTML block
// that swallows the next line, so the break after a sized image is the
// backslash form, which is text after the tag.
const NoteHardBreak = HardBreak.extend({
  renderMarkdown: (_node, _helpers, context) =>
    context.previousNode?.type === "image" &&
    hasNumber(context.previousNode.attrs, "width")
      ? "\\\n"
      : "  \n",
});

/**
 * GitHub's autolink shapes: a `scheme://` URL, `mailto:`, a `www.` address, or
 * an email. A bare `SKILL.md` or `pr.py` is a file name, though `.md` and `.py`
 * are also top-level domains, and `SKILL.md:12` is a file and line.
 */
const AUTOLINK =
  /^(?:[a-z][a-z\d+.-]*:\/\/|mailto:|www\.|[^\s/@]+@[^\s/@]+$)/iu;

const NoteLink = Link.extend({
  // The upstream rule keeps off text whose marks exclude links, which
  // `NoteCode` never does, while the autolink plugin checks for the code mark.
  addPasteRules() {
    return (this.parent?.() ?? []).map(
      (rule) =>
        new PasteRule({
          find: rule.find,
          // `null` fails the rule for the whole paste; `undefined` skips only
          // the match inside code.
          handler: (props) =>
            props.state.doc.rangeHasMark(
              props.range.from,
              props.range.to,
              getMarkType("code", props.state.schema)
            )
              ? undefined
              : rule.handler(props),
        })
    );
  },
  /**
   * Upstream renders a rejected href blank, and overriding `renderHTML` to mark
   * a note link dropped that. A note's href comes off disk, so the check is
   * kept here as well as at the click.
   */
  renderHTML({ HTMLAttributes }) {
    const href = hasString(HTMLAttributes, "href") ? HTMLAttributes.href : "";

    const allowed = this.options.isAllowedUri(href, {
      defaultProtocol: this.options.defaultProtocol,
      defaultValidate: (url: string) => isSafeUrl(url),
      protocols: this.options.protocols,
    });

    return [
      "a",
      mergeAttributes(
        this.options.HTMLAttributes,
        HTMLAttributes,
        allowed ? {} : { href: "" },
        isRelativeDestination(href) || href.startsWith("#")
          ? { "data-note": "" }
          : {}
      ),
      0,
    ];
  },
  renderMarkdown(node, helpers) {
    const href = hasString(node.attrs, "href") ? node.attrs.href : "";
    const title = hasString(node.attrs, "title") ? node.attrs.title : "";
    const text = helpers.renderChildren(node);
    const destination = bareDestination(href);

    return title
      ? `[${text}](${destination} "${escapeMarkdownTitle(title)}")`
      : `[${text}](${destination})`;
  },
});

const MARKDOWN_LINK = /\[(?<text>[^\]]+)\]\((?<url>[^\s)]+)\)$/u;

/** Typing `[text](url)` converts into a real link as you close the paren. */
const MarkdownLinkInputRule = Extension.create({
  addInputRules() {
    return [
      new InputRule({
        find: MARKDOWN_LINK,
        handler: ({ commands, match, range, state }) => {
          const text = match.groups?.text;
          const url = match.groups?.url;

          if (text === undefined || url === undefined) {
            return;
          }

          commands.command(({ tr }) => {
            const linkMark = state.schema.marks.link;

            if (linkMark === undefined) {
              return false;
            }

            tr.replaceWith(
              range.from,
              range.to,
              state.schema.text(text, [linkMark.create({ href: url })])
            );

            return true;
          });
        },
      }),
    ];
  },
  name: "markdownLinkInputRule",
});

/**
 * Only ASCII spaces indent a fence, and only three of them: a fourth space or
 * a leading tab makes the line an indented code block instead. Matching the
 * indent here rather than trimming it keeps tabs out.
 */
const FENCE_RUN = /^ {0,3}(?<run>`{3,}|~{3,})/u;

const BACKTICK_RUN = /^`+/u;

/** The fence run opening a line, or null when there is none. */
function fenceRun(line: string) {
  return FENCE_RUN.exec(line)?.groups?.run ?? null;
}

/**
 * A fence closes only on a bare run of its own character, at least as long as
 * the opener and followed by nothing but whitespace -- an info string
 * (` ```js `) or trailing prose is content, and closing on it would let the
 * rest of the block be unescaped as prose.
 */
function closesFence(line: string, open: string) {
  const match = FENCE_RUN.exec(line);

  if (match === null) {
    return false;
  }

  const run = match.groups?.run ?? "";

  return (
    run.startsWith(open.charAt(0)) &&
    run.length >= open.length &&
    line.slice(match[0].length).trim() === ""
  );
}

/**
 * Inside a code span the text is content the user typed, not something we
 * generated, so it is copied verbatim.
 */
function mapLine(line: string, transform: (text: string) => string) {
  let out = "";
  let index = 0;

  while (index < line.length) {
    const tick = line.indexOf("`", index);

    if (tick === -1) {
      return out + transform(line.slice(index));
    }

    out += transform(line.slice(index, tick));

    const run = BACKTICK_RUN.exec(line.slice(tick))?.[0] ?? "`";
    const close = line.indexOf(run, tick + run.length);

    if (close === -1) {
      return out + transform(line.slice(tick));
    }

    out += line.slice(tick, close + run.length);
    index = close + run.length;
  }

  return out;
}

/** What upstream escapes in a text node, minus the backslash. */
const TEXT_ESCAPE = new Set(["!", "`", "*", "_", "[", "]", "~"]);

/**
 * A `\\` pair is left alone, which keeps `escapeMarkdownTitle`'s output and an
 * author's literal backslash intact.
 */
function dropEscapes(text: string) {
  let out = "";
  let index = 0;

  while (index < text.length) {
    const next = text[index + 1];

    if (text[index] !== "\\" || next === undefined) {
      out += text[index];
      index += 1;
    } else if (next === "\\") {
      out += "\\\\";
      index += 2;
    } else if (TEXT_ESCAPE.has(next)) {
      out += next;
      index += 2;
    } else {
      out += "\\";
      index += 1;
    }
  }

  return out;
}

/**
 * The escape a paragraph puts on a block marker, behind the quote and list
 * markers that open the line.
 */
const MARKER_ESCAPE =
  /^(?<lead>(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?)(?=[ \t]|$))*[ \t]*)(?:\\(?=[-+#=|:])|(?<number>\d{1,9})\\(?=[.)]))/u;

function dropMarkerEscape(line: string) {
  return line.replace(MARKER_ESCAPE, "$<lead>$<number>");
}

function dropProseEscapes(line: string) {
  return mapLine(dropMarkerEscape(line), dropEscapes);
}

function mapProse(markdown: string, transform: (line: string) => string) {
  let fence: null | string = null;

  return markdown
    .split("\n")
    .map((line) => {
      if (fence !== null) {
        if (closesFence(line, fence)) {
          fence = null;
        }

        return line;
      }

      const marker = fenceRun(line);

      if (marker !== null) {
        fence = marker;

        return line;
      }

      return transform(line);
    })
    .join("\n");
}

type MarkdownConverter = NonNullable<Editor["markdown"]>;

interface StandIns {
  amp: string;
  gt: string;
  lt: string;
}

/**
 * Three private-use characters the JSON never holds, standing in for what
 * upstream turns into entities in prose. Icon fonts live in these ranges, so
 * no fixed choice is safe.
 */
function freeStandIns(json: JSONContent[]): StandIns {
  const held = new Set(JSON.stringify(json));
  const free: string[] = [];

  for (let code = 0xf_00_00; code <= 0x10_ff_fd && free.length < 3; code += 1) {
    const char = String.fromCodePoint(code);

    if (!held.has(char)) {
      free.push(char);
    }
  }

  const [amp, lt, gt] = free;

  if (amp === undefined || lt === undefined || gt === undefined) {
    throw new Error("The block holds every private-use character");
  }

  return { amp, gt, lt };
}

function withoutStandIns(markdown: string, standIns: StandIns) {
  return markdown
    .replaceAll(standIns.amp, "&")
    .replaceAll(standIns.lt, "<")
    .replaceAll(standIns.gt, ">");
}

function withStandIns(json: JSONContent, standIns: StandIns) {
  const copy = { ...json };

  if (json.text !== undefined) {
    copy.text = json.text
      .replaceAll("&", standIns.amp)
      .replaceAll("<", standIns.lt)
      .replaceAll(">", standIns.gt);
  }

  if (json.content !== undefined) {
    copy.content = json.content.map((child) => withStandIns(child, standIns));
  }

  return copy;
}

/**
 * Preferred first: `typed` drops backslashes and entities, `bare` only
 * backslashes, `plain` entities and the escapes on block markers, `unmarked`
 * only those escapes, `unencoded` only entities. A block that needs another
 * backslash still drops the marker escapes it does not need.
 */
const FORMS = ["typed", "bare", "plain", "unmarked", "unencoded"] as const;

type Form = (typeof FORMS)[number];

interface RenderedBlock {
  definitions: string;
  escaped: string;
  forms: Record<Form, string>;
  previous: Node | undefined;
  readsBack: Set<Form>;
}

/**
 * A top-level block is an immutable ProseMirror node, so a block an edit did
 * not touch keeps its identity and its markdown across transactions. A block's
 * markdown reads the block before it (an empty paragraph after another one
 * writes `&nbsp;`), so the entry remembers which one that was.
 */
const rendered = new WeakMap<Node, RenderedBlock>();

/** Marks the throwaway transaction that puts the caret's sentinel in a block. */
export const caretKey = new PluginKey("caretSentinel");

/**
 * The forms a block read back in before the caret's sentinel went in. The
 * sentinel can break up what the block spells, like a tag, and the caret must
 * not change the form the block is written in.
 */
const caretForms = new WeakMap<Node, Set<Form>>();

/**
 * A form reads back when it writes the same as the escaped one, or as what the
 * escaped one reads back as, since no form keeps the spaces that open a line.
 * All are followed by the note's definitions, which a bracket left bare could
 * resolve against as a reference link.
 */
function reparses(
  manager: MarkdownConverter,
  definitions: string,
  form: string,
  escaped: string
) {
  const inNote = (text: string) =>
    definitions === "" ? text : `${text}\n\n${definitions}`;

  const reread = (text: string) =>
    manager.serialize(manager.parse(inNote(text)));

  try {
    const back = reread(form);

    return back === inNote(escaped) || back === reread(escaped);
  } catch {
    return false;
  }
}

function renderInDoc(
  manager: MarkdownConverter,
  json: JSONContent,
  previous: JSONContent | undefined
) {
  const siblings = previous === undefined ? [json] : [previous, json];

  return manager.renderNodeToMarkdown(
    json,
    { content: siblings, type: "doc" },
    siblings.length - 1,
    0
  );
}

const DELIMITER = /[*_~]/gu;

function delimiterCount(json: JSONContent): number {
  return (json.content ?? []).reduce(
    (count, child) => count + delimiterCount(child),
    json.text?.match(DELIMITER)?.length ?? 0
  );
}

/** The marks whose delimiters marked reads only where its flanking rules allow. */
const EMPHASIS: ReadonlySet<string> = new Set(["bold", "italic", "strike"]);

function isEmphasized(json: JSONContent) {
  return json.marks?.some((mark) => EMPHASIS.has(mark.type)) === true;
}

/**
 * Each character and inline node, counted once for every emphasis on it.
 * Spaces are left out, since the serializer moves those at the edges of a text
 * out of the emphasis.
 */
function emphasisLength(json: JSONContent): number {
  const marks = (json.marks ?? []).filter((mark) => EMPHASIS.has(mark.type));

  return (json.content ?? []).reduce(
    (length, child) => length + emphasisLength(child),
    marks.length * (json.text?.replaceAll(/\s/gu, "").length ?? 1)
  );
}

/** The emphasized inline nodes that sit side by side, which share their delimiters. */
function emphasizedRuns(inline: JSONContent[]) {
  return inline.flatMap((child, start) => {
    const before = inline[start - 1];

    if (
      !isEmphasized(child) ||
      (before !== undefined && isEmphasized(before))
    ) {
      return [];
    }

    const end = inline.findIndex(
      (next, index) => index > start && !isEmphasized(next)
    );

    return [inline.slice(start, end === -1 ? undefined : end)];
  });
}

/**
 * The inline nodes whose emphasis does not read back: it leaves a delimiter as
 * text, or its delimiters pair with another run's and spread to the text
 * between them. A candidate counts when writing it plain lowers the two
 * together. A run can fail at both ends, where no single node clears it, so
 * each node is tried alone and then each run whole. Two failing runs can pair
 * their delimiters with each other, where clearing one leaves as many, so every
 * run is tried together last, and a run that reads back is then taken out again.
 */
function unreadableInlines(
  runs: JSONContent[][],
  misreadsOf: (plain: ReadonlySet<JSONContent>) => number
) {
  const candidates = [
    ...runs.flat().map((inline) => [inline]),
    ...runs.filter((run) => run.length > 1),
    runs.flat(),
  ];

  let plain: ReadonlySet<JSONContent> = new Set();
  let misreads = misreadsOf(plain);

  for (const inlines of candidates) {
    if (misreads <= 0) {
      break;
    }

    const wider = new Set([...plain, ...inlines]);
    const left = misreadsOf(wider);

    if (left < misreads) {
      plain = wider;
      misreads = left;
    }
  }

  for (const run of runs) {
    const narrower = new Set(
      [...plain].filter((inline) => !run.includes(inline))
    );

    if (narrower.size < plain.size && misreadsOf(narrower) <= misreads) {
      plain = narrower;
    }
  }

  return plain;
}

/**
 * The block with emphasis kept only where its delimiters read back. marked
 * leaves a delimiter as text where its flanking rules refuse it, around bold
 * code or a bold image inside a word for one, so each paragraph is parsed back
 * instead of predicting them. A text or inline node that fails keeps its code
 * and link marks, and the editor keeps showing its emphasis until the note is
 * reopened.
 *
 * Each paragraph is read back alone, since its delimiters meet only its own
 * content, and reading the whole block for every try took 1.2 seconds on a
 * list of 200 bold items.
 */
function withReadableEmphasis(
  manager: MarkdownConverter,
  json: JSONContent
): JSONContent {
  const { content } = json;

  if (content === undefined) {
    return json;
  }

  const runs = emphasizedRuns(content);

  if (runs.length === 0) {
    return {
      ...json,
      content: content.map((child) => withReadableEmphasis(manager, child)),
    };
  }

  const without = (plain: ReadonlySet<JSONContent>) => ({
    ...json,
    content: content.map((child) =>
      plain.has(child)
        ? {
            ...child,
            marks: child.marks?.filter((mark) => !EMPHASIS.has(mark.type)),
          }
        : child
    ),
  });

  const plain = unreadableInlines(runs, (inlines) => {
    const candidate = without(inlines);
    const read = manager.parse(renderInDoc(manager, candidate, undefined));

    return (
      delimiterCount(read) -
      delimiterCount(json) +
      Math.max(0, emphasisLength(read) - emphasisLength(candidate))
    );
  });

  return plain.size === 0 ? json : without(plain);
}

function renderBlock(
  manager: MarkdownConverter,
  node: Node,
  previous: Node | undefined,
  definitions: string
) {
  const hit = rendered.get(node);

  if (
    hit !== undefined &&
    hit.previous === previous &&
    hit.definitions === definitions
  ) {
    return hit;
  }

  const before = previous === undefined ? undefined : contentOf(previous);

  const json = withReadableEmphasis(manager, contentOf(node));

  const escaped = renderInDoc(manager, json, before);
  const standIns = freeStandIns(before === undefined ? [json] : [before, json]);

  // Code and raw HTML text is written verbatim, so only prose loses entities.
  const unencoded = renderInDoc(
    manager,
    withStandIns(json, standIns),
    before === undefined ? undefined : withStandIns(before, standIns)
  );

  const forms = {
    bare: mapProse(escaped, dropProseEscapes),
    plain: withoutStandIns(mapProse(unencoded, dropMarkerEscape), standIns),
    typed: withoutStandIns(mapProse(unencoded, dropProseEscapes), standIns),
    unencoded: withoutStandIns(unencoded, standIns),
    unmarked: mapProse(escaped, dropMarkerEscape),
  };

  const block: RenderedBlock = {
    definitions,
    escaped,
    forms,
    previous,
    readsBack:
      caretForms.get(node) ??
      new Set(
        FORMS.filter(
          (form) =>
            forms[form] === escaped ||
            reparses(manager, definitions, forms[form], escaped)
        )
      ),
  };

  rendered.set(node, block);

  return block;
}

function written(block: RenderedBlock) {
  const form = FORMS.find((candidate) => block.readsBack.has(candidate));

  return form === undefined ? block.escaped : block.forms[form];
}

/** What sat between two blocks in the file, shared by the pair it joined. */
interface Gap {
  /**
   * The blank paragraphs its blank lines parsed to, which it writes as long
   * as the run between its blocks has as many.
   */
  blanks: number;
  text: string;
}

interface Source {
  /** The gap that led here, which only the block that owns it can write. */
  follows: Gap | undefined;
  gap: Gap;
  /** What preceded the first block of the file. */
  lead: Gap;
  text: string;
}

/**
 * The text each top-level block is written as. A block nobody touched keeps
 * the text the file had, and an edit carries its change into that text.
 */
const sources = new WeakMap<Node, Source>();

export function isBlankParagraph(node: Node) {
  return node.type.name === "paragraph" && node.childCount === 0;
}

/** The text after the note's last block, and the blank paragraphs it stands for. */
interface Ending {
  blanks: number;
  text: string;
}

/**
 * The file's ending belongs to the note rather than its last block, so it
 * outlives that block being rewritten or another block following it.
 */
const endings = new WeakMap<Node, Ending | undefined>();

/** The blank paragraphs past the note's last block, or all of them when it has none. */
function closingBlanks(nodes: readonly Node[]) {
  return (
    nodes.length - 1 - nodes.findLastIndex((node) => !isBlankParagraph(node))
  );
}

/** A blank paragraph with no text of its own, which a run's gap or lead may write. */
function isRunBlank(node: Node) {
  return isBlankParagraph(node) && !sources.has(node);
}

function isDefinition(node: Node) {
  return node.type.name === "linkDefinition";
}

function parseDefinitions(manager: MarkdownConverter, node: Node) {
  try {
    const parsed = node.type.schema.nodeFromJSON(
      manager.parse(node.textContent)
    );

    return findChildren(parsed, isDefinition).map(
      (definition) => definition.node.textContent
    );
  } catch {
    return [];
  }
}

/**
 * A definition block is an immutable node, so its text parses once however
 * many edits elsewhere ask for the note's definitions.
 */
const parsedDefinitions = new WeakMap<Node, readonly string[]>();

/**
 * The definitions a definition block's text parses to. An edit can leave it
 * holding several, or text that defines nothing.
 */
function definitionsIn(manager: MarkdownConverter, node: Node) {
  const hit = parsedDefinitions.get(node);

  if (hit !== undefined) {
    return hit;
  }

  const texts = parseDefinitions(manager, node);

  parsedDefinitions.set(node, texts);

  return texts;
}

/** The text of every link definition in the note, in document order. */
function definitionsOf(manager: MarkdownConverter, doc: Node) {
  return findChildren(doc, isDefinition)
    .flatMap(({ node }) => definitionsIn(manager, node))
    .join("\n\n");
}

/**
 * The blocks the text of the blocks from top-level index `at` on parses to in
 * this note, or null when it does not.
 */
type BlockParser = (text: string, at: number) => readonly Node[] | null;

/**
 * A reference link resolves against the first definition of its label
 * anywhere in the note, so a block's text is parsed between the definitions
 * that come before it and the ones after, in the file's order. A definition
 * edited into other text defines nothing and is left out. Text that reaches
 * into the definitions, as an unclosed fence does, does not parse.
 */
function blockParser(manager: MarkdownConverter, doc: Node): BlockParser {
  const definitions = findChildren(doc, isDefinition).flatMap(({ node, pos }) =>
    definitionsIn(manager, node).map((text) => ({
      block: doc.resolve(pos).index(0),
      text,
    }))
  );

  return function parse(text, at) {
    // The blocks' own definitions sit in their text, and a repeat after it
    // resolves nothing.
    const before = definitions.flatMap(({ block, text: definition }) =>
      block < at ? [definition] : []
    );

    const after = definitions.flatMap(({ block, text: definition }) =>
      block < at ? [] : [definition]
    );

    try {
      const parsed = doc.type.schema.nodeFromJSON(
        manager.parse([...before, text, ...after].join("\n\n"))
      ).content.content;

      const blocks = parsed.slice(before.length, parsed.length - after.length);

      const around = [
        ...parsed.slice(0, before.length),
        ...parsed.slice(before.length + blocks.length),
      ];

      return around.length === before.length + after.length &&
        around.every(isDefinition)
        ? blocks
        : null;
    } catch {
      return null;
    }
  };
}

type SameBlock = (parsed: Node, node: Node) => boolean;

function withoutDestinations(json: JSONContent): JSONContent {
  return {
    ...json,
    content: json.content?.map(withoutDestinations),
    marks: json.marks?.map((mark) =>
      mark.type === "link"
        ? { ...mark, attrs: { ...mark.attrs, href: null } }
        : mark
    ),
  };
}

/**
 * The same block apart from its links' destinations. While an edit changes
 * the note's definitions, a reference link still holds the old destination
 * until `rereadReferenceLinks` reads its block again.
 */
function isSameBlockButDestinations(parsed: Node, node: Node) {
  return (
    JSON.stringify(withoutDestinations(contentOf(parsed))) ===
    JSON.stringify(withoutDestinations(contentOf(node)))
  );
}

function readsAs(
  parse: BlockParser,
  same: SameBlock,
  text: string,
  at: number,
  nodes: Node[]
) {
  const parsed = parse(text, at);

  return (
    parsed?.length === nodes.length &&
    nodes.every((node, index) => {
      const block = parsed[index];

      return block !== undefined && same(block, node);
    })
  );
}

/**
 * The blank paragraphs a run of blank lines stands for, counted as tiptap's
 * parser counts them (its private `createImplicitEmptyParagraphsFromSpace`):
 * every separator at the file's edges, and all but one between two blocks.
 */
function blanksIn(raw: string, between: boolean) {
  const separators = raw.replaceAll("\r\n", "\n").match(/\n\n/gu)?.length ?? 0;

  return between ? Math.max(separators - 1, 0) : separators;
}

/**
 * Pair the file's top-level tokens with the document's blocks. A block keeps
 * its text only when that text, with the note's link definitions, parses back
 * to it.
 */
export function rememberSources(
  manager: MarkdownConverter,
  doc: Node,
  markdown: string
) {
  let index = 0;
  let last: Source | undefined;
  const parse = blockParser(manager, doc);

  // The parser splits a block's trailing blank lines off this way before it
  // counts them as paragraphs.
  const tokens = extractAbsorbedBlankLines(
    manager.instance.lexer(markdown)
  ).map((token) => {
    if (!hasString(token, "raw")) {
      throw new Error("The markdown lexer returned a token without its text");
    }

    return token;
  });

  const first = tokens.findIndex((token) => token.type !== "space");
  const final = tokens.findLastIndex((token) => token.type !== "space");
  // A note of blank lines alone ends at its last token.
  let closingAt = final;

  // A replacement reuses the nodes it did not change, whose text may have.
  // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror node, not an array
  doc.forEach((node) => {
    sources.delete(node);
  });

  for (const [position, token] of tokens.entries()) {
    if (token.type === "space") {
      const blanks = blanksIn(token.raw, position > first && position < final);

      if (last !== undefined) {
        last.gap.text += token.raw;
        last.gap.blanks += blanks;
      }

      index += blanks;
      continue;
    }

    const text = token.raw.replace(/\n+$/u, "");
    const parsed = parse(text, index);
    const at = index;

    const follows =
      parsed !== null &&
      parsed.every(
        (node, offset) => doc.maybeChild(at + offset)?.eq(node) ?? false
      );

    // A token that does not parse most likely stood for one block.
    index = at + (parsed?.length ?? 1);

    if (parsed === null || !parsed.every(isBlankParagraph)) {
      closingAt = position;
    }

    // Indented code reads as a list item's continuation once it lands after
    // a list, so it is always written as a fence.
    if (
      !follows ||
      parsed?.length !== 1 ||
      (token.type === "code" && token.codeBlockStyle === "indented")
    ) {
      last = undefined;
      continue;
    }

    const source: Source = {
      follows: last?.gap,
      gap: { blanks: 0, text: token.raw.slice(text.length) },
      lead:
        position === first
          ? {
              blanks: at,
              text: tokens
                .slice(0, first)
                .map((space) => space.raw)
                .join(""),
            }
          : { blanks: 0, text: "" },
      text,
    };

    sources.set(doc.child(at), source);
    last = source;
  }

  const closing = tokens[closingAt];

  // Blank lines past the last block, `&nbsp;` lines among them, are blank
  // paragraphs the closing blocks never write, so the file's text after that
  // block stands for them.
  if (closing === undefined) {
    endings.delete(doc);
  } else {
    endings.set(doc, {
      blanks: closingBlanks(doc.content.content),
      text: [
        closing.raw.slice(closing.raw.replace(/\n+$/u, "").length),
        ...tokens.slice(closingAt + 1).map((token) => token.raw),
      ].join(""),
    });
  }
}

/** A gap with no blank line in it joins its two blocks once either changes. */
function isLoose(gap: Gap) {
  return gap.text.includes("\n\n");
}

/**
 * Where two block lists differ, when they differ in one edited block only. A
 * new block that already has a source was restored by undo or read again for
 * a changed definition, so it is not an edit.
 */
function editedBlock(old: readonly Node[], now: readonly Node[]) {
  const changed = now.flatMap((node, index) =>
    node !== old[index] && !sources.has(node) ? [index] : []
  );

  return old.length === now.length && changed.length === 1
    ? (changed[0] ?? -1)
    : -1;
}

function keepCaretForms(manager: MarkdownConverter, before: Node, after: Node) {
  const old = before.content.content;
  const at = editedBlock(old, after.content.content);
  const was = old[at];
  const node = after.maybeChild(at);

  if (was !== undefined && node !== null) {
    caretForms.set(
      node,
      renderBlock(manager, was, old[at - 1], definitionsOf(manager, before))
        .readsBack
    );
  }
}

/** Whether a gap still keeps its two blocks apart once one of them changed. */
function staysApart(
  parse: BlockParser,
  same: SameBlock,
  gap: Gap,
  text: string,
  at: number,
  nodes: Node[]
) {
  return isLoose(gap) || readsAs(parse, same, text, at, nodes);
}

/** Whether a carry leaves the rows of a table nested in `block` at their indent. */
function keepsNestedTables(block: Node, source: string, carried: string) {
  return (
    findChildren(block, (child) => child.type.name === "table").length === 0 ||
    keepsRowIndents(source, carried)
  );
}

/**
 * Carry an edit of one block into the text that block is written as, so the
 * rest of the block stays as the file had it. A change the text cannot take,
 * or one that reads back as a different block, leaves the block to the
 * serializer.
 */
function carrySource(manager: MarkdownConverter, before: Node, after: Node) {
  const old = before.content.content;
  const now = after.content.content;
  const at = editedBlock(old, now);
  const was = old[at];
  const node = now[at];

  if (was === undefined || node === undefined) {
    return;
  }

  const source = sources.get(was);

  if (source === undefined) {
    return;
  }

  const definedBefore = definitionsOf(manager, before);
  const definedAfter = definitionsOf(manager, after);

  const edited = written(renderBlock(manager, node, now[at - 1], definedAfter));

  // A blank paragraph's text only spells an empty line, and its render can
  // be empty, so nothing of it lines up to carry into.
  const texts = isBlankParagraph(was)
    ? [edited]
    : carriedSpellings(
        source.text,
        written(renderBlock(manager, was, old[at - 1], definedBefore)),
        edited
      );

  const parse = blockParser(manager, after);

  const same: SameBlock =
    definedBefore === definedAfter
      ? (parsed, block) => parsed.eq(block)
      : isSameBlockButDestinations;

  const text = texts.find(
    (candidate) =>
      readsAs(parse, same, candidate, at, [node]) &&
      keepsNestedTables(was, source.text, candidate)
  );

  if (text === undefined) {
    return;
  }

  // A gap reaches its neighbor across the run of blank lines it writes.
  const aboveAt = now.findLastIndex(
    (block, index) => index < at && !isRunBlank(block)
  );

  const above = now[aboveAt];
  const below = now.find((block, index) => index > at && !isRunBlank(block));
  const previous = above === undefined ? undefined : sources.get(above);
  const next = below === undefined ? undefined : sources.get(below);

  sources.set(node, {
    follows:
      source.follows !== undefined &&
      above !== undefined &&
      previous?.gap === source.follows &&
      staysApart(
        parse,
        same,
        source.follows,
        previous.text + source.follows.text + text,
        aboveAt,
        [above, node]
      )
        ? source.follows
        : undefined,
    gap:
      below !== undefined &&
      next?.follows === source.gap &&
      staysApart(
        parse,
        same,
        source.gap,
        text + source.gap.text + next.text,
        at,
        [node, below]
      )
        ? source.gap
        : { blanks: 0, text: "\n\n" },
    lead: source.lead,
    text,
  });
}

const rereadKey = new PluginKey("rereadReferenceLinks");

/**
 * A reference link takes its destination from a definition, so once an edit
 * changes the note's definitions, a block whose text no longer parses back to
 * it is read again from that text: a link follows its definition's new
 * destination, and one whose definition is gone reads as the text the file
 * holds. Null when no block needs it.
 */
function rereadReferenceLinks(
  manager: MarkdownConverter,
  before: Node,
  state: EditorState
) {
  if (definitionsOf(manager, before) === definitionsOf(manager, state.doc)) {
    return null;
  }

  const parse = blockParser(manager, state.doc);
  const { tr } = state;
  const spans: StepMap[] = [];

  // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror node, not an array
  state.doc.forEach((node, offset, index) => {
    const source = sources.get(node);
    const parsed = source === undefined ? null : parse(source.text, index);
    const [reread] = parsed ?? [];

    if (parsed?.length !== 1 || reread === undefined) {
      return;
    }

    const start = node.content.findDiffStart(reread.content);
    const end = node.content.findDiffEnd(reread.content);

    if (start !== null && end !== null) {
      // A repeat around the change can put the two ends before the start, by
      // the same amount on each side.
      const overlap = Math.max(0, start - Math.min(end.a, end.b));

      spans.push(
        new StepMap([
          tr.mapping.map(offset + 1 + start),
          end.a + overlap - start,
          end.b + overlap - start,
        ])
      );
      // The whole block is replaced so undo puts back the node that holds the
      // block's text. The caret maps through the span alone, since the whole
      // replace would throw it out of the block.
      tr.replaceWith(
        tr.mapping.map(offset),
        tr.mapping.map(offset + node.nodeSize),
        reread
      );
    }
  });

  return tr.docChanged
    ? tr
        .setSelection(
          state.selection.getBookmark().map(new Mapping(spans)).resolve(tr.doc)
        )
        .setMeta(rereadKey, true)
    : null;
}

/** A block read again from its text keeps the text it was read from. */
function keepRereadSources(before: Node, after: Node) {
  for (const [index, node] of after.content.content.entries()) {
    const source = sources.get(before.child(index));

    if (source !== undefined && node !== before.child(index)) {
      sources.set(node, source);
    }
  }
}

/**
 * The runs of blank lines the file's text writes, from the block before each
 * run, -1 for the note's start, to the block after it. A gap or lead writes
 * its run while the run has as many blank paragraphs as its blank lines
 * parsed to, so an edit into the run leaves it to the serializer.
 */
function spannedRuns(nodes: readonly Node[]) {
  const blocks = nodes.flatMap((node, index) =>
    isRunBlank(node) ? [] : [{ index, source: sources.get(node) }]
  );

  return new Map<number, number>(
    blocks.flatMap(({ index, source }, order) => {
      const above = blocks[order - 1];
      const from = above?.index ?? -1;
      const gap = above === undefined ? source?.lead : source?.follows;

      return gap !== undefined &&
        (above === undefined || above.source?.gap === gap) &&
        gap.blanks === index - from - 1
        ? [[from, index]]
        : [];
    })
  );
}

/**
 * The form that goes to the file. Upstream escapes ``\ ` * _ [ ] ~`` and
 * encodes `& < >` in every text node, and escapes a `!` before any `[`, with
 * no regard for context. Re-parsing
 * the stripped text leaves marked the authority on which escape was
 * load-bearing, per top-level block: a construct that needs its backslash
 * keeps every other backslash in its block, and an entity likewise.
 *
 * Blocks parse apart once a blank line separates them. A bracket left bare
 * could still resolve against a link definition elsewhere in the note, so the
 * check parses each form with the note's definitions after it.
 *
 * A block nobody touched is written as the file had it instead.
 */
export function fileMarkdown(manager: MarkdownConverter, doc: Node) {
  const nodes = doc.content.content;
  const definitions = definitionsOf(manager, doc);

  const pieces = nodes.map(
    (node, index) =>
      sources.get(node) ??
      renderBlock(manager, node, nodes[index - 1], definitions)
  );

  const final = nodes.findLast((node) => !isBlankParagraph(node));
  const blanks = closingBlanks(nodes);
  const blocks = nodes.length - blanks;
  const ending = endings.get(doc);
  // The file's closing text stands for the blank paragraphs it had. Blank
  // paragraphs added at the end are not written, while removing one the file
  // had leaves the end to the serializer, short of the newline that ended the
  // file's last line.
  const closes = ending !== undefined && blanks >= ending.blanks;
  const closing = closes ? ending.text : (ending?.text.slice(0, 1) ?? "");

  // The editor adds an empty paragraph after a closing block other than a
  // paragraph only when nothing follows it, so a lone blank there is the
  // editor's and more than one are the file's.
  const withBlanks =
    blanks === 1 && final?.type.name !== "paragraph" ? blocks : blocks + blanks;

  const shown = pieces.slice(0, closes ? blocks : withBlanks);
  const runs = spannedRuns(nodes.slice(0, shown.length));

  const spanned = new Set(
    [...runs].flatMap(([from, to]) =>
      Array.from({ length: to - from - 1 }, (_, offset) => from + 1 + offset)
    )
  );

  // A spanned run ends at a block, so the last piece shown is never in one.
  const markdown = shown
    .map((piece, index) => {
      const end = index === shown.length - 1 ? closing : "\n\n";

      if (spanned.has(index)) {
        return "";
      }

      if (!("gap" in piece)) {
        return written(piece) + end;
      }

      const lead = runs.get(-1) === index ? piece.lead.text : "";

      return lead + piece.text + (runs.has(index) ? piece.gap.text : end);
    })
    .join("");

  // Upstream writes nothing for a document holding only spaces and `&nbsp;`.
  return markdown.replaceAll("&nbsp;", "").trim() === "" ? "" : markdown;
}

/**
 * The form a copy puts in plain text. The file keeps a run of blank paragraphs
 * as `&nbsp;`, which a plain-text target shows literally, so each is a blank
 * block here.
 */
export function copiedMarkdown(manager: MarkdownConverter, doc: Node) {
  const definitions = definitionsOf(manager, doc);

  return doc.content.content
    .map((node, index, siblings) =>
      isBlankParagraph(node)
        ? ""
        : written(renderBlock(manager, node, siblings[index - 1], definitions))
    )
    .join("\n\n");
}

/** Serialize the editor to markdown for the file on disk. */
export function serializeMarkdown(editor: Editor) {
  return fileMarkdown(converterOf(editor), editor.state.doc);
}

/**
 * The option is declared as the callable export, though the manager only
 * calls methods a `Marked` instance has too.
 *
 * TODO: drop the widened type once `@tiptap/markdown` accepts a `Marked`
 * instance (through 3.35.1 it does not).
 */
const NoteMarkdown = Markdown.extend<
  Omit<MarkdownExtensionOptions, "marked"> & { marked: Marked }
>({
  addProseMirrorPlugins() {
    const { editor } = this;

    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        appendTransaction: (transactions, before, after) =>
          transactions.some(
            (tr) => tr.docChanged && tr.getMeta("addToHistory") !== false
          )
            ? rereadReferenceLinks(converterOf(editor), before.doc, after)
            : null,
        state: {
          apply: (transaction, _value, before, after) => {
            // A carry that throws leaves the block to the serializer, which
            // raises the same failure where the save can report it; a throw
            // here would drop the keystroke instead.
            if (transaction.docChanged) {
              endings.set(after.doc, endings.get(before.doc));

              try {
                if (transaction.getMeta(rereadKey) === true) {
                  keepRereadSources(before.doc, after.doc);
                } else {
                  if (transaction.getMeta(caretKey) === true) {
                    keepCaretForms(converterOf(editor), before.doc, after.doc);
                  }

                  carrySource(converterOf(editor), before.doc, after.doc);
                }
              } catch {
                // See above.
              }
            }

            return null;
          },
          init: () => null,
        },
      }),
    ];
  },
});

/** The full extension stack, shared by the component and headless tests. */
export function createEditorExtensions(
  options: EditorExtensionOptions
): Extensions {
  return [
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      code: false,
      codeBlock: false,
      // Draws during a DOM `dragover`, which the window's file drop handling
      // never lets reach the page. `DragSelection` marks its own drops.
      dropcursor: false,
      hardBreak: false,
      heading: false,
      link: false,
      listItem: false,
      orderedList: false,
      paragraph: false,
      strike: false,
      undoRedo: options.onHistory === undefined ? undefined : false,
    }),
    ...(options.onHistory === undefined
      ? []
      : [
          UndoRedo.extend({
            addCommands: () => ({
              redo:
                () =>
                ({ dispatch, tr }: CommandProps) => {
                  tr.setMeta("preventDispatch", true);

                  return (
                    options.onHistory?.("redo", dispatch !== undefined) ?? false
                  );
                },
              undo:
                () =>
                ({ dispatch, tr }: CommandProps) => {
                  tr.setMeta("preventDispatch", true);

                  return (
                    options.onHistory?.("undo", dispatch !== undefined) ?? false
                  );
                },
            }),
            addProseMirrorPlugins: () => [],
          }),
        ]),
    // Swapped with NoteCode, a text node carrying both marks serializes its
    // tildes inside the backticks and edits the file on open.
    NoteStrike,
    NoteCode,
    NoteHardBreak,
    HtmlBlock,
    HtmlInline,
    LinkDefinition,
    // The extension defaults `target` to `_blank` and renders it as a mark
    // attribute, which tells the webview to open a link itself. Every link here
    // goes through `followLink` and its scheme gate instead.
    NoteLink.configure({
      HTMLAttributes: { rel: null, target: null },
      defaultProtocol: "https",
      openOnClick: false,
      shouldAutoLink: (value) => AUTOLINK.test(value),
    }),
    NoteParagraph,
    NoteHeading,
    NoteBlockquote,
    NoteListItem,
    NoteMarkdown.configure({
      marked: createNoteMarked(),
    }),
    CodeBlockSyntax.extend({
      addNodeView() {
        return (props) => codeBlockNodeView(props, options.openDiagram ?? null);
      },
      addProseMirrorPlugins() {
        return [...(this.parent?.() ?? []), editingCodeBlock];
      },
    }),
    CodeBlockTab,
    // Tiptap runs plugins from the end of this list, so the table, below,
    // fills a pasted cell or cell selection before MarkdownPaste's
    // `handlePaste` reads the paste.
    MarkdownPaste.configure({
      readClipboardSource: options.readClipboardSource ?? null,
      readClipboardText: options.readClipboardText ?? null,
      saveImage: options.saveImage ?? null,
    }),
    TableKit.configure({ table: false }),
    BoundedTable.extend({
      addNodeView() {
        return ReactNodeViewRenderer(TableNodeView, {
          className: "tableWrapper",
          contentDOMElementTag: "tbody",
        });
      },
    }).configure({ resizable: false }),
    NoteBulletList,
    NoteOrderedList,
    NoteTaskList,
    TaskItem.configure({ nested: true }),
    NoteImage.configure({
      // Markdown images are inline; the block default breaks a paragraph.
      inline: true,
      openImage: options.openImage ?? null,
      resolveSrc: options.resolveImageSrc ?? passImageSrc,
    }),
    Placeholder.configure({
      placeholder: options.placeholderText ?? "write another note…",
    }),
    // Lists, tables and code blocks take Tab first. Anywhere else the browser
    // would move focus out of the note, so the key is kept.
    Extension.create({
      addKeyboardShortcuts: () => ({
        "Shift-Tab": () => true,
        Tab: () => true,
      }),
      name: "keepTab",
      priority: 1,
    }),
    AtomCaret,
    CaretAfterBreak,
    DragSelection,
    Embed.extend({
      addNodeView() {
        const { watchEmbed } = options;

        return watchEmbed === undefined
          ? null
          : embedNodeView(watchEmbed, (resolveImageSrc, watchInner) =>
              createEditorExtensions({
                openDiagram: options.openDiagram,
                openImage: options.openImage,
                placeholderText: "",
                resolveImageSrc,
                watchEmbed: watchInner,
              })
            );
      },
    }),
    MarkdownLinkInputRule,
    MoveSelectionKeys,
    SelectionHighlight,
    SlashMenu,
    Wikilink.configure({
      getTitles: options.getTitles ?? (() => []),
    }),
  ];
}

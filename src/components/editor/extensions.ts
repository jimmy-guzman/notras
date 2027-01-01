import { readMarkdown } from "@notras/markdown";
import type { Block, Inline, Spanned } from "@notras/markdown";
import type {
  CommandProps,
  Editor,
  Extensions,
  JSONContent,
} from "@tiptap/core";
import {
  commands as coreCommands,
  Extension,
  findChildren,
  findChildrenInRange,
  getMarkType,
  InputRule,
  markInputRule,
  mergeAttributes,
  PasteRule,
  textblockTypeInputRule,
} from "@tiptap/core";
import { Bold } from "@tiptap/extension-bold";
import { Code } from "@tiptap/extension-code";
import { HardBreak } from "@tiptap/extension-hard-break";
import { Heading } from "@tiptap/extension-heading";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { Image } from "@tiptap/extension-image";
import type { ImageOptions } from "@tiptap/extension-image";
import { Italic } from "@tiptap/extension-italic";
import { Link } from "@tiptap/extension-link";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Strike } from "@tiptap/extension-strike";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import { DOMSerializer, Fragment, Slice } from "@tiptap/pm/model";
import type { Node, NodeType, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { cellAround, isInTable } from "@tiptap/pm/tables";
import { canSplit, liftTarget, Mapping, StepMap } from "@tiptap/pm/transform";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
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
import { imageTag } from "./image-tag";
import { LinkDefinition } from "./link-definition";
import {
  isBlankParagraph,
  listsApart,
  NoteBulletList,
  NoteListItem,
  NoteOrderedList,
  NoteTaskItem,
  NoteTaskList,
  withListsApart,
} from "./lists";
import { MarkdownPaste } from "./markdown-paste";
import type { SaveImage } from "./markdown-paste";
import { MoveSelectionKeys } from "./move-selection-keys";
import { blankParagraphs, readDocument } from "./read-document";
import { SelectionHighlight } from "./selection-highlight";
import { SENTINEL } from "./sentinel";
import { SlashMenu } from "./slash-menu";
import { carriedSpellings, keepsRowIndents } from "./source-change";
import { NoteTable } from "./table";
import { NoteTableCell, NoteTableHeader } from "./table-cell";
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
 * ProseMirror reads a line ending in a copied code span as a hard break inside
 * the code, which would part it in two. One between two code spans holds no
 * code mark and stays.
 */
function withCodeLineBreaks(content: Fragment): Fragment {
  return Fragment.fromArray(
    content.content.map((node) => {
      if (
        node.type.name === "hardBreak" &&
        node.marks.some((mark) => mark.type.name === "code")
      ) {
        return node.type.schema.text("\n", node.marks);
      }

      return node.isLeaf ? node : node.copy(withCodeLineBreaks(node.content));
    })
  );
}

/**
 * TipTap's `excludes: "_"` refuses a text node holding `code` beside any other
 * mark, which markdown writes freely and the parser builds. Its `Mod-e` is the
 * app's markdown source chord, and both would run.
 */
const NoteCode = Code.extend({
  addKeyboardShortcuts: () => ({}),
  addProseMirrorPlugins: () => [
    new Plugin({
      props: {
        transformPasted: (slice) =>
          new Slice(
            withCodeLineBreaks(slice.content),
            slice.openStart,
            slice.openEnd
          ),
      },
    }),
  ],
  excludes: "",
});

/**
 * Each emphasis delimiter is written between two of one of these, which tell
 * an opening one from a closing one, and both from the same character in code
 * or a link. `spelled` reads them and takes them out.
 */
const OPENS = "\uE002";
const CLOSES = "\uE003";

function delimited(delimiter: string, children: string) {
  return `${OPENS}${delimiter}${OPENS}${children}${CLOSES}${delimiter}${CLOSES}`;
}

const TAGGED = new RegExp(
  `(?<side>[${OPENS}${CLOSES}])(?<run>[*_~]+)\\k<side>`,
  "gu"
);

/** Delimiters side by side, with the caret's sentinel anywhere among them. */
const CLUSTER = new RegExp(
  `((?:${SENTINEL}*[${OPENS}${CLOSES}][*_~]+[${OPENS}${CLOSES}])+${SENTINEL}*)`,
  "u"
);

const PUNCTUATION = /[\p{P}\p{S}]/u;
const LETTER = /[^\s\p{P}\p{S}]/u;

// By code point, which is what Markdown tells a letter from punctuation by.
const FIRST_CHARACTER = /^./su;
const LAST_CHARACTER = /.$/su;
const EDGE_CHARACTERS = /^.|.$/gsu;
const ONE_CHARACTER = /^.$/su;

/**
 * Whether the character on each side of the delimiters keeps one of them from
 * reading as emphasis. Markdown reads a run of one character as a unit, and
 * looks through `~` for the character on each side of it, so a run beside
 * struck text meets that text. Between a letter and punctuation, `*` and `~`
 * open or close only from the punctuation's side. `_` does neither beside a
 * letter.
 */
function blockedBy(cluster: string, before: string, after: string) {
  const delimiters = Array.from(cluster.matchAll(TAGGED), ({ groups }) => ({
    character: groups?.run?.[0] ?? "",
    opens: groups?.side === OPENS,
  }));

  const runs = delimiters.flatMap((first, start) => {
    if (first.character === delimiters[start - 1]?.character) {
      return [];
    }

    const end = delimiters.findIndex(
      (delimiter, index) =>
        index > start && delimiter.character !== first.character
    );

    const run = delimiters.slice(start, end === -1 ? undefined : end);

    return [
      {
        character: first.character,
        closes: run.some((delimiter) => !delimiter.opens),
        opens: run.some((delimiter) => delimiter.opens),
      },
    ];
  });

  const beside = (others: typeof runs, text: string) =>
    others.find((run) => run.character !== "~")?.character ?? text;

  const sided = runs.map((run, index) => ({
    ...run,
    ahead: beside(runs.slice(index + 1), after),
    behind: beside(runs.slice(0, index).toReversed(), before),
  }));

  return {
    after:
      LETTER.test(after) &&
      sided.some(
        (run) =>
          run.closes &&
          run.ahead === after &&
          (run.character === "_" || PUNCTUATION.test(run.behind))
      ),
    before:
      LETTER.test(before) &&
      sided.some(
        (run) =>
          run.opens &&
          run.behind === before &&
          (run.character === "_" || PUNCTUATION.test(run.ahead))
      ),
  };
}

/**
 * `blockedBy` for each run of delimiters, with the text before and after it.
 * A character reference is punctuation, so a letter alone between two runs
 * that one of them blocks on can then block the other. A run that blocks on
 * the letter after it reaches only the runs that follow, and one that blocks
 * on the letter before it only the runs in front, so one pass each way does.
 */
function blockedAround(clusters: string[], texts: string[]) {
  const firsts = texts.map((text) => FIRST_CHARACTER.exec(text)?.[0] ?? "");
  const lasts = texts.map((text) => LAST_CHARACTER.exec(text)?.[0] ?? "");

  const sidesOf = (index: number, before = "", after = "") =>
    blockedBy(clusters[index] ?? "", before, after);

  const after: boolean[] = [];

  for (const index of clusters.keys()) {
    const referenced =
      after[index - 1] === true && ONE_CHARACTER.test(texts[index] ?? "");

    after.push(
      sidesOf(index, referenced ? ";" : lasts[index], firsts[index + 1]).after
    );
  }

  const before = clusters.map(() => false);

  for (const index of [...clusters.keys()].toReversed()) {
    const referenced =
      before[index + 1] === true && ONE_CHARACTER.test(texts[index + 1] ?? "");

    before[index] = sidesOf(
      index,
      lasts[index],
      referenced ? "&" : firsts[index + 1]
    ).before;
  }

  return { after, before };
}

/**
 * The markdown with every emphasis delimiter where Markdown reads it as one.
 * A letter that blocks one is written as a character reference, which is
 * punctuation in the file and the letter once read. A block's edge counts as
 * a space, and the caret's sentinel as nothing.
 */
function spelled(markdown: string) {
  if (!markdown.includes(OPENS)) {
    return markdown;
  }

  const pieces = markdown.split(CLUSTER);
  const texts = pieces.filter((_piece, index) => index % 2 === 0);
  const clusters = pieces.filter((_piece, index) => index % 2 === 1);

  const blocked = blockedAround(clusters, texts);

  return texts
    .map(
      (text, index) =>
        text.replaceAll(EDGE_CHARACTERS, (character, offset: number) =>
          (offset === 0 && blocked.after[index - 1] === true) ||
          (offset + character.length === text.length &&
            blocked.before[index] === true)
            ? `&#x${character.codePointAt(0)?.toString(16)};`
            : character
        ) + (clusters[index] ?? "").replaceAll(OPENS, "").replaceAll(CLOSES, "")
    )
    .join("");
}

/**
 * Upstream reopens a mark that crosses another as an HTML tag, which reads
 * back as inline HTML. Its Markdown delimiter reads back as the mark. The
 * save sets `underscore` where `*` does not read back.
 */
const NoteBold = Bold.extend({
  markdownOptions: {},
  renderMarkdown: (node, helpers) =>
    delimited(
      node.attrs?.underscore === true ? "__" : "**",
      helpers.renderChildren(node)
    ),
});

const NoteItalic = Italic.extend({
  markdownOptions: {},
  renderMarkdown: (node, helpers) =>
    delimited(
      node.attrs?.underscore === true ? "_" : "*",
      helpers.renderChildren(node)
    ),
});

/**
 * The spaces and line endings that close a paragraph or a heading, around the caret's
 * sentinel. A parse drops them.
 */
const CLOSING_SPACE = new RegExp(
  `(?<![ \\t\\n])[ \\t\\n]*(?<caret>${SENTINEL}?)[ \\t\\n]*$`,
  "u"
);

/**
 * A run of `#` after a space at the end of a heading, which Markdown reads as
 * its closing sequence. The caret's sentinel can sit anywhere in the run.
 */
const CLOSING_SEQUENCE = new RegExp(
  `(?<=[ \\t]${SENTINEL}?)(?=#[#${SENTINEL}]*[ \\t${SENTINEL}]*$)`,
  "u"
);

/**
 * The marks on the line break in the text at `position`, if one is there.
 * ProseMirror makes it a hard break with no marks when its block becomes a
 * heading, which would part the code around it.
 */
function lineBreakMarks(doc: Node, position: number) {
  const { nodeAfter } = doc.resolve(position);

  return nodeAfter?.text?.startsWith("\n") === true
    ? nodeAfter.marks
    : undefined;
}

/** A heading's marker as the space after it is typed, at the start of a line. */
const TYPED_HEADING = /(?<=^|\n)#{1,6}\s$/u;

/**
 * A paragraph's text with one character for each position in it, and a `\n` for
 * each line break outside code.
 */
function textWithBreaks(paragraph: Node) {
  return paragraph.children
    .map((child) => {
      if (child.type.name === "hardBreak") {
        return "\n";
      }

      return child.text === undefined ||
        child.marks.some((mark) => mark.type.name === "code")
        ? " ".repeat(child.nodeSize)
        : child.text;
    })
    .join("");
}

/** Whether a position is in a paragraph whose container can hold another. */
function canPart($pos: ResolvedPos) {
  return $pos.parent.type.name === "paragraph" && canSplit($pos.doc, $pos.pos);
}

/**
 * Put a paragraph's selected lines in one of their own, where its container can
 * hold another. The blank lines beside them go, since the blocks are apart.
 */
function isolateSelectedLines(tr: Transaction) {
  const { doc, selection } = tr;

  // An inline tag's text is a node of its own inside the paragraph.
  const $from = selection.$from.parent.isInline
    ? doc.resolve(selection.$from.before())
    : selection.$from;

  const $to = selection.$to.parent.isInline
    ? doc.resolve(selection.$to.after())
    : selection.$to;

  const above = canPart($from)
    ? /(?<breaks>\n+)[^\n]*$/u.exec(
        textWithBreaks($from.parent).slice(0, $from.parentOffset)
      )
    : null;

  const below = canPart($to)
    ? /^[^\n]*(?<breaks>\n+)/u.exec(
        textWithBreaks($to.parent).slice($to.parentOffset)
      )
    : null;

  if (below?.groups?.breaks !== undefined) {
    const selected = selection.getBookmark();
    const to = $to.pos + below[0].length;
    const from = to - below.groups.breaks.length;

    // Split first, so undoing a typed heading leaves the caret on its line.
    tr.split(from);

    if (to < $to.end()) {
      tr.delete(from + 2, to + 2);
    } else {
      tr.delete(from + 1, to + 3);
    }

    // A caret at the end of its line would map into the block below.
    tr.setSelection(selected.resolve(tr.doc));
  }

  if (above?.groups?.breaks !== undefined) {
    const from = $from.start() + above.index;

    tr.delete(from, from + above.groups.breaks.length);

    if (above.index > 0) {
      tr.split(from);
    }
  }
}

/** The selected textblocks, and whether each can take a type where it is. */
function selectedBlocks({ doc, selection }: Transaction, type: NodeType) {
  return findChildrenInRange(doc, selection, (node) => node.isTextblock).map(
    ({ node, pos }) => {
      const $pos = doc.resolve(pos);

      return {
        $pos,
        fits: $pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type),
        node,
      };
    }
  );
}

/**
 * Lift the block at a position out of each container that lets it go. What
 * follows it in the same list item comes along when it cannot stay without it.
 */
function liftOut(tr: Transaction, pos: number, size: number) {
  const $pos = tr.doc.resolve(pos);

  const lift = [pos + size, $pos.end()]
    .flatMap((end) => {
      const range = $pos.blockRange(tr.doc.resolve(end));
      const depth = range && liftTarget(range);

      return range && depth !== null ? [{ depth, range }] : [];
    })
    .at(0);

  if (lift) {
    const steps = tr.mapping.maps.length;

    tr.lift(lift.range, lift.depth);
    liftOut(tr, tr.mapping.slice(steps).map(pos), size);
  }
}

/**
 * Lift the selected blocks out of each top-level block holding a line that
 * cannot take a type where it is, as a list item's first line cannot. A quote
 * whose lines all fit stays, and nothing leaves a table cell.
 */
function liftMisfits(tr: Transaction, type: NodeType) {
  const { doc, selection } = tr;

  const holders = new Set(
    selectedBlocks(tr, type).flatMap(({ $pos, fits }) =>
      fits || cellAround($pos) ? [] : [$pos.index(0)]
    )
  );

  const blocks = findChildrenInRange(
    doc,
    selection,
    (node) =>
      node.isTextblock ||
      (node.isBlock && node.isAtom) ||
      node.type.spec.tableRole === "table"
  );

  // Last first, so the blocks above keep their positions.
  for (const { node, pos } of blocks.toReversed()) {
    if (holders.has(doc.resolve(pos).index(0))) {
      liftOut(tr, pos, node.nodeSize);
    }
  }
}

/**
 * TipTap clears before setting a block that does not fit. When every line
 * is in a table cell, nothing fits after it either, and it would lift the table.
 */
const ClearNodes = Extension.create({
  addCommands() {
    return {
      clearNodes: () => (props) => {
        const { doc, selection } = props.tr;

        return cellAround(selection.$from) &&
          findChildrenInRange(doc, selection, (node) => node.isTextblock).every(
            ({ pos }) => cellAround(doc.resolve(pos))
          )
          ? false
          : coreCommands.clearNodes()(props);
      },
    };
  },
  name: "clearNodes",
});

/**
 * A `#` heading is one line of Markdown, so it holds no line break.
 * `Mod-Alt-1` to `Mod-Alt-4` are the app's browse chords, and both would run.
 */
const NoteHeading = Heading.extend({
  addCommands() {
    return {
      setHeading:
        (attributes) =>
        ({ chain, dispatch, tr }) => {
          if (dispatch) {
            isolateSelectedLines(tr);
          }

          // `commands` would read the document from before the split.
          return chain().setNode(this.name, attributes).run();
        },
      toggleHeading:
        (attributes) =>
        ({ chain, dispatch, tr }) => {
          if (dispatch) {
            isolateSelectedLines(tr);

            // TipTap skips the blocks that do not fit when any other does.
            liftMisfits(tr, this.type);
          }

          const blocks = selectedBlocks(tr, this.type).filter(
            ({ fits }) => fits
          );

          // `toggleNode` misses a heading in a quote beside one outside it.
          const active = blocks.every(({ node }) =>
            node.hasMarkup(this.type, attributes)
          );

          return active
            ? chain().setNode("paragraph").run()
            : chain().setNode(this.name, attributes).run();
        },
    };
  },
  // Upstream's rules read only the first line of a paragraph.
  addInputRules() {
    const rule = textblockTypeInputRule({
      find: TYPED_HEADING,
      getAttributes: ([marker]) => ({ level: marker.trimEnd().length }),
      type: this.type,
    });

    return [
      new InputRule({
        find: rule.find,
        handler: (props) => {
          isolateSelectedLines(props.state.tr);

          const { doc, mapping } = props.state.tr;
          const from = mapping.map(props.range.from);
          const to = mapping.mapResult(props.range.to, -1).pos;

          // Left as typed where the line could not be parted.
          return doc.resolve(from).parentOffset > 0
            ? null
            : rule.handler({ ...props, range: { from, to } });
        },
      }),
    ];
  },
  addKeyboardShortcuts() {
    return {
      "Mod-Alt-5": () => this.editor.commands.toggleHeading({ level: 5 }),
      "Mod-Alt-6": () => this.editor.commands.toggleHeading({ level: 6 }),
    };
  },
  // A paste or a change of block type can bring a line break in.
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction: (transactions, before, state) => {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null;
          }

          const { tr } = state;

          const back = new Mapping(
            transactions.flatMap((transaction) => transaction.mapping.maps)
          ).invert();

          state.doc.descendants((node, position, parent) => {
            if (node.type.name === "hardBreak" && parent?.type === this.type) {
              tr.replaceWith(
                position,
                position + node.nodeSize,
                state.schema.text(
                  " ",
                  lineBreakMarks(
                    before.doc,
                    back.mapResult(position, -1).pos
                  ) ?? node.marks
                )
              );
            }

            if (parent?.type === this.type) {
              for (const { index } of node.text?.matchAll(/\n/gu) ?? []) {
                tr.replaceWith(
                  position + index,
                  position + index + 1,
                  state.schema.text(" ", node.marks)
                );
              }
            }

            return node.type === this.type || !node.isTextblock;
          });

          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("Heading has no markdown renderer to extend");
    }

    // Upstream writes nothing for an empty heading, which loses it.
    if (node.content === undefined) {
      return "#".repeat(Number(node.attrs?.level));
    }

    // A heading is one line, so a line ending is written as a space.
    return spelled(this.parent(node, helpers, context))
      .replaceAll(/[\n\r]/gu, " ")
      .replace(CLOSING_SPACE, "$<caret>")
      .replace(CLOSING_SEQUENCE, "\\");
  },
});

/** Struck text takes one tilde or two; TipTap's rules take only two. */
const SINGLE_TILDE = /(?<mark>~(?=[^\s~])(?<text>[^~]*[^\s~])~(?!~))$/u;

const NoteStrike = Strike.extend({
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      markInputRule({ find: SINGLE_TILDE, type: this.type }),
    ];
  },
  renderMarkdown: (node, helpers) =>
    delimited("~~", helpers.renderChildren(node)),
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

/** What a paragraph reads as, with a line ending the same as a space. */
function readingOf(markdown: string) {
  return JSON.stringify(
    readMarkdown(markdown.replaceAll(SENTINEL, ""))
  ).replaceAll(String.raw`\n`, " ");
}

/**
 * The paragraph with each `broken`, a line break inside code, written as one.
 * No escape works in code, so one that would open a block, or lose the spaces
 * that open the next line, is written as a space, and the code reopens with
 * those lines joined.
 */
function withCodeLines(paragraph: string, broken: string) {
  if (!paragraph.includes(broken)) {
    return paragraph;
  }

  const onOneLine = readingOf(paragraph.replaceAll(broken, " "));
  const onItsLines = paragraph.replaceAll(broken, "\n");

  if (readingOf(onItsLines) === onOneLine) {
    return onItsLines;
  }

  let joined = paragraph;

  // From the last, since a lone list marker opens a list only while the line
  // after it is joined.
  for (
    let at = joined.lastIndexOf(broken);
    at !== -1;
    at = joined.lastIndexOf(broken)
  ) {
    const above = joined.slice(0, at);
    const below = joined.slice(at + broken.length);
    const kept = `${above}\n${below}`;

    joined =
      readingOf(kept.replaceAll(broken, " ")) === onOneLine
        ? kept
        : `${above} ${below}`;
  }

  return joined;
}

/**
 * Code with a character for each line break. Markdown strips a break from both
 * ends of code or from neither, so where it would, they are written as the
 * spaces the serializer pads.
 */
function withHeldBreaks(code: string, broken: string) {
  const padded =
    /^[ \n]/u.test(code) && /[ \n]$/u.test(code) && /[^ \n]/u.test(code);

  return (padded ? code.replaceAll(/^\n|\n$/gu, " ") : code).replaceAll(
    "\n",
    broken
  );
}

/**
 * Write a paragraph with each line's opening spaces dropped and its block
 * markers escaped. A blank line would end the paragraph, so one inside it is
 * written as a backslash break and the ones that close it are dropped.
 *
 * A line inside a node that keeps its own lines is not one the paragraph can
 * escape. Each such node holds one character in an HTML node while the escapes
 * go in, carrying its marks so they close around it as they would around the
 * original, and is then written on its own. A line break inside code holds a
 * character of its own the same way.
 */
function renderParagraphLines(
  node: JSONContent,
  render: (paragraph: JSONContent) => string
) {
  const content = withoutClosingBreaks(node.content ?? []);

  const atoms = content.filter(keepsOwnLines);

  const held = freeCharacter(node);
  const broken = freeCharacter({ content: [node, { text: held }] });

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

      return child.text !== undefined &&
        child.marks?.some((mark) => mark.type === "code") === true
        ? { ...child, text: withHeldBreaks(child.text, broken) }
        : child;
    }),
  })
    .replace(CLOSING_SPACE, "$<caret>")
    .replaceAll(/[^\r\n]+/gu, (line) =>
      line
        .replace(OPENING_SPACES, "$<caret>")
        .replace(BLOCK_MARKER, "\\")
        .replace(ORDERED_MARKER, "$<number>\\")
    )
    .replaceAll(BLANK_LINE, "$<caret>\\");

  // After each node is back, so a delimiter beside one meets its text.
  const paragraph = spelled(
    escaped
      .split(held)
      .map((piece, index) => {
        const atom = atoms[index];

        return atom === undefined
          ? piece
          : piece + render({ ...node, content: [{ ...atom, marks: [] }] });
      })
      .join("")
  );

  return withCodeLines(paragraph, broken);
}

function withCodeOnOneLine(node: JSONContent) {
  return {
    ...node,
    content: node.content?.map((child) =>
      child.marks?.some((mark) => mark.type === "code") === true
        ? { ...child, text: child.text?.replaceAll("\n", " ") }
        : child
    ),
  };
}

/** Write a line that opens on a block marker escaped. */
const NoteParagraph = Paragraph.extend({
  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("Paragraph has no markdown renderer to extend");
    }

    const { parent } = this;

    // A cell holds no block, and an escape there widens its column. A line
    // ending in one is written as a tag, which code would show.
    return context.parentType === "table"
      ? spelled(parent(withCodeOnOneLine(node), helpers, context))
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
  // A heading is one line, so the chords end it as Enter does.
  addKeyboardShortcuts() {
    const breakLine = () =>
      this.editor.state.selection.$from.parent.type.name === "heading"
        ? this.editor.commands.keyboardShortcut("Enter")
        : this.editor.commands.setHardBreak();

    return { "Mod-Enter": breakLine, "Shift-Enter": breakLine };
  },
  renderMarkdown: (_node, _helpers, context) =>
    context.previousNode?.type === "image" &&
    hasNumber(context.previousNode.attrs, "width")
      ? "\\\n"
      : "  \n",
});

/** A cell holds no divider, and upstream's rule would split the table for one. */
const NoteHorizontalRule = HorizontalRule.extend({
  addInputRules() {
    return (this.parent?.() ?? []).map(
      ({ find, handler, undoable }) =>
        new InputRule({
          find,
          handler: (props) => (isInTable(props.state) ? null : handler(props)),
          undoable,
        })
    );
  },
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
 * What upstream escapes in a text node, minus the backslash. A lone backtick
 * keeps its own, since a bare one can open code further on.
 */
const TEXT_ESCAPE = new Set(["!", "*", "_", "[", "]", "~"]);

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

interface Span {
  end: number;
  start: number;
}

/** The code, tags and wikilinks among `inlines`, in order. */
function verbatimInInlines(inlines: Spanned<Inline>[]): Span[] {
  return inlines.flatMap((inline) => {
    if (
      inline.type === "code" ||
      inline.type === "htmlInline" ||
      inline.type === "wikiLink"
    ) {
      return [inline];
    }

    return "inlines" in inline ? verbatimInInlines(inline.inlines) : [];
  });
}

/** What is written as it was typed among `blocks`, in order. */
function verbatimInBlocks(blocks: Spanned<Block>[]): Span[] {
  return blocks.flatMap((block) => {
    switch (block.type) {
      case "blockQuote": {
        return verbatimInBlocks(block.blocks);
      }

      case "codeBlock":
      case "htmlBlock":
      case "linkReferenceDefinition": {
        return [block];
      }

      case "heading":
      case "paragraph": {
        return verbatimInInlines(block.inlines);
      }

      case "thematicBreak": {
        return [];
      }

      case "list": {
        return block.items.flatMap((item) => verbatimInBlocks(item.blocks));
      }

      case "table": {
        return block.rows.flatMap((row) =>
          row.cells.flatMap((cell) => verbatimInInlines(cell.inlines))
        );
      }

      default: {
        return block satisfies never;
      }
    }
  });
}

/**
 * The markdown less its marker escapes, with `transform` run over its prose.
 * Code, HTML and wikilinks are what the user typed, not something we generated,
 * so they are copied verbatim.
 */
function withoutMarkerEscapes(
  markdown: string,
  transform: (text: string) => string
) {
  const prose = (from: number, to: number) =>
    markdown
      .slice(from, to)
      .split("\n")
      .map((line, index) =>
        transform(index > 0 || from === 0 ? dropMarkerEscape(line) : line)
      )
      .join("\n");

  const verbatim = verbatimInBlocks(readMarkdown(markdown));

  return [
    ...verbatim.map(
      ({ end, start }, index) =>
        prose(verbatim[index - 1]?.end ?? 0, start) + markdown.slice(start, end)
    ),
    prose(verbatim.at(-1)?.end ?? 0, markdown.length),
  ].join("");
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

/** The marks whose delimiters read only where the flanking rules allow. */
const EMPHASIS: ReadonlySet<string> = new Set(["bold", "italic", "strike"]);

function isEmphasized(json: JSONContent) {
  return json.marks?.some((mark) => EMPHASIS.has(mark.type)) === true;
}

/**
 * The characters and inline nodes that hold the mark. Spaces are left out,
 * since the serializer moves those at the edges of a text out of the emphasis.
 */
function markedLength(json: JSONContent, type: string): number {
  const own =
    json.marks?.some((mark) => mark.type === type) === true
      ? (json.text?.replaceAll(/\s/gu, "").length ?? 1)
      : 0;

  return (json.content ?? []).reduce(
    (length, child) => length + markedLength(child, type),
    own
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

function markOf(inline: JSONContent, type: string) {
  return inline.marks?.find((mark) => mark.type === type);
}

/** The marks of one type on each stretch of the run that carries it unbroken. */
function stretchesOf(run: JSONContent[], type: string) {
  return run.flatMap((inline, start) => {
    if (
      markOf(inline, type) === undefined ||
      (start > 0 && markOf(run[start - 1] ?? {}, type) !== undefined)
    ) {
      return [];
    }

    const end = run.findIndex(
      (next, index) => index > start && markOf(next, type) === undefined
    );

    return [
      run
        .slice(start, end === -1 ? undefined : end)
        .flatMap((next) => markOf(next, type) ?? []),
    ];
  });
}

/**
 * The marks to try writing with `_`, one set after another. Bold and italic
 * share `*`, so where one carries on past the end of the other inside a word,
 * the delimiters that close one run into those that reopen the other, and
 * Markdown can refuse the run they make. The mark that reopens comes first,
 * then the one that closes. Delimiters that can each open and close pair by
 * their lengths too, so italic and then bold follow, one stretch at a time.
 */
function underscoreSpellings(content: JSONContent[], runs: JSONContent[][]) {
  const crossings = content.flatMap((inline, index) =>
    [
      { carried: "bold", closed: "italic" },
      { carried: "italic", closed: "bold" },
    ].flatMap(({ carried, closed }) => {
      const before = content[index - 1];
      const opened = content[index - 2];

      // The serializer closes both where the older one ends, and reopens the
      // one that started inside it.
      if (
        opened === undefined ||
        before === undefined ||
        markOf(opened, carried) !== undefined ||
        markOf(opened, closed) === undefined ||
        markOf(before, carried) === undefined ||
        markOf(before, closed) === undefined ||
        markOf(inline, carried) === undefined ||
        markOf(inline, closed) !== undefined ||
        /\s$/u.test(before.text ?? "") ||
        /^\s/u.test(inline.text ?? "")
      ) {
        return [];
      }

      const end = content.findIndex(
        (next, at) => at > index && markOf(next, carried) === undefined
      );

      const start = content.findLastIndex(
        (earlier, at) => at < index && markOf(earlier, closed) === undefined
      );

      return [
        content
          .slice(index, end === -1 ? undefined : end)
          .flatMap((next) => markOf(next, carried) ?? []),
        content
          .slice(start + 1, index)
          .flatMap((earlier) => markOf(earlier, closed) ?? []),
      ];
    })
  );

  return [
    ...crossings,
    ...runs.flatMap((run) =>
      ["italic", "bold"].flatMap((type) => stretchesOf(run, type))
    ),
  ].filter((marks) => marks.length > 0);
}

/**
 * The spellings, taken in turn, that each leave less to misread. Each is
 * tried beside those already taken, then in place of the ones in its own run,
 * since an earlier one can stop the delimiters next to it from reading.
 */
function readableSpelling(
  spellings: object[][],
  runs: JSONContent[][],
  misreadsOf: (spelling: ReadonlySet<object>) => number
) {
  let taken: ReadonlySet<object> = new Set();
  let misreads = misreadsOf(taken);

  for (const spelling of spellings) {
    const own = new Set<object>(
      runs
        .map((run) => run.flatMap((inline) => inline.marks ?? []))
        .find((marks) => marks.some((mark) => spelling.includes(mark)))
    );

    const elsewhere = [...taken].filter((mark) => !own.has(mark));

    const bases =
      elsewhere.length === taken.size ? [taken] : [taken, elsewhere];

    for (const kept of bases) {
      if (misreads <= 0) {
        return taken;
      }

      const tried = new Set([...kept, ...spelling]);
      const left = misreadsOf(tried);

      if (left < misreads) {
        taken = tried;
        misreads = left;
      }
    }
  }

  return taken;
}

/** The inline node with each of its marks in the spelling written with `_`. */
function underscored(inline: JSONContent, spelling: ReadonlySet<object>) {
  return inline.marks?.some((mark) => spelling.has(mark)) === true
    ? {
        ...inline,
        marks: inline.marks.map((mark) =>
          spelling.has(mark)
            ? { ...mark, attrs: { ...mark.attrs, underscore: true } }
            : mark
        ),
      }
    : inline;
}

/** The paragraph as the file holds it, where the caret is no character. */
function withoutSentinel(paragraph: JSONContent) {
  return {
    ...paragraph,
    content: paragraph.content?.flatMap((child) => {
      if (child.text === undefined) {
        return [child];
      }

      const text = child.text.replace(SENTINEL, "");

      return text === "" ? [] : [{ ...child, text }];
    }),
  };
}

/**
 * The inline nodes whose emphasis does not read back: it leaves a delimiter as
 * text, or its delimiters pair with another run's and read as emphasis on other
 * text or of another kind. A candidate counts when writing it plain lowers
 * those together. A run can fail at both ends, where no single node clears it, so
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
 * How far the paragraph reads back from what it holds: the delimiters left
 * as text, and for each kind of emphasis the characters that gained or lost
 * it. The caret's sentinel reads as a letter, and the caret must not change
 * how the block is spelled, so it is read without one.
 */
function misreadsIn(manager: MarkdownConverter, paragraph: JSONContent) {
  const saved = withoutSentinel(paragraph);
  const read = manager.parse(renderInDoc(manager, saved, undefined));

  return [...EMPHASIS].reduce(
    (misreads, type) =>
      misreads + Math.abs(markedLength(read, type) - markedLength(saved, type)),
    delimiterCount(read) - delimiterCount(saved)
  );
}

interface Respelling {
  /** The inline nodes to write without their emphasis. */
  plain: ReadonlySet<JSONContent>;
  /** The marks to write with `_`. */
  underscores: ReadonlySet<object>;
}

function respelled(paragraph: JSONContent, { plain, underscores }: Respelling) {
  return {
    ...paragraph,
    content: paragraph.content?.map((child) =>
      plain.has(child)
        ? {
            ...child,
            marks: child.marks?.filter((mark) => !EMPHASIS.has(mark.type)),
          }
        : underscored(child, underscores)
    ),
  };
}

/**
 * What to change so that the paragraph reads back: marks to write with
 * `_`, then the emphasis to drop from a text or an inline node that still
 * fails.
 */
function readableRespelling(
  manager: MarkdownConverter,
  paragraph: JSONContent
): Respelling {
  const content = paragraph.content ?? [];
  const runs = emphasizedRuns(content);

  const underscores = readableSpelling(
    underscoreSpellings(content, runs),
    runs,
    (tried) =>
      misreadsIn(
        manager,
        respelled(paragraph, { plain: new Set(), underscores: tried })
      )
  );

  const plain = unreadableInlines(runs, (inlines) =>
    misreadsIn(manager, respelled(paragraph, { plain: inlines, underscores }))
  );

  return { plain, underscores };
}

/** The run in a paragraph of its own, between the nodes that sit beside it. */
function runAlone(
  paragraph: JSONContent,
  content: JSONContent[],
  run: JSONContent[]
) {
  const start = content.indexOf(run[0] ?? {});
  const end = start + run.length;

  // The caret's sentinel is no neighbour: the file holds what is past it.
  const before = content.findLast(
    (inline, index) => index < start && inline.text !== SENTINEL
  );

  const after = content.find(
    (inline, index) => index >= end && inline.text !== SENTINEL
  );

  return {
    ...paragraph,
    content: [
      ...(before === undefined ? [] : [before]),
      ...run,
      ...(after === undefined ? [] : [after]),
    ],
  };
}

/**
 * The block with its emphasis spelled so that it reads back. `spelled` writes
 * each delimiter where it can open or close, and which delimiters then pair
 * is the parser's to say, so each paragraph is parsed back. One that misreads
 * has marks written with `_`. A text or inline node that still
 * fails loses its emphasis and keeps its code and link marks, and the editor
 * keeps showing the emphasis until the note is reopened.
 *
 * Each paragraph is read back alone, since its delimiters meet only its own
 * content, and reading the whole block for every try took 1.2 seconds on a
 * list of 200 bold items. Inside a paragraph that misreads, each run of
 * emphasis is worked out alone for the same reason: every try on the whole
 * paragraph took 7.4 seconds for 400 runs that each misread. Runs that read
 * back alone can still pair their delimiters with each other, so the paragraph
 * is read once more whole, and worked out whole when that fails.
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

  if (misreadsIn(manager, json) <= 0) {
    return json;
  }

  const alone = runs.map((run) =>
    readableRespelling(manager, runAlone(json, content, run))
  );

  const together = respelled(json, {
    plain: new Set(alone.flatMap(({ plain }) => [...plain])),
    underscores: new Set(alone.flatMap(({ underscores }) => [...underscores])),
  });

  return misreadsIn(manager, together) <= 0
    ? together
    : respelled(json, readableRespelling(manager, json));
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

  const json = withReadableEmphasis(manager, contentOf(withListsApart(node)));

  const escaped = renderInDoc(manager, json, before);
  const standIns = freeStandIns(before === undefined ? [json] : [before, json]);

  // Code and raw HTML text is written verbatim, so only prose loses entities.
  const unencoded = withoutStandIns(
    renderInDoc(
      manager,
      withStandIns(json, standIns),
      before === undefined ? undefined : withStandIns(before, standIns)
    ),
    standIns
  );

  const forms = {
    bare: withoutMarkerEscapes(escaped, dropEscapes),
    plain: withoutMarkerEscapes(unencoded, (text) => text),
    typed: withoutMarkerEscapes(unencoded, dropEscapes),
    unencoded,
    unmarked: withoutMarkerEscapes(escaped, (text) => text),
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

      return block !== undefined && same(block, withListsApart(node));
    })
  );
}

/**
 * Pair the file's top-level blocks with the document's. A block keeps its
 * text only when that text, with the note's link definitions, parses back to
 * it.
 */
export function rememberSources(
  manager: MarkdownConverter,
  doc: Node,
  file: string
) {
  const parse = blockParser(manager, doc);
  // The save writes line feeds.
  const markdown = file.replaceAll(/\r\n?/gu, "\n");

  // A block's text opens on its line's indent.
  const lineStart = (at: number) => markdown.lastIndexOf("\n", at - 1) + 1;

  const blocks = readMarkdown(markdown).map((block, position, all) => {
    const below = all[position + 1];

    const text = markdown.slice(
      block.end,
      below === undefined ? markdown.length : lineStart(below.start)
    );

    const gap = { blanks: blankParagraphs(text, below !== undefined), text };

    return { ...block, gap, start: lineStart(block.start) };
  });

  const lead = markdown.slice(0, blocks[0]?.start ?? 0);
  let index = blankParagraphs(lead, false);
  let last: Source | undefined;
  // A note of blank paragraphs alone ends at its last block.
  let closing = blocks.at(-1);

  // A replacement reuses the nodes it did not change, whose text may have.
  // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror node, not an array
  doc.forEach((node) => {
    sources.delete(node);
  });

  for (const [position, block] of blocks.entries()) {
    const text = markdown.slice(block.start, block.end);
    const at = index;
    const parsed = parse(text, at);

    const follows =
      parsed !== null &&
      parsed.every(
        (node, offset) => doc.maybeChild(at + offset)?.eq(node) ?? false
      );

    // A block that does not parse most likely stood for one block.
    index = at + (parsed?.length ?? 1) + block.gap.blanks;

    if (parsed === null || !parsed.every(isBlankParagraph)) {
      closing = block;
    }

    // Indented code reads as a list item's continuation once it lands after
    // a list, so it is always written as a fence.
    if (
      !follows ||
      parsed?.length !== 1 ||
      (block.type === "codeBlock" && !block.fenced)
    ) {
      last = undefined;
      continue;
    }

    const source: Source = {
      follows: last?.gap,
      gap: block.gap,
      lead:
        position === 0 ? { blanks: at, text: lead } : { blanks: 0, text: "" },
      text,
    };

    sources.set(doc.child(at), source);
    last = source;
  }

  // Blank lines past the last block, `&nbsp;` lines among them, are blank
  // paragraphs the closing blocks never write, so the file's text after that
  // block stands for them.
  if (closing === undefined) {
    endings.delete(doc);
  } else {
    endings.set(doc, {
      blanks: closingBlanks(doc.content.content),
      text: markdown.slice(closing.end),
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
  const old = listsApart(before.content.content);
  const now = listsApart(after.content.content);
  const at = editedBlock(old, now);
  const was = old[at];
  const node = now[at];

  if (was !== undefined && node !== undefined) {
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
 * the stripped text leaves the parser the authority on which escape was
 * load-bearing, per top-level block: a construct that needs its backslash
 * keeps every other backslash in its block, and an entity likewise.
 *
 * Blocks parse apart once a blank line separates them. A bracket left bare
 * could still resolve against a link definition elsewhere in the note, so the
 * check parses each form with the note's definitions after it.
 *
 * A block nobody touched is written as the file had it instead, except a list
 * that needs another marker to stay apart from the list above.
 */
export function fileMarkdown(manager: MarkdownConverter, doc: Node) {
  // A list that takes another marker keeps its text for when an edit parts it
  // from the list above again.
  const nodes = listsApart(doc.content.content);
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

  return listsApart(doc.content.content)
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

const NoteMarkdown = Markdown.extend({
  // The parent's hook, with the manager that reads a note as the index does.
  onBeforeCreate() {
    const { editor } = this;

    const manager = new MarkdownManager({
      extensions: editor.extensionManager.baseExtensions,
      indentation: this.options.indentation,
    });

    manager.parse = readDocument;
    this.storage.manager = manager;
    editor.markdown = manager;
    editor.getMarkdown = () => manager.serialize(editor.getJSON());

    const { options } = editor;

    if (options.contentType !== "markdown" || !hasString(options, "content")) {
      return;
    }

    const read = manager.parse(options.content);

    // An empty note stays the empty string, which ProseMirror fills with the
    // block a document needs.
    if (read.content !== undefined && read.content.length > 0) {
      editor.options.content = read;
    }
  },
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
    // Where the kit ranks its own bold and italic, ahead of the other marks.
    NoteBold,
    NoteItalic,
    StarterKit.configure({
      blockquote: false,
      bold: false,
      bulletList: false,
      code: false,
      codeBlock: false,
      // Draws during a DOM `dragover`, which the window's file drop handling
      // never lets reach the page. `DragSelection` marks its own drops.
      dropcursor: false,
      hardBreak: false,
      heading: false,
      horizontalRule: false,
      italic: false,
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
    NoteHorizontalRule,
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
    ClearNodes,
    NoteParagraph,
    NoteHeading,
    NoteBlockquote,
    NoteListItem,
    NoteMarkdown,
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
    TableKit.configure({ table: false, tableCell: false, tableHeader: false }),
    NoteTableCell,
    NoteTableHeader,
    NoteTable.extend({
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
    NoteTaskItem.configure({ nested: true }),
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

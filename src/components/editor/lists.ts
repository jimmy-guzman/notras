import { readMarkdown } from "@notras/markdown";
import type {
  JSONContent,
  MarkdownRendererHelpers,
  RenderContext,
} from "@tiptap/core";
import { InputRule } from "@tiptap/core";
import {
  BulletList,
  ListItem,
  OrderedList,
  TaskItem,
  TaskList,
} from "@tiptap/extension-list";
import { Fragment } from "@tiptap/pm/model";
import type { Attrs, Node } from "@tiptap/pm/model";

import { hasNumber, hasString, isAttrs } from "./attrs";
import { SENTINEL } from "./sentinel";

/**
 * Upstream writes a space after a marker that ends its line, which would land
 * as a trailing space on every edited item that opens with a nested block.
 */
const MARKER_LINE_SPACES = /(?<=^\S+) +(?=\n)/u;

/** An item that opens with a blank line ends there, so its next text leaves the list. */
const BLANK_FIRST_LINE = /(?<=^\S+) +(?=\n\s*\n)/u;

/** Upstream writes every numbered marker with a period. */
const MARKER_PERIOD = /^(?<marker>\S+)\. /u;

/** Upstream writes every bullet and checkbox after a hyphen. */
const MARKER_HYPHEN = /^-/u;

/** The markers a bullet or task list can open its items with. */
const BULLETS = ["-", "*", "+"];

/** A marker holds up to nine digits. */
const LAST_MARKER = 999_999_999;

/** The integer HTML reads from `start`, when a marker can hold it. */
const PASTED_START = /^\s*\+?0*(?<start>\d{1,9})(?!\d)/u;

/** Upstream's pattern takes any number of digits. */
const TYPED_MARKER = /^(?<start>\d{1,9})\.\s$/u;

/**
 * The context with a list start that keeps this item's marker readable. GFM
 * ignores the number on every item after the first, so a later one can repeat.
 */
function withReadableMarker(context: RenderContext): RenderContext {
  const parentAttrs: unknown = context.meta?.parentAttrs;

  if (!isAttrs(parentAttrs) || !hasNumber(parentAttrs, "start")) {
    return context;
  }

  const start = Math.min(parentAttrs.start, LAST_MARKER - context.index);

  return {
    ...context,
    meta: { ...context.meta, parentAttrs: { ...parentAttrs, start } },
  };
}

/**
 * Upstream writes a paragraph's wrapped lines at the margin, where GFM reads
 * them lazily. The item's content column keeps them as typed.
 */
function withWrappedLines(
  render: (node: JSONContent) => string,
  node: JSONContent,
  helpers: MarkdownRendererHelpers,
  alignToMarker: boolean
) {
  const [first] = node.content ?? [];
  const rendered = render(node);

  if (first === undefined) {
    return rendered;
  }

  // The first block alone renders as the marker followed by that block.
  const lead = render({ ...node, content: [first] });
  const head = helpers.renderChildren([first]);
  const prefix = lead.slice(0, lead.length - head.length);
  const configured = helpers.indent("");

  const indent =
    alignToMarker && configured.length < prefix.length
      ? " ".repeat(prefix.length)
      : configured;

  return (
    prefix + head.replaceAll("\n", `\n${indent}`) + rendered.slice(lead.length)
  );
}

/** A block Markdown reads as more of the text right above it. */
function joinsText(block: JSONContent) {
  return (
    block.type === "horizontalRule" ||
    block.type === "linkDefinition" ||
    (block.type === "orderedList" && block.attrs?.start !== 1)
  );
}

/** The blocks whose last line takes a table's first row as its own. */
const TAKES_ROWS = new Set<string | undefined>([
  "blockquote",
  "bulletList",
  "linkDefinition",
  "orderedList",
  "table",
  "taskList",
]);

/**
 * Whether Markdown reads the item's block at `index` as part of the block
 * above it. Upstream joins an item's blocks with one newline, a paragraph
 * aside. An HTML block runs to a blank line, two quotes in a row are one, and
 * a definition interrupts nothing. Right under text, a divider underlines a
 * heading and a numbered list that does not start at 1 is more text. A
 * definition is text until a blank line ends it.
 */
function readsIntoBlockAbove(
  item: JSONContent,
  index: number,
  helpers: MarkdownRendererHelpers,
  context: RenderContext
) {
  const [above, block] = (item.content ?? []).slice(index - 1, index + 1);

  // Upstream writes the blank line above a paragraph itself.
  if (
    above === undefined ||
    block === undefined ||
    block.type === "paragraph"
  ) {
    return false;
  }

  if (above.type !== "paragraph") {
    return (
      above.type === "htmlBlock" ||
      block.type === "linkDefinition" ||
      (above.type === "blockquote" && block.type === "blockquote") ||
      (above.type === "linkDefinition" && joinsText(block)) ||
      (block.type === "table" && TAKES_ROWS.has(above.type))
    );
  }

  if (above.content !== undefined) {
    // The caret's sentinel is no text of the file's.
    const text = helpers.renderChildren([above]).replaceAll(SENTINEL, "");

    // A sized image is written as an `<img>` tag, and a line that holds only
    // tags opens an HTML block.
    return (
      (text.trimStart().startsWith("<") &&
        readMarkdown(text)[0]?.type === "htmlBlock") ||
      joinsText(block)
    );
  }

  // An empty paragraph past the first is only its blank lines. The first one
  // leaves text in a task, which writes its checkbox, and in a nested item,
  // where upstream writes `&nbsp;`. Elsewhere it leaves a bare marker, and an
  // item cannot open with two blank lines.
  return (
    index > 1 ||
    ((item.type === "taskItem" || context.level > 1) && joinsText(block))
  );
}

/**
 * The helpers that write a blank line above a block Markdown needs one for.
 * The blank lines under an item's last block belong to no item, so an empty
 * paragraph there is written as the `&nbsp;` upstream reads as one.
 */
function withBlockGaps(
  item: JSONContent,
  helpers: MarkdownRendererHelpers,
  context: RenderContext
): MarkdownRendererHelpers {
  return {
    ...helpers,
    renderChild: (block, index) => {
      if (
        index > 0 &&
        index + 1 === item.content?.length &&
        block.type === "paragraph" &&
        block.content === undefined
      ) {
        return "&nbsp;";
      }

      const rendered =
        helpers.renderChild?.(block, index) ?? helpers.renderChildren([block]);

      return readsIntoBlockAbove(item, index, helpers, context)
        ? `\n${rendered}`
        : rendered;
    },
  };
}

/** The item with the marker its bullet or task list was read with. */
function withListMarker(rendered: string, context: RenderContext) {
  const parentAttrs: unknown = context.meta?.parentAttrs;

  return isAttrs(parentAttrs) && hasString(parentAttrs, "marker")
    ? rendered.replace(MARKER_HYPHEN, parentAttrs.marker)
    : rendered;
}

/**
 * The marker a bullet or task list opens its items with. The element carries
 * it so a pasted copy keeps it.
 */
const LIST_MARKER = {
  default: "-",
  parseHTML: (element: HTMLElement) =>
    BULLETS.find((bullet) => bullet === element.dataset.marker) ?? "-",
  renderHTML: (attributes: Attrs) =>
    hasString(attributes, "marker") && attributes.marker !== "-"
      ? { "data-marker": attributes.marker }
      : {},
};

export const NoteListItem = ListItem.extend({
  renderMarkdown(node, helpers, context) {
    const { parent } = this;

    if (!parent) {
      throw new Error("ListItem has no markdown renderer to extend");
    }

    const rendered = withWrappedLines(
      (item) =>
        parent(
          item,
          withBlockGaps(item, helpers, context),
          withReadableMarker(context)
        ),
      node,
      helpers,
      context.parentType === "orderedList"
    );

    const parentAttrs: unknown = context.meta?.parentAttrs;

    return (
      isAttrs(parentAttrs) &&
      hasString(parentAttrs, "delimiter") &&
      parentAttrs.delimiter === ")"
        ? rendered.replace(MARKER_PERIOD, "$<marker>) ")
        : withListMarker(rendered, context)
    )
      .replace(BLANK_FIRST_LINE, " &nbsp;")
      .replace(MARKER_LINE_SPACES, "");
  },
});

export const NoteBulletList = BulletList.extend({
  addAttributes: () => ({ marker: LIST_MARKER }),
});

export const NoteTaskItem = TaskItem.extend({
  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("TaskItem has no markdown renderer to extend");
    }

    return withListMarker(
      this.parent(node, withBlockGaps(node, helpers, context), context),
      context
    );
  },
});

export const NoteOrderedList = OrderedList.extend({
  // Upstream's `type` is left out, since it saves letter markers, which read
  // back as text. The element carries the delimiter so a pasted copy keeps it.
  addAttributes() {
    return {
      delimiter: {
        default: ".",
        parseHTML: (element: HTMLElement) => element.dataset.delimiter ?? ".",
        renderHTML: (attributes: Attrs) =>
          hasString(attributes, "delimiter") && attributes.delimiter === ")"
            ? { "data-delimiter": ")" }
            : {},
      },
      start: {
        default: 1,
        parseHTML: (element: HTMLElement) =>
          Number(
            PASTED_START.exec(element.getAttribute("start") ?? "")?.groups
              ?.start ?? 1
          ),
      },
    };
  },
  addInputRules() {
    return (this.parent?.() ?? []).map(
      ({ handler, undoable }) =>
        new InputRule({ find: TYPED_MARKER, handler, undoable })
    );
  },
  // Upstream's only plugin turns numbered plain text into a list before
  // MarkdownPaste reads whether the copy came from a code editor, and
  // MarkdownPaste parses numbered text as a list itself.
  addProseMirrorPlugins() {
    return [];
  },
});

export const NoteTaskList = TaskList.extend({
  addAttributes: () => ({ marker: LIST_MARKER }),
});

/** The attribute that holds each list's marker, and the markers it can take. */
const MARKERS = new Map([
  ["bulletList", { attribute: "marker", choices: BULLETS }],
  ["orderedList", { attribute: "delimiter", choices: [".", ")"] }],
  ["taskList", { attribute: "marker", choices: BULLETS }],
]);

/** A numbered list's delimiter, or the marker of a bullet or task list. */
function markerOf(list: Node) {
  if (hasString(list.attrs, "delimiter")) {
    return list.attrs.delimiter;
  }

  return hasString(list.attrs, "marker") ? list.attrs.marker : undefined;
}

export function isBlankParagraph(node: Node) {
  return node.type.name === "paragraph" && node.childCount === 0;
}

/**
 * The node each list was last written as. What a save remembers of a block is
 * kept by its node, and a new one each time would parse the whole list again
 * on every keystroke.
 */
const remarked = new WeakMap<Node, Node>();

function withMarker(list: Node, attribute: string, marker: string | undefined) {
  const last = remarked.get(list);

  if (last !== undefined && markerOf(last) === marker) {
    return last;
  }

  const node = list.type.create(
    { ...list.attrs, [attribute]: marker },
    list.content,
    list.marks
  );

  remarked.set(list, node);

  return node;
}

/** The nearest block below `index` that is not an empty paragraph. */
function filledAfter(blocks: readonly Node[], index: number) {
  for (let at = index + 1; at < blocks.length; at += 1) {
    const block = blocks[at];

    if (block !== undefined && !isBlankParagraph(block)) {
      return block;
    }
  }

  return null;
}

/**
 * The blocks of one parent, each list with a marker that keeps it apart from
 * the list above. Markdown reads two lists of one kind in a row as one list
 * unless their markers differ, and the empty paragraphs between them are
 * written as blank lines, which keep nothing apart.
 */
export function listsApart(blocks: readonly Node[]): Node[] {
  const apart: Node[] = [];

  for (const [index, block] of blocks.entries()) {
    const markers = MARKERS.get(block.type.name);
    const above = apart.findLast((node) => !isBlankParagraph(node));

    // Bullets and tasks read apart from one list, but an empty paragraph
    // between them reads as part of the item above it.
    if (
      markers === undefined ||
      above === undefined ||
      markerOf(above) !== markerOf(block) ||
      (above.type !== block.type && above === apart.at(-1))
    ) {
      apart.push(block);
      continue;
    }

    const below = filledAfter(blocks, index);

    const free = markers.choices.filter((choice) => choice !== markerOf(above));

    const marker =
      free.find((choice) => below === null || choice !== markerOf(below)) ??
      free[0];

    apart.push(withMarker(block, markers.attribute, marker));
  }

  return apart;
}

/** The block with the lists nested in it kept apart, or itself when they are. */
export function withListsApart(block: Node): Node {
  if (block.isTextblock) {
    return block;
  }

  const blocks = block.content.content;
  const apart = listsApart(blocks.map(withListsApart));

  return apart.some((node, index) => node !== blocks[index])
    ? block.copy(Fragment.from(apart))
    : block;
}

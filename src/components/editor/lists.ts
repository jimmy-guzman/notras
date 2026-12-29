import type {
  JSONContent,
  MarkdownParseHelpers,
  MarkdownRendererHelpers,
  MarkdownToken,
  MarkdownTokenizer,
  RenderContext,
} from "@tiptap/core";
import { InputRule } from "@tiptap/core";
import {
  BulletList,
  ListItem,
  OrderedList,
  TaskList,
} from "@tiptap/extension-list";
import type { Attrs } from "@tiptap/pm/model";

import { hasNumber, hasString, isAttrs } from "./attrs";

/** `extend` falls back to the parent for an undefined field. */
const NO_TOKENIZER: MarkdownTokenizer = {
  level: "block",
  name: "none",
  start: () => -1,
  tokenize() {
    // marked falls through to its own list rule.
  },
};

/**
 * Upstream writes a space after a marker that ends its line, which would land
 * as a trailing space on every edited item that opens with a nested block.
 */
const MARKER_LINE_SPACES = /(?<=^\S+) +(?=\n)/u;

/** An item that opens with a blank line ends there, so its next text leaves the list. */
const BLANK_FIRST_LINE = /(?<=^\S+) +(?=\n\s*\n)/u;

/** Upstream writes every numbered marker with a period. */
const MARKER_PERIOD = /^(?<marker>\S+)\. /u;

/** The delimiter after the first marker, which GFM fixes for the whole list. */
const LIST_DELIMITER = /^\s*\d+(?<delimiter>[.)])/u;

/** marked reads a marker of up to nine digits, as GFM does. */
const LAST_MARKER = 999_999_999;

/** The integer HTML reads from `start`, when a marker can hold it. */
const PASTED_START = /^\s*\+?0*(?<start>\d{1,9})(?!\d)/u;

/** Upstream's pattern takes any number of digits. */
const TYPED_MARKER = /^(?<start>\d{1,9})\.\s$/u;

/** `- [ ]` alone is text to marked, an empty task to GitHub and to the app. */
const BARE_CHECKBOX = /^\[(?<mark>[ xX])\] *$/u;

/**
 * marked puts the checkbox first among an item's blocks in a tight list and
 * first inside its paragraph in a loose one.
 */
function replaceCheckbox(
  tokens: MarkdownToken[],
  replace: (checkbox: MarkdownToken) => MarkdownToken[]
) {
  const [first, ...rest] = tokens;

  if (first?.type === "checkbox") {
    const [next, ...after] = rest;

    return next?.tokens === undefined
      ? rest
      : [{ ...next, tokens: [...replace(first), ...next.tokens] }, ...after];
  }

  const [inline, ...inlineRest] = first?.tokens ?? [];

  if (first === undefined || inline?.type !== "checkbox") {
    return tokens;
  }

  return [{ ...first, tokens: [...replace(inline), ...inlineRest] }, ...rest];
}

interface Task {
  checked: boolean;
  tokens: MarkdownToken[];
}

function taskOf(item: MarkdownToken): null | Task {
  if (item.task === true) {
    return {
      checked: item.checked === true,
      tokens: replaceCheckbox(item.tokens ?? [], () => []),
    };
  }

  const [first, ...rest] = item.tokens ?? [];
  const mark = BARE_CHECKBOX.exec(first?.text ?? "")?.groups?.mark;

  return mark === undefined ? null : { checked: mark !== " ", tokens: rest };
}

function taskItemOf(
  item: MarkdownToken,
  task: Task,
  helpers: MarkdownParseHelpers
) {
  const [parsed] = helpers.parseChildren([{ ...item, tokens: task.tokens }]);

  return { ...parsed, attrs: { checked: task.checked }, type: "taskItem" };
}

function listsOf(items: MarkdownToken[], helpers: MarkdownParseHelpers) {
  const lists: JSONContent[] = [];

  for (const item of items) {
    const task = taskOf(item);
    const type = task === null ? "bulletList" : "taskList";

    const node =
      task === null
        ? helpers.parseChildren([item])
        : [taskItemOf(item, task, helpers)];

    const last = lists.at(-1);

    if (last?.type === type && last.content !== undefined) {
      last.content.push(...node);
    } else {
      lists.push(helpers.createNode(type, undefined, node));
    }
  }

  return lists;
}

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

/**
 * TODO: drop the `text` remap once `@tiptap/extension-list` parses a tight
 * item's lines as paragraphs. Through 3.35.1 its block parser leaves them as
 * bare text once another block precedes them.
 */
export const NoteListItem = ListItem.extend({
  // Only `1. [ ] x` brings a checkbox here, and the schema has no numbered
  // task, so it stays text.
  parseMarkdown(token, helpers) {
    const tokens = replaceCheckbox(token.tokens ?? [], (checkbox) => [
      { raw: checkbox.raw, text: checkbox.raw, type: "text" },
    ]);

    const paragraphs = tokens.map((block) =>
      block.type === "text" ? { ...block, type: "paragraph" } : block
    );

    // Upstream reads a heading that opens an item as the item's text, which
    // drops its `#` on save. An empty first line keeps it a block.
    const blocks =
      tokens[0]?.type === "heading"
        ? [{ raw: "", text: "", tokens: [], type: "paragraph" }, ...paragraphs]
        : paragraphs;

    if (!this.parent) {
      throw new Error("ListItem has no markdown parser to extend");
    }

    return this.parent({ ...token, tokens: blocks }, helpers);
  },
  renderMarkdown(node, helpers, context) {
    const { parent } = this;

    if (!parent) {
      throw new Error("ListItem has no markdown renderer to extend");
    }

    const rendered = withWrappedLines(
      (item) => parent(item, helpers, withReadableMarker(context)),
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
        : rendered
    )
      .replace(BLANK_FIRST_LINE, " &nbsp;")
      .replace(MARKER_LINE_SPACES, "");
  },
});

export const NoteBulletList = BulletList.extend({
  parseMarkdown(token, helpers) {
    if (token.type !== "list" || token.ordered === true) {
      return [];
    }

    return listsOf(token.items ?? [], helpers);
  },
});

/**
 * GFM reads a numbered list right under text as more of it, unless it starts
 * at 1. An empty paragraph has text too in a task, which writes its checkbox,
 * and where upstream writes `&nbsp;`, as in a nested item. Past the first block,
 * the blank line also keeps a single empty paragraph.
 */
function readsAsText(
  list: JSONContent,
  { index, level, parentType, previousNode }: RenderContext
) {
  return (
    (parentType === "listItem" || parentType === "taskItem") &&
    previousNode?.type === "paragraph" &&
    (previousNode.content !== undefined ||
      parentType === "taskItem" ||
      level > 1 ||
      index > 1) &&
    list.attrs?.start !== 1
  );
}

/**
 * Upstream's tokenizer read letter markers as lists, "Mr. Smith" among them,
 * and saved that as "1. Smith". marked reads digits only, as GitHub does.
 */
export const NoteOrderedList = OrderedList.extend({
  // Upstream's `type` is left out, since it saves the letter markers marked
  // does not read. The element carries the delimiter so a pasted copy keeps it.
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
  markdownTokenizer: NO_TOKENIZER,
  parseMarkdown(token, helpers) {
    if (token.type !== "list" || token.ordered !== true) {
      return [];
    }

    return helpers.createNode(
      "orderedList",
      {
        delimiter: LIST_DELIMITER.exec(token.raw ?? "")?.groups?.delimiter,
        start: hasNumber(token, "start") ? token.start : 1,
      },
      helpers.parseChildren(token.items ?? [])
    );
  },
  renderMarkdown(node, helpers, context) {
    if (!this.parent) {
      throw new Error("OrderedList has no markdown renderer to extend");
    }

    const rendered = this.parent(node, helpers, context);

    return readsAsText(node, context) ? `\n${rendered}` : rendered;
  },
});

/**
 * With no `taskList` parser registered, `@tiptap/markdown` hands a list that
 * mixes tasks and bullets to `NoteBulletList` whole, instead of re-reading
 * each task from its raw text.
 */
export const NoteTaskList = TaskList.extend({
  markdownTokenName: "list",
  markdownTokenizer: NO_TOKENIZER,
  parseMarkdown: () => [],
});

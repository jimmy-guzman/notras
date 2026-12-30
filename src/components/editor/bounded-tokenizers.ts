import type {
  JSONContent,
  MarkdownRendererHelpers,
  MarkdownTokenizer,
} from "@tiptap/core";
import { renderTableToMarkdown, Table } from "@tiptap/extension-table";
import { Lexer } from "marked";

import { insertSentinel, SENTINEL } from "./sentinel";

// marked's own table rule, sticky: it stops at the first line that is not a
// row, where upstream searches on to the next blank line.
const TABLE_RULE = new RegExp(
  Lexer.rules.block.gfm.table.source,
  `${Lexer.rules.block.gfm.table.flags}y`
);

function upstream(node: { config: { markdownTokenizer?: MarkdownTokenizer } }) {
  const tokenizer = node.config.markdownTokenizer;

  if (tokenizer === undefined) {
    throw new Error("no markdown tokenizer");
  }

  return tokenizer;
}

function tableAt(src: string) {
  TABLE_RULE.lastIndex = 0;

  return TABLE_RULE.exec(src)?.[0];
}

const table = upstream(Table);

// Upstream's newline on each side reads back as an empty paragraph between
// two tables, one more per save.
const TABLE_PADDING = /^\n|\n$/gu;

// The break after a sized image, of which upstream turns only the newline
// into `<br>`.
const BACKSLASH_BREAK = /(?<!\\)\\\n/gu;

function renderTable(node: JSONContent, helpers: MarkdownRendererHelpers) {
  return renderTableToMarkdown(node, {
    ...helpers,
    renderChildren: (...args) =>
      helpers.renderChildren(...args).replaceAll(BACKSLASH_BREAK, "\n"),
  }).replaceAll(TABLE_PADDING, "");
}

/**
 * The table as it reads without the sentinel, with the sentinel put back at its
 * row and column. Left in a cell it widens the column, which moves every row
 * below it and leaves the block unable to keep the text the file wrote.
 */
function renderSentinelTable(
  node: JSONContent,
  helpers: MarkdownRendererHelpers,
  marked: string
) {
  const offset = marked.indexOf(SENTINEL);
  const row = marked.slice(0, offset).split("\n").length - 1;
  const column = offset - (marked.lastIndexOf("\n", offset) + 1);

  const plain = renderTable(node, {
    ...helpers,
    renderChildren: (...args) =>
      helpers.renderChildren(...args).replaceAll(SENTINEL, ""),
  });

  const rowStart = plain
    .split("\n")
    .slice(0, row)
    .reduce((total, line) => total + line.length + 1, 0);

  return insertSentinel(plain, rowStart + column);
}

const BREAK_TAG = /^<br\s*\/?>$/iu;

/**
 * A cell is one line, so `<br>` is the only line break it can hold, and
 * `HtmlInline` reads the tag as literal HTML.
 */
function withBreaks(content: JSONContent[]): JSONContent[] {
  return content.map((node) => {
    if (
      node.type === "htmlInline" &&
      BREAK_TAG.test(node.content?.[0]?.text ?? "")
    ) {
      return { type: "hardBreak" };
    }

    return node.content === undefined
      ? node
      : { ...node, content: withBreaks(node.content) };
  });
}

/**
 * Through 3.35.1 upstream splits the whole remaining input at every block.
 *
 * TODO: drop the tokenizer override once `@tiptap/extension-table` bounds its
 * own scan.
 */
export const BoundedTable = Table.extend({
  markdownTokenizer: {
    ...table,
    // marked asks `start` one character into a paragraph, where no table
    // begins, and its paragraph rule already stops at a table's first line.
    start: () => -1,
    tokenize: (src, tokens, lexer) => {
      const found = tableAt(src);

      return found === undefined
        ? undefined
        : table.tokenize(found, tokens, lexer);
    },
  },
  parseMarkdown(token, helpers) {
    if (!this.parent) {
      throw new Error("Table has no markdown parser to extend");
    }

    const parsed = this.parent(token, helpers);

    return Array.isArray(parsed) || parsed.content === undefined
      ? parsed
      : { ...parsed, content: withBreaks(parsed.content) };
  },
  renderMarkdown: (node, helpers) => {
    const marked = renderTable(node, helpers);

    return marked.split(SENTINEL).length === 2
      ? renderSentinelTable(node, helpers, marked)
      : marked;
  },
});

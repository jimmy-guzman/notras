import type { JSONContent, MarkdownRendererHelpers } from "@tiptap/core";
import { renderTableToMarkdown, Table } from "@tiptap/extension-table";

import { insertSentinel, SENTINEL } from "./sentinel";

// Upstream's newline on each side reads back as an empty paragraph between
// two tables, one more per save.
const TABLE_PADDING = /^\n|\n$/gu;

// The break after a sized image, of which upstream turns only the newline
// into `<br>`.
const BACKSLASH_BREAK = /(?<!\\)\\\n/gu;

// Upstream drops the spaces that end a cell or one of its lines, and the
// sentinel after them would keep them, moving it out of its cell in the table
// that reads without it.
const DROPPED_BEFORE_SENTINEL = new RegExp(
  `[ \\t]+${SENTINEL}(?=[ \\t]*\\r?\\n)|[^\\S\\n]+${SENTINEL}(?=\\s*$)`,
  "u"
);

function renderTable(node: JSONContent, helpers: MarkdownRendererHelpers) {
  return renderTableToMarkdown(node, {
    ...helpers,
    renderChildren: (...args) =>
      helpers
        .renderChildren(...args)
        .replaceAll(BACKSLASH_BREAK, "\n")
        .replace(DROPPED_BEFORE_SENTINEL, SENTINEL),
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

export const NoteTable = Table.extend({
  renderMarkdown: (node, helpers) => {
    const marked = renderTable(node, helpers);

    return marked.split(SENTINEL).length === 2
      ? renderSentinelTable(node, helpers, marked)
      : marked;
  },
});

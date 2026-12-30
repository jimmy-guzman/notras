import type { CommandProps } from "@tiptap/core";
import { TableCell, TableHeader } from "@tiptap/extension-table";
import { DOMParser, Fragment, Slice } from "@tiptap/pm/model";
import type { Node, Schema } from "@tiptap/pm/model";
import { Plugin, TextSelection } from "@tiptap/pm/state";
import {
  __pastedCells as pastedCells,
  cellAround,
  isInTable,
  moveCellForward,
  nextCell,
  selectionCell,
} from "@tiptap/pm/tables";

/** The inline nodes among `nodes`, a line for each run that a block parts. */
function linesOf(nodes: readonly Node[]): Node[][] {
  const lines: Node[][] = [[]];

  for (const node of nodes) {
    if (node.isInline) {
      lines.at(-1)?.push(node);
    } else {
      lines.push(...linesOf(node.content.content), []);
    }
  }

  return lines.filter((line) => line.length > 0);
}

/**
 * The content as the inline nodes a cell's one paragraph holds: the text of
 * each block is a line, and a line break parts two lines.
 */
export function cellLines(content: Fragment, schema: Schema) {
  const { hardBreak } = schema.nodes;

  if (hardBreak === undefined) {
    throw new Error("The schema has no line break");
  }

  return Fragment.fromArray(
    linesOf(content.content).flatMap((line, index) =>
      index === 0 ? line : [hardBreak.create(), ...line]
    )
  );
}

/** A cell's HTML read as blocks, since a page can put any in one. */
function cellParagraph(cell: globalThis.Node, schema: Schema) {
  const { paragraph } = schema.nodes;

  if (paragraph === undefined) {
    throw new Error("The schema has no paragraph");
  }

  return Fragment.from(
    paragraph.create(
      null,
      cellLines(DOMParser.fromSchema(schema).parseSlice(cell).content, schema)
    )
  );
}

const CELL_ROLES = new Set(["cell", "header_cell"]);

/**
 * Whether the paste is a table, which the table plugin spreads over cells. A
 * copied table arrives whole. Cells with no row around them are pasted
 * paragraphs, each of which ProseMirror wrapped in a cell to fit the row.
 */
function fillsCells(slice: Slice) {
  return (
    pastedCells(slice) !== null &&
    !CELL_ROLES.has(String(slice.content.firstChild?.type.spec.tableRole))
  );
}

function selectCellBelow({ dispatch, state, tr }: CommandProps) {
  const below = nextCell(selectionCell(state), "vert", 1);

  if (below === null) {
    return false;
  }

  if (dispatch) {
    const $below = tr.doc.resolve(below.pos);

    // The whole cell, as Tab selects the next one.
    tr.setSelection(
      TextSelection.between($below, moveCellForward($below))
    ).scrollIntoView();
  }

  return true;
}

/**
 * A Markdown cell is one line of inline content, so a cell holds one paragraph
 * and no other block.
 */
export const NoteTableCell = TableCell.extend({
  // A cell cannot split in two, so Enter goes down its column as Tab goes
  // along its row, and adds a row under the last one.
  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      Enter: () =>
        isInTable(this.editor.state) &&
        (this.editor.commands.command(selectCellBelow) ||
          this.editor.chain().addRowAfter().command(selectCellBelow).run()),
    };
  },
  // ProseMirror fits pasted blocks into a cell by splitting it or dropping
  // them, so a paste into a table goes in as the cell's lines.
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        props: {
          transformPasted: (slice, view) =>
            cellAround(view.state.selection.$from) !== null &&
            !fillsCells(slice)
              ? new Slice(cellLines(slice.content, view.state.schema), 0, 0)
              : slice,
        },
      }),
    ];
  },
  content: "paragraph",
  parseHTML: () => [{ getContent: cellParagraph, tag: "td" }],
});

export const NoteTableHeader = TableHeader.extend({
  content: "paragraph",
  parseHTML: () => [{ getContent: cellParagraph, tag: "th" }],
});

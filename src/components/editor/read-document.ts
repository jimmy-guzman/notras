import { readMarkdown } from "@notras/markdown";
import type {
  Alignment,
  Block,
  Cell,
  Inline,
  Item,
  Spanned,
} from "@notras/markdown";
import type { JSONContent } from "@tiptap/core";

import { imageTagAttrs } from "./image-tag";

type Mark = NonNullable<JSONContent["marks"]>[number];

const CARRIAGE_RETURN_ENDING = /\r\n?/gu;
const LAST_LINE_ENDING = /\n$/u;
const TRAILING_NEWLINES = /\n+$/u;
const MARK_OF = { emph: "italic", strikethrough: "strike", strong: "bold" };

function withMarks(node: JSONContent, marks: Mark[]): JSONContent {
  return marks.length === 0 ? node : { ...node, marks };
}

/** `marks` with `mark` innermost, once: emphasis inside emphasis is one mark. */
function under(mark: Mark, marks: Mark[]) {
  return marks.some(({ type }) => type === mark.type)
    ? marks
    : [mark, ...marks];
}

function sameMarks(left: JSONContent, right: JSONContent) {
  return JSON.stringify(left.marks ?? []) === JSON.stringify(right.marks ?? []);
}

function merged(content: JSONContent[]) {
  const joined: JSONContent[] = [];

  for (const node of content) {
    const last = joined.at(-1);

    if (
      last?.type === "text" &&
      node.type === "text" &&
      sameMarks(last, node)
    ) {
      joined[joined.length - 1] = {
        ...last,
        text: `${last.text ?? ""}${node.text ?? ""}`,
      };
    } else if (node.type !== "text" || node.text !== "") {
      joined.push(node);
    }
  }

  return joined;
}

function inlinesOf(inlines: Spanned<Inline>[], marks: Mark[]): JSONContent[] {
  const content: JSONContent[] = [];

  for (const inline of inlines) {
    switch (inline.type) {
      case "text": {
        content.push(withMarks({ text: inline.literal, type: "text" }, marks));
        break;
      }

      case "softBreak": {
        content.push(withMarks({ text: "\n", type: "text" }, marks));
        break;
      }

      case "lineBreak": {
        content.push(withMarks({ type: "hardBreak" }, marks));
        break;
      }

      case "code": {
        content.push(
          withMarks(
            { text: inline.literal, type: "text" },
            under({ type: "code" }, marks)
          )
        );
        break;
      }

      case "emph":
      case "strikethrough":
      case "strong": {
        content.push(
          ...inlinesOf(
            inline.inlines,
            under({ type: MARK_OF[inline.type] }, marks)
          )
        );
        break;
      }

      case "link": {
        const title = inline.title === "" ? null : inline.title;

        content.push(
          ...inlinesOf(
            inline.inlines,
            under({ attrs: { href: inline.url, title }, type: "link" }, marks)
          )
        );
        break;
      }

      case "image": {
        const attrs = {
          alt: inline.alt,
          src: inline.url,
          title: inline.title === "" ? null : inline.title,
          width: null,
        };

        content.push(withMarks({ attrs, type: "image" }, marks));
        break;
      }

      case "wikiLink": {
        const attrs = { title: inline.title };

        content.push(
          // The empty content keeps a surrounding mark off the embed.
          inline.embed
            ? { attrs, content: [], type: "embed" }
            : withMarks({ attrs, type: "wikilink" }, marks)
        );
        break;
      }

      case "htmlInline": {
        content.push(
          withMarks(
            inline.image
              ? { attrs: imageTagAttrs(inline.literal), type: "image" }
              : {
                  content: [{ text: inline.literal, type: "text" }],
                  type: "htmlInline",
                },
            marks
          )
        );
        break;
      }

      default: {
        inline satisfies never;
      }
    }
  }

  return merged(content);
}

/** A setext heading's lines, which a `#` heading holds as one. */
function onOneLine(content: JSONContent[]) {
  return merged(
    content.map((inline) => {
      if (inline.type === "hardBreak") {
        return { ...inline, text: " ", type: "text" };
      }

      return inline.text === undefined
        ? inline
        : { ...inline, text: inline.text.replaceAll("\n", " ") };
    })
  );
}

function emptyParagraphs(count: number): JSONContent[] {
  return Array.from({ length: count }, () => ({
    content: [],
    type: "paragraph",
  }));
}

/**
 * The empty paragraphs the blank lines of `gap` stand for: one for each pair
 * of line endings, less the pair that separates two blocks when the gap sits
 * `between` them. The save writes them the same way.
 */
export function blankParagraphs(gap: string, between: boolean) {
  const pairs = Math.floor((gap.split("\n").length - 1) / 2);

  return Math.max(between ? pairs - 1 : pairs, 0);
}

interface Within {
  from: number;
  /** Whether a block ends at `from`, so the first gap separates two blocks. */
  opened: boolean;
  to: number;
}

/** `contents` with the empty paragraphs the blank lines among `blocks` stand for. */
function withBlankLines(
  blocks: Spanned<Block>[],
  contents: JSONContent[][],
  markdown: string,
  { from, opened, to }: Within
) {
  return [
    ...blocks.flatMap((block, index) => {
      const above = blocks[index - 1];

      const blank = blankParagraphs(
        markdown.slice(above?.end ?? from, block.start),
        above !== undefined || opened
      );

      return [...emptyParagraphs(blank), ...(contents[index] ?? [])];
    }),
    ...emptyParagraphs(
      blankParagraphs(markdown.slice(blocks.at(-1)?.end ?? from, to), false)
    ),
  ];
}

/**
 * An item's blocks, which open on a paragraph as the schema has them: an
 * empty one when no text sits on the marker's line. Blank lines ahead of the
 * item `below` are empty paragraphs at its end.
 */
function itemContent(
  item: Spanned<Item>,
  contents: JSONContent[][],
  markdown: string,
  below: Spanned<Item> | undefined
) {
  const [first] = item.blocks;
  const end = item.blocks.at(-1)?.end ?? item.start;

  const opensOnText =
    first !== undefined &&
    contents[0]?.[0]?.type === "paragraph" &&
    !markdown.slice(item.start, first.start).includes("\n");

  // The line ending that closes the item's last line is no blank line.
  const closing =
    below === undefined
      ? 0
      : blankParagraphs(
          markdown.slice(end, below.start).replace("\n", ""),
          false
        );

  return [
    ...emptyParagraphs(opensOnText ? 0 : 1),
    ...withBlankLines(item.blocks, contents, markdown, {
      from: opensOnText ? first.start : item.start,
      opened: !opensOnText,
      to: end,
    }),
    ...emptyParagraphs(closing),
  ];
}

function isTask(item: Item): item is Item & { checked: boolean } {
  return typeof item.checked === "boolean";
}

/** An ordered item, whose checkbox stays the text it was written as. */
function orderedItem(
  item: Spanned<Item>,
  content: JSONContent[],
  markdown: string
) {
  if (!isTask(item)) {
    return { content, type: "listItem" };
  }

  const written = markdown.slice(item.start, item.blocks[0]?.start ?? item.end);
  const box = { text: written.slice(written.indexOf("[")), type: "text" };
  const [first, ...rest] = content;

  return {
    content: [
      { ...first, content: merged([box, ...(first?.content ?? [])]) },
      ...rest,
    ],
    type: "listItem",
  };
}

/** A bullet list as the editor holds it: its tasks in lists of their own. */
function bulletLists(
  items: Spanned<Item>[],
  contents: JSONContent[][],
  marker: string
) {
  const lists: { content: JSONContent[]; type: string }[] = [];

  for (const [index, item] of items.entries()) {
    const content = contents[index] ?? [];
    const type = isTask(item) ? "taskList" : "bulletList";
    const last = lists.at(-1);

    const node = isTask(item)
      ? { attrs: { checked: item.checked }, content, type: "taskItem" }
      : { content, type: "listItem" };

    if (last?.type === type) {
      last.content.push(node);
    } else {
      lists.push({ content: [node], type });
    }
  }

  return lists.map((list) => ({ attrs: { marker }, ...list }));
}

function cellOf(
  cell: Spanned<Cell>,
  type: string,
  align: Alignment | undefined
) {
  const node = {
    content: [{ content: inlinesOf(cell.inlines, []), type: "paragraph" }],
    type,
  };

  return align === undefined || align === "none"
    ? node
    : { ...node, attrs: { align } };
}

/** The editor's blocks for each of `blocks`: a bullet list can be several. */
function blockContents(
  blocks: Spanned<Block>[],
  markdown: string
): JSONContent[][] {
  return blocks.map((block): JSONContent[] => {
    switch (block.type) {
      case "paragraph": {
        return [{ content: inlinesOf(block.inlines, []), type: "paragraph" }];
      }

      case "heading": {
        return [
          {
            attrs: { level: block.level },
            content: onOneLine(inlinesOf(block.inlines, [])),
            type: "heading",
          },
        ];
      }

      case "blockQuote": {
        const marker = block.callout ?? null;

        const content = withBlankLines(
          block.blocks,
          blockContents(block.blocks, markdown),
          markdown,
          // The marker's line is a block the callout's content sits under.
          marker === null
            ? { from: block.start, opened: false, to: block.end }
            : { from: marker.end, opened: true, to: block.end }
        );

        if (marker === null) {
          return [{ content, type: "blockquote" }];
        }

        return [
          {
            attrs: { callout: marker.kind },
            content: content.length === 0 ? [{ type: "paragraph" }] : content,
            type: "blockquote",
          },
        ];
      }

      case "list": {
        const contents = block.items.map((item, index) =>
          itemContent(
            item,
            blockContents(item.blocks, markdown),
            markdown,
            block.items[index + 1]
          )
        );

        return block.ordered
          ? [
              {
                attrs: { delimiter: block.marker, start: block.first },
                content: block.items.map((item, index) =>
                  orderedItem(item, contents[index] ?? [], markdown)
                ),
                type: "orderedList",
              },
            ]
          : bulletLists(block.items, contents, block.marker);
      }

      case "codeBlock": {
        const text = block.literal.replace(LAST_LINE_ENDING, "");

        return [
          {
            attrs: { language: block.info === "" ? null : block.info },
            content: text === "" ? [] : [{ text, type: "text" }],
            type: "codeBlock",
          },
        ];
      }

      case "htmlBlock": {
        const text = block.literal.replace(TRAILING_NEWLINES, "");

        return [
          block.image
            ? {
                content: [{ attrs: imageTagAttrs(text), type: "image" }],
                type: "paragraph",
              }
            : { content: [{ text, type: "text" }], type: "htmlBlock" },
        ];
      }

      case "linkReferenceDefinition": {
        return [
          {
            content: [{ text: block.literal, type: "text" }],
            type: "linkDefinition",
          },
        ];
      }

      case "table": {
        return [
          {
            content: block.rows.map((row) => ({
              content: row.cells.map((cell, column) =>
                cellOf(
                  cell,
                  row.header ? "tableHeader" : "tableCell",
                  block.alignments[column]
                )
              ),
              type: "tableRow",
            })),
            type: "table",
          },
        ];
      }

      case "thematicBreak": {
        return [{ type: "horizontalRule" }];
      }

      default: {
        return block satisfies never;
      }
    }
  });
}

/** The editor document a note's Markdown reads as. */
export function readDocument(source: string): JSONContent {
  // The reader ends a line on a carriage return too, as pasted text may, and
  // the gaps between its blocks are counted in line feeds.
  const markdown = source.replaceAll(CARRIAGE_RETURN_ENDING, "\n");
  const blocks = readMarkdown(markdown);

  return {
    content: withBlankLines(blocks, blockContents(blocks, markdown), markdown, {
      from: 0,
      opened: false,
      to: markdown.length,
    }),
    type: "doc",
  };
}

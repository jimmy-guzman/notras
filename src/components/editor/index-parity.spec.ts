import { readMarkdown } from "@notras/markdown";
import type { Block, Inline, Spanned } from "@notras/markdown";
import { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";

import { lineBreaks, wikilinkParts } from "@/core/notes";

import { converterOf, hasString } from "./attrs";
import { createEditorExtensions } from "./extensions";

/** Inputs on which the index and the editor once read different links. */
const KNOWN = [
  "*****http://x***a[[b]]",
  "*https://github.com/a~*b",
  "http://x\n- | - |\n|",
  "[[[b]]](d)",
  "<a@b.co>",
  `${String.raw`|a|b|`}\n|-|-|\n${String.raw`|x\\|www.github.com|`}`,
  "*a(b)*~~c~~ and d* [[Atlas]]",
  "see [www.github.com] now",
  "~https://x.co/a~b",
  "[see <https://q.co> here](d.md) [](e.md)",
  "| a |\n| - |\n| b<br>[[c]] d<br>[e](f.md) |",
];

const PIECES = [
  "a",
  "b c",
  " ",
  " ",
  "\n",
  "\n",
  "\n\n",
  "\t",
  "*",
  "**",
  "_",
  "~",
  "~~",
  "`",
  "[",
  "]",
  "(",
  ")",
  "!",
  "|",
  "\\",
  "<",
  ">",
  "&amp;",
  "&copy;",
  "&nbsp;",
  "# ",
  "- ",
  "1. ",
  "> ",
  "- [ ] ",
  "| - |",
  "[!NOTE]",
  "[x]: y",
  "http://x.co",
  "www.a.b",
  "d@e.co",
  "https://f.com/g~h",
  "<https://q.co>",
  "[[",
  "]]",
  "[[i]]",
  "[[j|k]]",
  "![[l]]",
  "[m](n.md)",
  "](o)",
  "[x]",
  "<b>",
  "</b>",
  "<br>",
  '<img src="p.png">',
  "é",
  "😀",
];

const SEED = 525;
const FUZZED = 1500;
const LONGEST = 14;

/** Park and Miller's generator: the same numbers for the same seed on every run. */
function randomFrom(seed: number) {
  let state = seed;

  return () => {
    state = (state * 48_271) % 2_147_483_647;

    return state / 2_147_483_647;
  };
}

function fuzzed() {
  const random = randomFrom(SEED);

  return Array.from({ length: FUZZED }, () =>
    Array.from(
      { length: 1 + Math.floor(random() * LONGEST) },
      () => PIECES[Math.floor(random() * PIECES.length)]
    ).join("")
  );
}

function joinsInlines(inlines: Spanned<Inline>[], markdown: string): boolean {
  return inlines.some(
    (inline) =>
      (inline.type === "code" &&
        lineBreaks(markdown.slice(inline.start, inline.end)) >
          lineBreaks(inline.literal)) ||
      ("inlines" in inline && joinsInlines(inline.inlines, markdown))
  );
}

/**
 * Whether the editor shows on one line what `blocks` write on two: a code
 * span padded with a line ending, or a heading over an underline. The index
 * keeps a link's line as the file has it, so such a note's lines are not
 * compared.
 */
function joinsLines(blocks: Spanned<Block>[], markdown: string): boolean {
  return blocks.some((block) => {
    switch (block.type) {
      case "heading": {
        return block.inlines.some(
          ({ type }) => type === "softBreak" || type === "lineBreak"
        );
      }

      case "paragraph": {
        return joinsInlines(block.inlines, markdown);
      }

      case "blockQuote": {
        return joinsLines(block.blocks, markdown);
      }

      case "list": {
        return block.items.some((item) => joinsLines(item.blocks, markdown));
      }

      case "table": {
        return block.rows.some((row) =>
          row.cells.some((cell) => joinsInlines(cell.inlines, markdown))
        );
      }

      case "codeBlock":
      case "htmlBlock":
      case "linkReferenceDefinition":
      case "thematicBreak": {
        return false;
      }

      default: {
        return block satisfies never;
      }
    }
  });
}

/** The text the index keeps for `node` in a link's line. An embed keeps its target. */
function shownOf(node: ProseMirrorNode) {
  switch (node.type.name) {
    case "wikilink": {
      return wikilinkParts(String(node.attrs.title)).label;
    }

    case "embed": {
      return wikilinkParts(String(node.attrs.title)).link;
    }

    case "hardBreak": {
      return "\n";
    }

    case "image": {
      return "";
    }

    default: {
      return node.textContent;
    }
  }
}

function hrefOf(node: ProseMirrorNode) {
  const link = node.marks.find((mark) => mark.type.name === "link");

  return link !== undefined && hasString(link.attrs, "href")
    ? link.attrs.href
    : undefined;
}

interface Found {
  at: number;
  target: string;
}

/** A link as its target, and what its line shows before it and from it on. */
function placed({ at, target }: Found, shown: string) {
  const lineEnd = shown.indexOf("\n", at);

  return [
    target,
    shown.slice(shown.lastIndexOf("\n", at - 1) + 1, at),
    shown.slice(at, lineEnd === -1 ? shown.length : lineEnd),
  ];
}

/**
 * The links and wikilinks `editor` draws for a note that holds `markdown`, in
 * order. A link also carries the text it draws linked.
 */
function reading(editor: Editor, markdown: string) {
  const doc = editor.schema.nodeFromJSON(converterOf(editor).parse(markdown));
  const links: string[][] = [];
  const wikilinks: string[][] = [];

  doc.descendants((block) => {
    if (!block.isTextblock) {
      return true;
    }

    const foundLinks: Found[] = [];
    const foundWikilinks: Found[] = [];
    const drawn: { at: number; href: string | undefined }[] = [];
    let shown = "";
    let linked: string | undefined;

    // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror node is no array
    block.forEach((child) => {
      const href = hrefOf(child);
      const { link } = wikilinkParts(String(child.attrs.title ?? ""));

      if (href !== undefined && href !== linked) {
        foundLinks.push({ at: shown.length, target: href });
      }

      if (["embed", "wikilink"].includes(child.type.name) && link !== "") {
        foundWikilinks.push({ at: shown.length, target: link });
      }

      drawn.push({ at: shown.length, href });
      linked = href;
      shown += shownOf(child);
    });

    // Text nodes side by side under one link draw as one link, which holds
    // every label the file wrote there.
    links.push(
      ...foundLinks.map((found) => [
        ...placed(found, shown),
        shown.slice(
          found.at,
          drawn.find(({ at, href }) => at > found.at && href !== found.target)
            ?.at
        ),
      ])
    );
    wikilinks.push(...foundWikilinks.map((found) => placed(found, shown)));

    return false;
  });

  return {
    lines: !joinsLines(readMarkdown(markdown), markdown),
    links,
    markdown,
    wikilinks,
  };
}

describe("index parity", () => {
  it("should draw the links the corpus records", async () => {
    const editor = new Editor({
      element: null,
      extensions: createEditorExtensions({}),
    });

    const corpus = [...KNOWN, ...fuzzed()]
      .map((markdown) => JSON.stringify(reading(editor, markdown)))
      .join("\n");

    editor.destroy();

    // `should_read_the_links_of_a_fuzzed_note_as_the_editor_draws_them` in
    // `crates/notras-core/src/markdown.rs` holds the index to the same file.
    await expect(`${corpus}\n`).toMatchFileSnapshot(
      "../../../fixtures/index-parity.jsonl"
    );
  });
});

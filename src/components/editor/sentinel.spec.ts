import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import { contentOf } from "./attrs";
import { createEditorExtensions } from "./extensions";
import {
  findSentinel,
  insertSentinel,
  SENTINEL,
  sentinelSpellings,
} from "./sentinel";

function makeEditor(content: string) {
  return new Editor({
    content,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });
}

/** Caret position right after the first occurrence of `needle` in the doc. */
function caretAfter(editor: Editor, needle: string) {
  let found = -1;

  editor.state.doc.descendants((node, pos) => {
    if (found !== -1) {
      return false;
    }

    if (node.isText) {
      const index = node.text?.indexOf(needle) ?? -1;

      if (index !== -1) {
        found = pos + index + needle.length;

        return false;
      }
    }

    return true;
  });

  if (found === -1) {
    throw new Error(`could not find ${needle} in the doc`);
  }

  return found;
}

/** The markdown manager, failing the test when absent. */
function requireManager(editor: Editor) {
  const manager = editor.markdown;

  if (!manager) {
    throw new Error("markdown manager missing");
  }

  return manager;
}

/** findSentinel that fails the test instead of returning null. */
function requireSentinel(editor: Editor) {
  const pos = findSentinel(editor.state.doc);

  if (pos === null) {
    throw new Error("sentinel not found in parsed doc");
  }

  return pos;
}

/** Mirror of EditorHandle.getCaretSourceOffset for a headless instance. */
function caretSourceOffset(editor: Editor, pos: number) {
  const marked = editor.state.tr.insertText(SENTINEL, pos);
  const md = requireManager(editor).serialize(contentOf(marked.doc));

  return { md: md.replace(SENTINEL, ""), offset: md.indexOf(SENTINEL) };
}

describe("rich -> source caret mapping", () => {
  it.each([
    ["mid-bold", "some **bold** text", "bo"],
    ["mid-heading", "## a heading here", "head"],
    ["nested list item", "- one\n  - two deep\n- three", "two"],
    ["code block interior", "```ts\nconst abc = 1;\n```", "abc"],
    ["repeated words", "same same same", "same sa"],
  ])("should map exactly: %s", (_name, markdown, needle) => {
    const editor = makeEditor(markdown);
    const pos = caretAfter(editor, needle);
    const { md, offset } = caretSourceOffset(editor, pos);

    expect(offset).not.toBe(-1);
    // The characters before the source offset end with the visible text
    // that preceded the caret.
    expect(md.slice(0, offset).endsWith(needle.slice(-3))).toBeTruthy();

    editor.destroy();
  });
});

describe("caret in code over two lines", () => {
  it.each([
    ["before", "a\n"],
    ["after", "a\n-"],
  ])(
    "should write the same lines with the caret %s a marker that opens one",
    (_name, needle) => {
      const editor = makeEditor("a\n\\- b");

      editor.commands.selectAll();
      editor.commands.toggleCode();

      const { md } = caretSourceOffset(editor, caretAfter(editor, needle));

      editor.destroy();

      expect(md.trimEnd()).toBe("`a - b`");
    }
  );
});

describe("source -> rich caret mapping", () => {
  it.each([
    ["mid-bold", "some **bold** text", "some **bo".length, "bo"],
    ["plain paragraph", "hello world", 5, "hello".slice(-3)],
    [
      "nested list",
      "- one\n  - two deep\n- three",
      "- one\n  - two".length,
      "two",
    ],
    ["repeated words", "same same same", "same same sa".length, " sa"],
  ])("should land exactly: %s", (_name, markdown, offset, before) => {
    const sentineled = insertSentinel(markdown, offset);
    const editor = makeEditor(sentineled);
    const pos = requireSentinel(editor);

    editor.view.dispatch(editor.state.tr.delete(pos, pos + 1));

    expect(
      editor.state.doc
        .textBetween(Math.max(0, pos - before.length), pos, "", " ")
        .endsWith(before.slice(-3))
    ).toBeTruthy();

    editor.destroy();
  });
});

describe("sentinel spellings", () => {
  it.each([
    ["a bullet", "- a\n-\n- b", "- a\n-".length],
    ["a number", "1. a\n2.\n3. b", "1. a\n2.".length],
    ["a quoted bullet", "> - a\n> -", "> - a\n> -".length],
  ])(
    "should also write the sentinel after a space when the line holds only %s",
    (_, text, offset) => {
      expect(sentinelSpellings(text, offset)).toStrictEqual([
        insertSentinel(text, offset),
        `${text.slice(0, offset)} ${SENTINEL}${text.slice(offset)}`,
      ]);
    }
  );

  it.each([
    ["text after the marker", "- a", 1],
    ["a marker that is not at the line's end", "-x", 1],
    ["a dash inside a word", "a-", 2],
  ])("should write the sentinel one way with %s", (_, text, offset) => {
    expect(sentinelSpellings(text, offset)).toStrictEqual([
      insertSentinel(text, offset),
    ]);
  });
});

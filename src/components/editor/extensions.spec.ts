import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import { createEditorExtensions, serializeMarkdown } from "./extensions";

/**
 * The task-list CSS reaches a row as `ul[data-type="taskList"] > li`,
 * which is only correct while TipTap renders a nested list inside the task
 * item's content div and leaves `data-type` off the node-view `li`.
 */
const render = (markdown: string) => {
  const element = document.createElement("div");

  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element,
    extensions: createEditorExtensions({}),
  });

  const rendered = document.createElement("div");

  rendered.innerHTML = element.innerHTML;
  editor.destroy();

  return rendered;
};

const TASK_LIST = 'ul[data-type="taskList"]';

describe("task item DOM", () => {
  it("should render a bullet list nested under a task as an ordinary list", () => {
    const nested = render("- [ ] parent\n  - child").querySelectorAll(
      `${TASK_LIST} > li > div > ul`
    );

    expect(nested).toHaveLength(1);
    expect(nested[0]?.matches(TASK_LIST)).toBeFalsy();
    expect(nested[0]?.querySelectorAll("li")).toHaveLength(1);
    expect(nested[0]?.querySelectorAll("input")).toHaveLength(0);
  });

  it("should render a nested task list inside the parent item's content", () => {
    const nested = render("- [ ] parent\n  - [x] child").querySelectorAll(
      `${TASK_LIST} > li > div > ${TASK_LIST}`
    );

    expect(nested).toHaveLength(1);
    expect(nested[0]?.querySelectorAll("input")).toHaveLength(1);
  });

  it("should identify a task row by its checked state, not by a node type", () => {
    const row = render("- [x] done").querySelector(`${TASK_LIST} > li`);

    expect(row?.matches('li[data-checked="true"]')).toBeTruthy();
    expect(row?.matches('li[data-type="taskItem"]')).toBeFalsy();
  });
});

const typeAt = (editor: Editor, text: string) => {
  for (const char of text) {
    const { from, to } = editor.state.selection;
    const insert = () => editor.state.tr.insertText(char, from, to);

    const handled = editor.view.someProp("handleTextInput", (input) =>
      input(editor.view, from, to, char, insert)
    );

    if (handled !== true) {
      editor.view.dispatch(insert());
    }
  }
};

const pressBackspace = (editor: Editor) =>
  editor.view.someProp("handleKeyDown", (handle) =>
    handle(editor.view, new KeyboardEvent("keydown", { key: "Backspace" }))
  );

const typeInto = (text: string) => {
  const editor = new Editor({
    content: "",
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  typeAt(editor, text);

  const markdown = serializeMarkdown(editor);

  editor.destroy();

  return markdown;
};

const roundTrip = (markdown: string) => {
  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  const out = serializeMarkdown(editor);

  editor.destroy();

  return out;
};

describe("typed numbered lists", () => {
  it.for<[string, string, string]>([
    ["5. call", "orderedList", "5. call"],
    ["123456789. call", "orderedList", "123456789. call"],
    ["5551234567. call", "paragraph", "5551234567. call"],
  ])(
    "should reopen %j as the %s it was typed as",
    ([typed, type, saved], { onTestFinished }) => {
      const editor = new Editor({
        content: "",
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      typeAt(editor, typed);

      const markdown = serializeMarkdown(editor);

      const reopened = new Editor({
        content: markdown,
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(markdown.trimEnd()).toBe(saved);
      expect(editor.state.doc.firstChild?.type.name).toBe(type);
      expect(reopened.state.doc.firstChild?.type.name).toBe(type);
    }
  );

  it.for<[string, number[]]>([
    ["3. c", [3]],
    ["7. c", [2, 1]],
  ])(
    "should join %s to a list that ends at 2 only when it continues it: %j items",
    ([typed, items], { onTestFinished }) => {
      const editor = new Editor({
        content: "<ol><li><p>a</p></li><li><p>b</p></li></ol><p></p>",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      typeAt(editor, typed);

      expect(
        editor.state.doc.children
          .filter((node) => node.type.name === "orderedList")
          .map((node) => node.childCount)
      ).toStrictEqual(items);
    }
  );
});

const splitHeading = (key: KeyboardEventInit) => {
  const editor = new Editor({
    content: "# heading",
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  editor.commands.setTextSelection(4);
  editor.view.someProp("handleKeyDown", (handle) =>
    handle(editor.view, new KeyboardEvent("keydown", key))
  );

  const markdown = serializeMarkdown(editor);

  editor.destroy();

  return markdown;
};

describe("a heading's one line", () => {
  it.each<[string, KeyboardEventInit]>([
    ["Enter", { key: "Enter" }],
    ["Shift+Enter", { key: "Enter", shiftKey: true }],
    ["Ctrl+Enter", { ctrlKey: true, key: "Enter" }],
  ])("should split in two on %s", (_name, key) => {
    expect(splitHeading(key)).toBe("# hea\n\n# ding");
  });

  it("should split on Shift+Enter over a selection that runs into the paragraph below", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "# head\n\ntext",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 3, to: 9 });
    editor.view.someProp("handleKeyDown", (handle) =>
      handle(
        editor.view,
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true })
      )
    );

    expect(serializeMarkdown(editor)).toBe("# he\n\n# xt");
  });

  it.each<[string, string, number, string]>([
    ["the line above text", "\\\ntext", 1, "# X\n\ntext"],
    ["the first of two blank lines", "\\\n\\\ntext", 1, "# X\n\ntext"],
    ["a line with text", "one  \ntwo", 1, "# Xone\n\ntwo"],
    ["a line that wraps in the file", "one\ntwo", 1, "# Xone\n\ntwo"],
    ["the second of two blank lines", "\\\n\\\ntext", 2, "# X\n\ntext"],
    ["a blank line between text", "a  \n\\\nb", 3, "a\n\n# X\n\nb"],
    ["the last line", "one  \ntwo", 5, "one\n\n# Xtwo"],
    ["the last line of a wrap", "one\ntwo", 5, "one\n\n# Xtwo"],
    ["the last line in a list item", "- a  \n  b", 5, "- a\n  # Xb"],
    ["a line in a quote", "> one  \n> two", 2, "> # Xone\n>\n> two"],
  ])(
    "should take only its own line when typed on %s",
    (_name, markdown, at, expected) => {
      const editor = new Editor({
        content: markdown,
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      editor.commands.setTextSelection(at);
      typeAt(editor, "# X");

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each<[string, string, number, string]>([
    ["after text on its line", "one  \ntwo", 8, "one  \ntwo# X"],
    [
      "on a line in a table cell",
      "| a |\n| - |\n| b<br>c |",
      13,
      "| a         |\n| --------- |\n| b<br># Xc |",
    ],
  ])("should stay text when typed %s", (_name, markdown, at, expected) => {
    const editor = new Editor({
      content: markdown,
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(at);
    typeAt(editor, "# X");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe(expected);
  });

  it("should give the paragraph back when a typed heading is undone with Backspace", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "one  \n\\\ntwo",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection(5);
    typeAt(editor, "# ");

    expect(editor.state.doc.childCount).toBe(3);

    pressBackspace(editor);
    typeAt(editor, "X");

    expect(serializeMarkdown(editor)).toBe("one  \n\\# X  \ntwo");
  });

  it("should take its level from the markers typed", ({ onTestFinished }) => {
    const editor = new Editor({
      content: "one  \ntwo",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection(5);
    typeAt(editor, "### ");

    expect(serializeMarkdown(editor)).toBe("one\n\n### two");
  });

  it.each<[string, number, string]>([
    ["first", 2, "## Xone\n\ntwo  \nthree"],
    ["middle", 6, "one\n\n## Xtwo\n\nthree"],
    ["last", 10, "one  \ntwo\n\n## Xthree"],
  ])(
    "should take only the %s line when the caret is on it",
    (_name, at, expected) => {
      const editor = new Editor({
        content: "one  \ntwo  \nthree",
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      editor.commands.setTextSelection(at);
      editor.commands.toggleHeading({ level: 2 });
      editor.commands.insertContentAt(
        editor.state.selection.$from.start(),
        "X"
      );

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each<[string, string, { from: number; to: number }, string]>([
    [
      "the caret's line beside an inline tag's text",
      "one  \ntwo <kbd>x</kbd> z  \nlast",
      { from: 15, to: 15 },
      "one\n\n## two <kbd>x</kbd> z\n\nlast",
    ],
    [
      "the caret's line after a code span that wraps",
      "`one\ntwo` z  \nlast",
      { from: 9, to: 9 },
      "## `one two` z\n\nlast",
    ],
    [
      "the caret's line in a list item",
      "1. a  \n   b\n2. c",
      { from: 5, to: 5 },
      "1. a\n   ## b\n2. c",
    ],
    [
      "each selected line out of a list whose next item cannot start with a heading",
      "1. a  \n   b\n2. c",
      { from: 5, to: 11 },
      "1. a\n\n## b\n\n## c",
    ],
    [
      "a callout's line in place and the list line below it out of its list",
      "> [!NOTE]\n> a\n\n- b",
      { from: 2, to: 9 },
      "> [!NOTE]\n>\n> ## a\n\n## b",
    ],
    [
      "a quoted line in place and the list lines on both sides out of their lists",
      "- a\n- b\n\n> c\n\n- d\n\ne",
      { from: 3, to: 21 },
      "## a\n\n## b\n\n> ## c\n\n## d\n\ne",
    ],
    [
      "nested list lines above a sibling that is not selected",
      "- a\n  - b\n  - c\n\nd",
      { from: 3, to: 8 },
      "## a\n\n## b\n\n- c\n\nd",
    ],
    [
      "the caret's list line and leave the list nested under it",
      "- a\n  - b",
      { from: 3, to: 3 },
      "## a\n\n- b",
    ],
    [
      "the first paragraph of a list item and leave the second in the list",
      "- a\n\n  b",
      { from: 3, to: 3 },
      "## a\n\n- b",
    ],
    [
      "a quoted line in place when the selection ends in a table in its quote",
      "> a\n>\n> | b   |\n> | --- |",
      { from: 2, to: 9 },
      "> ## a\n>\n> | b   |\n> | --- |",
    ],
    [
      "quoted list lines and the divider between them",
      "> - a\n>\n> ---\n>\n> - b",
      { from: 4, to: 13 },
      "## a\n\n---\n\n## b",
    ],
    [
      "quoted list lines and the table between them",
      "> - a\n>\n> | b   |\n> | --- |\n>\n> - c",
      { from: 4, to: 21 },
      "## a\n\n| b   |\n| --- |\n\n## c",
    ],
    [
      "a list line above a divider in its item",
      "- a\n\n  ---\n\nb",
      { from: 3, to: 10 },
      "## a\n\n---\n\n## b",
    ],
    [
      "a list line above a table in its item",
      "- a\n\n  | b   |\n  | --- |\n\nc",
      { from: 3, to: 18 },
      "## a\n\n| b   |\n| --- |\n\n## c",
    ],
    [
      "the selected line of a quoted list and leave the line above it",
      "> - a\n> - b\n\nc",
      { from: 9, to: 16 },
      "> - a\n\n## b\n\n## c",
    ],
    [
      "a line without moving the quoted table the selection ends in",
      "a\n\n> | b   |\n> | --- |\n> | c   |",
      { from: 1, to: 9 },
      "## a\n\n> | b   |\n> | --- |\n> | c   |",
    ],
    [
      "a quoted line in place when the selection ends in a table cell",
      "> a\n\n| b   |\n| --- |\n| c   |",
      { from: 2, to: 10 },
      "> ## a\n\n| b   |\n| --- |\n| c   |",
    ],
    [
      "the selected line above a selected heading",
      "one  \ntwo\n\n# head",
      { from: 5, to: 12 },
      "one\n\n## two\n\n## head",
    ],
    [
      "the selected line below a selected heading",
      "# head\n\none  \ntwo",
      { from: 2, to: 9 },
      "## head\n\n## one\n\ntwo",
    ],
    [
      "the selected line and the whole code block below it",
      "one  \ntwo\n\n```\na\nb\n```",
      { from: 5, to: 11 },
      "one\n\n## two\n\n## a b",
    ],
  ])("should take %s", (_name, markdown, selection, expected) => {
    const editor = new Editor({
      content: markdown,
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(selection);
    editor.commands.toggleHeading({ level: 2 });

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe(expected);
  });

  it.each<[string, string, { from: number; to: number }, string]>([
    ["list lines", "1. a  \n   b\n2. c", { from: 5, to: 11 }, "1. a\n\nb\n\nc"],
    [
      "a callout's line and the list line below it",
      "> [!NOTE]\n> a\n\n- b",
      { from: 2, to: 9 },
      "> [!NOTE]\n> a\n\nb",
    ],
    [
      "a quoted line above a table the selection ends in",
      "> a\n\n| b   |\n| --- |",
      { from: 2, to: 10 },
      "> a\n\n| b   |\n| --- |",
    ],
    [
      "a quoted line above a list item that holds another list",
      "> a\n\n- b\n  - c",
      { from: 2, to: 9 },
      "> a\n\nb\n\n- c",
    ],
  ])(
    "should turn %s back to text on a second toggle",
    (_name, markdown, selection, expected) => {
      const editor = new Editor({
        content: markdown,
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      editor.commands.setTextSelection(selection);
      editor.commands.toggleHeading({ level: 2 });
      editor.commands.toggleHeading({ level: 2 });

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it("should turn headings on both sides of a quote's edge back to text", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "> ## a\n\n## b",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 2, to: 7 });
    editor.commands.toggleHeading({ level: 2 });

    expect(serializeMarkdown(editor).trimEnd()).toBe("> a\n\nb");
  });

  it("should leave no empty paragraph for a break that ends the line", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "<p>one<br><br></p><p>two</p>",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection(2);
    editor.commands.toggleHeading({ level: 2 });

    expect(
      editor.state.doc.children.map((node) => [node.type.name, node.childCount])
    ).toStrictEqual([
      ["heading", 1],
      ["paragraph", 1],
    ]);
  });

  it("should take a whole code block", ({ onTestFinished }) => {
    const editor = new Editor({
      content: "```\none\ntwo\n```",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection(2);
    editor.commands.toggleHeading({ level: 2 });

    expect(serializeMarkdown(editor).trimEnd()).toBe("## one two");
  });

  it("should join the selected lines with a space", ({ onTestFinished }) => {
    const editor = new Editor({
      content: "one  \ntwo  \nthree",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 2, to: 6 });
    editor.commands.toggleHeading({ level: 2 });

    expect(serializeMarkdown(editor).trimEnd()).toBe("## one two\n\nthree");
  });
});

const TABLE = "| a | b |\n| --- | --- |\n| c | d |";

/** The table after a key at the end of `c`, the first cell under the header, and a typed `X`. */
const typeInCell = (markdown: string, key: KeyboardEventInit) => {
  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  editor.commands.setTextSelection(17);
  editor.view.someProp("handleKeyDown", (handle) =>
    handle(editor.view, new KeyboardEvent("keydown", key))
  );
  editor.commands.insertContent("X");

  const saved = serializeMarkdown(editor);

  editor.destroy();

  return saved;
};

describe("a table cell's one paragraph", () => {
  it("should move to the cell below on Enter", () => {
    expect(typeInCell(`${TABLE}\n| e | f |`, { key: "Enter" })).toBe(
      "| a   | b   |\n| --- | --- |\n| c   | d   |\n| X   | f   |"
    );
  });

  it("should add a row on Enter in the last row", () => {
    expect(typeInCell(TABLE, { key: "Enter" })).toBe(
      "| a   | b   |\n| --- | --- |\n| c   | d   |\n| X   |     |"
    );
  });

  it("should break the line on Shift+Enter", () => {
    expect(typeInCell(TABLE, { key: "Enter", shiftKey: true })).toBe(
      "| a      | b   |\n| ------ | --- |\n| c<br>X | d   |"
    );
  });

  it.each([
    [
      "a heading",
      (editor: Editor) => editor.commands.toggleHeading({ level: 2 }),
    ],
    ["a bullet list", (editor: Editor) => editor.commands.toggleBulletList()],
    ["a quote", (editor: Editor) => editor.commands.toggleBlockquote()],
    ["a code block", (editor: Editor) => editor.commands.toggleCodeBlock()],
  ])("should refuse %s", (_name, run) => {
    const editor = new Editor({
      content: TABLE,
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(17);

    const ran = run(editor);
    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(ran).toBeFalsy();
    expect(saved).toBe("| a   | b   |\n| --- | --- |\n| c   | d   |");
  });
});

describe("a selected divider", () => {
  it("should leave its quote when made a paragraph", ({ onTestFinished }) => {
    const editor = new Editor({
      content: "> a\n>\n> ---",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setNodeSelection(4);
    editor.commands.setParagraph();

    expect(serializeMarkdown(editor).trimEnd()).toBe("> a\n\n---");
  });
});

describe("block shortcuts around a table", () => {
  it("should make a list between two tables paragraphs", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "| a   |\n| --- |\n\n- b\n\n| c   |\n| --- |",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 4, to: 21 });

    expect(editor.state.selection.$from.node(-1).type.name).toBe("tableHeader");
    expect(editor.state.selection.$to.node(-1).type.name).toBe("tableHeader");

    editor.commands.setParagraph();

    expect(serializeMarkdown(editor).trimEnd()).toBe(
      "| a   |\n| --- |\n\nb\n\n| c   |\n| --- |"
    );
  });

  it("should not keep a line above it in a list when both are made paragraphs", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: "- a\n\n| b   |\n| --- |",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 3, to: 12 });

    expect(editor.state.selection.$to.node(-1).type.name).toBe("tableHeader");

    editor.commands.setParagraph();

    expect(serializeMarkdown(editor).trimEnd()).toBe("a\n\n| b   |\n| --- |");
  });

  it.each<[string, KeyboardEventInit]>([
    ["paragraph", { altKey: true, key: "0" }],
    ["heading", { altKey: true, key: "5" }],
    ["code block", { altKey: true, key: "c" }],
    ["numbered list", { key: "7", shiftKey: true }],
    ["bullet list", { key: "8", shiftKey: true }],
    ["task list", { key: "9", shiftKey: true }],
  ])("should keep it in its quote or list on the %s shortcut", (_name, key) => {
    const press = (markdown: string, from: number, to = from) => {
      const editor = new Editor({
        content: markdown,
        contentType: "markdown",
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      editor.commands.setTextSelection({ from, to });

      const cell = editor.state.selection.$to.node(-1).type.name;

      editor.view.someProp("handleKeyDown", (handle) =>
        handle(
          editor.view,
          new KeyboardEvent("keydown", { ...key, ctrlKey: true })
        )
      );

      const saved = serializeMarkdown(editor);

      editor.destroy();

      return [cell, saved];
    };

    expect(press("> | b   |\n> | --- |", 5)).toStrictEqual([
      "tableHeader",
      "> | b   |\n> | --- |",
    ]);
    expect(press("- a\n  | b   |\n  | --- |", 9)).toStrictEqual([
      "tableHeader",
      "- a\n  | b   |\n  | --- |",
    ]);
    expect(
      press("> | a   |\n> | --- |\n\n| b   |\n| --- |", 5, 16)
    ).toStrictEqual([
      "tableHeader",
      "> | a   |\n> | --- |\n\n| b   |\n| --- |",
    ]);
  });
});

describe("raw html", () => {
  it("should keep a block comment and an html block byte for byte", () => {
    expect(roundTrip("before\n\n<!-- a comment -->\n\nafter")).toBe(
      "before\n\n<!-- a comment -->\n\nafter"
    );
    expect(roundTrip('<div class="x">\n*not* markdown\n</div>\n\npara')).toBe(
      '<div class="x">\n*not* markdown\n</div>\n\npara'
    );
    expect(roundTrip("<!-- two trailing spaces -->  \n\nafter")).toBe(
      "<!-- two trailing spaces -->  \n\nafter"
    );
  });

  it("should keep inline tags and comments inside prose", () => {
    expect(roundTrip("press <kbd>Cmd</kbd> now <!-- why --> and a<br>b")).toBe(
      "press <kbd>Cmd</kbd> now <!-- why --> and a<br>b"
    );
    expect(roundTrip("<span>*x* `</span>` y</span> **z**")).toBe(
      "<span>*x* `</span>` y</span> **z**"
    );
    expect(roundTrip("<span>`` a ` </span> `` b</span> c")).toBe(
      "<span>`` a ` </span> `` b</span> c"
    );
    expect(roundTrip("<span>\\` x</span> y")).toBe("<span>\\` x</span> y");
    expect(roundTrip("a<span>&nbsp;</span>b\n\n<div>\nc&#160;d\n</div>")).toBe(
      "a<span>&nbsp;</span>b\n\n<div>\nc&#160;d\n</div>"
    );
  });

  it("should draw an image tag the editor can write back as an image", () => {
    const rendered = render(
      '<img src="x.png" alt="shot" width="300">\n\ntext <img src="y.png">'
    );

    expect(rendered.querySelector("pre[data-html]")).toBeNull();
    expect(rendered.querySelector("code[data-html]")).toBeNull();
    expect(
      [...rendered.querySelectorAll("img:not(.ProseMirror-separator)")].map(
        (image) => image.getAttribute("alt")
      )
    ).toStrictEqual(["shot", ""]);
  });

  it("should show raw html as code", () => {
    const rendered = render("<!-- note -->\n\ntext <kbd>k</kbd>");

    expect(rendered.querySelector("pre[data-html]")?.textContent).toBe(
      "<!-- note -->"
    );
    expect(rendered.querySelector("code[data-html]")?.textContent).toBe(
      "<kbd>k</kbd>"
    );
  });
});

describe("file markdown", () => {
  it("should serialize what the whole document would after edits to one block", () => {
    const editor = new Editor({
      content: "first\n\nsecond\n\nthird",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    expect(serializeMarkdown(editor)).toBe("first\n\nsecond\n\nthird");

    editor.commands.insertContentAt(
      editor.state.doc.child(0).nodeSize + 1,
      "re"
    );

    expect(serializeMarkdown(editor)).toBe("first\n\nresecond\n\nthird");

    // Emptying the first two paragraphs makes the second one read the
    // first, which is where a block's markdown depends on its neighbor.
    editor.commands.deleteRange({ from: 1, to: 6 });
    editor.commands.deleteRange({ from: 3, to: 11 });

    expect(editor.state.doc.childCount).toBe(3);
    expect(serializeMarkdown(editor)).toBe(editor.getMarkdown());
    expect(serializeMarkdown(editor)).toContain("&nbsp;");

    editor.destroy();
  });

  it("should write prose typed after a space without escapes", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    typeAt(editor, " 1 < 2 & snake_case");
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("1 < 2 & snake_case");
  });

  it("should write a heading typed after a space without escapes", () => {
    const editor = new Editor({
      content: "# ",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    typeAt(editor, " 1 < 2 & snake_case");
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("#  1 < 2 & snake_case");
  });
});

describe("strike input rule", () => {
  it("should strike a span typed with one tilde", () => {
    expect(typeInto("~organization~")).toBe("~~organization~~");
  });

  it("should strike a span typed with two tildes", () => {
    expect(typeInto("~~organization~~")).toBe("~~organization~~");
  });

  it("should strike a span typed mid-sentence", () => {
    expect(typeInto("drop ~this~ one")).toBe("drop ~~this~~ one");
  });

  it("should strike a span typed with one tilde after a word", () => {
    expect(typeInto("word~x~")).toBe("word~~x~~");
  });

  it("should strike a span typed with one tilde before a word", () => {
    expect(typeInto("~x~word")).toBe("~~x~~word");
  });

  it("should leave a tilde with no closer as typed", () => {
    expect(typeInto("takes ~5 minutes")).toBe("takes ~5 minutes");
  });

  it("should leave a closer that follows a space as typed", () => {
    expect(typeInto("~5 minutes ~")).toBe("~5 minutes ~");
  });
});

describe("callouts", () => {
  it("should render a callout's type above its body", () => {
    const quote = render("> [!WARNING]\n> body").querySelector("blockquote");

    expect(quote?.dataset.callout).toBe("warning");
    expect(quote?.querySelector("[data-callout-title]")).toHaveTextContent(
      "warning"
    );
    expect(quote?.querySelector("p")).toHaveTextContent("body");
  });

  it("should render a plain quote without a title", () => {
    const quote = render("> body").querySelector("blockquote");

    expect(quote?.querySelector("[data-callout-title]")).toBeNull();
  });

  it("should read a copied callout back without its title row", () => {
    const editor = new Editor({
      content: "",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    const copied = render("> [!TIP]\n> body").querySelector("blockquote");

    editor.commands.setContent(copied?.outerHTML ?? "");

    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("> [!TIP]\n> body");
  });

  it("should turn a quote into a callout when its marker is typed", () => {
    expect(typeInto("> [!tip] body")).toBe("> [!TIP]\n> body");
  });

  it("should change a callout's type when another marker is typed", () => {
    expect(typeInto("> [!tip] [!caution] body")).toBe("> [!CAUTION]\n> body");
  });

  it("should leave a marker typed outside a quote as text", () => {
    expect(typeInto("[!tip] body")).not.toMatch(/^>/u);
  });

  it("should turn a callout back into a quote, then lift it, on Backspace", () => {
    const editor = new Editor({
      content: "> [!NOTE]\n> body",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(2);
    pressBackspace(editor);
    const quote = serializeMarkdown(editor);

    pressBackspace(editor);
    const lifted = editor.state.doc.firstChild?.type.name;

    editor.destroy();

    expect([quote, lifted]).toStrictEqual(["> body", "paragraph"]);
  });

  it("should leave a marker typed in a quote's second paragraph as text", () => {
    const editor = new Editor({
      content: "> one\n>\n> two",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(7);
    typeAt(editor, "[!tip] ");
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("> one\n>\n> [!tip] two");
  });

  it("should keep a callout on Backspace at the start of its second paragraph", () => {
    const editor = new Editor({
      content: "> [!NOTE]\n> one\n>\n> two",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(7);
    pressBackspace(editor);
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown.trimEnd()).toBe("> [!NOTE]\n> one\n\ntwo");
  });

  it("should keep a callout whose first line is a typed, indented underline", () => {
    const editor = new Editor({
      content: "> [!NOTE]",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(2);
    typeAt(editor, "   ===");
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("> [!NOTE]\n>\n> ===");
  });

  it("should give back a marker just typed on Backspace", () => {
    const editor = new Editor({
      content: "> [!NOTE]\n> body",
      contentType: "markdown",
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    editor.commands.setTextSelection(2);
    typeAt(editor, "[!tip] ");
    pressBackspace(editor);
    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(markdown).toBe("> [!NOTE]\n> [!tip] body");
  });
});

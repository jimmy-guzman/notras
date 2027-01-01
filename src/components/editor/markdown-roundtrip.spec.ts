import { Editor, findChildren } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";

import { attachmentLink } from "@/lib/utils/attachments";

import { contentOf, converterOf, hasString } from "./attrs";
import {
  createEditorExtensions,
  fileMarkdown,
  rememberSources,
  serializeMarkdown,
} from "./extensions";

/**
 * The markdown round-trip contract: what goes into a file must come back
 * out unchanged (modulo canonical normalization) for every construct the
 * app supports. Files are the source of truth, so this IS the data-safety
 * test for the editor.
 */
function load(markdown: string) {
  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  // The markdown parser builds JSON and `Node.fromJSON` takes it on trust, so
  // an illegal doc reaches the view and throws on the first `contentMatchAt`.
  // Checking here is what makes every case below a schema test as well.
  editor.state.doc.check();

  return editor;
}

function roundtrip(markdown: string) {
  const editor = load(markdown);
  const output = serializeMarkdown(editor);

  editor.destroy();

  return output;
}

/** The src of every image a markdown string parses into, wherever it sits. */
function imageSources(markdown: string) {
  const editor = load(markdown);
  const sources: string[] = [];

  editor.state.doc.descendants((node) => {
    if (node.type.name === "image") {
      sources.push(String(node.attrs.src));
    }

    return true;
  });

  editor.destroy();

  return sources;
}

describe("line endings", () => {
  it.each([
    ["a carriage return and a line feed", "\r\n"],
    ["a carriage return", "\r"],
  ])("should read %s as a line feed", (_name, ending) => {
    const editor = load("");
    const converter = converterOf(editor);
    const markdown = "a\n\n\n\nb\n\n-\n  c\n\n> d\n> e";

    expect(converter.parse(markdown.replaceAll("\n", ending))).toStrictEqual(
      converter.parse(markdown)
    );

    editor.destroy();
  });
});

describe("deep nesting", () => {
  it.each([
    ["quotes", `${"> ".repeat(5000)}a`],
    ["emphasis", `${"*a _b ".repeat(1000)}a${" b_ a*".repeat(1000)}`],
  ])(
    "should save %s nested too deep to read as the file wrote them",
    (_name, deep) => {
      const markdown = `x\n\n${deep}\n\n*y*`;

      expect(roundtrip(markdown)).toBe(markdown);
    }
  );
});

describe("markdown round-trip", () => {
  it.each([
    "````markdown\n```ts\nconst value = 1;\n```\n````",
    "`````markdown\n````\n```\n&nbsp;\n`````",
    "```ts\n\nconst value = 1;\n\n\n```",
    "~~~lang`label\nconst value = 1;\n~~~\n\nafter",
    "~~~~~lang`label\n~~~~\n```ts\nconst value = 1;\n```\n~~~~~\n\nafter",
    "~~~lang`label\n\n~~~",
  ])(
    "should preserve code text and language across repeated saves: %s",
    (markdown) => {
      const editor = load(markdown);
      const before = editor.getJSON();
      const saved = serializeMarkdown(editor);

      editor.destroy();
      const reopened = load(saved);

      expect(reopened.getJSON()).toStrictEqual(before);
      expect(serializeMarkdown(reopened)).toBe(saved);

      reopened.destroy();
    }
  );

  it.each([
    ["heading", "# hello"],
    ["emphasis", "some **bold** and *italic* and ~~struck~~ text"],
    ["inline code", "run `pnpm dev` locally"],
    ["bold code", "**`--typeset-size`** sets the size"],
    ["italic code", "*`x`* leans"],
    ["struck code", "~~`x`~~ is gone"],
    ["linked code", "[`x`](https://example.com)"],
    ["code inside bold", "**bold `code` text**"],
    [
      "image label with a bracket",
      "![notes \\].png](attachments/notes%20%5D.png)",
    ],
    [
      "image label with two backslashes",
      "![back\\\\slash.png](attachments/x.png)",
    ],
    ["image title with a quote", '![a](attachments/x.png "say \\"hi\\"")'],
    [
      "link label with a bracket",
      "[report \\].pdf](attachments/report%20%5D.pdf)",
    ],
    ["link title with a quote", '[a](https://example.com "say \\"hi\\"")'],
    ["title with a backslash", '![a](attachments/x.png "back\\\\slash")'],
    [
      "image label with a backslash before a bracket",
      "![back\\\\\\].png](attachments/back%5C%5D.png)",
    ],
    ["bullet list", "- one\n- two"],
    ["ordered list", "1. first\n2. second"],
    ["nested bullet list", "- one\n  - nested"],
    ["nested ordered list", "1. first\n   1. nested"],
    ["blockquote", "> quoted"],
    ["link", "[notes](https://example.com)"],
    ["image with relative src", "![shot](attachments/x.png)"],
    ["image with an encoded src", "![shot](attachments/my%20shot.png)"],
    ["attachment link", "[my notes.pdf](attachments/my%20notes.pdf)"],
    ["image beside the note", "![shot](./shot.png)"],
    ["image up a folder", "![shot](../attachments/x.png)"],
    ["sized image", '<img src="attachments/x.png" alt="shot" width="300">'],
    [
      "sized image with a title",
      '<img src="attachments/x.png" alt="shot" title="t" width="300">',
    ],
    [
      "sized image inside prose",
      'before <img src="attachments/x.png" alt="shot" width="300"> after',
    ],
    [
      "sized image then a hard break",
      '<img src="attachments/x.png" alt="shot" width="300">\\\ntwo',
    ],
    ["file link beside the note", "[spec](docs/my%20spec.pdf)"],
    ["horizontal rule", "---"],
    ["hard break", "one  \ntwo"],
    ["wikilink", "see [[grocery list]] for details"],
    ["embed", "see ![[grocery list]] for details"],
    ["embed alone in its paragraph", "![[grocery list]]"],
    ["bang escaped before a wikilink", "see \\![[grocery list]] here"],
    ["literal tilde", "takes approx ~5 minutes"],
    ["literal underscore", "the snake_case name"],
    ["literal asterisk", "2 * 3 = 6"],
    ["literal bracket", "the [draft] copy"],
    ["escaped tilde a strike would eat", "\\~one\\~"],
    ["escaped asterisks emphasis would eat", "\\*one\\*"],
  ])("should round-trip %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["![[a]]", "embed"],
    ["\\![[a]]", "wikilink"],
  ])("should read %s as %s", (markdown, type) => {
    const editor = load(markdown);

    const types = findChildren(
      editor.state.doc,
      (node) => node.isAtom && !node.isText
    ).map(({ node }) => node.type.name);

    editor.destroy();

    expect(types).toStrictEqual([type]);
  });

  it.for([
    "**![[Atlas]]**",
    "*![[Atlas]]*",
    "~~![[Atlas]]~~",
    "**left![[Atlas]]right**",
  ])(
    "should keep embeds unmarked across saves of %s",
    (markdown, { onTestFinished }) => {
      const editor = load(markdown);

      onTestFinished(() => {
        editor.destroy();
      });

      const embeds = findChildren(
        editor.state.doc,
        (node) => node.type.name === "embed"
      );

      const before = editor.getJSON();
      const saved = serializeMarkdown(editor);

      expect(embeds).toHaveLength(1);
      expect(embeds[0]?.node.marks).toStrictEqual([]);

      editor.destroy();

      const reopened = load(saved);

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(reopened.getJSON()).toStrictEqual(before);
      expect(serializeMarkdown(reopened)).toBe(saved);
    }
  );

  it("should reopen the same document after formatting text around an embed", ({
    onTestFinished,
  }) => {
    const editor = load("left![[Atlas]]right");

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.setTextSelection({ from: 1, to: 11 });
    editor.commands.toggleBold();

    const formatted = editor.getJSON();
    const saved = serializeMarkdown(editor);

    editor.destroy();

    const reopened = load(saved);

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(reopened.getJSON()).toStrictEqual(formatted);
    expect(serializeMarkdown(reopened)).toBe(saved);
  });

  it("should canonicalize a single-tilde strike read from a file", () => {
    expect(roundtrip("~organization~")).toBe("~~organization~~");
  });

  it("should canonicalize a backslash hard break read from a file", () => {
    expect(roundtrip("one\\\ntwo")).toBe("one  \ntwo");
  });

  it("should keep a hard break inside a table cell as a br tag", () => {
    const editor = load("| a |\n| --- |\n| one<br>two |");
    const compact = serializeMarkdown(editor).replaceAll(/ +/gu, " ").trim();

    const breaks = findChildren(
      editor.state.doc,
      (node) => node.type.name === "hardBreak"
    );

    editor.destroy();

    expect(breaks).toHaveLength(1);
    expect(compact).toContain("| one<br>two |");
  });

  it.each(["\u2028", "\u2029"])(
    "should keep a line separator in a heading, a wikilink and a table cell: %j",
    (separator) => {
      const markdown = `# b${separator}c\n\n[[${separator}f]] g\n\n| a |\n| --- |\n| d${separator}e |`;

      expect(roundtrip(markdown).replaceAll(/ +/gu, " ").trim()).toBe(markdown);
    }
  );

  it("should write a block bare beside one that needs its backslash", () => {
    expect(
      roundtrip("the snake\\_case name\n\n![notes \\].png](notes.png)")
    ).toBe("the snake_case name\n\n![notes \\].png](notes.png)");
  });

  it("should keep the backslash that stops a reference definition and drop it from the block beside it", () => {
    expect(roundtrip("see \\[label\\]\n\n\\[label\\]: /url")).toBe(
      "see [label]\n\n\\[label\\]: /url"
    );
  });

  it.each([
    ["a bullet", "- a\n\n  0. b\n  1. c"],
    ["a numbered item", "1. a\n\n   5. b"],
    ["a task", "- [ ] a\n\n  5. b"],
    ["a second paragraph", "- a\n\n  b\n\n  5. c"],
    ["an empty bullet", "-\n  5. b"],
    ["an empty nested bullet", "- a\n\n  -\n    0. b"],
    ["an empty nested numbered item", "- a\n\n  1.\n     5. b"],
    ["an empty task", "- [ ] \n\n  5. b"],
    ["two empty paragraphs", "- a\n\n  &nbsp;\n\n  &nbsp;\n\n  5. b"],
  ])(
    "should keep a list that does not start at 1 nested under %s",
    (_name, markdown) => {
      const editor = load(markdown);
      const reopened = load(serializeMarkdown(editor));

      expect(reopened.getJSON()).toStrictEqual(editor.getJSON());

      editor.destroy();
      reopened.destroy();
    }
  );

  it("should keep a line break after a sized image in a table cell", () => {
    const markdown =
      '| a |\n| --- |\n| <img src="a.png" alt="" width="100"><br>two |';

    const compact = roundtrip(markdown).replaceAll(/ +/gu, " ").trim();

    expect(compact).toContain(
      '| <img src="a.png" alt="" width="100"><br>two |'
    );
  });

  it.each([
    ["before it", 3, "# C \uE000\\#"],
    ["after it", 4, "# C \\#\uE000"],
  ])(
    "should keep the # that ends a heading with the caret %s",
    (_name, position, marked) => {
      const editor = load("# C \\#");

      const caret = editor.state.apply(
        editor.state.tr.insertText("\uE000", position)
      ).doc;

      const saved = fileMarkdown(converterOf(editor), caret);

      editor.destroy();

      expect(saved).toBe(marked);
    }
  );

  it.each([
    ["a nested list that starts at 1", "- a\n  1. b"],
    ["a list under a paragraph outside an item", "a\n\n5. b"],
    ["a list under a heading in an item", "- a\n  # h\n  5. b"],
  ])("should add no blank line before %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.for<[string, string, JSONContent[], string]>([
    [
      "a divider under text",
      "listItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        { type: "horizontalRule" },
      ],
      "- a\n  \n  ---",
    ],
    [
      "a divider under a task's text",
      "taskItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        { type: "horizontalRule" },
      ],
      "- [ ] a\n  \n  ---",
    ],
    [
      "a list after an html block",
      "listItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        {
          content: [{ text: "<div>x</div>", type: "text" }],
          type: "htmlBlock",
        },
        {
          content: [
            {
              content: [
                { content: [{ text: "b", type: "text" }], type: "paragraph" },
              ],
              type: "listItem",
            },
          ],
          type: "bulletList",
        },
      ],
      "- a\n  <div>x</div>\n  \n  - b",
    ],
    [
      "a list after an empty paragraph",
      "listItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        { type: "paragraph" },
        {
          content: [
            {
              content: [
                { content: [{ text: "b", type: "text" }], type: "paragraph" },
              ],
              type: "listItem",
            },
          ],
          type: "bulletList",
        },
      ],
      "- a\n\n  \n  \n  - b",
    ],
    [
      "an empty paragraph that ends it",
      "listItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        { type: "paragraph" },
      ],
      "- a\n\n  &nbsp;",
    ],
    [
      "a quote after a quote",
      "listItem",
      [
        { content: [{ text: "a", type: "text" }], type: "paragraph" },
        {
          content: [
            { content: [{ text: "q", type: "text" }], type: "paragraph" },
          ],
          type: "blockquote",
        },
        {
          content: [
            { content: [{ text: "r", type: "text" }], type: "paragraph" },
          ],
          type: "blockquote",
        },
      ],
      "- a\n  > q\n  \n  > r",
    ],
  ])(
    "should keep %s in an item",
    ([, type, content, saved], { onTestFinished }) => {
      const editor = new Editor({
        content: {
          content: [
            {
              content: [{ content, type }],
              type: type === "taskItem" ? "taskList" : "bulletList",
            },
          ],
          type: "doc",
        },
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      const markdown = serializeMarkdown(editor);
      const reopened = load(markdown);

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(markdown).toBe(saved);
      expect(reopened.getJSON()).toStrictEqual(editor.getJSON());
    }
  );

  it.each([
    ["&#13;", " "],
    ["&#8232;", "\u2028"],
    ["&#8233;", "\u2029"],
  ])("should keep a table whole when a cell holds %s", (separator, saved) => {
    expect(roundtrip(`| h |\n| --- |\n| a${separator}b |\n| last |`)).toBe(
      `| h    |\n| ---- |\n| a${saved}b  |\n| last |`
    );
  });

  it.each([
    ["&#13;", " "],
    ["&#8232;", "\u2028"],
    ["&#8233;", "\u2029"],
  ])("should keep a heading whole when it holds %s", (separator, saved) => {
    expect(roundtrip(`# a${separator}b`)).toBe(`# a${saved}b`);
  });

  it.each([
    ["between paragraphs", "a\n\n###\n\nb"],
    ["at the start of a note", "#\n\na"],
    ["in a quote", "> a\n>\n> ##\n>\n> b"],
    ["in a list item", "- a\n  ###\n\n  b"],
  ])("should keep an empty heading %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["a line it wraps onto", "a\nb\n---", "## a b"],
    ["a hard break", "a  \nb\n===", "# a b"],
    ["a backslash break inside bold", "**a\\\nb**\n---", "## **a b**"],
  ])(
    "should save a setext heading with %s on one line",
    (_name, markdown, saved) => {
      expect(roundtrip(markdown)).toBe(saved);
    }
  );

  it("should read a hard break in a setext heading as a space", () => {
    const editor = load("a  \nb\n===");
    const text = editor.state.doc.firstChild?.textContent;

    editor.destroy();

    expect(text).toBe("a b");
  });

  it.each(["# C \\#", "# \\#", "### a \\##", "# C#", "# a # b"])(
    "should keep the # that ends the heading %s",
    (markdown) => {
      expect(roundtrip(markdown)).toBe(markdown);
    }
  );

  it.for<[string, JSONContent[], string]>([
    [
      "italic that runs into bold",
      [
        { marks: [{ type: "italic" }], text: "one ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "two",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: " three", type: "text" },
      ],
      "*one **two*** **three**",
    ],
    [
      "bold that runs into italic",
      [
        { marks: [{ type: "bold" }], text: "one ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "two",
          type: "text",
        },
        { marks: [{ type: "italic" }], text: " three", type: "text" },
      ],
      "**one *two*** *three*",
    ],
    [
      "strike that runs into bold",
      [
        { marks: [{ type: "strike" }], text: "one ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "strike" }],
          text: "two",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: " three", type: "text" },
      ],
      "~~one **two**~~ **three**",
    ],
    [
      "italic that runs into bold inside a word",
      [
        { marks: [{ type: "italic" }], text: "on", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "etw",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: "o", type: "text" },
      ],
      "*on**etw***__o__",
    ],
    [
      "bold that runs into italic inside a word",
      [
        { marks: [{ type: "bold" }], text: "on", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "etw",
          type: "text",
        },
        { marks: [{ type: "italic" }], text: "o", type: "text" },
      ],
      "**on*etw***_o_",
    ],
    [
      "italic that runs into bold ahead of a letter",
      [
        { marks: [{ type: "italic" }], text: "on", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "etw",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: "o", type: "text" },
        { text: "b c", type: "text" },
      ],
      "*on**etw***__o__&#x62; c",
    ],
    [
      "italic that runs into bold between two letters",
      [
        { text: "a", type: "text" },
        { marks: [{ type: "italic" }], text: "on", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "etw",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: "o", type: "text" },
        { text: "b c", type: "text" },
      ],
      "a*on**etw***__o__&#x62; c",
    ],
    [
      "bold inside a word",
      [
        { text: "x", type: "text" },
        { marks: [{ type: "bold" }], text: "a", type: "text" },
        { text: "y", type: "text" },
      ],
      "x**a**y",
    ],
    [
      "struck punctuation inside a word",
      [
        { text: "x", type: "text" },
        { marks: [{ type: "strike" }], text: "(a)", type: "text" },
        { text: "y", type: "text" },
      ],
      "&#x78;~~(a)~~&#x79;",
    ],
    [
      "italic inside a word that bold runs into",
      [
        { text: "x", type: "text" },
        { marks: [{ type: "italic" }], text: "a", type: "text" },
        { marks: [{ type: "bold" }], text: "b", type: "text" },
        { text: "y", type: "text" },
      ],
      "x*a***b**y",
    ],
    [
      "bold punctuation after a letter outside the basic plane",
      [
        { text: "\u{1D41A}", type: "text" },
        { marks: [{ type: "bold" }], text: "(a)", type: "text" },
      ],
      "&#x1d41a;**(a)**",
    ],
    [
      "bold punctuation after an emoji",
      [
        { text: "\u{1F600}", type: "text" },
        { marks: [{ type: "bold" }], text: "(a)", type: "text" },
      ],
      "\u{1F600}**(a)**",
    ],
    [
      "italic punctuation ahead of struck text",
      [
        { marks: [{ type: "italic" }], text: "(a)", type: "text" },
        { marks: [{ type: "strike" }], text: "b", type: "text" },
      ],
      "*(a)*~~&#x62;~~",
    ],
    [
      "italic that opens on punctuation around bold",
      [
        { marks: [{ type: "italic" }], text: ".", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "italic" }],
          text: "a",
          type: "text",
        },
        { marks: [{ type: "italic" }], text: "a.", type: "text" },
      ],
      "*.**a**a.*",
    ],
    [
      "bold code inside a word",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "a",
          type: "text",
        },
        { text: "y", type: "text" },
      ],
      "&#x78;**`a`**&#x79;",
    ],
    [
      "italic code inside a word",
      [
        {
          marks: [{ type: "italic" }, { type: "code" }],
          text: "a",
          type: "text",
        },
        { text: "y", type: "text" },
      ],
      "*`a`*&#x79;",
    ],
    [
      "struck code inside a word",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "strike" }, { type: "code" }],
          text: "a",
          type: "text",
        },
      ],
      "&#x78;~~`a`~~",
    ],
    [
      "bold brackets inside a word",
      [
        { text: "x", type: "text" },
        { marks: [{ type: "bold" }], text: "(a)", type: "text" },
        { text: "y", type: "text" },
      ],
      "&#x78;**(a)**&#x79;",
    ],
    [
      "bold code that opens with a space after a letter",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: " a",
          type: "text",
        },
        { text: " y", type: "text" },
      ],
      "&#x78;**` a`** y",
    ],
    [
      "two bold code spans inside words",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "foo",
          type: "text",
        },
        { text: "y and z", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "bar",
          type: "text",
        },
        { text: "w", type: "text" },
      ],
      "&#x78;**`foo`**&#x79; and &#x7a;**`bar`**&#x77;",
    ],
    [
      "two bold images inside words",
      [
        { text: "x", type: "text" },
        {
          attrs: { alt: "", src: "i.png" },
          marks: [{ type: "bold" }],
          type: "image",
        },
        { text: "y and z", type: "text" },
        {
          attrs: { alt: "", src: "i.png" },
          marks: [{ type: "bold" }],
          type: "image",
        },
        { text: "w", type: "text" },
      ],
      "&#x78;**![](i.png)**&#x79; and &#x7a;**![](i.png)**&#x77;",
    ],
    [
      "bold code on each side of a letter",
      [
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "q",
          type: "text",
        },
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "foo",
          type: "text",
        },
      ],
      "**`q`**&#x78;**`foo`**",
    ],
    [
      "italic code and bold code that each end inside a word",
      [
        { text: "a ", type: "text" },
        {
          marks: [{ type: "italic" }, { type: "code" }],
          text: "q",
          type: "text",
        },
        { text: "y ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "q",
          type: "text",
        },
        { text: "y", type: "text" },
        { marks: [{ type: "italic" }], text: "bar", type: "text" },
      ],
      "a *`q`*&#x79; **`q`**&#x79;*bar*",
    ],
    [
      "bold code on each side of a letter, after emphasis that ends in spaces",
      [
        { marks: [{ type: "bold" }], text: "one ", type: "text" },
        { text: "and ", type: "text" },
        { marks: [{ type: "italic" }], text: "two ", type: "text" },
        { text: "then ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "q",
          type: "text",
        },
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "foo",
          type: "text",
        },
      ],
      "**one** and *two* then **`q`**&#x78;**`foo`**",
    ],
    [
      "italic punctuation on each side of struck text",
      [
        { marks: [{ type: "italic" }], text: "(p)", type: "text" },
        { marks: [{ type: "strike" }], text: "x", type: "text" },
        { marks: [{ type: "italic" }], text: "(p)", type: "text" },
      ],
      "*(p)*~~&#x78;~~*(p)*",
    ],
    [
      "italic punctuation ahead of struck text, twice in a paragraph",
      [
        { marks: [{ type: "italic" }], text: "(a)", type: "text" },
        { marks: [{ type: "strike" }], text: "b", type: "text" },
        { text: " and ", type: "text" },
        { marks: [{ type: "italic" }], text: "(c)", type: "text" },
        { marks: [{ type: "strike" }], text: "d", type: "text" },
      ],
      "*(a)*~~&#x62;~~ and *(c)*~~&#x64;~~",
    ],
    [
      "bold beside italic punctuation ahead of struck text",
      [
        { marks: [{ type: "bold" }], text: "fine", type: "text" },
        { text: " then ", type: "text" },
        { marks: [{ type: "italic" }], text: "(a)", type: "text" },
        { marks: [{ type: "strike" }], text: "b", type: "text" },
      ],
      "**fine** then *(a)*~~&#x62;~~",
    ],
  ])(
    "should write %s with delimiters that read back",
    ([, content, saved], { onTestFinished }) => {
      const editor = new Editor({
        content: { content: [{ content, type: "paragraph" }], type: "doc" },
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      const markdown = serializeMarkdown(editor);
      const reopened = load(markdown);

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(markdown).toBe(saved);
      expect(serializeMarkdown(reopened)).toBe(saved);
      expect(signatureOf(reopened.state.doc)).toBe(
        signatureOf(editor.state.doc)
      );
      expect(emphasisOf(reopened.state.doc)).toStrictEqual(
        emphasisOf(editor.state.doc)
      );
    }
  );

  it.for<[string, string, string]>([
    ["a bullet", "- a\n\n  b\n- c", "- &nbsp;\n\n  b\n- c"],
    ["a numbered item", "1. a\n\n   b\n2. c", "1. &nbsp;\n\n   b\n2. c"],
  ])(
    "should keep the second paragraph in %s when the first is emptied",
    ([_name, markdown, expected], { onTestFinished }) => {
      const editor = load(markdown);

      onTestFinished(() => {
        editor.destroy();
      });

      editor.view.dispatch(editor.state.tr.delete(3, 4));

      const saved = serializeMarkdown(editor);
      const reopened = load(saved);

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(saved.trimEnd()).toBe(expected);
      expect(reopened.state.doc.firstChild?.toJSON()).toStrictEqual(
        editor.state.doc.firstChild?.toJSON()
      );
    }
  );

  it("should keep every item of a list whose numbers run past nine digits", () => {
    expect(roundtrip("999999998. a\n1. b\n1. c\n   - d")).toBe(
      "999999998. a\n999999999. b\n999999999. c\n           - d"
    );
  });

  it("should keep an empty numbered item", () => {
    expect(roundtrip("1. foo\n2. ")).toBe("1. foo\n2. ");
  });

  it.each([
    ["a bullet marker", "\\* not a bullet"],
    ["a thematic break", "\\_\\_\\_"],
    ["a dash thematic break", "\\---"],
    ["an equals setext underline", "para\n\\==="],
    ["a dash setext underline", "para\n\\---"],
    ["a thematic break in a callout", "> [!NOTE]\n>\n> \\---"],
    ["a heading", "\\# not a heading"],
    ["a dash bullet", "\\- not a bullet"],
    ["a plus bullet", "\\+ not a bullet"],
    ["a numbered item", "1\\. not a list"],
    ["a bullet before a tab", "\\-\tnot a bullet"],
    ["a heading before a tab", "\\#\tnot a heading"],
    ["a numbered item before a tab", "1\\.\tnot a list"],
    ["a table delimiter row", "a | b\n\\--- | ---"],
    ["a piped table delimiter row", "| a | b |\n\\| --- | --- |"],
  ])("should keep the backslash that stops %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it("should double a lone backslash in an image label", () => {
    expect(roundtrip("![back\\slash.png](attachments/x.png)")).toBe(
      "![back\\\\slash.png](attachments/x.png)"
    );
  });

  it("should keep the delimiters an image label holds as text", () => {
    expect(roundtrip("![\\_\\_init\\_\\_.py \\*a\\* \\`b\\`](x.png)")).toBe(
      "![\\_\\_init\\_\\_.py \\*a\\* \\`b\\`](x.png)"
    );
  });

  it.for<[string, JSONContent, string]>([
    ["paragraph", { type: "paragraph" }, "**a**"],
    ["heading", { attrs: { level: 2 }, type: "heading" }, "## **a**"],
  ])(
    "should not write the spaces that end a %s",
    ([, block, saved], { onTestFinished }) => {
      const editor = new Editor({
        content: {
          content: [
            {
              ...block,
              content: [
                { marks: [{ type: "bold" }], text: "a ", type: "text" },
              ],
            },
          ],
          type: "doc",
        },
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      expect(serializeMarkdown(editor)).toBe(saved);
    }
  );

  it("should drop the spaces and tabs that end a paragraph", () => {
    expect(roundtrip("para\n\\=== \t")).toBe("para\n\\===");
    expect(roundtrip("body\n\\:-:\t")).toBe("body\n\\:-:");
    expect(roundtrip("> [!NOTE]\n>\n> ===\t")).toBe("> [!NOTE]\n>\n> ===");
  });

  it("should drop backslashes beside an escaped dash in inline html", () => {
    expect(roundtrip("<kbd>a\\-b</kbd> snake\\_case")).toBe(
      "<kbd>a\\-b</kbd> snake_case"
    );
  });

  it("should reopen a valid document after bolding an image beside inline html", ({
    onTestFinished,
  }) => {
    const editor = load("a![](i.png)<kbd>x</kbd>b");

    editor.commands.selectAll();
    editor.commands.toggleBold();

    const saved = serializeMarkdown(editor);

    editor.destroy();

    const reopened = load(saved);

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(() => {
      reopened.state.doc.check();
    }).not.toThrow();
  });

  it("should extend bold from inline html over the text beside it", ({
    onTestFinished,
  }) => {
    const editor = load("**<kbd>a</kbd>** b");

    onTestFinished(() => {
      editor.destroy();
    });

    editor.commands.selectAll();
    editor.commands.toggleBold();

    expect(serializeMarkdown(editor)).toBe("**<kbd>a</kbd> b**");
  });

  it.for([
    ["between letters", "a![](i.png)b", 2, "&#x61;**![](i.png)**&#x62;"],
    ["after a letter", "a![](i.png) b", 2, "&#x61;**![](i.png)** b"],
    ["before a letter", "a ![](i.png)b", 3, "a **![](i.png)**&#x62;"],
    ["after italic text", "*a*![](i.png)", 2, "*&#x61;***![](i.png)**"],
  ] as const)(
    "should keep an image bold %s",
    ([, markdown, image, saved], { onTestFinished }) => {
      const editor = load(markdown);

      onTestFinished(() => {
        editor.destroy();
      });

      editor.commands.setNodeSelection(image);
      editor.commands.toggleBold();

      const reopened = load(serializeMarkdown(editor));

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(serializeMarkdown(editor)).toBe(saved);
      expect(reopened.getJSON()).toStrictEqual(editor.getJSON());
    }
  );

  it("should keep one-character inline html bold", ({ onTestFinished }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { text: "a ", type: "text" },
              {
                content: [{ text: "<", type: "text" }],
                marks: [{ type: "bold" }],
                type: "htmlInline",
              },
              { text: "b", type: "text" },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe("a **<**&#x62;");
  });

  it.for([
    "*a*~~**![](i.png)**~~",
    "**a**~~*![](i.png)*~~",
    "**![](i.png)***`b`*",
    "~~![](i.png)~~**b**",
    "~~![](i.png)~~*b*",
  ])(
    "should keep every mark on %s across a save",
    (markdown, { onTestFinished }) => {
      const editor = load(markdown);

      onTestFinished(() => {
        editor.destroy();
      });

      const reopened = load(serializeMarkdown(editor));

      onTestFinished(() => {
        reopened.destroy();
      });

      expect(reopened.getJSON()).toStrictEqual(editor.getJSON());
    }
  );

  it.for([
    ["a![](i.png)<kbd>x</kbd>b", undefined, "**a![](i.png)**<kbd>x</kbd>**b**"],
    ["a![](i.png)c", 3, "**a![](i.png)**&#x63;"],
    ["a![](i.png)![](j.png)b", undefined, "**a![](i.png)![](j.png)b**"],
    ["a![](i.png)`c`b", 3, "**a![](i.png)**`c`b"],
  ] as const)(
    "should end bold on %s where the bolded run ends",
    ([markdown, to, saved], { onTestFinished }) => {
      const editor = load(markdown);

      onTestFinished(() => {
        editor.destroy();
      });

      if (to === undefined) {
        editor.commands.selectAll();
      } else {
        editor.commands.setTextSelection({ from: 1, to });
      }

      editor.commands.toggleBold();

      expect(serializeMarkdown(editor)).toBe(saved);
    }
  );

  it("should write no stray delimiters for a bold struck image between text and a struck image", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { text: "a", type: "text" },
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "bold" }, { type: "strike" }],
                type: "image",
              },
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "strike" }],
                type: "image",
              },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const reopened = load(serializeMarkdown(editor));

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(reopened.state.doc.textContent).toBe("a");
  });

  it("should write no stray delimiters for a bold image before a struck one", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "bold" }],
                type: "image",
              },
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "strike" }],
                type: "image",
              },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const reopened = load(serializeMarkdown(editor));

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(reopened.state.doc.textContent).toBe("");
  });

  it.for<[string, JSONContent[], string]>([
    [
      "the bold text after bold code that follows a letter",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "a",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: " and more", type: "text" },
      ],
      "&#x78;**`a` and more**",
    ],
    [
      "bold code inside a word ahead of bold text",
      [
        { text: "x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "a",
          type: "text",
        },
        { text: "y and ", type: "text" },
        { marks: [{ type: "bold" }], text: "good", type: "text" },
      ],
      "&#x78;**`a`**&#x79; and **good**",
    ],
    [
      "bold that starts and ends on code inside a word",
      [
        { marks: [{ type: "bold" }], text: "good", type: "text" },
        { text: " x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "a",
          type: "text",
        },
        { marks: [{ type: "bold" }], text: " mid ", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "b",
          type: "text",
        },
        { text: "y", type: "text" },
      ],
      "**good** &#x78;**`a` mid `b`**&#x79;",
    ],
    [
      "bold code inside two words between other emphasis",
      [
        { marks: [{ type: "bold" }], text: "good", type: "text" },
        { text: " then x", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "foo",
          type: "text",
        },
        { text: "y and z", type: "text" },
        {
          marks: [{ type: "bold" }, { type: "code" }],
          text: "bar",
          type: "text",
        },
        { text: "w ", type: "text" },
        { marks: [{ type: "italic" }], text: "last", type: "text" },
      ],
      "**good** then &#x78;**`foo`**&#x79; and &#x7a;**`bar`**&#x77; *last*",
    ],
    [
      "bold on linked code inside a word",
      [
        { text: "x", type: "text" },
        {
          marks: [
            { attrs: { href: "https://e.com" }, type: "link" },
            { type: "bold" },
            { type: "code" },
          ],
          text: "a",
          type: "text",
        },
        { text: "y", type: "text" },
      ],
      "x[**`a`**](https://e.com)y",
    ],
  ])("should keep %s", ([, content, saved], { onTestFinished }) => {
    const editor = new Editor({
      content: { content: [{ content, type: "paragraph" }], type: "doc" },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe(saved);
  });

  it("should keep the bold on linked code that holds a backtick", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              {
                marks: [
                  { attrs: { href: "https://e.com" }, type: "link" },
                  { type: "bold" },
                  { type: "code" },
                ],
                text: "a`b",
                type: "text",
              },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe("[**``a`b``**](https://e.com)");
  });

  it("should keep the link on an image beside a bold image inside a word", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { text: "x", type: "text" },
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "bold" }],
                type: "image",
              },
              { text: "y and ", type: "text" },
              {
                attrs: { alt: "", src: "j.png" },
                marks: [{ attrs: { href: "https://e.com" }, type: "link" }],
                type: "image",
              },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe(
      "&#x78;**![](i.png)**&#x79; and [![](j.png)](https://e.com)"
    );
  });

  it("should keep bold code inside a word in a list", ({ onTestFinished }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              {
                content: [
                  {
                    content: [
                      { text: "x", type: "text" },
                      {
                        marks: [{ type: "bold" }, { type: "code" }],
                        text: "a",
                        type: "text",
                      },
                      { text: "y", type: "text" },
                    ],
                    type: "paragraph",
                  },
                ],
                type: "listItem",
              },
            ],
            type: "bulletList",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe("- &#x78;**`a`**&#x79;");
  });

  it("should keep bold and italic around an image that ends the bold", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { marks: [{ type: "bold" }], text: "a ", type: "text" },
              {
                attrs: { alt: "", src: "i.png" },
                marks: [{ type: "bold" }, { type: "italic" }],
                type: "image",
              },
              { text: " ", type: "text" },
              { marks: [{ type: "italic" }], text: "b", type: "text" },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const reopened = load(serializeMarkdown(editor));

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(reopened.getJSON()).toStrictEqual(editor.getJSON());
  });

  it.each([
    ["a paragraph", "`a\nb` c\nd", "`a\nb` c\n\nd"],
    ["a quote", "> `a\n> b` c\n> d", "> `a\n> b` c\n>\n> d"],
    ["a list item", "- `a\n  b` c\n  d", "- `a\n  b` c\n\n  d"],
    ["bold", "**`a\nb`** c\nd", "**`a\nb`** c\n\nd"],
    ["a line that opens it", "`\na b` c\nd", "`\na b` c\n\nd"],
    ["a line that closes it", "`a b\n` c\nd", "`a b\n` c\n\nd"],
  ])(
    "should keep the lines of a code span in %s when another line changes",
    (_name, markdown, expected) => {
      const editor = load(markdown);

      editor.commands.setTextSelection(
        Selection.atEnd(editor.state.doc).from - 1
      );
      editor.commands.splitBlock();

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each([
    ["an underscore", "`a\nb` x_y `c`\nd", "`a\nb` x_y `c`\n\nd"],
    ["brackets", "`a\nb` [x] `c`\nd", "`a\nb` [x] `c`\n\nd"],
    ["a lone backtick", "a \\` b\nx_y `c` d\ne", "a \\` b\nx_y `c` d\n\ne"],
    ["a backslash in code", "`a\n\\_b` x_y\nd", "`a\n\\_b` x_y\n\nd"],
    ["a marker escape in code", "`a\n\\- b` x_y\nd", "`a\n\\- b` x_y\n\nd"],
    ["a fence run in code", "`a\n``` b` x_y\nd", "`a\n``` b` x_y\n\nd"],
    [
      "a lone backtick on the code's own line",
      "a \\` x_y `c` d\ne",
      "a \\` x_y `c` d\n\ne",
    ],
    [
      "a backtick in a wikilink",
      "[[a`b]] x_y\nz_w `c` v_w\nd",
      "[[a`b]] x_y\nz_w `c` v_w\n\nd",
    ],
    [
      "a backtick in a tag",
      '<b title="`">x</b> x_y\nz_w `c` v_w\nd',
      '<b title="`">x</b> x_y\nz_w `c` v_w\n\nd',
    ],
    [
      "a backtick in the paragraph above",
      "> [[a`b]] x_y\n>\n> c `d` e_f\n> g",
      "> [[a`b]] x_y\n>\n> c `d` e_f\n>\n> g",
    ],
    ["bold code", "**`a\\_b`** x_y\nd", "**`a\\_b`** x_y\n\nd"],
    ["code in a list", "- `a\\_b` x_y\n  d", "- `a\\_b` x_y\n\n  d"],
    ["code in a quote", "> `a\\_b` x_y\n> d", "> `a\\_b` x_y\n>\n> d"],
    [
      "code in a heading",
      "> ## `a\\_b` x_y\n>\n> dd",
      "> ## `a\\_b` x_y\n>\n> d\n>\n> d",
    ],
    [
      "a fenced block",
      "> ```\n> a\\_b\n> ```\n>\n> x_y\n> d",
      "> ```\n> a\\_b\n> ```\n>\n> x_y\n>\n> d",
    ],
    ["a tag", '<b title="\\_">k</b> x_y\nd', '<b title="\\_">k</b> x_y\n\nd'],
    ["a wikilink", "[[a\\_b]] x_y\nd", "[[a\\_b]] x_y\n\nd"],
    [
      "an HTML block",
      "> <div>\\_</div>\n>\n> x_y\n> d",
      "> <div>\\_</div>\n>\n> x_y\n>\n> d",
    ],
    [
      "a link definition",
      "> [r]: <a\\_b>\n>\n> x_y\n> d",
      "> [r]: <a\\_b>\n>\n> x_y\n>\n> d",
    ],
  ])(
    "should add no backslash to prose beside what is written as typed: %s",
    (_name, markdown, expected) => {
      const editor = load(markdown);

      editor.commands.setTextSelection(
        Selection.atEnd(editor.state.doc).from - 1
      );
      editor.commands.splitBlock();

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each([
    ["one code span over two lines", "`a\nb` c", "## `a b` c"],
    ["two code spans that a line break parts", "`a`\\\n`b` c", "## `a` `b` c"],
  ])(
    "should write %s on one line in a heading",
    (_name, markdown, expected) => {
      const editor = load(markdown);

      editor.commands.setTextSelection({
        from: 1,
        to: Selection.atEnd(editor.state.doc).to,
      });
      editor.commands.toggleHeading({ level: 2 });

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each([
    ["a paragraph", "x", 2, "x`a\nb`"],
    [
      "a cell",
      "| head  |\n| ----- |\n| x |",
      15,
      "| head   |\n| ------ |\n| x`a b` |",
    ],
  ])(
    "should paste a copied code span over two lines whole into %s",
    (_name, markdown, at, expected) => {
      const copied = load("`a\nb` z");
      const editor = load(markdown);

      const { dom } = copied.view.serializeForClipboard(
        copied.state.doc.slice(1, 4)
      );

      editor.commands.setTextSelection(at);
      editor.view.pasteHTML(dom.innerHTML);

      const saved = serializeMarkdown(editor);

      copied.destroy();
      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it.each(["`c`\\| x_y", "`a\\_b` x_y"])(
    "should add no backslash to a cell that holds %s",
    (cell) => {
      expect(roundtrip(`| a |\n| - |\n| ${cell} |`)).toContain(`| ${cell} |`);
    }
  );

  it("should hold a code span pasted into a heading on one line", () => {
    const copied = load("`a\nb` z");
    const editor = load("## x");

    const { dom } = copied.view.serializeForClipboard(
      copied.state.doc.slice(1, 4)
    );

    editor.commands.setTextSelection(2);
    editor.view.pasteHTML(dom.innerHTML);

    const held = editor.state.doc.firstChild?.textContent;

    editor.commands.toggleHeading({ level: 2 });

    const saved = serializeMarkdown(editor);

    copied.destroy();
    editor.destroy();

    expect(held).toBe("xa b");
    expect(saved.trimEnd()).toBe("x`a b`");
  });

  it("should keep the other line breaks in code when one would open a block", () => {
    const editor = load("`a\nb` c `d\ne\nf`");

    editor.commands.insertContentAt(9, "- ");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe("`a\nb` c `d - e\nf`");
  });

  it("should keep an empty quote in a list when an item below it leaves", () => {
    const editor = load("- a\n\n  >\n- b");

    editor.commands.setTextSelection(Selection.atEnd(editor.state.doc).from);
    editor.commands.liftListItem("listItem");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe("- a\n  >\n\nb");
  });

  it("should paste two code spans that a line break parts as two", () => {
    const editor = load("x");

    editor.commands.setTextSelection(2);
    editor.view.pasteHTML("<p><code>a</code><br><code>b</code></p>");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe("x`a`  \n`b`");
  });

  it.each([
    ["a line break at both ends", "\na\n", "`  a  `"],
    ["a space and a line break", " a\n", "`  a  `"],
    ["a no-break space between line breaks", "\n\u00A0\n", "`  \u00A0  `"],
    ["only a line break", "\n", "`\n`"],
  ])("should keep the ends of code that holds %s", (_name, text, expected) => {
    const editor = load("");

    editor.commands.setContent({
      content: [
        {
          content: [{ marks: [{ type: "code" }], text, type: "text" }],
          type: "paragraph",
        },
      ],
      type: "doc",
    });

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved.trimEnd()).toBe(expected);
  });

  it.each([
    ["a list", "a\n\\- b", "`a - b`"],
    ["a heading", "a\n\\# b", "`a # b`"],
    ["a quote", "a\n\\> b", "`a > b`"],
    ["a divider", "a\n\\---\nb", "`a ---\nb`"],
    ["a list below a lone marker", "a\n\\+\nb\n\\- c", "`a\n+\nb - c`"],
  ])(
    "should write a space for a line break in code that would open %s",
    (_name, markdown, expected) => {
      const editor = load(markdown);

      editor.commands.selectAll();
      editor.commands.toggleCode();

      const saved = serializeMarkdown(editor);

      editor.destroy();

      expect(saved.trimEnd()).toBe(expected);
    }
  );

  it("should write a code span over a numbered line without a backslash", ({
    onTestFinished,
  }) => {
    const editor = load("a\n2\\. b\nc");

    editor.commands.selectAll();
    editor.commands.toggleCode();

    const saved = serializeMarkdown(editor);

    editor.destroy();

    const reopened = load(saved);

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(saved).toBe("`a\n2. b\nc`");
    expect(serializeMarkdown(reopened)).toBe(saved);
  });

  it("should keep a numbered line in an image label free of a backslash", ({
    onTestFinished,
  }) => {
    const editor = load("![a\n2. b](i.png)\n\\# caption");

    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertContent("z");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    const reopened = load(saved);

    onTestFinished(() => {
      reopened.destroy();
    });

    expect(saved).toBe("![a\n2. b](i.png)\n\\# captionz");
    expect(serializeMarkdown(reopened)).toBe(saved);
  });

  it("should drop the indent of a wrapped line that looks like a delimiter row", () => {
    expect(roundtrip("para\n    --- | ---")).toBe("para\n--- | ---");
  });

  it("should keep the escape that stops a delimiter row from being a table", () => {
    expect(roundtrip("body\n\\:-:")).toBe("body\n\\:-:");
  });

  it("should keep an escaped pipe above a delimiter row in one paragraph", () => {
    expect(roundtrip("a \\| b\n--- | ---")).toBe("a | b\n\\--- | ---");
  });

  it("should keep a table aligned when a cell opens with a block marker", () => {
    expect(roundtrip("| a |\n| - |\n| \\# x |")).toBe(
      "| a   |\n| --- |\n| # x |"
    );
  });

  it.each([
    ["angle brackets", "1 < 2 and a > b"],
    ["an arrow", "a -> b"],
    ["ampersands", "AT&T and R&D"],
    ["an angle bracket beside a code span", "`a < b` and a < b"],
    ["an ampersand in a link label", "[Q&A](https://example.com)"],
    ["an angle bracket in a list item", "- a < b"],
    ["an equals line", "==="],
    ["a numbered line inside a paragraph", "a\n2. b"],
    ["an aligned delimiter line that is not a table", "x\n:--- | ---"],
    ["a dash after a task box", "- [ ] - not a bullet"],
    ["a numbered line beside a backslash", "a\n2. b \\*c\\*"],
    ["a numbered line in inline html", "<kbd>a\n2. b</kbd> \\*c\\*"],
    [
      "a numbered line in inline html beside an escaped heading",
      "<kbd>a\n2. b</kbd>\n\\# c",
    ],
    ["a typed backslash in inline html", "<kbd>a\n2\\. b</kbd>"],
    [
      "a typed backslash in inline html beside another",
      "<kbd>a\n2\\. b</kbd> \\*c\\*",
    ],
    [
      "a numbered line beside an ampersand and a backslash",
      "AT&T \\*c\\*\n2. b",
    ],
    ["a line above a delimiter row of other width", "body\n|-|-|"],
    ["a pipe line above a narrower delimiter row", "a | b\n|-|"],
    ["a three-cell line above a two-cell delimiter row", "a|b|c\n|-|-|"],
    ["a delimiter row in a callout", "> [!NOTE]\n> |-|-|"],
    [
      "a numbered line beside an entity and a backslash",
      "&lt;div&gt; \\*c\\*\n2. b",
    ],
    ["an angle bracket beside icon glyphs", " \u{F0000} 1 < 2"],
    ["bold inline html", "**<kbd>a</kbd>** b"],
    ["inline html inside bold", "**a <kbd>b</kbd> c**"],
    ["inline html inside a link", "[<kbd>x</kbd> y](https://e.com)"],
    ["bold inline html in a heading", "# **<kbd>a</kbd>** b"],
    ["an image inside a link", "[![b](b.svg)](https://e.com)"],
    ["a bold image before a link", "**![](i.png)**[b](https://e.com)"],
    ["a bold image before a code span", "**![](i.png)**`b`"],
  ])("should write %s in prose as typed", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["only spaces", "x`  `y"],
    ["a space at the start", "x` a`y"],
    ["a space at the end", "x`a `y"],
    ["two spaces at each end", "x`  a  `y"],
    ["only spaces inside bold", "**x`  `y**"],
    ["only spaces inside a link", "[x`  `y](https://e.com)"],
    ["a backtick at each end", "x`` `a` ``y"],
    ["two spaces at each end in a table cell", "| x`  a  `y |\n| --------- |"],
  ])("should keep a code span that holds %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["linked code after it", "`a`[`b`](https://e.com)"],
    ["linked code before it", "[`a`](https://e.com)`b`"],
    ["linked code inside a sentence", "see `std::`[`Vec`](https://e.com) now"],
    ["code under another link", "[`a`](https://e.com)[`b`](https://f.com)"],
    ["bold code before linked code", "**`a`**[`b`](https://e.com)"],
    ["bold code after it", "`a`**`b`**"],
    ["italic code between two spans", "`a`*`b`*`c`"],
    ["bold code that holds edge spaces", "`x`**`  a  `**"],
  ])("should keep a code span apart from %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["a tag", "&lt;div&gt;"],
    ["an entity", "&amp;nbsp;"],
    ["a blockquote", "&gt; not a quote"],
  ])("should keep the entity that stops %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it("should read the backslash that text opens on beside a character reference", () => {
    const editor = load(String.raw`\\*x &amp; y`);
    const text = editor.state.doc.textContent;

    editor.destroy();

    expect(text).toBe(String.raw`\*x & y`);
  });

  it("should drop backslashes from a note that keeps its entities", () => {
    expect(roundtrip("snake\\_case\n\n&lt;div&gt;")).toBe(
      "snake_case\n\n&lt;div&gt;"
    );
  });

  it("should drop entities from a note that keeps its backslashes", () => {
    const markdown = "\\* not a bullet\n\n1 < 2";

    expect(roundtrip("\\* not a bullet\n\n1 &lt; 2")).toBe(markdown);
  });

  it("should keep raw html entities byte for byte beside a bare angle bracket", () => {
    const markdown =
      '<div>Tom &amp; Jerry</div>\n\n<span title="a &lt; b">x</span> and 1 < 2';

    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["table", "- | a |\n  |---|\n  | 1 |"],
    ["codeBlock", "- ```\n  code\n  ```"],
    ["blockquote", "- > quote"],
    ["bulletList", "-\n  - nested"],
    ["heading", "- # Title"],
  ])("should keep a %s that opens a list item inside it", (type, markdown) => {
    const saved = roundtrip(markdown);
    const reopened = load(saved);
    const item = reopened.state.doc.child(0).child(0);

    expect(item.type.name).toBe("listItem");
    expect(item.child(1).type.name).toBe(type);
    expect(serializeMarkdown(reopened)).toBe(saved);

    reopened.destroy();
  });

  it.each([
    ["a heading", "heading", "- # Title\n  more"],
    ["a code block", "codeBlock", "- ```\n  code\n  ```\n  more"],
    [
      "a code block under text",
      "codeBlock",
      "- a\n  ```\n  code\n  ```\n  more",
    ],
  ])(
    "should keep the text after %s in a tight item",
    (_name, type, markdown) => {
      const editor = load(markdown);
      const item = editor.state.doc.child(0).child(0);
      const before = editor.getJSON();
      const saved = serializeMarkdown(editor);

      expect(item.child(item.childCount - 2).type.name).toBe(type);
      expect(item.lastChild?.type.name).toBe("paragraph");
      expect(item.lastChild?.textContent).toBe("more");

      editor.destroy();

      const reopened = load(saved);

      expect(reopened.getJSON()).toStrictEqual(before);
      expect(serializeMarkdown(reopened)).toBe(saved);

      reopened.destroy();
    }
  );

  it.each([
    ["codeBlock", "1.\n   ```\n   code\n   ```", "1.\n   ```\n   code\n   ```"],
    ["codeBlock", "1. ```\n   code\n   ```", "1.\n   ```\n   code\n   ```"],
    ["blockquote", "1. > quote", "1.\n   > quote"],
  ])(
    "should keep a %s that opens a numbered item inside it: %j",
    (type, markdown, saved) => {
      const editor = load(markdown);
      const item = editor.state.doc.child(0).child(0);

      expect(item.child(1).type.name).toBe(type);
      expect(serializeMarkdown(editor)).toBe(saved);
      expect(roundtrip(saved)).toBe(saved);

      editor.destroy();
    }
  );

  it.each([
    ["a numbered item", "1. one\n   two"],
    ["a two-digit numbered item", "10. one\n    two"],
    ["a bullet", "- one\n  two"],
    ["a task", "- [ ] one\n  two"],
    ["a hard break in a task", "- [ ] one  \n  two"],
    ["a task nested under a numbered item", "1. a\n   - [ ] b\n     wrapped"],
    ["a loose task list", "- [ ] one\n\n  two\n- [x] three"],
  ])("should keep a wrapped line in %s as typed", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it("should keep a list that mixes tasks and bullets in three lists", () => {
    const editor = load("- [ ] a\n- plain\n- [x] c");

    const types = editor.state.doc.content.content.map(
      (node) => node.type.name
    );

    const saved = serializeMarkdown(editor);

    expect(types).toStrictEqual(["taskList", "bulletList", "taskList"]);
    expect(saved).toBe("- [ ] a\n\n- plain\n\n- [x] c");
    expect(roundtrip(saved)).toBe(saved);

    editor.destroy();
  });

  it.each([
    [
      "a numbered child as a sibling",
      "1. first\n  1. nested",
      ["orderedList"],
      2,
      "1. first\n2. nested",
    ],
    [
      "a bullet child as a new list",
      "1. one\n  - child",
      ["orderedList", "bulletList"],
      1,
      "1. one\n\n- child",
    ],
  ])(
    "should read and save %s at two spaces under a numbered item",
    (_name, markdown, types, items, saved) => {
      const editor = load(markdown);
      const { doc } = editor.state;

      expect(doc.content.content.map((node) => node.type.name)).toStrictEqual(
        types
      );
      expect(doc.child(0).childCount).toBe(items);
      expect(serializeMarkdown(editor)).toBe(saved);

      editor.destroy();
    }
  );

  it.each([
    ["nothing after the box", "- [ ]", false],
    ["a checked box alone", "- [x]", true],
    ["a space after the box", "- [ ] ", false],
  ])("should read %s as an empty task", (_name, markdown, checked) => {
    const editor = load(markdown);
    const item = editor.state.doc.child(0).child(0);

    expect(item.type.name).toBe("taskItem");
    expect(item.attrs.checked).toBe(checked);
    expect(item.textContent).toBe("");

    editor.destroy();
  });

  it.each([
    ["a nested list", "- [ ] \n  - nested", "bulletList"],
    ["a paragraph after a blank line", "- [x]\n\n  para", "paragraph"],
  ])("should read an empty task over %s as a task", (_name, markdown, type) => {
    const editor = load(markdown);
    const item = editor.state.doc.child(0).child(0);
    const saved = serializeMarkdown(editor);

    expect(item.type.name).toBe("taskItem");
    expect(item.child(0).textContent).toBe("");
    expect(item.child(1).type.name).toBe(type);
    expect(roundtrip(saved)).toBe(saved);

    editor.destroy();
  });

  it("should keep a checkbox after a number as text", () => {
    const editor = load("1. [ ] x");
    const item = editor.state.doc.child(0).child(0);

    expect(item.type.name).toBe("listItem");
    expect(item.textContent).toBe("[ ] x");
    expect(serializeMarkdown(editor)).toBe("1. [ ] x");

    editor.destroy();
  });

  it("should keep a table after a checkbox as text", () => {
    const markdown = "- [ ] | a |\n  |---|\n  | 1 |";
    const editor = load(markdown);
    const saved = serializeMarkdown(editor);

    expect(editor.state.doc.child(0).child(0).child(0).type.name).toBe(
      "paragraph"
    );
    expect(editor.state.doc.child(0).child(0).childCount).toBe(1);
    expect(saved).toBe(markdown);

    editor.destroy();
  });

  it.each([
    ["an abbreviation", "Mr. Smith went home"],
    ["a lettered list", "a. x\nb. y"],
    ["a roman list", "iv. x\nv. y"],
    ["a word before a period", "vs. the rest"],
  ])("should read %s as prose", (_name, markdown) => {
    const editor = load(markdown);

    expect(editor.state.doc.child(0).type.name).toBe("paragraph");
    expect(serializeMarkdown(editor)).toBe(markdown);

    editor.destroy();
  });

  it("should number items up from the first marker", () => {
    expect(roundtrip("1. a\n1. b\n1. c")).toBe("1. a\n2. b\n3. c");
    expect(roundtrip("3. a\n4. b")).toBe("3. a\n4. b");
    expect(roundtrip("0. a\n1. b")).toBe("0. a\n1. b");
  });

  it.each([
    ["a parenthesis list", "1) one\n2) two"],
    ["a wrapped line under a parenthesis", "1) one\n   two"],
    ["a bare parenthesis marker", "1)\n   ```\n   code\n   ```"],
    ["a parenthesis list nested under a period list", "1. a\n   1) b\n2. c"],
    ["a delimiter change that starts a new list", "1. a\n\n1) b"],
  ])("should keep the delimiter of %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it("should write a table cell's underscore as typed", () => {
    const compact = roundtrip("| a\\_b |\n| --- |\n| c |")
      .replaceAll(/ +/gu, " ")
      .trim();

    expect(compact).toContain("| a_b |");
  });

  it("should decide a block's escapes without a fence line in raw html before it", () => {
    const bare = "<div>\n```\n</div>\n\nsnake_case";

    expect(roundtrip("<div>\n```\n</div>\n\nsnake\\_case")).toBe(bare);
    expect(roundtrip(bare)).toBe(bare);
  });

  it("should parse a dropped attachment whose name has spaces as an image", () => {
    const markdown = attachmentLink(
      "attachments/Screenshot 2026-08-26 at 6.25.40 AM.png",
      "note.md"
    );

    expect(imageSources(markdown)).toStrictEqual([
      "attachments/Screenshot%202026-08-26%20at%206.25.40%20AM.png",
    ]);
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it("should keep an angle-bracket image destination loadable after a save", () => {
    const saved = roundtrip("![a](<attachments/my shot.png>)");

    expect(saved).toBe("![a](attachments/my%20shot.png)");
    expect(imageSources(saved)).toStrictEqual(["attachments/my%20shot.png"]);
  });

  it.each([
    ["alone in its block", "![a](attachments/x.png)"],
    ["after text on the same line", "text ![a](attachments/x.png)"],
    ["before text on the same line", "![a](attachments/x.png) text"],
    ["after a hard break", 'text  \n![a](attachments/x.png "Title")'],
    ["inside a list item", "- item ![a](attachments/x.png)"],
    ["inside a task item", "- [ ] item ![a](attachments/x.png)"],
    ["inside a table cell", "| a |\n| --- |\n| ![a](attachments/x.png) |"],
    ["inside a blockquote", "> ![a](attachments/x.png)"],
    [
      "whose label holds a backslash before a bracket",
      "![back\\\\\\].png](attachments/x.png)",
    ],
  ])("should parse an image %s", (_name, markdown) => {
    expect(imageSources(markdown)).toContain("attachments/x.png");
  });

  it("should keep an angle-bracket link destination loadable after a save", () => {
    const saved = roundtrip("[my notes.pdf](<attachments/my notes.pdf>)");

    expect(saved).toBe("[my notes.pdf](attachments/my%20notes.pdf)");
    expect(roundtrip(saved)).toBe(saved);
  });

  it("should normalize a non-ascii destination on save", () => {
    expect(roundtrip("[a](https://ex.com/café)")).toBe(
      "[a](https://ex.com/caf%C3%A9)"
    );
  });

  it("should round-trip task lists with checked state", () => {
    const markdown = "- [ ] todo\n\n- [x] done";
    const output = roundtrip(markdown);

    expect(output).toContain("[ ] todo");
    expect(output).toContain("[x] done");
  });

  it("should round-trip a bullet list nested under a task item", () => {
    const markdown = "- [ ] better command palette\n  - organization";

    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    " ```js\n x\n ```",
    "  ```js\n  x\n  ```",
    "   ~~~js\n   x\n   ~~~",
    ">   ```js\n>   x\n>   ```",
    "- a\n\n    ```js\n    x\n    ```",
  ])("should keep the code of an indented fence: %s", (markdown) => {
    const editor = load(markdown);

    const blocks = findChildren(
      editor.state.doc,
      (node) => node.type.name === "codeBlock"
    ).map(({ node }) => [String(node.attrs.language), node.textContent]);

    editor.destroy();

    expect(blocks).toStrictEqual([["js", "x"]]);
  });

  it("should round-trip fenced code with language", () => {
    const markdown = "```ts\nconst a = 1;\n```";

    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.for([
    {
      markdown:
        '````markdown\n# example\n\n```ts\nconst question = "what changed?";\n```\n````\n\nafter the block\n\n```\nplain code\n```',
      name: "a nested three-backtick fence followed by prose and code",
    },
    {
      markdown:
        "`````markdown\n````markdown\n```ts\nconst a = 1;\n```\n````\n`````\n\nafter the block",
      name: "multiple levels of nested fences",
    },
    {
      markdown: "~~~markdown\n```ts\nconst a = 1;\n```\n~~~\n\nafter the block",
      name: "a tilde fence containing backticks",
    },
    {
      markdown: "````\n```\n\n````\n\nafter the block",
      name: "a plain block ending with a fence and a blank line",
    },
    {
      markdown:
        "> ````markdown\n> ```ts\n> const a = 1;\n> ```\n> ````\n\nafter the quote",
      name: "a nested fence inside a blockquote",
    },
    {
      markdown:
        "- example\n\n  ````markdown\n  ```ts\n  const a = 1;\n  ```\n  ````\n\nafter the list",
      name: "a nested fence inside a list",
    },
    {
      markdown: "```text\n\n```\n\nafter the block",
      name: "an empty labeled block",
    },
  ])(
    "should preserve $name across saves",
    ({ markdown }, { onTestFinished }) => {
      const before = load(markdown);
      onTestFinished(() => {
        before.destroy();
      });
      const saved = serializeMarkdown(before);
      const after = load(saved);
      onTestFinished(() => {
        after.destroy();
      });

      expect(after.getJSON()).toStrictEqual(before.getJSON());
      expect(serializeMarkdown(after)).toBe(saved);
    }
  );

  it("should round-trip tables (cells pad to a canonical width)", () => {
    const markdown = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    const compact = roundtrip(markdown).replaceAll(/ +/gu, " ").trim();

    expect(compact).toContain("| a | b |");
    expect(compact).toContain("| 1 | 2 |");
  });

  it("should be stable: serializing twice yields the same text", () => {
    const markdown =
      "# doc\n\n- [x] task\n\n> quote\n\n```ts\nconst a = 1;\n```\n\n[[wiki]] and [link](https://a.b)";

    const once = roundtrip(markdown);
    const twice = roundtrip(once);

    expect(twice).toBe(once);
  });

  it("should write adjacent tables one blank line apart, the same on every save", () => {
    const once = roundtrip("| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |");

    expect(once).toBe("| a   |\n| --- |\n| 1   |\n\n| b   |\n| --- |\n| 2   |");
    expect(roundtrip(once)).toBe(once);
  });

  it.each([
    "| a |\n|---|\n| 1 |\n\nprose",
    "- para\n\n  | a |\n  |---|\n  | 1 |\n- next",
    "> | a |\n> |---|\n> | 1 |",
    "> quote\n>\n> | a |\n> |---|\n> | 1 |",
  ])("should keep a table where it sits after one save of %j", (markdown) => {
    const once = roundtrip(markdown);

    expect(once).toContain("| --- |");
    expect(once.startsWith("\n")).toBeFalsy();
    expect(roundtrip(once)).toBe(once);
  });

  it("should never leak nbsp entities into files", () => {
    const markdown =
      "| a | b |\n| --- | --- |\n|  | 2 |\n\nparagraph\n\n- [ ] task";

    const output = roundtrip(markdown);

    expect(output).not.toContain("&nbsp;");
    expect(output).not.toContain("&#160;");
  });

  it("should keep nbsp entities that are the author's code, not ours", () => {
    expect(roundtrip("use `&nbsp;` for a hard space")).toBe(
      "use `&nbsp;` for a hard space"
    );
    expect(roundtrip("```html\n<p>a&nbsp;b</p>\n<p>c&#160;d</p>\n```")).toBe(
      "```html\n<p>a&nbsp;b</p>\n<p>c&#160;d</p>\n```"
    );
  });
});

/** A note opened from a file, the way the editor component opens one. */
function open(markdown: string) {
  const editor = load(markdown);

  rememberSources(converterOf(editor), editor.state.doc, markdown);

  return editor;
}

describe("image tags", () => {
  it("should read a sized image with a space after it as an image", () => {
    const editor = load('<img src="a.png" alt="" width="100"> ');

    expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe("image");

    editor.destroy();
  });

  it("should parse a sized image tag alone on its line as an image with its width", () => {
    const editor = load('<img src="attachments/x.png" alt="shot" width="300">');
    const image = editor.state.doc.firstChild?.firstChild;

    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(image?.type.name).toBe("image");
    expect(image?.attrs).toMatchObject({
      alt: "shot",
      src: "attachments/x.png",
      title: null,
      width: 300,
    });

    editor.destroy();
  });

  it("should parse an image tag inside prose with its alt decoded", () => {
    const editor = load(
      'before <img src="attachments/x.png" alt="a &quot;b&quot;" width="300"> after'
    );

    const image = editor.state.doc.firstChild?.child(1);

    expect(image?.type.name).toBe("image");
    expect(image?.attrs).toMatchObject({ alt: 'a "b"', width: 300 });

    editor.destroy();
  });

  it.each([
    ["a style attribute", '<img src="x.png" style="width: 1px">'],
    ["a height", '<img src="x.png" height="200">'],
    ["a text line after the tag", '<img src="x.png">\ncaption'],
  ])("should keep an image tag with %s as code", (_name, markdown) => {
    const editor = load(markdown);

    expect(editor.state.doc.firstChild?.type.name).toBe("htmlBlock");
    expect(roundtrip(markdown)).toBe(markdown);

    editor.destroy();
  });

  it("should write an image as a tag once it has a width and as markdown once it has none", () => {
    const editor = load("![shot](attachments/x.png)");

    editor.commands.setNodeSelection(1);
    editor.commands.updateAttributes("image", { width: 240 });

    expect(serializeMarkdown(editor)).toBe(
      '<img src="attachments/x.png" alt="shot" width="240">'
    );

    editor.commands.setNodeSelection(1);
    editor.commands.updateAttributes("image", { width: null });

    expect(serializeMarkdown(editor)).toBe("![shot](attachments/x.png)");

    editor.destroy();
  });

  it("should write the alt with its quotes escaped", () => {
    const editor = load('![a "b"](attachments/x.png)');

    editor.commands.setNodeSelection(1);
    editor.commands.updateAttributes("image", { width: 240 });

    expect(serializeMarkdown(editor)).toBe(
      '<img src="attachments/x.png" alt="a &quot;b&quot;" width="240">'
    );

    editor.destroy();
  });

  it("should keep an unsized image tag as written when text is typed beside it", () => {
    const editor = open('<img src="attachments/x.png" alt="shot">');

    editor.commands.insertContentAt(1, "x");

    expect(serializeMarkdown(editor)).toBe(
      'x<img src="attachments/x.png" alt="shot">'
    );

    editor.destroy();
  });
});

const WRITTEN_ELSEWHERE = [
  ["star bullets", "* one\n* two"],
  ["plus bullets", "+ one\n+ two"],
  ["a loose list", "- one\n\n- two"],
  ["underscore bold", "__bold__ text"],
  ["underscore emphasis", "_em_ text"],
  ["a single-tilde strike", "~gone~"],
  ["a backslash break", "one\\\ntwo"],
  ["a setext heading", "Title\n====="],
  ["a closed heading", "## Title ##"],
  ["a star rule", "***"],
  ["a tilde fence", "~~~js\nx\n~~~"],
  ["a long fence", "````js\nx\n````"],
  ["an indented fence", "  ```js\n  x\n  ```"],
  ["an indented tilde fence", "   ~~~\n   x\n   ~~~"],
  ["an unpadded table", "|a|b|\n|-|-|\n|1|2|"],
  ["a table without outer pipes", "a | b\n--- | ---\n1 | 2"],
  ["a four-space nested list", "- one\n    - child"],
  ["a tab-indented nested list", "- one\n\t- child"],
  ["repeated numbering", "1. a\n1. b\n1. c"],
  ["a two-space child under a numbered item", "1. first\n  1. nested"],
  ["an uppercase task", "- [X] done"],
  ["an autolink", "<https://a.b>"],
  ["a bare url", "see https://a.b now"],
  ["a lazy quote", "> one\ntwo"],
  ["a quote without a space", ">one"],
  ["a heading directly over text", "# h\npara"],
  ["an entity", "a &amp; b"],
  ["an escaped star", "2 \\* 3"],
  ["an unsized image tag", '<img src="attachments/x.png" alt="shot">'],
  ["an image tag with a height", '<img src="x.png" height="200">'],
  ["a lowercase callout", "> [!note]\n> body"],
  ["a callout with a blank line under its marker", "> [!NOTE]\n>\n> body"],
] as const;

describe("markdown the user did not touch", () => {
  it.each(WRITTEN_ELSEWHERE)(
    "should save %s as written when nothing was edited",
    (_name, markdown) => {
      const editor = open(markdown);

      expect(serializeMarkdown(editor)).toBe(markdown);

      editor.destroy();
    }
  );

  it.each(WRITTEN_ELSEWHERE)(
    "should save %s as written when another block was edited",
    (_name, markdown) => {
      const editor = open(`first\n\n${markdown}\n\nlast\n`);

      editor.commands.insertContentAt(1, "x");

      expect(serializeMarkdown(editor)).toBe(`xfirst\n\n${markdown}\n\nlast\n`);

      editor.destroy();
    }
  );

  it("should keep the blank line that opens a note and the newline that ends it", () => {
    const editor = open("\n# title\n\ntext\n");

    expect(serializeMarkdown(editor)).toBe("\n# title\n\ntext\n");

    editor.destroy();
  });

  it("should keep the newline that ends a note closing on a code block", () => {
    const editor = open("first\n\n```\ncode\n```\n");

    editor.commands.insertContentAt(1, "x");

    expect(serializeMarkdown(editor)).toBe("xfirst\n\n```\ncode\n```\n");

    editor.destroy();
  });

  it("should keep the blank lines that end a note after a list", () => {
    const editor = open("first\n\n* one\n\n\n\n");

    editor.commands.insertContentAt(1, "x");

    expect(serializeMarkdown(editor)).toBe("xfirst\n\n* one\n\n\n\n");

    editor.destroy();
  });

  it("should keep the newline that ends a note when its closing list gains an item", () => {
    const editor = open("a\n\n* one\n");

    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 6);
    editor.commands.splitListItem("listItem");
    editor.commands.insertContent("two");

    expect(serializeMarkdown(editor)).toBe("a\n\n* one\n* two\n");

    editor.destroy();
  });

  it("should end a note on the newline it had after a new closing code block", () => {
    const editor = open("a\n");

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      content: [{ text: "x", type: "text" }],
      type: "codeBlock",
    });

    expect(serializeMarkdown(editor)).toBe("a\n\n```\nx\n```\n");

    editor.destroy();
  });

  it("should end a note with no newline on a new closing code block", () => {
    const editor = open("a");

    editor.commands.insertContentAt(editor.state.doc.content.size, {
      content: [{ text: "x", type: "text" }],
      type: "codeBlock",
    });

    expect(serializeMarkdown(editor)).toBe("a\n\n```\nx\n```");

    editor.destroy();
  });

  it("should keep the blank lines that end a note when its last paragraph becomes a heading", () => {
    const editor = open("a\n\n\n\n");

    editor.chain().setTextSelection(1).setNode("heading", { level: 1 }).run();

    expect(serializeMarkdown(editor)).toBe("# a\n\n\n\n");

    editor.destroy();
  });

  it("should keep the newline that ends a note when a closing blank line after a list is deleted", () => {
    const editor = open("- one\n\n\n\n");
    const { doc } = editor.state;

    editor.commands.deleteRange({
      from: doc.content.size - (doc.lastChild?.nodeSize ?? 0),
      to: doc.content.size,
    });

    expect(serializeMarkdown(editor)).toBe("- one\n");

    editor.destroy();
  });

  it("should keep every blank line left after a list when one of them is deleted", () => {
    const editor = open("- one\n\n\n\n\n\n");
    const { doc } = editor.state;

    editor.commands.deleteRange({
      from: doc.content.size - (doc.lastChild?.nodeSize ?? 0),
      to: doc.content.size,
    });
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.state.doc.childCount).toBe(editor.state.doc.childCount);

    editor.destroy();
    reopened.destroy();
  });

  it("should separate a new block from the ones around it with a blank line", () => {
    const editor = open("# h\npara\n");

    editor.commands.insertContentAt(editor.state.doc.child(0).nodeSize, {
      content: [{ text: "new", type: "text" }],
      type: "paragraph",
    });

    expect(serializeMarkdown(editor)).toBe("# h\n\nnew\n\npara\n");

    editor.destroy();
  });

  it("should write indented code as a fence", () => {
    const editor = open("para\n\n    code\n");

    expect(serializeMarkdown(editor)).toBe("para\n\n```\ncode\n```\n");

    editor.destroy();
  });

  it("should keep a reference link and its definition when another block is edited", () => {
    const editor = open("[a][r]\n\n* one\n\n[r]: https://a.b\n");

    editor.commands.insertContentAt(
      editor.state.doc.child(0).nodeSize + 3,
      "x"
    );

    expect(serializeMarkdown(editor)).toBe(
      "[a][r]\n\n* xone\n\n[r]: https://a.b\n"
    );

    editor.destroy();
  });

  it("should keep the reference form when the link text is edited", () => {
    const editor = open("[a][r]\n\n[r]: https://a.b\n");

    editor.commands.insertContentAt(2, "b");

    expect(serializeMarkdown(editor)).toBe("[ab][r]\n\n[r]: https://a.b\n");

    editor.destroy();
  });

  it("should keep a definition nothing references", () => {
    const editor = open('text\n\n[r]: https://a.b "title"\n');

    editor.commands.insertContentAt(1, "x");

    expect(serializeMarkdown(editor)).toBe(
      'xtext\n\n[r]: https://a.b "title"\n'
    );

    editor.destroy();
  });

  it("should keep a repeated definition and resolve the label to the first", () => {
    const editor = open(
      "[a][r]\n\n[r]: https://first.b\n\n[r]: https://second.b\n"
    );

    editor.commands.insertContentAt(1, "x");

    expect(editor.getHTML()).toContain('href="https://first.b"');
    expect(serializeMarkdown(editor)).toBe(
      "[xa][r]\n\n[r]: https://first.b\n\n[r]: https://second.b\n"
    );

    editor.destroy();
  });

  it("should keep collapsed and shortcut reference links when another block is edited", () => {
    const editor = open("first\n\n[r][] and [r]\n\n[r]: https://a.b\n");

    editor.commands.insertContentAt(1, "x");

    expect(editor.getHTML()).toContain('<a href="https://a.b">r</a> and');
    expect(serializeMarkdown(editor)).toBe(
      "xfirst\n\n[r][] and [r]\n\n[r]: https://a.b\n"
    );

    editor.destroy();
  });

  it("should write the link inline and keep the definition when its paragraph is split", () => {
    const editor = open("one [a][r]\n\n[r]: https://a.b\n");

    editor.commands.setTextSelection(5);
    editor.commands.splitBlock();

    expect(serializeMarkdown(editor)).toBe(
      "one\n\n[a](https://a.b)\n\n[r]: https://a.b\n"
    );

    editor.destroy();
  });

  it("should keep a definition inside a list item the serializer writes", () => {
    const editor = open("- one\n\n  [r]: https://a.b\n- two\n\n[a][r]\n");

    editor.commands.setTextSelection(3);
    editor.commands.toggleOrderedList();
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.getHTML()).toBe(
      '<ol><li><p>one</p><pre data-definition="">[r]: https://a.b</pre></li><li><p>two</p></li></ol><p><a href="https://a.b">a</a></p>'
    );

    editor.destroy();
    reopened.destroy();
  });

  it("should turn a reference link into the file's text when its definition is deleted", () => {
    const editor = open("[a][r]\n\n[r]: https://a.b\n");
    const from = editor.state.doc.child(0).nodeSize;

    editor.commands.deleteRange({
      from,
      to: from + editor.state.doc.child(1).nodeSize,
    });

    expect(editor.getHTML()).toBe("<p>[a][r]</p>");
    expect(serializeMarkdown(editor)).toBe("[a][r]\n");

    editor.destroy();
  });

  it("should point a reference link at its definition's new destination", () => {
    const editor = open("[a][r]\n\n[r]: https://a.b\n");

    editor.commands.insertContentAt(
      editor.state.doc.child(0).nodeSize + "[r]: https://a.b".length + 1,
      "x"
    );
    editor.commands.insertContentAt(2, "b");

    expect(editor.getHTML()).toContain('href="https://a.bx"');
    expect(serializeMarkdown(editor)).toBe("[ab][r]\n\n[r]: https://a.bx\n");

    editor.destroy();
  });

  it("should escape typed brackets that would resolve against a definition", () => {
    const editor = open("text\n\n[r]: https://a.b\n");

    editor.commands.insertContentAt(5, "[r]");
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.getHTML()).toContain("<p>text[r]</p>");

    editor.destroy();
    reopened.destroy();
  });

  it("should escape a typed bang that would turn a link into an image", () => {
    const editor = open("see [a](https://a.b)");

    editor.commands.insertContentAt(5, "!");
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.getHTML()).toContain('<p>see !<a href="https://a.b"');

    editor.destroy();
    reopened.destroy();
  });

  it("should keep the newline that ends a note whose closing blank lines were deleted", () => {
    const editor = open("first\n\n\n\n\n\n");

    editor.commands.deleteRange({
      from: editor.state.doc.child(0).nodeSize,
      to: editor.state.doc.content.size,
    });

    expect(serializeMarkdown(editor)).toBe("first\n");

    editor.destroy();
  });

  it("should point a reference link at a definition edited in the same quote", () => {
    const editor = open("> [a][r]\n>\n> [r]: https://a.b\n\nend\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    editor.commands.insertContentAt(
      (definition?.pos ?? 0) + (definition?.node.nodeSize ?? 0) - 1,
      "x"
    );

    expect(editor.getHTML()).toContain('href="https://a.bx"');
    expect(serializeMarkdown(editor)).toBe(
      "> [a][r]\n>\n> [r]: https://a.bx\n\nend\n"
    );

    editor.destroy();
  });

  it("should keep the caret in a definition typed into beside its link", () => {
    const editor = open("> [a][r]\n>\n> [r]: https://a.b\n\nend\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    const end = (definition?.pos ?? 0) + (definition?.node.nodeSize ?? 0) - 1;

    editor.commands.setTextSelection(end);
    editor.commands.insertContent("x");
    editor.commands.insertContent("y");

    expect(editor.state.selection.from).toBe(end + 2);
    expect(serializeMarkdown(editor)).toBe(
      "> [a][r]\n>\n> [r]: https://a.bxy\n\nend\n"
    );

    editor.destroy();
  });

  it("should keep the line between a definition and the block it resolves when the definition is edited", () => {
    const editor = open("[r]: https://a.b\npara [a][r]\n");

    editor.commands.insertContentAt(
      editor.state.doc.child(0).nodeSize - 1,
      "x"
    );

    expect(serializeMarkdown(editor)).toBe("[r]: https://a.bx\npara [a][r]\n");

    editor.destroy();
  });

  it("should keep a definition that opens a list item inside it when the serializer writes the list", () => {
    const editor = open("- [r]: https://a.b\n- two\n\n[a][r]\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    editor.commands.setTextSelection((definition?.pos ?? 0) + 1);
    editor.commands.toggleOrderedList();
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.getHTML()).toBe(
      '<ol><li><p></p><pre data-definition="">[r]: https://a.b</pre></li><li><p>two</p></li></ol><p><a href="https://a.b">a</a></p>'
    );

    editor.destroy();
    reopened.destroy();
  });

  it("should keep a list that repeats an earlier definition as written", () => {
    const markdown =
      "[r]: https://first.b\n\n- [a][r]\n\n  [r]: https://second.b\n\npara\n";

    const editor = open(markdown);

    editor.commands.insertContentAt(editor.state.doc.content.size - 5, "x");

    expect(serializeMarkdown(editor)).toBe(markdown.replace("para", "xpara"));

    editor.destroy();
  });

  it("should restore the file when a definition edit is undone", () => {
    const markdown = "# [a][r]\n\n[r]: https://a.b\ntext\n";
    const editor = open(markdown);

    editor.commands.insertContentAt(
      editor.state.doc.child(0).nodeSize +
        editor.state.doc.child(1).nodeSize -
        1,
      "x"
    );
    editor.commands.undo();

    expect(serializeMarkdown(editor)).toBe(markdown);

    editor.destroy();
  });

  it("should keep the other blocks as written when a definition is edited into text", () => {
    const editor = open("[a][r]\n\n* one\n\n[r]: https://a.b\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    const colon = (definition?.pos ?? 0) + 1 + "[r]".length;

    editor.commands.deleteRange({ from: colon, to: colon + 1 });

    expect(editor.getHTML()).toContain("<p>[a][r]</p>");
    expect(serializeMarkdown(editor)).toMatch(
      /^\[a\]\[r\]\n\n\* one\n\n\[r\] https:\/\/a\.b/u
    );

    editor.destroy();
  });

  it("should point reference links at a definition typed under another in the same block", () => {
    const editor = open("[a][r] and [b][s]\n\n[r]: https://a.b\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    editor.commands.insertContentAt(
      (definition?.pos ?? 0) + (definition?.node.nodeSize ?? 0) - 1,
      "\n[s]: https://c.d"
    );

    expect(editor.getHTML()).toContain('href="https://a.b"');
    expect(editor.getHTML()).toContain('href="https://c.d"');

    const reopened = load(serializeMarkdown(editor));

    expect(reopened.getHTML()).toContain(
      '<p><a href="https://a.b">a</a> and <a href="https://c.d">b</a></p>'
    );

    editor.destroy();
    reopened.destroy();
  });

  it("should write a new paragraph's text as typed beside a definition edited into text", () => {
    const editor = open("text\n\n[r]: https://a.b\n");

    const [definition] = findChildren(
      editor.state.doc,
      (node) => node.type.name === "linkDefinition"
    );

    const colon = (definition?.pos ?? 0) + 1 + "[r]".length;

    editor.commands.deleteRange({ from: colon, to: colon + 1 });
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      content: [{ text: "a & b [x]", type: "text" }],
      type: "paragraph",
    });

    expect(serializeMarkdown(editor)).toMatch(/\n\na & b \[x\]\n$/u);

    editor.destroy();
  });

  it("should write line feeds for a note that had carriage returns", () => {
    const editor = open("a\r\n\r\n* b\r\n");

    editor.commands.insertContentAt(1, "x");

    expect(serializeMarkdown(editor)).toBe("xa\n\n* b\n");

    editor.destroy();
  });
});

describe("an edit in markdown written elsewhere", () => {
  it.each([
    ["star bullets", "* one\n* two\n", 3, "* xone\n* two\n"],
    ["underscore bold", "__bold__ text\n", 2, "__bxold__ text\n"],
    ["a single-tilde strike", "~gone~\n", 2, "~gxone~\n"],
    ["repeated numbering", "1. a\n1. b\n", 3, "1. xa\n1. b\n"],
    [
      "a two-space child under a numbered item",
      "1. first\n  1. nested\n",
      3,
      "1. xfirst\n  1. nested\n",
    ],
    [
      "a four-space nested list",
      "- one\n    - child\n",
      3,
      "- xone\n    - child\n",
    ],
    ["a backslash break", "one\\\ntwo\n", 2, "oxne\\\ntwo\n"],
    ["a bare url", "see https://a.b now\n", 2, "sxee https://a.b now\n"],
    ["a heading directly over text", "# h\npara\n", 2, "# hx\npara\n"],
    ["text directly under a heading", "# h\npara\n", 5, "# h\npxara\n"],
    ["the last block of a note", "a\n\nb\n", 5, "a\n\nbx\n"],
    ["a lowercase callout", "> [!note]\n> body\n", 2, "> [!note]\n> xbody\n"],
  ])(
    "should keep %s as written around the typed text",
    (_name, markdown, position, expected) => {
      const editor = open(markdown);

      editor.commands.insertContentAt(position, "x");

      expect(serializeMarkdown(editor)).toBe(expected);

      editor.destroy();
    }
  );

  it("should keep the spacing in front of a replaced character", () => {
    const editor = open("-   one\n- two\n");

    editor.commands.insertContentAt({ from: 3, to: 4 }, "x");

    expect(serializeMarkdown(editor)).toBe("-   xne\n- two\n");

    editor.destroy();
  });

  it("should keep typing in one block as written across several edits", () => {
    const editor = open("* one\n* two\n");

    editor.commands.insertContentAt(3, "x");
    editor.commands.insertContentAt(4, "y");

    expect(serializeMarkdown(editor)).toBe("* xyone\n* two\n");

    editor.destroy();
  });

  it("should change one character when a task is ticked", () => {
    const editor = open("* [ ] a\n* [ ] b\n");

    editor.commands.command(({ tr }) => {
      tr.setNodeAttribute(1, "checked", true);

      return true;
    });

    expect(serializeMarkdown(editor)).toBe("* [x] a\n* [ ] b\n");

    editor.destroy();
  });

  it("should keep a list's own marker when an item is added", () => {
    const editor = open("first\n\n* one\n* two\n\n__last__\n");

    editor
      .chain()
      .setTextSelection(20)
      .splitListItem("listItem")
      .insertContent("three")
      .run();

    expect(serializeMarkdown(editor)).toBe(
      "first\n\n* one\n* two\n* three\n\n__last__\n"
    );

    editor.destroy();
  });

  it.each([
    ["an item above a sub-list", "- a\n  - b\n", 3, "- a\n  - b\n"],
    ["an item above a paragraph", "- a\n\n  b\n", 3, "- a\n\n  b\n"],
    ["a paragraph after a list", "- a\n\nb\n", 8, "- a\n\nb\n"],
    ["a paragraph alone", "a\n", 1, "a\n"],
    ["a paragraph that opens like a heading", "\\# a\n", 1, "\\# a\n"],
  ])(
    "should keep the blocks of a note when spaces open %s",
    (_name, markdown, at, expected) => {
      const editor = open(markdown);
      const before = editor.state.doc.toString();

      editor.view.dispatch(editor.state.tr.insertText("    ", at));
      const saved = serializeMarkdown(editor);

      editor.destroy();
      const reopened = load(saved);

      expect(saved).toBe(expected);
      expect(reopened.state.doc.toString()).toBe(before);

      reopened.destroy();
    }
  );

  it.each([
    ["a break that opens a paragraph", 4, 1],
    ["two breaks inside a paragraph", 5, 2],
  ])(
    "should reopen no code block when spaces follow %s",
    (_name, at, breaks) => {
      const editor = open("a\n\nxb\n");

      editor.commands.setTextSelection(at);

      for (let count = 0; count < breaks; count += 1) {
        editor.commands.setHardBreak();
      }

      editor.view.dispatch(editor.state.tr.insertText("    "));
      const reopened = load(serializeMarkdown(editor));

      editor.destroy();

      expect(
        findChildren(
          reopened.state.doc,
          (node) => node.type.name === "codeBlock"
        )
      ).toStrictEqual([]);

      reopened.destroy();
    }
  );

  it.each([
    ["two breaks in a row", "xb\n", 2, 2, "x  \n\\\nb\n"],
    ["three breaks in a row", "xb\n", 2, 3, "x  \n\\\n\\\nb\n"],
    ["a break that opens a paragraph", "a\n\nxb\n", 4, 1, "a\n\n\\\nxb\n"],
    ["two breaks in a bullet", "- xb\n", 4, 2, "- x  \n  \\\n  b\n"],
    ["a break that opens a bullet", "- xb\n", 3, 1, "- \\\n  xb\n"],
    ["a break that opens a task", "- [ ] xb\n", 3, 1, "- [ ] \\\n  xb\n"],
    ["two breaks in a quote", "> xb\n", 3, 2, "> x  \n> \\\n> b\n"],
    [
      "a break that opens a callout",
      "> [!NOTE]\n> xb\n",
      2,
      1,
      "> [!NOTE]\n>\n> \\\n> xb\n",
    ],
    ["two breaks inside bold", "**xb**\n", 2, 2, "**x**  \n\\\n**b**\n"],
  ])(
    "should reopen the same note after %s",
    (_name, markdown, at, breaks, expected) => {
      const editor = open(markdown);

      editor.commands.setTextSelection(at);

      for (let count = 0; count < breaks; count += 1) {
        editor.commands.setHardBreak();
      }

      const saved = serializeMarkdown(editor);
      const reopened = load(saved);

      expect(saved).toBe(expected);
      // The open editor adds a blank paragraph after a closing list or quote.
      expect(reopened.getJSON().content).toStrictEqual(
        editor.getJSON().content.slice(0, reopened.state.doc.childCount)
      );
      expect(serializeMarkdown(reopened)).toBe(saved.trimEnd());

      editor.destroy();
      reopened.destroy();
    }
  );

  it.each([
    ["before another block", "xb\n\nc\n", 3, 1],
    ["at the end of the note", "a\n\nxb\n", 6, 1],
    ["twice at the end of the note", "a\n\nxb\n", 6, 2],
    ["at the end of a bullet", "- xb\n- c\n", 5, 1],
    ["at the end of a quote", "> xb\n\nc\n", 4, 1],
  ])(
    "should save the note as it was after a break %s",
    (_name, markdown, at, breaks) => {
      const editor = open(markdown);

      editor.commands.setTextSelection(at);

      for (let count = 0; count < breaks; count += 1) {
        editor.commands.setHardBreak();
      }

      expect(serializeMarkdown(editor)).toBe(markdown);

      editor.destroy();
    }
  );

  it("should drop the spaces typed after a break that ends a paragraph", () => {
    const editor = open("xb\n\nc\n");

    editor.commands.setTextSelection(3);
    editor.commands.setHardBreak();
    editor.view.dispatch(editor.state.tr.insertText("  "));

    expect(serializeMarkdown(editor)).toBe("xb\n\nc\n");

    editor.destroy();
  });

  it("should keep a break whose line holds only spaces", () => {
    const editor = open("xb\n");

    editor.commands.setTextSelection(2);
    editor.commands.setHardBreak();
    editor.view.dispatch(editor.state.tr.insertText("  "));
    editor.commands.setHardBreak();

    expect(serializeMarkdown(editor)).toBe("x  \n\\\nb\n");

    editor.destroy();
  });

  it("should keep a paragraph whole after its middle line is emptied", () => {
    const editor = open("a\nb\nc\n");

    editor.view.dispatch(editor.state.tr.delete(3, 4));
    const reopened = load(serializeMarkdown(editor));

    expect(reopened.state.doc.childCount).toBe(1);
    expect(reopened.getText()).toBe("a\n\nc");

    editor.destroy();
    reopened.destroy();
  });

  it("should add no blank paragraph after a paragraph's last line is emptied", () => {
    const editor = open("a\nb\n");

    editor.view.dispatch(editor.state.tr.delete(3, 4));

    expect(serializeMarkdown(editor)).toBe("a\n");

    editor.destroy();
  });

  it("should drop a closing break after a sized image", () => {
    const image = '<img src="attachments/x.png" alt="shot" width="300">';
    const editor = open(`${image}\n`);

    editor.commands.setTextSelection(2);
    editor.commands.setHardBreak();

    expect(serializeMarkdown(editor)).toBe(`${image}\n`);

    editor.destroy();
  });

  it("should keep the indent inside raw html after a hard break", () => {
    const editor = open("a\n");

    editor.commands.insertContentAt(2, [
      { type: "hardBreak" },
      {
        content: [{ text: '<span\n    title="b">c</span>', type: "text" }],
        type: "htmlInline",
      },
    ]);

    expect(serializeMarkdown(editor)).toBe(
      'a  \n<span\n    title="b">c</span>\n'
    );

    editor.destroy();
  });

  it.each(["a\u2028  b", "a\u2029  b", "a\u2028# b", "a\u20281. b"])(
    "should write a line separator as text inside its line: %j",
    (text) => {
      const editor = open("p\n\nq\n");

      editor.view.dispatch(editor.state.tr.insertText(text, 4, 5));

      expect(serializeMarkdown(editor)).toBe(`p\n\n${text}\n`);

      editor.destroy();
    }
  );

  it("should escape a block marker after a carriage return", () => {
    const editor = open("p\n\nq\n");

    editor.view.dispatch(editor.state.tr.insertText("a\r# b", 4, 5));

    expect(serializeMarkdown(editor)).toBe("p\n\na\r\\# b\n");

    editor.destroy();
  });

  it("should keep a table as written when a cell changes", () => {
    const editor = open("__first__\n\n|a|b|\n|-|-|\n|1|2|\n");

    editor.commands.insertContentAt(editor.state.doc.content.size - 4, "x");

    expect(serializeMarkdown(editor)).toBe(
      "__first__\n\n|a|b|\n|-|-|\n|1|2x|\n"
    );

    editor.destroy();
  });

  it("should put a blank line under a heading that becomes text", () => {
    const editor = open("# h\npara\n");

    editor.chain().setTextSelection(2).setParagraph().run();

    expect(serializeMarkdown(editor)).toBe("h\n\npara\n");

    editor.destroy();
  });

  it("should keep a backslash the file had and write a typed character bare", () => {
    const editor = open(
      "the snake\\_case name\n\n![notes \\].png](notes.png)\n"
    );

    editor.commands.insertContentAt(2, "_");

    expect(serializeMarkdown(editor)).toBe(
      "t_he snake\\_case name\n\n![notes \\].png](notes.png)\n"
    );

    editor.destroy();
  });
});

/** Each quote's callout type, null for a plain quote. */
function calloutsOf(markdown: string) {
  const editor = load(markdown);

  const callouts = findChildren(
    editor.state.doc,
    (node) => node.type.name === "blockquote"
  ).map(({ node }) =>
    hasString(node.attrs, "callout") ? node.attrs.callout : null
  );

  editor.destroy();

  return callouts;
}

describe("callouts", () => {
  it.each([
    ["a note", "> [!NOTE]\n> body"],
    ["a tip", "> [!TIP]\n> body"],
    ["an important callout", "> [!IMPORTANT]\n> body"],
    ["a warning", "> [!WARNING]\n> body"],
    ["a caution", "> [!CAUTION]\n> body"],
    ["a callout without a body", "> [!NOTE]"],
    ["a callout of two paragraphs", "> [!NOTE]\n> one\n>\n> two"],
    ["a callout with a soft break", "> [!NOTE]\n> one\n> two"],
    ["a callout opening on a list", "> [!TIP]\n>\n> - one\n> - two"],
    ["a callout opening on a list from 2", "> [!NOTE]\n>\n> 2. two"],
    ["a callout opening on a divider", "> [!NOTE]\n>\n> ---\n>\n> body"],
    ["a callout opening on an underline", "> [!NOTE]\n>\n> ==="],
    ["a callout opening on a table delimiter", "> [!NOTE]\n>\n> :-:"],
    ["a callout opening on a piped table delimiter", "> [!NOTE]\n>\n> |---|"],
    ["a callout opening on a blank line", "> [!NOTE]\n>\n>\n>\n> body"],
    ["a callout in a quote", "> outer\n>\n> > [!NOTE]\n> > inner"],
    ["a callout in a list", "- item\n  > [!TIP]\n  > body"],
  ])("should round-trip %s", (_name, markdown) => {
    expect(roundtrip(markdown)).toBe(markdown);
  });

  it.each([
    ["> [!note]\n> body", "note"],
    ["> [!Warning]\n> body", "warning"],
    ["> [!TIP]  \n> body", "tip"],
    ["> [!NOTE]\n>\n> body", "note"],
  ])("should read %j as a %s callout", (markdown, type) => {
    expect(calloutsOf(markdown)).toStrictEqual([type]);
  });

  it.each([
    ["text after the marker", "> [!NOTE] body"],
    ["an unknown type", "> [!FAQ]\n> body"],
    ["the marker past the first line", "> body\n> [!NOTE]"],
    ["a blank quote line above the marker", ">\n> [!NOTE]\n> body"],
    [
      "a reference definition linking the marker",
      "> [!NOTE]\n> body\n\n[!note]: https://example.com",
    ],
  ])("should keep a plain quote with %s", (_name, markdown) => {
    expect(calloutsOf(markdown)).toStrictEqual([null]);
  });

  it("should take the marker off the body", () => {
    const editor = load("> [!NOTE]\n> body");

    expect(editor.state.doc.firstChild?.textContent).toBe("body");

    editor.destroy();
  });

  it("should write an edited callout's marker in capitals", () => {
    expect(roundtrip("> [!note]\n>\n> body")).toBe("> [!NOTE]\n> body");
  });

  it("should keep a marker typed as text in a plain quote out of the callout reading", () => {
    const editor = load("> placeholder");

    editor.commands.setContent({
      content: [
        {
          content: [
            { content: [{ text: "[!NOTE]", type: "text" }], type: "paragraph" },
          ],
          type: "blockquote",
        },
      ],
      type: "doc",
    });

    const markdown = serializeMarkdown(editor);

    editor.destroy();

    expect(calloutsOf(markdown)).toStrictEqual([null]);
  });
});

/** Each character with its code mark, and its link unless it is a space. */
const signatureOf = (doc: Node) => {
  const parts: string[] = [];

  doc.descendants((node) => {
    const href = node.marks
      .filter((mark) => mark.type.name === "link")
      .map((mark) => String(mark.attrs.href))
      .join("");

    const inCode = node.marks.some((mark) => mark.type.name === "code");

    parts.push(
      ...(node.isText
        ? Array.from(
            node.text ?? "",
            (char) => `${char}|${inCode}|${char === " " ? "" : href}`
          )
        : [`${node.type.name}|${href}`])
    );
  });

  return parts.join("\n");
};

/**
 * The emphasis on each character and inline node. A space counts as holding
 * none, since the serializer moves one at the edge of a text out of it.
 */
const emphasisOf = (doc: Node) => {
  const parts: string[][] = [];

  doc.descendants((node) => {
    const emphasis = node.marks
      .map((mark) => mark.type.name)
      .filter((name) => name !== "code" && name !== "link");

    parts.push(
      ...(node.isText
        ? Array.from(node.text ?? "", (char) => (char === " " ? [] : emphasis))
        : [emphasis])
    );
  });

  return parts;
};

/** The serializer marks its own delimiters and the caret with these. */
const PRIVATE_USE = /\p{Co}/u;

// A paragraph drops the spaces that open it and the ones that end it.
function isSavedWhole(content: JSONContent[]) {
  return (
    content[0]?.text?.startsWith(" ") !== true &&
    content.at(-1)?.text?.endsWith(" ") !== true
  );
}

describe("mark combinations", () => {
  type Marks = NonNullable<JSONContent["marks"]>;

  const bold = { type: "bold" };
  const code = { type: "code" };
  const italic = { type: "italic" };
  const link = { attrs: { href: "https://e.com" }, type: "link" };
  const strike = { type: "strike" };

  const text = (value: string, marks: Marks = []) => ({
    marks,
    text: value,
    type: "text",
  });

  const image = (marks: Marks) => ({
    attrs: { alt: "", src: "i.png" },
    marks,
    type: "image",
  });

  /** Each inline a mark set can sit on. An image takes no code mark. */
  const inlinesOf = (sets: Marks[], values: string[]) =>
    sets.flatMap((marks) => [
      ...values.map((value) => text(value, marks)),
      ...(marks.includes(code) ? [] : [image(marks)]),
    ]);

  /** The neighbours decide whether the reader reads a delimiter back. */
  const between = (inline: JSONContent[], lefts: string[], rights: string[]) =>
    lefts.flatMap((left) =>
      rights.map((right) => [
        ...(left === "" ? [] : [text(left)]),
        ...inline,
        ...(right === "" ? [] : [text(right)]),
      ])
    );

  const alone = inlinesOf(
    [
      [bold],
      [italic],
      [strike],
      [code],
      [link],
      [bold, code],
      [italic, code],
      [strike, code],
      [link, code],
      [bold, italic],
      [bold, link],
      [bold, link, code],
      [bold, italic, strike],
      [bold, italic, strike, code],
    ],
    ["a", " a", "a ", " a ", "  ", "(a)", "*", "a`b", "[a]"]
  ).flatMap((inline) =>
    between([inline], ["", "x", "x ", "("], ["", "y", " y"])
  );

  const sets = [
    [bold],
    [italic],
    [code],
    [link],
    [bold, code],
    [italic, code],
    [link, code],
    [bold, link],
  ];

  const paired = inlinesOf(sets, ["a", " a", "(a)"]);

  const besideAnother = (marks: Marks) =>
    paired
      .filter((first) => first.marks === marks)
      .flatMap((first) =>
        paired
          .filter((second) => second.marks !== marks)
          .flatMap((second) => between([first, second], ["", "x"], ["", "y"]))
      );

  // One test for each set of marks, since all of them in one outlast its
  // timeout on CI.
  it.for<[string, JSONContent[][]]>([
    ["each set of marks alone", alone],
    ...sets.map((marks): [string, JSONContent[][]] => [
      `${marks.map(({ type }) => type).join(" and ")} beside other marks`,
      besideAnother(marks),
    ]),
  ])(
    "should save %s without changing it",
    ([, contents], { onTestFinished }) => {
      const editor = new Editor({
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      const manager = converterOf(editor);

      const changed = contents.filter(isSavedWhole).filter((content) => {
        const before = editor.schema.nodeFromJSON({
          content: [{ content, type: "paragraph" }],
          type: "doc",
        });

        const saved = fileMarkdown(manager, before);
        const after = editor.schema.nodeFromJSON(manager.parse(saved));

        return (
          PRIVATE_USE.test(saved) ||
          signatureOf(after) !== signatureOf(before) ||
          fileMarkdown(manager, after) !== saved ||
          JSON.stringify(emphasisOf(after)) !==
            JSON.stringify(emphasisOf(before))
        );
      });

      expect(
        changed.map((content) =>
          fileMarkdown(
            manager,
            editor.schema.nodeFromJSON({
              content: [{ content, type: "paragraph" }],
              type: "doc",
            })
          )
        )
      ).toStrictEqual([]);
    }
  );
});

const paragraphOf = (value: string) => ({
  content: [{ text: value, type: "text" }],
  type: "paragraph",
});

const listOf = (type: string, item: JSONContent) => ({
  content: [item],
  type,
});

/** The block without its lists' markers, which a save picks to keep lists apart. */
const withoutMarkers = (node: JSONContent): JSONContent => ({
  ...node,
  attrs: { ...node.attrs, delimiter: undefined, marker: undefined },
  content: node.content?.map(withoutMarkers),
});

const isImage = (node: Node) => node.type.name === "image";

describe("block combinations in an item", () => {
  const sizedImage: JSONContent = {
    content: [{ attrs: { alt: "", src: "a.png", width: 100 }, type: "image" }],
    type: "paragraph",
  };

  const blocks: JSONContent[] = [
    paragraphOf("c"),
    sizedImage,
    { type: "paragraph" },
    {
      attrs: { level: 3 },
      content: [{ text: "h", type: "text" }],
      type: "heading",
    },
    { content: [{ text: "x = 1", type: "text" }], type: "codeBlock" },
    { content: [paragraphOf("q")], type: "blockquote" },
    { type: "horizontalRule" },
    { content: [{ text: "<div>x</div>", type: "text" }], type: "htmlBlock" },
    {
      content: [
        {
          content: [{ content: [paragraphOf("h")], type: "tableHeader" }],
          type: "tableRow",
        },
        {
          content: [{ content: [paragraphOf("d")], type: "tableCell" }],
          type: "tableRow",
        },
      ],
      type: "table",
    },
    {
      content: [{ text: "[x]: http://e.com", type: "text" }],
      type: "linkDefinition",
    },
    {
      attrs: { callout: "note" },
      content: [paragraphOf("body")],
      type: "blockquote",
    },
    listOf("bulletList", { content: [paragraphOf("b")], type: "listItem" }),
    listOf("taskList", { content: [paragraphOf("k")], type: "taskItem" }),
    listOf("orderedList", { content: [paragraphOf("n")], type: "listItem" }),
    {
      attrs: { start: 5 },
      content: [{ content: [paragraphOf("n")], type: "listItem" }],
      type: "orderedList",
    },
  ];

  const casesOf = (type: string, first: JSONContent) =>
    blocks.flatMap((second) =>
      [[], ...blocks.map((third) => [third])].flatMap((rest) => {
        const content = [first, second, ...rest];

        const list = listOf(type === "taskItem" ? "taskList" : "bulletList", {
          content,
          type,
        });

        return [
          list,
          listOf("bulletList", {
            content: [paragraphOf("o"), list],
            type: "listItem",
          }),
        ];
      })
    );

  // One test for each opening block, since all of them in one outlast its
  // timeout on CI.
  it.for<[string, string, JSONContent]>([
    ["text in a list item", "listItem", paragraphOf("a")],
    ["an empty paragraph in a list item", "listItem", { type: "paragraph" }],
    ["a sized image in a list item", "listItem", sizedImage],
    ["text in a task", "taskItem", paragraphOf("a")],
    ["an empty paragraph in a task", "taskItem", { type: "paragraph" }],
    ["a sized image in a task", "taskItem", sizedImage],
  ])(
    "should reopen any blocks under %s as they were saved",
    ([, type, first], { onTestFinished }) => {
      const editor = new Editor({
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      const manager = converterOf(editor);

      const changed = casesOf(type, first).filter((list) => {
        // Through a transaction, as an edit would put the blocks there. The
        // editor adds an empty paragraph under the list, which the file does
        // not hold.
        editor.commands.setContent({ content: [list], type: "doc" });

        const before = editor.schema.nodeFromJSON({
          content: editor.getJSON().content?.slice(0, -1),
          type: "doc",
        });

        const saved = fileMarkdown(manager, before);
        const after = editor.schema.nodeFromJSON(manager.parse(saved));

        return (
          JSON.stringify(withoutMarkers(contentOf(after))) !==
            JSON.stringify(withoutMarkers(contentOf(before))) ||
          fileMarkdown(manager, after) !== saved
        );
      });

      expect(changed).toStrictEqual([]);
    }
  );

  it.each([
    [
      "a space after",
      (image: JSONContent) => [image, { text: " ", type: "text" }],
    ],
    [
      "a space before",
      (image: JSONContent) => [{ text: " ", type: "text" }, image],
    ],
    [
      "a line break after",
      (image: JSONContent) => [image, { type: "hardBreak" }],
    ],
  ])("should keep a list under a sized image with %s it", (_name, around) => {
    const editor = load("");

    const content = around({
      attrs: { alt: "", src: "a.png", width: 100 },
      type: "image",
    });

    editor.commands.setContent({
      content: [
        listOf("bulletList", {
          content: [
            { content, type: "paragraph" },
            listOf("bulletList", {
              content: [paragraphOf("b")],
              type: "listItem",
            }),
          ],
          type: "listItem",
        }),
      ],
      type: "doc",
    });

    const reopened = load(serializeMarkdown(editor));

    editor.destroy();

    const item = reopened.state.doc.firstChild?.firstChild;

    expect(item?.firstChild?.type.name).toBe("paragraph");
    expect(findChildren(reopened.state.doc, isImage)).toHaveLength(1);
    expect(item?.lastChild?.type.name).toBe("bulletList");

    reopened.destroy();
  });
});

describe("lists in a row", () => {
  const bullets = (value: string) =>
    listOf("bulletList", { content: [paragraphOf(value)], type: "listItem" });

  const tasks = (value: string) =>
    listOf("taskList", { content: [paragraphOf(value)], type: "taskItem" });

  const numbers = (value: string, start: number) => ({
    attrs: { start },
    content: [{ content: [paragraphOf(value)], type: "listItem" }],
    type: "orderedList",
  });

  it.each([
    ["two bullet lists", [bullets("a"), bullets("b")], "- a\n\n* b"],
    [
      "three bullet lists",
      [bullets("a"), bullets("b"), bullets("c")],
      "- a\n\n* b\n\n- c",
    ],
    ["two task lists", [tasks("a"), tasks("b")], "- [ ] a\n\n* [ ] b"],
    [
      "a numbered list that starts again",
      [numbers("a", 1), numbers("c", 7)],
      "1. a\n\n7) c",
    ],
    [
      "three numbered lists",
      [numbers("a", 1), numbers("b", 1), numbers("c", 1)],
      "1. a\n\n1) b\n\n1. c",
    ],
    [
      "bullet lists around an empty paragraph",
      [bullets("a"), { type: "paragraph" }, bullets("b")],
      "- a\n\n\n\n* b",
    ],
    [
      "a bullet list and a task list around an empty paragraph",
      [bullets("a"), { type: "paragraph" }, tasks("b")],
      "- a\n\n\n\n* [ ] b",
    ],
    [
      "a task list and a bullet list around an empty paragraph",
      [tasks("a"), { type: "paragraph" }, bullets("b")],
      "- [ ] a\n\n\n\n* b",
    ],
    [
      "a bullet list, a task list and a bullet list",
      [bullets("a"), tasks("b"), bullets("c")],
      "- a\n\n- [ ] b\n\n- c",
    ],
    [
      "two bullet lists in an item",
      [
        listOf("bulletList", {
          content: [paragraphOf("o"), bullets("a"), bullets("b")],
          type: "listItem",
        }),
      ],
      "- o\n  - a\n  * b",
    ],
    [
      "two bullet lists in a quote",
      [{ content: [bullets("a"), bullets("b")], type: "blockquote" }],
      "> - a\n>\n> * b",
    ],
  ])("should keep %s apart", (_name, content, markdown) => {
    const editor = load("");

    editor.commands.setContent({ content, type: "doc" });

    // The editor adds an empty paragraph under a list that ends the note,
    // which the file does not hold.
    const before = editor.getJSON().content?.slice(0, -1);
    const saved = serializeMarkdown(editor);

    editor.destroy();

    const reopened = load(saved);

    expect(saved).toBe(markdown);
    expect(reopened.getJSON().content?.map(withoutMarkers)).toStrictEqual(
      before?.map(withoutMarkers)
    );
    expect(serializeMarkdown(reopened)).toBe(saved);

    reopened.destroy();
  });

  it.each([
    ["- a\n\n* b", "- xa\n\n* b"],
    ["* a\n\n- b", "* xa\n\n- b"],
    ["+ a\n\n- b\n\n+ c", "+ xa\n\n- b\n\n+ c"],
    ["- [ ] a\n\n* [x] b", "- [ ] xa\n\n* [x] b"],
    ["1) a\n\n7. c", "1) xa\n\n7. c"],
  ])("should keep the markers of %j through an edit", (markdown, edited) => {
    const editor = load(markdown);

    editor.commands.insertContentAt(3, "x");

    const saved = serializeMarkdown(editor);

    editor.destroy();

    expect(saved).toBe(edited);
  });

  it("should write the other delimiter for a number typed below a list", () => {
    const editor = load("1. a\n2. b\n\n");

    editor.commands.focus("end");
    editor.view.someProp("handleTextInput", (handle) =>
      handle(
        editor.view,
        editor.state.selection.from,
        editor.state.selection.from,
        "7. ",
        () => editor.state.tr.insertText("7. ")
      )
    );
    editor.commands.insertContent("c");

    expect(serializeMarkdown(editor)).toBe("1. a\n2. b\n\n7) c");

    editor.destroy();
  });

  it("should give the lower list the other marker once the text between two lists is deleted", () => {
    const markdown = "- a\n\nmid\n\n- b";
    const editor = load(markdown);

    rememberSources(converterOf(editor), editor.state.doc, markdown);
    editor.commands.deleteRange({ from: 7, to: 12 });

    expect(serializeMarkdown(editor)).toBe("- a\n\n* b");

    editor.destroy();
  });

  it.each([
    [
      "the blank lines under the lower list",
      "- a\n\nmid\n\n- b\n\n\n\nend\n",
      "- a\n\n\n\n* b\n\n\n\nend\n",
    ],
    [
      "a third list that has another marker",
      "- a\n\nmid\n\n- b\n\n*   c\n",
      "- a\n\n\n\n+ b\n\n*   c\n",
    ],
  ])(
    "should keep %s once the text between two lists is deleted",
    (_name, markdown, edited) => {
      const editor = load(markdown);

      rememberSources(converterOf(editor), editor.state.doc, markdown);
      editor.commands.deleteRange({ from: 8, to: 11 });

      expect(serializeMarkdown(editor)).toBe(edited);

      editor.destroy();
    }
  );

  it("should pick another marker again once a third list is right below", () => {
    const markdown = "- a\n\nmid\n\n- b\n\nend\n\n* c";
    const editor = load(markdown);

    rememberSources(converterOf(editor), editor.state.doc, markdown);
    editor.commands.deleteRange({ from: 7, to: 12 });

    expect(serializeMarkdown(editor)).toBe("- a\n\n* b\n\nend\n\n* c");

    editor.commands.deleteRange({ from: 14, to: 19 });

    expect(serializeMarkdown(editor)).toBe("- a\n\n+ b\n\n* c");

    editor.destroy();
  });

  it.each([
    ["- a\n\nmid\n\n-   b\n- c\n", "- a\n\nnew\n\n-   b\n- c\n"],
    ["1. a\n\nmid\n\n3. b\n", "1. a\n\nnew\n\n3. b\n"],
    ["- [ ] a\n\nmid\n\n- [ ] b\n", "- [ ] a\n\nnew\n\n- [ ] b\n"],
  ])(
    "should write the lower list of %j as it was once text parts the two again",
    (markdown, edited) => {
      const editor = load(markdown);

      rememberSources(converterOf(editor), editor.state.doc, markdown);

      const from = editor.state.doc.child(0).nodeSize + 1;

      editor.commands.deleteRange({ from, to: from + 3 });

      expect(serializeMarkdown(editor)).not.toContain("mid");

      editor.commands.insertContentAt(from, "new");

      expect(serializeMarkdown(editor)).toBe(edited);

      editor.destroy();
    }
  );
});

const markedText = (value: string, types: string[]) => ({
  marks: types.map((type) => ({ type })),
  text: value,
  type: "text",
});

describe("marks that cross inside a word", () => {
  const sets = [["bold"], ["italic"], ["strike"]];

  const crossings = sets.flatMap((first) =>
    sets.flatMap((second) =>
      second === first
        ? []
        : [
            [
              markedText("on", first),
              markedText("etw", [...first, ...second]),
              markedText("o", second),
            ],
            [
              markedText("on", first),
              markedText("etw", [...first, ...second]),
              markedText("o", second),
              markedText("nce", [...first, ...second]),
              markedText("mo", first),
            ],
          ]
    )
  );

  const cases = crossings.flatMap((inline) =>
    ["", "x", "x "].flatMap((left) =>
      ["", "y", " y", "."].map((right) => [
        ...(left === "" ? [] : [{ text: left, type: "text" }]),
        ...inline,
        ...(right === "" ? [] : [{ text: right, type: "text" }]),
      ])
    )
  );

  it("should spell a crossing the same with the caret anywhere in it", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { text: "a", type: "text" },
              markedText("on", ["italic"]),
              markedText("etw", ["bold", "italic"]),
              markedText("o", ["bold"]),
              { text: "b c", type: "text" },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const manager = converterOf(editor);
    const { state } = editor;

    const spellings = Array.from({ length: 11 }, (_unused, index) =>
      fileMarkdown(
        manager,
        state.apply(state.tr.insertText("\uE000", index + 1)).doc
      ).replace("\uE000", "")
    );

    expect(new Set(spellings)).toStrictEqual(
      new Set(["a*on**etw***__o__&#x62; c"])
    );
  });

  it("should spell bold punctuation inside a word the same with the caret anywhere in it", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              { text: "x", type: "text" },
              markedText("(a)", ["bold"]),
              { text: "y", type: "text" },
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const manager = converterOf(editor);
    const { state } = editor;

    const spellings = Array.from({ length: 6 }, (_unused, index) =>
      fileMarkdown(
        manager,
        state.apply(state.tr.insertText("\uE000", index + 1)).doc
      ).replace("\uE000", "")
    );

    expect(new Set(spellings)).toStrictEqual(new Set(["&#x78;**(a)**&#x79;"]));
  });

  it("should keep bold punctuation inside a word in a heading", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            attrs: { level: 1 },
            content: [
              { text: "x", type: "text" },
              markedText("(a)", ["bold"]),
              { text: "y", type: "text" },
            ],
            type: "heading",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe("# &#x78;**(a)**&#x79;");
  });

  it("should keep bold punctuation inside a word in a table cell", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      content: {
        content: [
          {
            content: [
              {
                content: [
                  {
                    content: [
                      {
                        content: [
                          { text: "x", type: "text" },
                          markedText("(a)", ["bold"]),
                          { text: "y", type: "text" },
                        ],
                        type: "paragraph",
                      },
                    ],
                    type: "tableHeader",
                  },
                ],
                type: "tableRow",
              },
            ],
            type: "table",
          },
        ],
        type: "doc",
      },
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(serializeMarkdown(editor)).toBe(
      `| &#x78;**(a)**&#x79; |\n| ${"-".repeat(19)} |`
    );
  });

  it("should reopen each one with the marks it was saved with", ({
    onTestFinished,
  }) => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    const manager = converterOf(editor);

    const changed = cases.flatMap((content) => {
      const before = editor.schema.nodeFromJSON({
        content: [{ content, type: "paragraph" }],
        type: "doc",
      });

      const saved = fileMarkdown(manager, before);
      const after = editor.schema.nodeFromJSON(manager.parse(saved));

      return after.eq(before) && fileMarkdown(manager, after) === saved
        ? []
        : [saved];
    });

    expect(changed).toStrictEqual([]);
  });
});

const nameOf = (types: string[]) => types.join(" and ") || "plain";

describe("marked texts in a row", () => {
  const sets = [
    [],
    ["bold"],
    ["italic"],
    ["strike"],
    ["bold", "italic"],
    ["bold", "strike"],
    ["italic", "strike"],
    ["bold", "italic", "strike"],
  ];

  const textsOf = (types: string[]) =>
    ["a", "(a)"].map((value) => markedText(value, types));

  const texts = sets.slice(0, -1).flatMap(textsOf);

  // Two texts with the same marks are one text.
  const after = (inline: JSONContent) =>
    texts.filter(
      (next) => JSON.stringify(next.marks) !== JSON.stringify(inline.marks)
    );

  const casesOf = (types: string[]) =>
    textsOf(types).flatMap((first) =>
      after(first).flatMap((second) =>
        [[], ...after(second).map((third) => [third])].flatMap((rest) => [
          [first, second, ...rest],
          [
            { text: "x", type: "text" },
            first,
            second,
            ...rest,
            { text: "y", type: "text" },
          ],
        ])
      )
    );

  // One test for each set of marks that opens the row, here and below, since
  // all of them in one outlast its timeout on CI.
  it.for(
    sets.slice(0, -1).map((types): [string, string[]] => [nameOf(types), types])
  )(
    "should reopen %s text ahead of others as it was saved",
    ([, types], { onTestFinished }) => {
      const editor = new Editor({
        element: document.createElement("div"),
        extensions: createEditorExtensions({}),
      });

      onTestFinished(() => {
        editor.destroy();
      });

      const manager = converterOf(editor);

      const changed = casesOf(types).flatMap((content) => {
        const before = editor.schema.nodeFromJSON({
          content: [{ content, type: "paragraph" }],
          type: "doc",
        });

        const saved = fileMarkdown(manager, before);
        const reopened = editor.schema.nodeFromJSON(manager.parse(saved));

        return PRIVATE_USE.test(saved) ||
          signatureOf(reopened) !== signatureOf(before) ||
          fileMarkdown(manager, reopened) !== saved ||
          JSON.stringify(emphasisOf(reopened)) !==
            JSON.stringify(emphasisOf(before))
          ? [saved]
          : [];
      });

      expect(changed).toStrictEqual([]);
    }
  );

  // Each set beside a different one, since two texts with the same marks are
  // one text.
  const rowsOf = (length: number): string[][][] =>
    length === 0
      ? [[]]
      : rowsOf(length - 1).flatMap((row) =>
          sets.flatMap((types) =>
            types === row.at(-1) ? [] : [[...row, types]]
          )
        );

  it.each(
    sets.flatMap((types) => [
      { first: types, name: nameOf(types), space: " ", unit: "words" },
      { first: types, name: nameOf(types), space: "", unit: "parts of a word" },
    ])
  )(
    "should reopen four $unit in a row that open $name as they were saved",
    ({ first, space }) => {
      const editor = load("");
      const manager = converterOf(editor);

      const rows = rowsOf(4).filter((row) => row[0] === first);

      const changed = rows.flatMap((row) => {
        const before = editor.schema.nodeFromJSON({
          content: [
            {
              content: row.map((types, index) =>
                markedText(`aa${index === row.length - 1 ? "" : space}`, types)
              ),
              type: "paragraph",
            },
          ],
          type: "doc",
        });

        const saved = fileMarkdown(manager, before);
        const reopened = editor.schema.nodeFromJSON(manager.parse(saved));

        return signatureOf(reopened) !== signatureOf(before) ||
          fileMarkdown(manager, reopened) !== saved ||
          JSON.stringify(emphasisOf(reopened)) !==
            JSON.stringify(emphasisOf(before))
          ? [saved]
          : [];
      });

      editor.destroy();

      expect(changed).toStrictEqual([]);
    }
  );

  it.each([
    [
      ["bold", "italic", "strike"],
      ["italic", "strike"],
      ["strike"],
      "~~***aa** bb* cc~~",
    ],
    [
      ["bold", "italic", "strike"],
      ["bold", "strike"],
      ["strike"],
      "~~***aa* bb** cc~~",
    ],
  ])(
    "should nest %j, %j and %j by how far each mark runs",
    (first, second, third, markdown) => {
      const editor = load("");

      editor.commands.setContent({
        content: [
          {
            content: [
              markedText("aa", first),
              markedText(" bb", second),
              markedText(" cc", third),
            ],
            type: "paragraph",
          },
        ],
        type: "doc",
      });

      expect(serializeMarkdown(editor)).toBe(markdown);

      editor.destroy();
    }
  );

  it.each([
    [
      "bold punctuation between struck text",
      [
        markedText("(a)", ["italic", "strike"]),
        markedText("b.", ["bold", "italic"]),
        markedText("c.", ["italic", "strike"]),
      ],
    ],
    [
      "a bold image ahead of struck text",
      [
        {
          attrs: { alt: "", src: "a.png" },
          marks: [{ type: "bold" }, { type: "italic" }],
          type: "image",
        },
        markedText("bb", ["italic", "strike"]),
        markedText("cc", ["bold", "italic"]),
      ],
    ],
  ])("should keep every mark on italic around %s", (_name, content) => {
    const editor = load("");
    const manager = converterOf(editor);

    const before = editor.schema.nodeFromJSON({
      content: [{ content, type: "paragraph" }],
      type: "doc",
    });

    const reopened = editor.schema.nodeFromJSON(
      manager.parse(fileMarkdown(manager, before))
    );

    expect(emphasisOf(reopened)).toStrictEqual(emphasisOf(before));

    editor.destroy();
  });

  // Each letter is written as a character reference because the one before it
  // is, and a pass over the paragraph for each took over five seconds.
  it("should save a long run of letters that each block the next delimiter", () => {
    const editor = load("");
    const manager = converterOf(editor);

    const before = editor.schema.nodeFromJSON({
      content: [
        {
          content: Array.from({ length: 2000 }, (_value, index) =>
            markedText(index === 0 ? "." : "a", [
              index % 2 === 0 ? "italic" : "bold",
            ])
          ),
          type: "paragraph",
        },
      ],
      type: "doc",
    });

    const reopened = editor.schema.nodeFromJSON(
      manager.parse(fileMarkdown(manager, before))
    );

    expect(emphasisOf(reopened)).toStrictEqual(emphasisOf(before));

    editor.destroy();
  });
});

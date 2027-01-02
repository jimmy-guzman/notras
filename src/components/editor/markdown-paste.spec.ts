/* oxlint-disable vitest/prefer-strict-equal -- ProseMirror attrs have a null prototype, so a literal never strictly equals getJSON() output */
import { setTimeout as sleep } from "node:timers/promises";

import { act, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { createElement } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { toast, Toaster } from "@/components/ui/toast";
import type { ClipboardSource } from "@/lib/ui/clipboard-source";

import { createEditorExtensions, serializeMarkdown } from "./extensions";
import { pasteSettled } from "./markdown-paste";

let editor: Editor | undefined;

function pasteText(target: Editor, text: string) {
  const clipboardData = new DataTransfer();

  clipboardData.setData("text/plain", text);
  target.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
}

describe("markdown paste", () => {
  afterEach(() => {
    editor?.destroy();
    editor = undefined;
  });

  it("should recognize HTML-only tasks whose marker crosses formatting", () => {
    editor = new Editor({
      content: "",
      extensions: createEditorExtensions({}),
    });
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/html",
      "<ul><li><p>[<strong>x</strong>] <em>done</em></p></li><li>[ ]<ul><li>child</li></ul></li></ul>"
    );
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor)).toContain("- [x] *done*");
    expect(serializeMarkdown(editor)).toContain("\n  - child");
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
  });

  it("should recognize a task whose marker WebKit handed over with an interchange space", () => {
    editor = new Editor({
      content: "",
      extensions: createEditorExtensions({}),
    });
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "- [ ] **task** body");
    clipboardData.setData(
      "text/html",
      '<ul><li><p>[ ]<span class="Apple-converted-space">&nbsp;</span><strong>task</strong> body</p></li></ul>'
    );
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor).trimEnd()).toBe("- [ ] **task** body");
  });

  it.each([
    ["<ul><li>[<code>x</code>] literal</li></ul>", "- [`x`] literal"],
    ["<ul><li>[ ] <code>task body</code></li></ul>", "- [ ] `task body`"],
    ["<ul><li><code>[x]</code> literal</li></ul>", "- `[x]` literal"],
    ["<ul><li>words [x] literal</li></ul>", "- words [x] literal"],
    ["<ol><li>[x] numbered</li></ol>", "1. [x] numbered"],
    [
      '<ul data-pm-slice="0 0 []"><li><p>[x] copied literal</p></li></ul>',
      String.raw`- \[x\] copied literal`,
    ],
    ["<pre><code>- [x] literal</code></pre>", "```\n- [x] literal\n```"],
  ])(
    "should preserve literal markers outside external task items: %s",
    (html, expected) => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "copied text");
      clipboardData.setData("text/html", html);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(serializeMarkdown(editor).trimEnd()).toBe(expected);
    }
  );

  it.each([
    [
      '<a href="https://a.test/page#one">one</a><a href="https://b.test/page#two">two</a><h2>One</h2><h2>Two</h2>',
      ["https://a.test/page#one", "https://b.test/page#two"],
    ],
    [
      '<a href="https://a.test/page?a=1#one">one</a><a href="https://a.test/page?a=2#two">two</a><h2>One</h2><h2>Two</h2>',
      ["https://a.test/page?a=1#one", "https://a.test/page?a=2#two"],
    ],
    [
      '<a href="https://a.test/page#one">one</a><a href="https://b.test/page#missing">missing</a><h2>One</h2>',
      ["#one", "https://b.test/page#missing"],
    ],
    [
      '<a href="https://a.test/page#d%C3%A9j%C3%A0-vu">go</a><h2>Déjà <em>Vu</em></h2>',
      ["#d%C3%A9j%C3%A0-vu"],
    ],
    [
      '<a href="https://a.test/page#%FF">go</a><h2>One</h2>',
      ["https://a.test/page#%FF"],
    ],
    ['<a href="https://a.test/page#one">go</a>', ["https://a.test/page#one"]],
    [
      '<a href="https://a.test/page#one">go</a><h2>One</h2><pre><code>const value = 1;</code></pre>',
      ["#one"],
    ],
    ['<a href="#one">go</a><h2>One</h2>', ["#one"]],
  ])(
    "should localize only matching fragments with one source URL: %s",
    (html, expected) => {
      editor = new Editor({
        content: "## One",
        contentType: "markdown",
        extensions: createEditorExtensions({}),
      });
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "copied text");
      clipboardData.setData("text/html", html);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(
        [...editor.view.dom.querySelectorAll("a")].map((anchor) =>
          anchor.getAttribute("href")
        )
      ).toStrictEqual(expected);
    }
  );

  it("should keep localized links in tables when native clipboard reading fails", async () => {
    const target = new Editor({
      content: "",
      extensions: createEditorExtensions({
        readClipboardSource: async () => {
          throw new Error("The clipboard is unavailable.");
        },
      }),
    });

    editor = target;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "copied text");
    clipboardData.setData(
      "text/html",
      '<table><thead><tr><th>Contents</th></tr></thead><tbody><tr><td><a href="https://source.test/page#one">One</a></td></tr></tbody></table><h2>One</h2><ul><li><input type="checkbox" checked> Done</li></ul>'
    );
    await act(async () => {
      target.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(target);
    });

    expect(serializeMarkdown(editor)).toContain("| [One](#one) |");
    expect(serializeMarkdown(editor).trimEnd()).toMatch(
      /## One\n\n- \[x\] Done$/u
    );
  });

  it.each([
    [
      '<ul><li><input type="checkbox" disabled> Map points</li><li><input type="checkbox" checked disabled> Done</li></ul>',
      "- [ ] Map points\n- [x] Done",
    ],
    [
      "<ul><li>[ ] Map points</li><li>[x] Done</li><li>[X] Also done</li></ul>",
      "- [ ] Map points\n- [x] Done\n- [x] Also done",
    ],
    [
      "<ul><li>bullet</li><li><p>[ ] <strong>task</strong></p><ul><li>[x] child</li></ul></li><li>last</li></ul>",
      "- bullet\n\n- [ ] **task**\n  - [x] child\n\n- last",
    ],
  ])(
    "should preserve pasted HTML tasks and their content: %s",
    (html, markdown) => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const before = editor.getJSON();
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "copied text");
      clipboardData.setData("text/html", html);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(serializeMarkdown(editor).trimEnd()).toBe(markdown);
      expect(editor.commands.undo()).toBeTruthy();
      expect(editor.getJSON()).toEqual(before);
    }
  );

  it.each([
    ['<ol start=""><li>x</li><li>y</li></ol>', "1. x\n2. y"],
    ['<ol start="x"><li>x</li></ol>', "1. x"],
    ['<ol start="-1"><li>x</li></ol>', "1. x"],
    ['<ol start="0"><li>x</li></ol>', "0. x"],
    ['<ol start="5"><li>x</li><li>y</li></ol>', "5. x\n6. y"],
    ['<ol start=" 5"><li>x</li></ol>', "5. x"],
    ['<ol start="+5"><li>x</li></ol>', "5. x"],
    ['<ol start="123456789"><li>x</li></ol>', "123456789. x"],
    [
      '<ol start="999999999"><li>x</li><li>y</li></ol>',
      "999999999. x\n999999999. y",
    ],
    ['<ol start="0000000002"><li>x</li></ol>', "2. x"],
    ['<ol start="0000000000"><li>x</li></ol>', "0. x"],
    ['<ol start="1000000000"><li>x</li></ol>', "1. x"],
    ['<ol start="01000000000"><li>x</li></ol>', "1. x"],
    ['<ol type="a"><li>x</li></ol>', "1. x"],
    ['<ol type="i" start="0"><li>x</li></ol>', "0. x"],
    [
      '<ol><li>one<ol style="list-style-type:lower-alpha"><li>sub</li></ol></li></ol>',
      "1. one\n   1. sub",
    ],
  ])(
    "should save a pasted ordered list with markers it can read back: %s",
    (html, markdown) => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/html", html);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(serializeMarkdown(editor).trimEnd()).toBe(markdown);
    }
  );

  it.each([
    ["two paragraphs", "<p>x</p><p>y</p>", "cx<br>y"],
    ["a list", "<ul><li>x</li><li>y</li></ul>", "cx<br>y"],
    [
      "a heading and a paragraph",
      "<h2>x</h2><p><strong>y</strong></p>",
      "cx<br>**y**",
    ],
    ["a quote", "<blockquote><p>x</p><p>y</p></blockquote>", "cx<br>y"],
    ["code", "<pre><code>x\ny</code></pre>", "cx<br>y"],
  ])("should paste %s into a cell as its lines", (_name, html, cell) => {
    editor = new Editor({
      content: "| a |\n| --- |\n| c |",
      contentType: "markdown",
      extensions: createEditorExtensions({}),
    });

    const clipboardData = new DataTransfer();

    // The end of `c`, the cell under the header.
    editor.commands.setTextSelection(12);
    clipboardData.setData("text/html", html);
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor).trimEnd().split("\n").slice(2)).toEqual([
      `| ${cell.padEnd(Math.max(3, cell.length))} |`,
    ]);
  });

  it.each([
    ["a list", "- x\n- y", "cx<br>y"],
    ["two paragraphs", "**x**\n\ny", "c**x**<br>y"],
    ["plain lines", "x\ny", "cx<br>y"],
    ["code over two lines", "**see** `x\ny`", "c**see** `x y`"],
  ])(
    "should paste text for %s into a cell as its lines",
    async (_name, text, cell) => {
      editor = new Editor({
        content: "| a |\n| --- |\n| c |",
        contentType: "markdown",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });

      editor.commands.setTextSelection(12);
      pasteText(editor, text);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd().split("\n").slice(2)).toEqual([
        `| ${cell.padEnd(Math.max(3, cell.length))} |`,
      ]);
    }
  );

  it.each([
    [
      "text",
      async (target: Editor) => {
        pasteText(target, "- x\n- y");
        await pasteSettled(target);
      },
    ],
    [
      "html",
      async (target: Editor) => {
        const clipboardData = new DataTransfer();

        clipboardData.setData("text/html", "<ul><li>x</li><li>y</li></ul>");
        target.view.dom.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData })
        );
        await pasteSettled(target);
      },
    ],
  ])(
    "should keep a list pasted as %s over a selection that ends in a cell",
    async (_name, paste) => {
      editor = new Editor({
        content: "para\n\n| h |\n| --- |\n| cell |",
        contentType: "markdown",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });

      // From inside `para` to inside `cell`.
      editor.commands.setTextSelection({ from: 3, to: 20 });
      await paste(editor);

      expect(editor.$node("bulletList")).not.toBeNull();
    }
  );

  it.each([
    ["*", "* a"],
    ["+", "+ a"],
  ])("should keep the %s marker of a copied list", (marker, markdown) => {
    const copied = new Editor({
      content: markdown,
      contentType: "markdown",
      extensions: createEditorExtensions({}),
    });

    const html = copied.getHTML();

    copied.destroy();
    editor = new Editor({
      content: "",
      extensions: createEditorExtensions({}),
    });

    const clipboardData = new DataTransfer();

    clipboardData.setData("text/html", html);
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(html).toContain(`data-marker="${marker}"`);
    expect(serializeMarkdown(editor).trimEnd()).toBe(markdown);
  });

  it("should paste a table whose cell holds two paragraphs with a line break between them", () => {
    editor = new Editor({
      content: "",
      extensions: createEditorExtensions({}),
    });

    const clipboardData = new DataTransfer();

    clipboardData.setData(
      "text/html",
      "<table><tr><th>h</th><th>i</th></tr><tr><td><p>x</p><p>y</p></td><td><ul><li>z</li></ul></td></tr></table>"
    );
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor).trimEnd()).toBe(
      "| h      | i   |\n| ------ | --- |\n| x<br>y | z   |"
    );
  });

  it("should paste a line break in a heading as a space", () => {
    editor = new Editor({
      content: "",
      extensions: createEditorExtensions({}),
    });

    const clipboardData = new DataTransfer();

    clipboardData.setData("text/html", "<h2>a<br>b</h2>");
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor).trimEnd()).toBe("## a b");
  });

  it("should keep a heading whole when it takes pasted line separators", () => {
    editor = new Editor({
      content: "# h",
      contentType: "markdown",
      extensions: createEditorExtensions({}),
    });

    const clipboardData = new DataTransfer();

    clipboardData.setData("text/plain", "one\u2028two\u2029three");
    editor.commands.setTextSelection(2);
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData })
    );

    expect(serializeMarkdown(editor).trimEnd()).toBe(
      "# hone\u2028two\u2029three"
    );
  });

  it.each([false, true])(
    "should recover local fragments from rendered HTML with native reading %s",
    async (native) => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: native ? async () => null : undefined,
        }),
      });
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "copied text");
      clipboardData.setData(
        "text/html",
        '<p><a href="https://source.test/page#first">one</a> <a href="https://source.test/page#first-1">two</a> <a href="https://source.test/page#missing">elsewhere</a></p><h2>First</h2><h2>First</h2>'
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "[one](#first) [two](#first-1) [elsewhere](https://source.test/page#missing)\n\n## First\n\n## First"
      );
    }
  );

  describe("code paste", () => {
    it.each([
      "the clipboard metadata is invalid",
      "the clipboard command is unavailable",
    ])(
      "should preserve the original paste when reading fails: %s",
      async (reason) => {
        editor = new Editor({
          content: "before replace after",
          extensions: createEditorExtensions({
            readClipboardSource: () => {
              throw new Error(reason);
            },
          }),
        });
        const before = editor.getJSON();
        const clipboardData = new DataTransfer();

        editor.commands.setTextSelection({ from: 8, to: 15 });
        clipboardData.setData("text/plain", "bold");
        clipboardData.setData("text/html", "<p><strong>bold</strong></p>");
        editor.view.dom.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData })
        );
        await pasteSettled(editor);

        expect(editor.getJSON().content?.[0]).toEqual({
          content: [
            { text: "before ", type: "text" },
            { marks: [{ type: "bold" }], text: "bold", type: "text" },
            { text: " after", type: "text" },
          ],
          type: "paragraph",
        });
        expect(editor.commands.undo()).toBeTruthy();
        expect(editor.getJSON()).toEqual(before);
      }
    );

    it("should wait for an earlier paste before inserting a failed paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first"
              ? await first.promise
              : await Promise.reject(
                  new Error("the clipboard metadata is invalid")
                ),
        }),
      });
      pasteText(editor, "first");
      pasteText(editor, "second");
      first.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecond");
    });

    it("should leave an unmounted editor alone when the clipboard read fails", async () => {
      const clipboard = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "before",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await clipboard.promise,
        }),
      });
      pasteText(editor, "after");
      const settled = pasteSettled(editor);
      editor.destroy();
      clipboard.reject(new Error("the clipboard metadata is invalid"));
      await settled;

      expect(editor.state.doc.textContent).toBe("before");
    });

    it("should keep consecutive native pastes in their original order", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();
      const second = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : await second.promise,
        }),
      });
      pasteText(editor, "first");
      pasteText(editor, "second");
      second.resolve({ kind: "code", language: "python" });
      first.resolve({ kind: "code", language: "python" });
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecond");
    });

    it("should autolink a pending paste that lands after a notras copy was pasted", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const firstData = new DataTransfer();
      const secondData = new DataTransfer();

      firstData.setData("text/plain", "see https://example.com");
      firstData.setData("text/html", "<p>see https://example.com</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: firstData })
      );
      secondData.setData("text/plain", " copied");
      secondData.setData("text/html", '<p data-pm-slice="1 1 []"> copied</p>');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe(
        "see [https://example.com](https://example.com) copied"
      );
    });

    it("should keep a URL plain in a pending notras copy that lands after an outside paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const copy = new DataTransfer();
      const outside = new DataTransfer();

      copy.setData("text/plain", "see https://example.com");
      copy.setData(
        "text/html",
        '<p data-pm-slice="1 1 []">see https://example.com</p>'
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: copy })
      );
      outside.setData("text/plain", "more");
      outside.setData("text/html", "<p>more</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: outside })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe("see https://example.commore");
    });

    it("should keep an HTML-only paste after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const firstData = new DataTransfer();
      const secondData = new DataTransfer();

      firstData.setData("text/plain", "first");
      firstData.setData("text/html", "<p>first</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: firstData })
      );
      secondData.setData("text/html", "<ul><li>[x] second</li></ul>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe("firstsecond");
    });

    it("should keep a pasted code block after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const firstData = new DataTransfer();
      const secondData = new DataTransfer();

      firstData.setData("text/plain", "first");
      firstData.setData("text/html", "<p>first</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: firstData })
      );
      secondData.setData("text/plain", "second");
      secondData.setData("text/html", "<pre><code>second</code></pre>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe("firstsecond");
    });

    it("should paste literal text into code after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "<p></p><pre><code>ab</code></pre>",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const firstData = new DataTransfer();
      const secondData = new DataTransfer();

      editor.commands.setTextSelection(1);
      firstData.setData("text/plain", "first");
      firstData.setData("text/html", "<p>first</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: firstData })
      );
      // Between `a` and `b` in the code block.
      editor.commands.setTextSelection(4);
      secondData.setData("text/plain", "# second");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "first\n\n```\na# secondb\n```"
      );
    });

    it("should keep a paste made while a queued paste replays in order", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();
      const second = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : await second.promise,
        }),
      });
      const thirdData = new DataTransfer();

      pasteText(editor, "first");
      pasteText(editor, "second");
      const firstLanded = Promise.withResolvers<null>();
      editor.once("update", () => {
        firstLanded.resolve(null);
      });
      first.resolve(null);
      await firstLanded.promise;
      thirdData.setData("text/html", "<p>third</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: thirdData })
      );
      second.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecondthird");
    });

    it("should read a queued paste's source while the clipboard still holds it", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();
      let clipboard = "second";

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) => {
            if (text === "first") {
              return await first.promise;
            }

            return clipboard === text
              ? { kind: "code", language: "python" }
              : null;
          },
        }),
      });

      pasteText(editor, "first");
      pasteText(editor, "second");
      clipboard = "something else";
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe("first`second`");
    });

    it("should wait for a composition to end before pasting a queued paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });

      pasteText(editor, "first");
      pasteText(editor, "second");
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      first.resolve(null);
      await sleep(0);
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecond");
    });

    it("should keep a queued rich paste rich while Shift is held", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });
      const clipboardData = new DataTransfer();

      pasteText(editor, "first");
      clipboardData.setData("text/plain", "bold");
      clipboardData.setData("text/html", "<p><strong>bold</strong></p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe("first**bold**");
    });

    it("should land a second paste over the same selection after the first", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "keep",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });
      const secondData = new DataTransfer();

      editor.commands.setTextSelection({ from: 1, to: 5 });
      pasteText(editor, "first");
      secondData.setData("text/html", "<p>second</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecond");
    });

    it("should land a second paste over a selected rule after the first", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "<p>a</p><hr><p>b</p>",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });

      editor.commands.setNodeSelection(3);
      pasteText(editor, "first");
      pasteText(editor, "second");
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe("a\n\nfirstsecond\n\nb");
    });

    it("should keep a link-only paste after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const clipboardData = new DataTransfer();

      pasteText(editor, "first");
      clipboardData.setData("text/uri-list", "https://example.com/");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firsthttps://example.com/");
    });

    it("should keep a queued paste plain when Shift was held as it was made", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });
      const clipboardData = new DataTransfer();

      pasteText(editor, "first");
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true })
      );
      clipboardData.setData("text/plain", "bold");
      clipboardData.setData("text/html", "<p><strong>bold</strong></p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe("firstbold");
    });

    it("should replace the selection when an earlier paste over it fails", async () => {
      const saved = Promise.withResolvers<string>();

      editor = new Editor({
        content: "keep",
        extensions: createEditorExtensions({
          saveImage: async () => await saved.promise,
        }),
      });
      const imageData = new DataTransfer();

      imageData.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
          type: "image/png",
        })
      );
      editor.commands.setTextSelection({ from: 1, to: 5 });
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: imageData })
      );
      pasteText(editor, "text");
      saved.reject(new Error("The disk is full"));
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("text");
    });

    it("should queue a paste made during a composition behind a pending paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async (text) =>
            text === "first" ? await first.promise : null,
        }),
      });

      pasteText(editor, "first");
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      pasteText(editor, "second");
      first.resolve(null);
      await sleep(0);
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend"));
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstsecond");
    });

    it("should keep a table paste into a cell after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "| a | b |\n| --- | --- |\n| c | d |",
        contentType: "markdown",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      const firstData = new DataTransfer();
      const secondData = new DataTransfer();

      // The end of `c`, in the second row's first cell.
      editor.commands.setTextSelection(17);
      firstData.setData("text/plain", "first");
      firstData.setData("text/html", "<p>first</p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: firstData })
      );
      secondData.setData("text/plain", "x\ty");
      secondData.setData(
        "text/html",
        "<table><tr><td>x</td><td>y</td></tr></table>"
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: secondData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "| a   | b   |\n| --- | --- |\n| x   | y   |"
      );
    });

    it("should keep an image after a pending native paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
          saveImage: async () => "attachments/pasted-1.png",
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
          type: "image/png",
        })
      );
      pasteText(editor, "first");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe(
        "first![](attachments/pasted-1.png)"
      );
    });

    it("should toast a failed image save only after the paste ahead of it lands", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      render(createElement(Toaster));
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
          saveImage: async () => {
            throw Object.assign(new Error("The disk is full"), {
              kind: "failed",
            });
          },
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
          type: "image/png",
        })
      );
      const reported = vi.spyOn(toast, "add");
      onTestFinished(() => {
        reported.mockRestore();
      });
      const reportsAtLanding = Promise.withResolvers<number>();
      editor.once("update", () => {
        reportsAtLanding.resolve(reported.mock.calls.length);
      });
      pasteText(editor, "first");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      first.resolve(null);

      await expect(reportsAtLanding.promise).resolves.toBe(0);
      await expect(
        screen.findByText("The disk is full")
      ).resolves.toBeDefined();
      expect(editor.state.doc.textContent).toBe("first");
    });

    it("should leave the selection alone when an empty paste waits on a pending paste", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "keep",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
        }),
      });
      editor.commands.setTextSelection(1);
      pasteText(editor, "first");
      editor.commands.setTextSelection({ from: 1, to: 5 });
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: new DataTransfer() })
      );
      first.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("firstkeep");
    });

    it("should preserve VS Code and Cursor code when WebKit omits their metadata", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({
            kind: "code",
            language: "python",
          }),
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "# comment\n\tprint(1)\n");
      clipboardData.setData(
        "text/html",
        '<div style="white-space: pre;"><div><span># comment</span></div><div>  print(1)</div></div>'
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.attrs.language).toBe("python");
      expect(editor.state.doc.firstChild?.textContent).toBe(
        "# comment\n\tprint(1)\n"
      );
      expect(editor.commands.undo()).toBeTruthy();
      expect(editor.state.doc.textContent).toBe("");
    });

    it("should paste one line from a code editor inline in place of the selection", () => {
      editor = new Editor({
        content: "before replace after",
        extensions: createEditorExtensions({}),
      });
      const before = editor.getJSON();
      const clipboardData = new DataTransfer();

      editor.commands.setTextSelection({ from: 8, to: 15 });
      clipboardData.setData("text/plain", "value");
      clipboardData.setData(
        "text/html",
        '<div style="white-space: pre;"><div><span>value</span></div></div>'
      );
      clipboardData.setData("vscode-editor-data", '{"mode":"ts"}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(editor.getJSON().content).toEqual([
        {
          content: [
            { text: "before ", type: "text" },
            { marks: [{ type: "code" }], text: "value", type: "text" },
            { text: " after", type: "text" },
          ],
          type: "paragraph",
        },
      ]);
      expect(editor.commands.undo()).toBeTruthy();
      expect(editor.getJSON()).toEqual(before);
    });

    it("should paste one line from Zed inline", async () => {
      editor = new Editor({
        content: "before after",
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({ kind: "code", language: null }),
        }),
      });
      editor.commands.setTextSelection(8);
      pasteText(editor, "print(1)");
      await pasteSettled(editor);

      expect(editor.getJSON().content).toEqual([
        {
          content: [
            { text: "before ", type: "text" },
            { marks: [{ type: "code" }], text: "print(1)", type: "text" },
            { text: "after", type: "text" },
          ],
          type: "paragraph",
        },
      ]);
    });

    it("should keep a whole-line copy ending in a newline as a code block", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "print(1)\n");
      clipboardData.setData("vscode-editor-data", '{"mode":"python"}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.attrs.language).toBe("python");
      expect(editor.state.doc.firstChild?.textContent).toBe("print(1)\n");
    });

    it("should parse a copy from a markdown file as markdown", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "# heading\n\n**bold**");
      clipboardData.setData(
        "text/html",
        '<div style="white-space: pre;"><div><span># heading</span></div><br><div><span>**bold**</span></div></div>'
      );
      clipboardData.setData("vscode-editor-data", '{"mode":"markdown"}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(editor.getJSON().content).toEqual([
        {
          attrs: { level: 1 },
          content: [{ text: "heading", type: "text" }],
          type: "heading",
        },
        {
          content: [{ marks: [{ type: "bold" }], text: "bold", type: "text" }],
          type: "paragraph",
        },
      ]);
    });

    it("should read the event's editor metadata before the native clipboard", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: () => {
            throw new Error("the clipboard command is unavailable");
          },
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "# comment\nprint(1)");
      clipboardData.setData("vscode-editor-data", '{"mode":"python"}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.attrs.language).toBe("python");
    });

    it("should preserve the original paste when the editor metadata is malformed", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "print(1)");
      clipboardData.setData("vscode-editor-data", '{"mode":12}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(editor.getJSON().content).toEqual([
        { content: [{ text: "print(1)", type: "text" }], type: "paragraph" },
      ]);
    });

    it("should preserve the original paste when the event metadata is malformed without the native reader", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "print(1)");
      clipboardData.setData("vscode-editor-data", '{"mode":12}');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(editor.getJSON().content).toEqual([
        { content: [{ text: "print(1)", type: "text" }], type: "paragraph" },
      ]);
    });

    it("should parse a plain ordered list written with parentheses", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      pasteText(editor, "1) one\n2) two");

      expect(editor.state.doc.firstChild?.type.name).toBe("orderedList");
      expect(editor.state.doc.firstChild?.childCount).toBe(2);
    });

    it("should paste Zed code of numbered lines as a block", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({ kind: "code", language: null }),
        }),
      });
      pasteText(editor, "1. one\n2. two");
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "```\n1. one\n2. two\n```"
      );
    });

    it("should fill table cells from a table pasted into a cell", async () => {
      editor = new Editor({
        content: "| a | b |\n| --- | --- |\n| c | d |",
        contentType: "markdown",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });
      const clipboardData = new DataTransfer();

      // The end of `c`, in the second row's first cell.
      editor.commands.setTextSelection(17);
      clipboardData.setData("text/plain", "x\ty");
      clipboardData.setData(
        "text/html",
        "<table><tr><td>x</td><td>y</td></tr></table>"
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "| a   | b   |\n| --- | --- |\n| x   | y   |"
      );
    });

    it("should paste Zed code as a block without a language", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({ kind: "code", language: null }),
        }),
      });
      pasteText(editor, "# comment\nprint(1)");
      await pasteSettled(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.attrs.language).toBeNull();
      expect(editor.state.doc.firstChild?.textContent).toBe(
        "# comment\nprint(1)"
      );
    });

    it("should preserve ordinary HTML after the native clipboard declines it", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "bold");
      clipboardData.setData("text/html", "<p><strong>bold</strong></p>");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );
      await pasteSettled(editor);

      expect(editor.getJSON().content?.[0]).toEqual({
        content: [{ marks: [{ type: "bold" }], text: "bold", type: "text" }],
        type: "paragraph",
      });
    });

    it.each([
      ["the app", async () => null],
      ["a browser", undefined],
    ])(
      "should keep rich HTML when its plain text looks like markdown in %s",
      async (_name, readClipboardSource) => {
        editor = new Editor({
          content: "",
          extensions: createEditorExtensions({ readClipboardSource }),
        });
        const clipboardData = new DataTransfer();

        clipboardData.setData("text/plain", "- one\n- two");
        clipboardData.setData(
          "text/html",
          '<p><a href="https://example.com">one</a> and <em>two</em></p>'
        );
        editor.view.dom.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData })
        );
        await pasteSettled(editor);

        expect(serializeMarkdown(editor)).toBe(
          "[one](https://example.com) and *two*"
        );
      }
    );

    it("should keep markdown marks literal in text copied from a rich-text app", async () => {
      editor = new Editor({
        content: "",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({ kind: "richText" }),
        }),
      });
      pasteText(editor, "run **x** and `ls`");
      await pasteSettled(editor);

      expect(editor.getJSON().content).toEqual([
        {
          content: [{ text: "run **x** and `ls`", type: "text" }],
          type: "paragraph",
        },
      ]);
    });

    it("should paste text copied from a rich-text app as text", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => ({ kind: "richText" }),
        }),
      });
      pasteText(editor, "# install deps\nnpm install");
      await pasteSettled(editor);

      expect(editor.getJSON().content?.map((node) => node.type)).toEqual([
        "paragraph",
        "paragraph",
      ]);
      expect(editor.state.doc.textContent).toBe("# install depsnpm install");
    });

    it("should still parse markdown when no native code metadata exists", async () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => null,
        }),
      });
      pasteText(editor, "~~~ts\nconst value = 1;\n~~~");
      await pasteSettled(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
      expect(editor.state.doc.firstChild?.attrs.language).toBe("ts");
    });

    it("should track the insertion point through edits while reading the clipboard", async () => {
      const clipboard = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "before after",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await clipboard.promise,
        }),
      });
      editor.commands.setTextSelection(8);
      pasteText(editor, "print(1)\nprint(2)");
      editor.commands.insertContentAt(1, "new ");
      clipboard.resolve({ kind: "code", language: "python" });
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe(
        "new before print(1)\nprint(2)after"
      );
      expect(editor.getJSON().content?.[1]?.type).toBe("codeBlock");
    });

    it("should leave an unmounted editor alone when the clipboard read finishes", async () => {
      const clipboard = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "before",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await clipboard.promise,
        }),
      });
      pasteText(editor, "print(1)");
      const settled = pasteSettled(editor);
      editor.destroy();
      clipboard.resolve({ kind: "code", language: "python" });
      await settled;

      expect(editor.state.doc.textContent).toBe("before");
    });

    it.each([
      {
        code: "# comment\nprint(1)",
        html: "",
        metadata: "",
        name: "backtick fences",
        text: "```python\n# comment\nprint(1)\n```",
      },
      {
        code: "# comment\nprint(1)",
        html: "",
        metadata: "",
        name: "tilde fences",
        text: "~~~python\n# comment\nprint(1)\n~~~",
      },
      {
        code: "print(1)",
        html: "",
        metadata: "",
        name: "tilde fences without markdown punctuation",
        text: "~~~python\nprint(1)\n~~~",
      },
      {
        code: "# comment\nprint(1)",
        html: "",
        metadata: '{"mode":"python"}',
        name: "VS Code metadata",
        text: "# comment\nprint(1)",
      },
      {
        code: "# comment\nprint(1)",
        html: '<pre><code class="language-python"># comment\nprint(1)</code></pre>',
        metadata: "",
        name: "HTML code",
        text: "# comment\nprint(1)",
      },
    ])(
      "should preserve $name as a code block",
      ({ code, html, metadata, text }) => {
        editor = new Editor({
          content: "",
          extensions: createEditorExtensions({}),
        });
        const clipboardData = new DataTransfer();

        clipboardData.setData("text/plain", text);
        clipboardData.setData("text/html", html);
        clipboardData.setData("vscode-editor-data", metadata);
        editor.view.dom.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData,
          })
        );

        expect(editor.getJSON().content?.[0]).toEqual({
          attrs: { language: "python" },
          content: [
            {
              text: code,
              type: "text",
            },
          ],
          type: "codeBlock",
        });
      }
    );

    it("should keep surrounding HTML prose beside its code block", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();

      clipboardData.setData("text/plain", "intro\n# comment\nprint(1)\noutro");
      clipboardData.setData(
        "text/html",
        '<p>intro</p><pre><code class="language-python"># comment\nprint(1)</code></pre><p>outro</p>'
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(editor.getJSON().content).toEqual([
        { content: [{ text: "intro", type: "text" }], type: "paragraph" },
        {
          attrs: { language: "python" },
          content: [{ text: "# comment\nprint(1)", type: "text" }],
          type: "codeBlock",
        },
        { content: [{ text: "outro", type: "text" }], type: "paragraph" },
      ]);
    });

    it("should insert markdown literally inside an existing code block", () => {
      editor = new Editor({
        content: "```python\nbefore after\n```",
        contentType: "markdown",
        extensions: createEditorExtensions({}),
      });
      editor.commands.setTextSelection(8);
      pasteText(editor, "# comment\n**literal**\n");

      expect(editor.state.doc.firstChild?.textContent).toBe(
        "before # comment\n**literal**\nafter"
      );
      expect(editor.state.doc.firstChild?.attrs.language).toBe("python");
      expect(editor.state.selection.$from.parent.type.name).toBe("codeBlock");
    });

    it("should replace the selection with code in one undo step", () => {
      editor = new Editor({
        content: "before replace after",
        extensions: createEditorExtensions({}),
      });
      const before = editor.getJSON();

      editor.commands.setTextSelection({ from: 8, to: 15 });
      pasteText(editor, "~~~ts\nconst value = 1;\n~~~");

      expect(editor.state.doc.textContent).toBe(
        "before const value = 1; after"
      );
      expect(editor.commands.undo()).toBeTruthy();
      expect(editor.getJSON()).toEqual(before);
    });

    it("should leave raw code without clipboard metadata as text", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      pasteText(editor, "const value = 1;");

      expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
      expect(editor.state.doc.textContent).toBe("const value = 1;");
    });

    it("should paste inline code and single-marker emphasis as rich text", () => {
      editor = new Editor({
        content: "",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({}),
      });
      pasteText(editor, "use `npm` and *it*");

      expect(editor.getJSON().content).toEqual([
        {
          content: [
            { text: "use ", type: "text" },
            { marks: [{ type: "code" }], text: "npm", type: "text" },
            { text: " and ", type: "text" },
            { marks: [{ type: "italic" }], text: "it", type: "text" },
          ],
          type: "paragraph",
        },
      ]);
    });

    it("should still paste markdown prose as rich text", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      pasteText(editor, "# heading\n\n**bold**");

      expect(editor.getJSON().content).toEqual([
        {
          attrs: { level: 1 },
          content: [{ text: "heading", type: "text" }],
          type: "heading",
        },
        {
          content: [{ marks: [{ type: "bold" }], text: "bold", type: "text" }],
          type: "paragraph",
        },
      ]);
    });
  });

  describe("autolink on paste", () => {
    it.each([
      ["see SKILL.md and pr.py", "see SKILL.md and pr.py"],
      ["see mastodon.social/@jimmy", "see mastodon.social/@jimmy"],
      ["see www.example.com", "see [www.example.com](https://www.example.com)"],
      ["mail hi@example.com", "mail [hi@example.com](mailto:hi@example.com)"],
      ["run `https://example.com`", "run `https://example.com`"],
    ])("should link GitHub's autolink shapes alone: %s", (text, expected) => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      pasteText(editor, text);

      expect(serializeMarkdown(editor).trimEnd()).toBe(expected);
    });

    it.each(["SKILL.md:12", "localhost:3000"])(
      "should paste %s over a selection as text",
      (text) => {
        editor = new Editor({
          content: "<p>word</p>",
          extensions: createEditorExtensions({}),
        });
        editor.commands.setTextSelection({ from: 1, to: 5 });
        pasteText(editor, text);

        expect(serializeMarkdown(editor).trimEnd()).toBe(text);
      }
    );

    it.each([
      ["<p>word</p>", "[word](https://example.com)"],
      ["<p><code>word</code></p>", "[`word`](https://example.com)"],
    ])(
      "should link the selection when a URL is pasted over %s",
      (content, expected) => {
        editor = new Editor({
          content,
          extensions: createEditorExtensions({}),
        });
        editor.commands.setTextSelection({ from: 1, to: 5 });
        pasteText(editor, "https://example.com");

        expect(serializeMarkdown(editor).trimEnd()).toBe(expected);
      }
    );

    it("should link the selection over https when a www address is pasted over it", () => {
      editor = new Editor({
        content: "<p>word</p>",
        extensions: createEditorExtensions({}),
      });
      editor.commands.setTextSelection({ from: 1, to: 5 });
      pasteText(editor, "www.example.com");

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "[word](https://www.example.com)"
      );
    });

    it("should link a plain URL beside one inside inline code in pasted HTML", () => {
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({}),
      });
      const clipboardData = new DataTransfer();
      clipboardData.setData(
        "text/plain",
        "see https://a.example and run https://b.example"
      );
      clipboardData.setData(
        "text/html",
        "<p>see https://a.example and run <code>https://b.example</code></p>"
      );
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData })
      );

      expect(serializeMarkdown(editor).trimEnd()).toBe(
        "see [https://a.example](https://a.example) and run `https://b.example`"
      );
    });
  });

  describe("plain paste", () => {
    it("should paste markdown-looking text as typed", async () => {
      editor = new Editor({
        content: "",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({
          readClipboardText: async () => "# heading\n**bold**",
        }),
      });

      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      await pasteSettled(editor);

      expect(editor.getJSON().content).toEqual([
        { content: [{ text: "# heading", type: "text" }], type: "paragraph" },
        { content: [{ text: "**bold**", type: "text" }], type: "paragraph" },
      ]);
    });

    it("should paste where the key was pressed after the selection moves", async () => {
      const clipboard = Promise.withResolvers<string>();

      editor = new Editor({
        content: "before replace after",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({
          readClipboardText: async () => await clipboard.promise,
        }),
      });
      editor.commands.setTextSelection({ from: 8, to: 15 });
      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      editor.commands.setTextSelection(1);
      editor.commands.insertContent("x");
      clipboard.resolve("*plain*");
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("xbefore *plain* after");
    });

    it("should explain a clipboard with no text", async () => {
      render(createElement(Toaster));
      editor = new Editor({
        content: "note",
        extensions: createEditorExtensions({
          readClipboardText: async () => null,
        }),
      });

      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");

      await expect(
        screen.findByText("The clipboard holds no text")
      ).resolves.toBeDefined();
      expect(editor.state.doc.textContent).toBe("note");
    });

    it("should toast a failed plain paste only after the paste ahead of it lands", async () => {
      const first = Promise.withResolvers<ClipboardSource | null>();

      render(createElement(Toaster));
      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await first.promise,
          readClipboardText: async () => {
            throw Object.assign(new Error("The clipboard is unavailable."), {
              kind: "failed",
            });
          },
        }),
      });
      const reported = vi.spyOn(toast, "add");
      onTestFinished(() => {
        reported.mockRestore();
      });
      const reportsAtLanding = Promise.withResolvers<number>();
      editor.once("update", () => {
        reportsAtLanding.resolve(reported.mock.calls.length);
      });
      pasteText(editor, "first");
      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      first.resolve(null);

      await expect(reportsAtLanding.promise).resolves.toBe(0);
      await expect(
        screen.findByText("The clipboard is unavailable.")
      ).resolves.toBeDefined();
      expect(editor.state.doc.textContent).toBe("first");
    });

    it("should keep a plain paste ahead of a later paste", async () => {
      const plain = Promise.withResolvers<string>();
      const rich = Promise.withResolvers<ClipboardSource | null>();

      editor = new Editor({
        content: "",
        extensions: createEditorExtensions({
          readClipboardSource: async () => await rich.promise,
          readClipboardText: async () => await plain.promise,
        }),
      });
      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      pasteText(editor, "rich");
      plain.resolve("plain");
      rich.resolve(null);
      await pasteSettled(editor);

      expect(editor.state.doc.textContent).toBe("plainrich");
    });

    it("should still link a pasted URL", async () => {
      editor = new Editor({
        content: "",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({
          readClipboardText: async () => "see https://example.com",
        }),
      });

      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe(
        "see [https://example.com](https://example.com)"
      );
    });

    it("should link a pasted URL after a copy out of notras was pasted", async () => {
      editor = new Editor({
        content: "",
        enablePasteRules: ["link"],
        extensions: createEditorExtensions({
          readClipboardText: async () => " see https://example.com",
        }),
      });
      const copy = new DataTransfer();

      copy.setData("text/plain", "copied");
      copy.setData("text/html", '<p data-pm-slice="1 1 []">copied</p>');
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: copy })
      );
      editor.commands.keyboardShortcut("Mod-Alt-Shift-v");
      await pasteSettled(editor);

      expect(serializeMarkdown(editor)).toBe(
        "copied see [https://example.com](https://example.com)"
      );
    });
  });
});

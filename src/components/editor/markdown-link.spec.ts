import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import { isNotePath } from "@/core/links";

import { hasString } from "./attrs";
import { createEditorExtensions } from "./extensions";

/**
 * The markdown-link parity table. `should_find_the_markdown_note_links_the_editor_renders`
 * in `crates/notras-core/src/markdown.rs` asserts the same cases in the same
 * order, so what the index records and what the editor opens on a click can be
 * diffed by eye.
 */
const cases: [markdown: string, targets: string[]][] = [
  ["[a](b.md)", ["b.md"]],
  ["[a](./b.md)", ["./b.md"]],
  ["[a](../b.md)", ["../b.md"]],
  ["[a](B.MD)", ["B.MD"]],
  ["[a](b.md#h)", ["b.md#h"]],
  ["[a](sub/b%20c.md)", ["sub/b%20c.md"]],
  ['[a](b.md "title")', ["b.md"]],
  ["[a](b.md 'single')", ["b.md"]],
  ["[a](<b c.md>)", ["b c.md"]],
  ["[a](  b.md  )", ["b.md"]],
  ["[a](b\\(1\\).md)", ["b(1).md"]],
  ["[a][r]\n\n[r]: b.md", ["b.md"]],
  ["[b.md][]\n\n[b.md]: b.md", ["b.md"]],
  // A URL, an anchor, an absolute path, or another kind of file is not a note.
  ["<http://x>", []],
  ["[a](http://x/b.md)", []],
  ["[a](file:///x/b.md)", []],
  ["[a](mailto:x@y.z)", []],
  ["[a](#h)", []],
  ["[a](/abs/b.md)", []],
  ["[a](b.txt)", []],
  ["[a](b.md.txt)", []],
  ["[a](.md)", []],
  // The extension is the last one, and case does not matter.
  ["[a](b.MD.md)", ["b.MD.md"]],
  ["[a](b.markdown)", ["b.markdown"]],
  ["[a](b.md?x=1)", ["b.md?x=1"]],
  ["[a](b.md#^block)", ["b.md#^block"]],
  ["[a](b.md#h?x)", ["b.md#h?x"]],
  ["[a](notes/../b.md)", ["notes/../b.md"]],
  // Where the editor renders no link, the index records none.
  ["![i](b.md)", []],
  ["```\n[a](b.md)\n```", []],
  ["`[a](b.md)`", []],
  ["<span>[a](b.md)</span>", []],
  // Inline containers.
  ["# [a](b.md)", ["b.md"]],
  ["- [a](b.md)", ["b.md"]],
  ["[**a**](b.md)", ["b.md"]],
  ["[a](b.md) and [c](b.md)", ["b.md", "b.md"]],
  ["[a](b.md)[c](d.md)", ["b.md", "d.md"]],
  ['[a](b.md "t") x [[b]]', ["b.md"]],
  ["[[a]](b.md)", []],
  // A wikilink in a label leaves the brackets around it as text.
  ["[see [[a]]](b.md)", []],
  ["see http://x[a](b.md)", []],
  // A link with nothing in its label draws nothing to follow.
  ["[](b.md)", []],
  ["[![c](d.png)](b.md)", ["b.md"]],
];

/** The destination of every note link a markdown string parses into, in order. */
function destinations(markdown: string) {
  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  const hrefs: string[] = [];

  editor.state.doc.descendants((node) => {
    for (const mark of node.marks) {
      if (mark.type.name === "link" && hasString(mark.attrs, "href")) {
        hrefs.push(mark.attrs.href);
      }
    }

    return true;
  });

  editor.destroy();

  return hrefs;
}

describe("markdown link", () => {
  it.each(cases)(
    "should open the same note link the index records in %j",
    (markdown, expected) => {
      expect(destinations(markdown).filter(isNotePath)).toStrictEqual(expected);
    }
  );
});

describe("destination indexing parity", () => {
  it.each([
    ["[a](attachments/report.pdf)", ["attachments/report.pdf"]],
    ["<https://github.com/a>", ["https://github.com/a"]],
    ["https://github.com/a.", ["https://github.com/a"]],
    ["www.github.com/a", ["http://www.github.com/a"]],
    ["ada@example.com", ["mailto:ada@example.com"]],
    ["(https://github.com/a(b)).", ["https://github.com/a(b)"]],
    ["HTTPS://GitHub.com/a", ["HTTPS://GitHub.com/a"]],
    ["https://github.com/a'b", ["https://github.com/a'b"]],
    ["https://github.com/a[1]", ["https://github.com/a[1]"]],
    ["+ada@example.com", ["mailto:+ada@example.com"]],
    ["_ada@example.com_", ["mailto:ada@example.com"]],
    ["_see ada@example.com_", ["mailto:ada@example.com"]],
    ["__see ada@example.com__", ["mailto:ada@example.com"]],
    ["first\\_last@example.com", ["mailto:last@example.com"]],
    [
      "https://github.com/_foo and ada@example.com_",
      ["https://github.com/_foo"],
    ],
    [
      "__ada@example.com and bob@example.com_",
      ["mailto:ada@example.com", "mailto:bob@example.com"],
    ],
    [
      "https://github.com/*foo and https://example.com/a*b",
      ["https://github.com/*foo", "https://example.com/a*b"],
    ],
    ["__a__.b@example.com", ["mailto:.b@example.com"]],
    ["xmpp:ada@example.com/home.", ["xmpp:ada@example.com/home"]],
    ["1xmpp:ada@example.com", ["1xmpp:ada@example.com"]],
    ["XMPP:ada@example.com/home", ["mailto:ada@example.com"]],
    ["mailto:ada@example.com/home", ["mailto:ada@example.com"]],
    ["prefixhttps://github.com", []],
    ["1https://github.com", ["https://github.com"]],
    ["awww.github.com", []],
    ["(www.github.com", ["http://www.github.com"]],
    ["`c`www.github.com", []],
    ["<b>www.github.com", []],
    ["[a](b.md)www.github.com", ["b.md"]],
    ["\\!www.github.com", []],
    ["a\\\\!www.github.com", []],
    [">www.github.com", ["http://www.github.com"]],
    ["|a|\n|-|\n|www.github.com|", ["http://www.github.com"]],
    ["|a|\n|-|\n|a\\|www.github.com|", []],
    ["|a|\n|-|\n|\\|www.github.com|", []],
    ["a\\|www.github.com", []],
    ["a\uFEFFwww.github.com", []],
    ["a\u0085www.github.com", []],
    ["www.github.com\u0085a", ["http://www.github.com\u0085a"]],
    ["https://github.com/a\uFEFFb", ["https://github.com/a\uFEFFb"]],
    ["https://github.com/a&amp;", ["https://github.com/a"]],
    ["https://github.com/a&amp;&lt;.", ["https://github.com/a"]],
    ["https://github.com/a;", ["https://github.com/a"]],
    ["https://github.com/a&;", ["https://github.com/a&"]],
    ["https://github.com/a(foo", ["https://github.com/a(foo"]],
    ["https://github.com/a(b(c)d)", ["https://github.com/a(b(c)d)"]],
    ["(https://github.com/a(b(c)))", ["https://github.com/a(b(c))"]],
    ["https://github.com/a)b(c)", ["https://github.com/a)b(c"]],
    ["https://? ", []],
    ["www.", []],
    ["`https://github.com/a`", []],
    ["https://github.com/`a`b", ["https://github.com/`a`b"]],
    ["*https://github.com/a*b", ["https://github.com/a*b"]],
    ["*https://github.com/a*~~b~~", ["https://github.com/a*~~b"]],
    ["*https://github.com/a(b)*~~(c)~~", ["https://github.com/a(b)*~~(c)"]],
    ["*http://x(a)*~~[[b]]~~", ["http://x(a)*~~[[b]]"]],
    ["***http://x(a)***~~[[b]]~~", ["http://x(a)***~~[[b]]"]],
    ["_http://x(a)_~~[[b]]~~", ["http://x(a)_~~[[b]]"]],
    ["*http://xe\u0301*~~[[b]]~~", ["http://xe\u0301*~~[[b]]"]],
    ["***https://github.com/a(b)***~~c~~", ["https://github.com/a(b)***~~c"]],
    ["_https://github.com/a(b)_~~(c)~~", ["https://github.com/a(b)_~~(c)"]],
    ["see https://x.com[a](b.md)", ["https://x.com[a](b.md)"]],
    ["![a](https://github.com/a.png)", []],
    ["[https://github.com/a](b.md)", ["b.md"]],
    ["<span>https://github.com/a</span>", []],
    ["[[https://github.com\n[[a much longer valid wikilink target]]", []],
    ["\\[[https://github.com\n[[a much longer valid wikilink target]]", []],
    ["[[https://github.com]] https://example.com", ["https://example.com"]],
  ])("should index the destinations rendered in %s", (markdown, expected) => {
    expect(destinations(markdown)).toStrictEqual(expected);
  });
});

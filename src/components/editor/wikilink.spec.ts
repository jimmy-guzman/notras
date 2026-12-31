import { Editor } from "@tiptap/core";
import { describe, expect, it, onTestFinished } from "vitest";

import { wikilinkParts } from "@/core/notes";

import { createEditorExtensions } from "./extensions";

/**
 * The wikilink parity table. `should_find_the_wikilinks_the_editor_renders` in
 * `crates/notras-core/src/markdown.rs` asserts the same cases in the same
 * order, so what the editor renders as a pill or an embed and what the index
 * records can be diffed by eye. A case missing here is a case nothing checks.
 */
const cases: [markdown: string, targets: string[]][] = [
  ["see [[a]] here", ["a"]],
  ["[[a]] and [[b]]", ["a", "b"]],
  ["[[a]] [[a]]", ["a", "a"]],
  ["[[a]]\nnext line [[b]]", ["a", "b"]],
  ["[[a]]\n\n[[b]]", ["a", "b"]],
  ["a [[b]]  \nc", ["b"]],
  // The target is the link before an alias.
  ["[[a|alias]]", ["a"]],
  ["[[a#h]]", ["a#h"]],
  ["[[a#h|b]]", ["a#h"]],
  ["[[a|b|c]]", []],
  ["[[#h]]", ["#h"]],
  ["![[x.png|400]]", ["x.png"]],
  ["[[ spaced ]]", [" spaced "]],
  // A space keeps a destination invalid, so the wikilink inside it is drawn.
  ["*[a]([[b c]])*", ["b c"]],
  ["*[a]([[b c]])* [[d]]", ["b c", "d"]],
  ["_[a]([[b c]])_ [[d]]", ["b c", "d"]],
  ["[label]([[Some Note]])", ["Some Note"]],
  ["[a]([[b]])", []],
  ["[a]([[b]]) [[c]]", ["c"]],
  ["[[**a**]]", ["**a**"]],
  ["[[a\\]]", []],
  // A line separator is text inside its line, so a title can open on one.
  ["[[\u2028a]] [[b\u2029c]]", ["\u2028a", "b\u2029c"]],
  // An embed links to its note, and an escaped `!` leaves a plain wikilink.
  ["![[a]]", ["a"]],
  ["\\![[a]]", ["a"]],
  // A bracket inside the target, or nothing inside, opens no link.
  ["[[a]b]]", []],
  ["[[[a]]]", ["a"]],
  ["[[a]]]", ["a"]],
  ["[[]]", []],
  // A wikilink takes its bytes before a link or code span opens in them.
  ["[[a]](u)", ["a"]],
  ["[[`a`]]", ["`a`"]],
  ["[[a`]] [[b]] `c`", ["a`", "b"]],
  // A bare URL that runs into a wikilink takes it.
  ["http://x[[a]]", []],
  ["http://x**y**[[a]]", []],
  ["http://x`y`[[a]]", []],
  // `www.x` names no host, so it is no URL.
  ["www.x*y*[[a]]", ["a"]],
  // A bare URL runs to the next space, through the delimiter that would
  // close emphasis.
  ["*http://x*[[a]]", []],
  ["**http://x**[[a]]", []],
  ["~~http://x~~[[a]]", []],
  // An underscore in the host leaves no URL, so the emphasis closes.
  ["_http://x_[[a]]", ["a"]],
  ["a *b http://x*[[c]]", []],
  ["x*http://y*[[a]]", []],
  ["*http://x*~~[[a]]~~", []],
  ["*http://x*_[[a]]_", []],
  ["**http://x**__[[a]]__", []],
  ["*http://x(a)*~~c[[b]]~~", []],
  ["*http://x(a)*~~[[b]]~~", []],
  ["***http://x(a)***~~[[b]]~~", []],
  ["_http://x(a)_~~[[b]]~~", []],
  ["*http://xe\u0301*~~[[b]]~~", []],
  ["*http://x$*~~[[b]]~~", []],
  ["*http://x(a)*~~\u0085[[b]]~~", []],
  ["*http://x(a)*~~\uFEFF[[b]]~~", []],
  // The editor's table unescapes `\|` before reading a cell, so the `|` it leaves starts no `www.` URL and the wikilink stands.
  ["|a|\n|-|\n|\\|www.github.com[[b]]|", ["b"]],
  // A bracket behind an odd run of backslashes is text.
  ["a\\[[b]]", []],
  ["\\\\[[a]]", ["a"]],
  ["# see [[a]]", ["a"]],
  ["> [[a]]", ["a"]],
  ["| [[a]] |\n| --- |\n| x |", ["a"]],
  ["1. [[a]]", ["a"]],
  ["- [ ] [[a]]", ["a"]],
  ["- [[a]]\n  - [[b]]", ["a", "b"]],
  ["**[[a]]**", ["a"]],
  ["*[[a]]*", ["a"]],
  ["[see [[a]]](http://x)", ["a"]],
  ["[see [[**a**]]](x)", ["**a**"]],
  // An image's description is not prose.
  ["![see [[a]]](x)", []],
  // A link destination is not prose.
  ["[t]([[a]])", []],
  ["[x]: http://y\n[[a]]", ["a"]],
  ["`[[a]]`", []],
  ["`` ` [[a]] ``", []],
  ["` unclosed [[a]]", ["a"]],
  ["`` [[a]] `", ["a"]],
  ["text `code` [[a]] `more`", ["a"]],
  ["[[a]] `[[b]]`", ["a"]],
  ["`[[a]]` and [[b]]", ["b"]],
  ["```\n[[a]]\n```", []],
  ["~~~\n[[a]]\n~~~", []],
  ["```js\n[[a]]\n```\n[[b]]", ["b"]],
  ["````\n```\n[[a]]\n```\n````", []],
  ["~~~\n```\n[[a]]\n~~~", []],
  ["```\n[[a]]\n````", []],
  ["   ```\n[[a]]\n   ```", []],
  ["```\n[[a]]", []],
  ["[[a]]\n```\n[[b]]\n```", ["a"]],
  ["``` [[a]]\n```", []],
  // Backticks in the info string make it a paragraph, not a fence.
  ["```inline``` [[a]]", ["a"]],
  ["> ```\n> [[a]]\n> ```", []],
  ["- ```\n  [[a]]\n  ```", []],
  // Indented code, which CommonMark measures from the container.
  ["    [[a]]", []],
  ["\t[[a]]", []],
  ["para\n\n    [[a]]", []],
  ["para\n    [[a]]", ["a"]],
  ["- item\n    [[a]]", ["a"]],
  ["- item\n\n      [[a]]", []],
  // HTML blocks and comments are opaque.
  ["<!-- [[a]] -->", []],
  ["[[a]]<!-- [[b]] -->", ["a"]],
  ["<div>[[a]]</div>", []],
  ["line\n<div>\n[[a]]\n</div>", []],
  ["<span>\n[[a]]\n</span>", []],
  // A matching pair of inline tags hides what sits between them.
  ["<span>[[a]]</span>", []],
  ["x <span>[[a]]</span> y", []],
  ["<span>y</span> [[a]]", ["a"]],
  ["[[a]] <span>y</span>", ["a"]],
  ["<span>x</span>[[a]]<span>y</span>", ["a"]],
  ["<b>[[a]]</b> [[c]]", ["c"]],
  ["<span>x [[a]]</span> [[b]] <i>[[c]]</i>", ["b"]],
  ["<span>[[a]] <b>x</b></span>", []],
  ['<span title="[[a]]">x</span>', []],
  // An unmatched tag hides only itself.
  ["<span>[[a]]", ["a"]],
  ["[[a]]</span>", ["a"]],
  ["a <br> [[b]]", ["b"]],
  ["<kbd>k</kbd> [[a]]", ["a"]],
  ["<em>x</em>[[a]]", ["a"]],
];

/** The link before the alias of each wikilink and embed a markdown string parses into, in order. */
function wikilinkTargets(markdown: string) {
  const editor = new Editor({
    content: markdown,
    contentType: "markdown",
    element: document.createElement("div"),
    extensions: createEditorExtensions({}),
  });

  const targets: string[] = [];

  editor.state.doc.descendants((node) => {
    if (node.type.name === "wikilink" || node.type.name === "embed") {
      targets.push(wikilinkParts(String(node.attrs.title)).link);
    }

    return true;
  });

  editor.destroy();

  return targets;
}

describe("wikilink", () => {
  it.each(cases)(
    "should render a link where the index records one in %j",
    (markdown, expected) => {
      expect(wikilinkTargets(markdown)).toStrictEqual(expected);
    }
  );

  it("should show the alias on the pill and save the link as written", () => {
    const element = document.createElement("div");

    const editor = new Editor({
      content: "see [[a#h|b]] and ![[x.png|400]]",
      contentType: "markdown",
      element,
      extensions: createEditorExtensions({}),
    });

    onTestFinished(() => {
      editor.destroy();
    });

    expect(
      [...element.querySelectorAll(".wikilink")].map((pill) => pill.textContent)
    ).toStrictEqual(["b", "x.png"]);

    expect(editor.getMarkdown()).toBe("see [[a#h|b]] and ![[x.png|400]]");
  });
});

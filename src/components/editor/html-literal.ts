import { Node } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";

function textOf(node: JSONContent) {
  return (node.content ?? []).map((child) => child.text ?? "").join("");
}

/**
 * Raw HTML in a note is the author's text, so both nodes keep it byte for
 * byte and show it as code. Tiptap would otherwise parse it through the
 * schema, which drops a comment and strips the tags it does not render.
 * `code: true` is what keeps the serializer from escaping the text. The one
 * tag that is not code is an `<img>` the image node can draw and write back
 * whole, which the reader hands over.
 */
export const HtmlBlock = Node.create({
  code: true,
  content: "text*",
  group: "block",
  marks: "",
  name: "htmlBlock",
  parseHTML() {
    return [{ preserveWhitespace: "full", tag: "pre[data-html]" }];
  },
  renderHTML: () => ["pre", { "data-html": "" }, 0],
  renderMarkdown: textOf,
  whitespace: "pre",
});

export const HtmlInline = Node.create({
  code: true,
  content: "text*",
  group: "inline",
  inline: true,
  marks: "",
  name: "htmlInline",
  parseHTML() {
    return [{ tag: "code[data-html]" }];
  },
  renderHTML: () => ["code", { "data-html": "" }, 0],
  renderMarkdown: textOf,
});

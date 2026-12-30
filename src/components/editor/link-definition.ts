import { Node } from "@tiptap/core";

const TRAILING_NEWLINES = /\n+$/u;

/**
 * A link reference definition, `[label]: destination`, kept as the author's
 * text and shown as code. marked renders it to no HTML, so it needs a node of
 * its own for the save to write it back.
 */
export const LinkDefinition = Node.create({
  code: true,
  content: "text*",
  group: "block",
  markdownTokenName: "def",
  marks: "",
  name: "linkDefinition",
  parseHTML() {
    return [{ preserveWhitespace: "full", tag: "pre[data-definition]" }];
  },
  parseMarkdown: (token, helpers) => {
    if (token.raw === undefined) {
      throw new Error("The definition token has no source text");
    }

    return helpers.createNode("linkDefinition", undefined, [
      // marked keeps the line ending that closes the block, which the file
      // around the node writes, not its text.
      helpers.createTextNode(token.raw.replace(TRAILING_NEWLINES, "")),
    ]);
  },
  renderHTML: () => ["pre", { "data-definition": "" }, 0],
  renderMarkdown: (node) =>
    (node.content ?? []).map((child) => child.text ?? "").join(""),
  whitespace: "pre",
});

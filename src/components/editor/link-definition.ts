import { Node } from "@tiptap/core";

/**
 * A link reference definition, `[label]: destination`, kept as the author's
 * text and shown as code. It renders to no HTML, so it needs a node of its
 * own for the save to write it back.
 */
export const LinkDefinition = Node.create({
  code: true,
  content: "text*",
  group: "block",
  marks: "",
  name: "linkDefinition",
  parseHTML() {
    return [{ preserveWhitespace: "full", tag: "pre[data-definition]" }];
  },
  renderHTML: () => ["pre", { "data-definition": "" }, 0],
  renderMarkdown: (node) =>
    (node.content ?? []).map((child) => child.text ?? "").join(""),
  whitespace: "pre",
});

import "@/styles.css";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Editor } from "./editor";
import type { EditorHandle } from "./editor";

const CODE = `\`\`\`\n${"long line ".repeat(60)}end\n\`\`\``;

const CELLS = Array.from({ length: 30 }, (_, index) => `column ${index}`).join(
  " | "
);

const TABLE = `| ${CELLS} |\n|${" - |".repeat(30)}\n| ${CELLS} |`;

const BLOCKS = [
  {
    body: CODE,
    end: CODE.length - "\n```".length,
    name: "code line",
    selector: "pre",
  },
  {
    body: TABLE,
    end: TABLE.length,
    name: "table row",
    selector: ".table-viewport",
  },
];

interface Mounted {
  handle?: EditorHandle;
}

/** Mounts a note without focus, as a tab does while a panel keeps it. */
function mountNote(body: string, caret: number) {
  const ready: Mounted = {};

  render(
    <div className="flex h-100 w-150">
      <Editor
        initialCaret={caret}
        initialContent={body}
        labelledBy="tab"
        onReady={(handle) => {
          ready.handle = handle;
        }}
      />
    </div>
  );

  return ready;
}

/** How far a block is scrolled, from 0 at its start to 1 at its end. */
function scrolled(selector: string) {
  const block = document.querySelector(`.ProseMirror ${selector}`);

  if (block === null || block.scrollWidth <= block.clientWidth) {
    throw new Error(`${selector} has nothing to scroll.`);
  }

  return block.scrollLeft / (block.scrollWidth - block.clientWidth);
}

describe("caret in a block that scrolls sideways", () => {
  it.for(BLOCKS)(
    "should show a caret set at the end of a long $name",
    async ({ body, end, selector }) => {
      const ready = mountNote(body, 0);

      await waitFor(() => {
        expect(scrolled(selector)).toBe(0);
      });

      ready.handle?.setCaretSourceOffset(end);

      expect(scrolled(selector)).toBeCloseTo(1, 1);
    }
  );

  it.for(BLOCKS)(
    "should show a caret restored at the end of a long $name",
    async ({ body, end, selector }) => {
      mountNote(body, end);

      await waitFor(() => {
        expect(scrolled(selector)).toBeCloseTo(1, 1);
      });
    }
  );

  it.for(BLOCKS)(
    "should leave a long $name in place for a caret already in view",
    async ({ body, selector }) => {
      const ready = mountNote(body, 0);

      await waitFor(() => {
        expect(scrolled(selector)).toBe(0);
      });

      ready.handle?.setCaretSourceOffset(body.indexOf("l") + 1);

      expect(scrolled(selector)).toBe(0);
    }
  );
});

/** The gap above each of a note's blocks, from the one before it. */
function gapsAbove(blocks: string) {
  const boxes = Array.from(document.querySelectorAll(blocks), (block) =>
    block.getBoundingClientRect()
  );

  return boxes
    .slice(1)
    .map((box, index) => box.top - (boxes[index]?.bottom ?? 0));
}

describe("space around a code block", () => {
  it("should match the gap between two paragraphs", async () => {
    mountNote("one\n\ntwo\n\n```ts\nconst a = 1;\n```\n\nthree", 0);

    await waitFor(() => {
      const [paragraphs = 0, ...fence] = gapsAbove(
        ".ProseMirror > p, .ProseMirror pre"
      );

      expect(paragraphs).toBeGreaterThan(0);
      expect(fence).toHaveLength(2);

      for (const gap of fence) {
        expect(gap).toBeCloseTo(paragraphs, 0);
      }
    });
  });

  it("should match the gap between two paragraphs above a diagram that cannot be drawn", async () => {
    mountNote("one\n\ntwo\n\n```mermaid\nflowchart TD\n  A[\n```", 0);

    await waitFor(() => {
      const [paragraphs = 0, reason] = gapsAbove(
        ".ProseMirror > p, .ProseMirror .code-block-reason"
      );

      expect(paragraphs).toBeGreaterThan(0);
      expect(reason).toBeCloseTo(paragraphs, 0);
    });
  });

  it("should match the gap above a quote inside a list item", async () => {
    mountNote(
      "- one\n\n  ```ts\n  const a = 1;\n  ```\n\n- two\n\n  > quote",
      0
    );

    await waitFor(() => {
      const [fence] = gapsAbove(
        ".ProseMirror li:first-child > p, .ProseMirror li pre"
      );

      const [quote] = gapsAbove(
        ".ProseMirror li:last-child > p, .ProseMirror li blockquote"
      );

      expect(fence).toBeGreaterThan(0);
      expect(fence).toBeCloseTo(quote ?? 0, 0);
    });
  });

  it("should open a callout with a code block where it would open a paragraph", async () => {
    mountNote(
      "> [!NOTE]\n> one\n\ntwo\n\n> [!NOTE]\n> ```ts\n> const a = 1;\n> ```",
      0
    );

    await waitFor(() => {
      const [paragraph = 0, fence] = Array.from(
        document.querySelectorAll(
          ".ProseMirror blockquote p, .ProseMirror blockquote pre"
        ),
        (block) =>
          block.getBoundingClientRect().top -
          (block
            .closest("blockquote")
            ?.querySelector("[data-callout-title]")
            ?.getBoundingClientRect().bottom ?? 0)
      );

      expect(paragraph).toBeGreaterThan(0);
      expect(fence).toBeCloseTo(paragraph, 0);
    });
  });
});

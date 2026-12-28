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

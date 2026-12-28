import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";

import { closeTab, getTabState, restoredCaret } from "@/lib/tabs/store";

import { openNoteAtLine } from "./open-note-at-line";

describe("open a note at a line", () => {
  afterEach(() => {
    for (const tab of getTabState().tabs) {
      closeTab(tab.id);
    }

    clearMocks();
  });

  it("should put the caret at the end of the line, counted past the frontmatter", async () => {
    const body = "# Log\n\n- see Atlas\n- more";

    mockIPC(() => ({
      content: `---\ntags: [a]\n---\n${body}`,
      revision: "r",
      updatedAt: 0,
    }));
    await openNoteAtLine("log.md", 6);

    const caret = restoredCaret(getTabState().activeId);

    expect(getTabState().tabs.map(({ path }) => path)).toStrictEqual([
      "log.md",
    ]);
    expect(body.slice(0, caret)).toBe("# Log\n\n- see Atlas");
  });

  it("should open nothing when the note cannot be read", async () => {
    mockIPC(() => {
      throw Object.assign(new Error("the disk is busy"), { kind: "failed" });
    });
    await openNoteAtLine("log.md", 1);

    expect(getTabState().tabs).toStrictEqual([]);
  });
});

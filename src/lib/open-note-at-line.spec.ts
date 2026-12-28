import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";

import {
  closeTab,
  getTabState,
  openNote,
  registerTabHandles,
  restoredCaret,
} from "@/lib/tabs/store";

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

  it.each([
    {
      expected: "# Log\n\nadded\n\n- see Atlas",
      live: "# Log\n\nadded\n\n- see Atlas\n- more",
      name: "lines added above it",
    },
    {
      expected: "# A longer log\n\n- see Atlas",
      live: "# A longer log\n\n- see Atlas\n- more",
      name: "text added above it",
    },
    {
      expected: "- see Atlas",
      live: "- see Atlas\n- more",
      name: "lines removed above it",
    },
  ])(
    "should put the caret on the line in an open note with unsaved $name",
    async ({ expected, live }) => {
      const carets: number[] = [];

      openNote("log.md");
      registerTabHandles(getTabState().activeId, {
        exportPdf: async () => null,
        focus: () => {},
        getBody: () => live,
        getCaret: () => -1,
        insertText: () => {},
        setCaret: (offset) => {
          carets.push(offset);
        },
        setSource: () => {},
      });
      openNote("atlas.md", true);
      mockIPC(() => ({
        content: "---\ntags: [a]\n---\n# Log\n\n- see Atlas\n- more",
        revision: "r",
        updatedAt: 0,
      }));

      await openNoteAtLine("log.md", 6);

      expect(carets.map((caret) => live.slice(0, caret))).toStrictEqual([
        expected,
      ]);
    }
  );

  it("should leave the caret of an open note where it is when an unsaved edit removed the line", async () => {
    const carets: number[] = [];

    openNote("log.md");
    const log = getTabState().activeId;
    registerTabHandles(log, {
      exportPdf: async () => null,
      focus: () => {},
      getBody: () => "# Log\n\n- more",
      getCaret: () => -1,
      insertText: () => {},
      setCaret: (offset) => {
        carets.push(offset);
      },
      setSource: () => {},
    });
    openNote("atlas.md", true);
    mockIPC(() => ({
      content: "# Log\n\n- see Atlas\n- more",
      revision: "r",
      updatedAt: 0,
    }));

    await openNoteAtLine("log.md", 3);

    expect(getTabState().activeId).toBe(log);
    expect(carets).toStrictEqual([]);
  });

  it("should open only the last note chosen when an earlier one reads slower", async () => {
    const slow = Promise.withResolvers<unknown>();
    mockIPC(async (_command, args) =>
      JSON.stringify(args).includes("ant.md")
        ? await slow.promise
        : { content: "bee", revision: "r", updatedAt: 0 }
    );

    const ant = openNoteAtLine("ant.md", 1);
    await openNoteAtLine("bee.md", 1);
    slow.resolve({ content: "ant", revision: "r", updatedAt: 0 });
    await ant;

    expect(getTabState().tabs.map(({ path }) => path)).toStrictEqual([
      "bee.md",
    ]);
  });

  it("should open the last note chosen when an earlier one reads faster", async () => {
    const slow = Promise.withResolvers<unknown>();
    mockIPC(async (_command, args) =>
      JSON.stringify(args).includes("bee.md")
        ? await slow.promise
        : { content: "ant", revision: "r", updatedAt: 0 }
    );

    const ant = openNoteAtLine("ant.md", 1);
    const bee = openNoteAtLine("bee.md", 1);
    await ant;
    slow.resolve({ content: "bee", revision: "r", updatedAt: 0 });
    await bee;

    expect(getTabState().tabs.map(({ path }) => path)).toStrictEqual([
      "bee.md",
    ]);
  });

  it("should stay on a tab opened while the note was read", async () => {
    const slow = Promise.withResolvers<unknown>();
    mockIPC(async () => await slow.promise);

    const ant = openNoteAtLine("ant.md", 1);
    openNote("bee.md", true);
    slow.resolve({ content: "ant", revision: "r", updatedAt: 0 });
    await ant;

    expect(getTabState().tabs.map(({ path }) => path)).toStrictEqual([
      "bee.md",
    ]);
  });
});

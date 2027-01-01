import { createStore } from "@tanstack/react-store";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import { parse } from "valibot";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createNotePersistence } from "@/components/editor/note-persistence";
import type { SaveOutcome } from "@/components/editor/note-persistence";
import { Toaster } from "@/components/ui/toast";
import { parseNote } from "@/core/frontmatter";
import { readVisits } from "@/lib/recent-notes";

import {
  activateTab,
  changeNoteMetadata,
  closeOtherTabs,
  closeTab,
  closeTabsAfter,
  getTabHandles,
  getTabState,
  hasTabSnapshot,
  moveTab,
  openDraft,
  openNote,
  openTab,
  persistTabs,
  reclassifyTabs,
  refreshTabs,
  registerLoadedNote,
  registerTabHandles,
  registerTabRefresh,
  registerTabSnapshot,
  renameTab,
  reopenTab,
  restoredCaret,
  restoreTabs,
  showTab,
  useTabSnapshot,
} from "./store";
import type { TabSnapshot } from "./store";
import { PersistedTabsSchema, serializeTabs } from "./tab";

const STORAGE_KEY = "tabs";

describe("store", () => {
  it("should receive snapshots registered after the consumer mounts", ({
    onTestFinished,
  }) => {
    openNote("late-snapshot.md");
    const id = getTabState().activeId;
    onTestFinished(() => {
      closeTab(id);
    });
    const { result } = renderHook(() => useTabSnapshot(id));

    expect(result.current).toBeUndefined();

    const snapshot = createStore<TabSnapshot>({
      pinned: false,
      reason: undefined,
      sourceMode: false,
      status: "saved",
      tags: [],
      title: "Loaded",
    });

    act(() => {
      onTestFinished(
        registerTabSnapshot(
          id,
          createStore(() => snapshot.get())
        )
      );
    });

    expect(result.current?.title).toBe("Loaded");

    act(() => {
      snapshot.setState((state) => ({ ...state, title: "Edited" }));
    });

    expect(result.current?.title).toBe("Edited");
  });

  describe(restoreTabs, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should report nothing to restore when no store was written", () => {
      expect(restoreTabs()).toBeFalsy();
    });

    it("should report nothing to restore from a store that is not json", () => {
      localStorage.setItem(STORAGE_KEY, "{oops");

      expect(restoreTabs()).toBeFalsy();
    });

    it("should log and report nothing to restore when the store cannot be read", async ({
      onTestFinished,
    }) => {
      const logged: { args: unknown; command: string }[] = [];
      mockIPC((command, args) => {
        logged.push({ args, command });
      });

      const read = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
        throw new DOMException("Storage access is denied", "SecurityError");
      });

      onTestFinished(() => {
        read.mockRestore();
        clearMocks();
      });

      expect(restoreTabs()).toBeFalsy();

      await waitFor(() => {
        expect(logged).toMatchObject([{ command: "plugin:log|log" }]);
        expect(JSON.stringify(logged)).toContain(
          "could not read tabs: SecurityError: Storage access is denied"
        );
      });
    });

    it("should reopen the tabs a current store holds", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-b",
          carets: { "kept-b": 7 },
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
          ],
        })
      );

      expect(restoreTabs()).toBeTruthy();
      expect(getTabState().tabs.map((tab) => tab.id)).toStrictEqual([
        "kept-a",
        "kept-b",
      ]);
      expect(getTabState().activeId).toBe("kept-b");
      expect(restoredCaret("kept-b")).toBe(7);
    });

    it("should keep the caret of a tab that never mounted when writing the store", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-b",
          carets: { "kept-a": 12, "kept-b": 7 },
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();

      persistTabs();

      expect(
        parse(
          PersistedTabsSchema,
          JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")
        ).carets
      ).toStrictEqual({
        "kept-a": 12,
        "kept-b": 7,
      });
    });

    it("should report a mounted session until its tab closes", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-b",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();

      expect(hasTabSnapshot("kept-a")).toBeFalsy();

      registerTabSnapshot(
        "kept-a",
        createStore<TabSnapshot>(() => ({
          pinned: false,
          reason: undefined,
          sourceMode: false,
          status: "saved",
          tags: [],
          title: "Loaded",
        }))
      );

      expect(hasTabSnapshot("kept-a")).toBeTruthy();

      closeTab("kept-a");

      expect(hasTabSnapshot("kept-a")).toBeFalsy();
    });
  });

  it("should close the tab and report when the open set cannot be written", async ({
    onTestFinished,
  }) => {
    localStorage.setItem(
      STORAGE_KEY,
      serializeTabs({
        activeId: "kept-a",
        carets: {},
        tabs: [
          { id: "kept-a", kind: "note", path: "a.md" },
          { id: "kept-b", kind: "note", path: "b.md" },
        ],
      })
    );
    restoreTabs();
    render(createElement(Toaster));

    const write = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });

    onTestFinished(() => {
      write.mockRestore();
    });

    expect(() => {
      closeTab("kept-a");
    }).not.toThrow();
    expect(getTabState().tabs.map((tab) => tab.id)).toStrictEqual(["kept-b"]);
    expect(
      await screen.findByText("could not remember tabs")
    ).toBeInTheDocument();
    expect(screen.getByText("Storage is full")).toBeInTheDocument();
  });

  describe(reclassifyTabs, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should adopt an external tab the classifier calls a note", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-x",
          carets: {},
          tabs: [{ id: "kept-x", kind: "external", path: "/vault/a.md" }],
        })
      );
      restoreTabs();

      await reclassifyTabs(
        async () => [{ kind: "note", path: "a.md" }],
        "/vault"
      );

      expect(getTabState().tabs).toStrictEqual([
        { id: "kept-x", kind: "note", path: "a.md" },
      ]);
      expect(
        parse(
          PersistedTabsSchema,
          JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")
        ).tabs
      ).toStrictEqual([{ id: "kept-x", kind: "note", path: "a.md" }]);
    });

    it("should leave alone a tab the classifier keeps external", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-x",
          carets: {},
          tabs: [{ id: "kept-x", kind: "external", path: "/elsewhere/a.md" }],
        })
      );
      restoreTabs();

      await reclassifyTabs(
        async (paths) => paths.map((path) => ({ kind: "external", path })),
        "/vault"
      );

      expect(getTabState().tabs).toStrictEqual([
        { id: "kept-x", kind: "external", path: "/elsewhere/a.md" },
      ]);
    });

    it("should ask about a note tab by its full path and move it out as an external tab", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [{ id: "kept-a", kind: "note", path: "work/a.md" }],
        })
      );
      restoreTabs();
      const asked: string[][] = [];

      await reclassifyTabs(async (paths) => {
        asked.push(paths);

        return paths.map((path) => ({ kind: "external", path }));
      }, "/old");

      expect(asked).toStrictEqual([["/old/work/a.md"]]);
      expect(getTabState().tabs).toStrictEqual([
        { id: "kept-a", kind: "external", path: "/old/work/a.md" },
      ]);
    });

    it("should keep both files when a nested note takes the old root note's relative path", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "nested",
          carets: {},
          tabs: [
            {
              id: "nested",
              kind: "note",
              openingNotesDir: "/vault",
              path: "sub/plan.md",
            },
            { id: "root", kind: "note", path: "plan.md" },
          ],
        })
      );
      restoreTabs();
      await reclassifyTabs(
        async (paths) => {
          expect(paths).toStrictEqual(["/vault/sub/plan.md", "/vault/plan.md"]);

          return [
            { kind: "note", path: "plan.md" },
            { kind: "external", path: "/vault/plan.md" },
          ];
        },
        "/vault",
        "/vault/sub"
      );

      expect(getTabState()).toStrictEqual({
        activeId: "nested",
        tabs: [
          {
            id: "nested",
            kind: "note",
            openingNotesDir: "/vault/sub",
            path: "plan.md",
          },
          { id: "root", kind: "external", path: "/vault/plan.md" },
        ],
      });
    });

    it("should leave a tab alone when it moved while the classifier answered", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [{ id: "kept-a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();

      await reclassifyTabs(async (paths) => {
        renameTab("kept-a", "b.md", "/old");

        return paths.map((path) => ({ kind: "external", path }));
      }, "/old");

      expect(getTabState().tabs).toStrictEqual([
        { id: "kept-a", kind: "note", path: "b.md" },
      ]);
    });

    it("should keep the restored tabs when the classifier rejects", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-x",
          carets: {},
          tabs: [{ id: "kept-x", kind: "external", path: "/vault/a.md" }],
        })
      );
      restoreTabs();

      await expect(
        reclassifyTabs(() => {
          throw new Error("no answer");
        }, "/vault")
      ).rejects.toThrow("no answer");
      expect(getTabState().tabs).toStrictEqual([
        { id: "kept-x", kind: "external", path: "/vault/a.md" },
      ]);
    });

    it("should skip a draft, which has no file to ask about", async () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [{ id: "kept-a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();
      openDraft();
      const asked: string[][] = [];

      await reclassifyTabs(async (paths) => {
        asked.push(paths);

        return [{ kind: "note", path: "a.md" }];
      }, "/vault");

      expect(asked).toStrictEqual([["/vault/a.md"]]);
      expect(getTabState().tabs.map((tab) => tab.kind)).toStrictEqual([
        "note",
        "draft",
      ]);

      closeTab(getTabState().activeId);
    });
  });

  describe(registerTabHandles, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should hand back the handles a live tab registered", () => {
      openNote("a.md");
      const [tab] = getTabState().tabs;

      const handles = {
        exportPdf: async () => null,
        focus: () => {},
        getCaret: () => 7,
        insertText: () => {},
        setSource: () => {},
      };

      registerTabHandles(tab?.id ?? "", handles);

      expect(getTabHandles(tab?.id ?? "")?.getCaret()).toBe(7);
    });

    it("should forget a tab's handles once it closes", () => {
      openNote("b.md");
      const [tab] = getTabState().tabs;
      const id = tab?.id ?? "";

      registerTabHandles(id, {
        exportPdf: async () => null,
        focus: () => {},
        getCaret: () => 7,
        insertText: () => {},
        setSource: () => {},
      });
      closeTab(id);

      expect(getTabHandles(id)).toBeUndefined();
    });
  });

  describe(refreshTabs, () => {
    it("should re-read only the open tabs that hold a changed path", () => {
      openNote("refresh/a.md", true);
      openNote("refresh/b.md", true);
      const refreshed: string[] = [];

      for (const tab of getTabState().tabs) {
        registerTabRefresh(tab.id, async () => {
          refreshed.push(tab.path);
        });
      }

      refreshTabs((tab) => tab.path === "refresh/b.md");

      expect(refreshed).toStrictEqual(["refresh/b.md"]);
    });

    it("should keep a newer refresher when an older registration is released", () => {
      openNote("refresh/c.md", true);
      const id = getTabState().activeId;
      const refreshed: string[] = [];

      const releaseOlder = registerTabRefresh(id, async () => {
        refreshed.push("older");
      });

      registerTabRefresh(id, async () => {
        refreshed.push("newer");
      });

      releaseOlder();
      refreshTabs((tab) => tab.id === id);

      expect(refreshed).toStrictEqual(["newer"]);
    });
  });

  describe(closeOtherTabs, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should keep only the named tab, and make it the active one", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-c",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
            { id: "kept-c", kind: "note", path: "c.md" },
          ],
        })
      );
      restoreTabs();

      closeOtherTabs("kept-a");

      expect(getTabState().tabs.map((tab) => tab.id)).toStrictEqual(["kept-a"]);
      expect(getTabState().activeId).toBe("kept-a");
    });

    it("should put the tabs it closed back left to right", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
            { id: "kept-c", kind: "note", path: "c.md" },
          ],
        })
      );
      restoreTabs();

      closeOtherTabs("kept-a");
      reopenTab();
      reopenTab();

      expect(getTabState().tabs.map((tab) => tab.path)).toStrictEqual([
        "a.md",
        "b.md",
        "c.md",
      ]);
    });

    it("should leave the strip alone when nothing holds the named id", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [{ id: "kept-a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();

      closeOtherTabs("gone");

      expect(getTabState().tabs.map((tab) => tab.id)).toStrictEqual(["kept-a"]);
    });
  });

  describe(openDraft, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should leave the reopen stack alone when a draft closes", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [{ id: "kept-a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();
      openDraft();
      closeTab(getTabState().activeId);

      reopenTab();

      expect(getTabState().tabs.map((tab) => tab.kind)).toStrictEqual(["note"]);
    });

    it("should persist no draft, and land the persisted active tab where the drafts came from", ({
      onTestFinished,
    }) => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      // A draft beside a.md, then a draft beside that one: the chain leads
      // back to a.md, while the tab to the right of the last draft is b.md.
      openDraft();
      openDraft();
      onTestFinished(() => {
        closeTab(getTabState().activeId);
        closeTab(getTabState().activeId);
      });

      persistTabs();

      const persisted = parse(
        PersistedTabsSchema,
        JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")
      );

      expect(persisted.tabs.map((tab) => tab.id)).toStrictEqual([
        "kept-a",
        "kept-b",
      ]);
      expect(persisted.activeId).toBe("kept-a");
      expect(getTabState().tabs).toHaveLength(4);
    });
  });

  describe(closeTabsAfter, () => {
    beforeEach(() => {
      localStorage.clear();
    });

    it("should keep the named tab and everything left of it", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
            { id: "kept-c", kind: "note", path: "c.md" },
          ],
        })
      );
      restoreTabs();

      closeTabsAfter("kept-b");

      expect(getTabState().tabs.map((tab) => tab.id)).toStrictEqual([
        "kept-a",
        "kept-b",
      ]);
    });

    it("should leave the active tab showing when it survives", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-a",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
            { id: "kept-c", kind: "note", path: "c.md" },
          ],
        })
      );
      restoreTabs();

      closeTabsAfter("kept-b");

      expect(getTabState().activeId).toBe("kept-a");
    });

    it("should show the named tab when the active one was closed", () => {
      localStorage.setItem(
        STORAGE_KEY,
        serializeTabs({
          activeId: "kept-c",
          carets: {},
          tabs: [
            { id: "kept-a", kind: "note", path: "a.md" },
            { id: "kept-b", kind: "note", path: "b.md" },
            { id: "kept-c", kind: "note", path: "c.md" },
          ],
        })
      );
      restoreTabs();

      closeTabsAfter("kept-a");

      expect(getTabState().activeId).toBe("kept-a");
    });
  });
});

describe(changeNoteMetadata, () => {
  it("should preserve successive tag edits before a rerender or save completes", async ({
    onTestFinished,
  }) => {
    const held = Promise.withResolvers<SaveOutcome>();
    const writes: string[] = [];

    const note = createNotePersistence(
      {
        content:
          "---\npinned: true\ntags: [kept, removed]\n---\n# Errands\n\nbody",
        path: "errands.md",
        revision: "r0",
        updatedAt: new Date(0),
      },
      {
        changePath: () => {
          throw new Error("no move requested");
        },
        clearStash: async () => {},
        onPathChanged: () => {},
        read: () => {
          throw new Error("no read requested");
        },
        stash: async () => {},
        write: async (_path, content) => {
          writes.push(content);

          return await held.promise;
        },
      }
    );

    openNote("errands.md");
    const id = getTabState().activeId;
    registerTabHandles(id, {
      editMetadata: note.editMetadata,
      exportPdf: async () => null,
      focus: () => {},
      getCaret: () => 0,
      insertText: () => {},
      setSource: () => {},
    });

    const changeTags = async (update: (current: string[]) => string[]) => {
      await changeNoteMetadata(note.store.state.path, ({ tags }) => ({
        tags: update(tags),
      }));
    };

    onTestFinished(() => {
      closeTab(id);
    });
    const changing: Promise<void>[] = [];
    changing.push(
      changeTags((current) => [...current, "first"]),
      changeTags((current) => [...current, "second"]),
      changeTags((current) => current.filter((tag) => tag !== "removed")),
      changeTags((current) => [...current, "temporary"])
    );

    expect(parseNote(note.store.state.content).frontmatter.tags).toContain(
      "temporary"
    );

    changing.push(
      changeTags((current) => current.filter((tag) => tag !== "temporary"))
    );

    expect(parseNote(note.store.state.content).frontmatter.tags).toStrictEqual([
      "kept",
      "first",
      "second",
    ]);

    held.resolve({
      kind: "committed",
      receipt: { path: "errands.md", revision: "r1", updatedAt: new Date(1) },
    });
    await Promise.all(changing);

    expect(parseNote(writes.at(-1) ?? "").frontmatter.tags).toStrictEqual([
      "kept",
      "first",
      "second",
    ]);
    expect(parseNote(note.store.state.content).frontmatter.pinned).toBeTruthy();
    expect(parseNote(note.store.state.content).body).toBe("# Errands\n\nbody");
  });

  it("should edit the live document and keep the chosen tags when saving fails", async ({
    onTestFinished,
  }) => {
    const held = Promise.withResolvers<SaveOutcome>();

    const note = createNotePersistence(
      {
        content: "---\ntags: [kept]\n---\n# Errands\n\nbody",
        path: "errands.md",
        revision: "r0",
        updatedAt: new Date(0),
      },
      {
        changePath: () => {
          throw new Error("no move requested");
        },
        clearStash: async () => {},
        onPathChanged: () => {},
        read: () => {
          throw new Error("no read requested");
        },
        stash: async () => {},
        write: async () => await held.promise,
      }
    );

    openNote("errands.md");
    const id = getTabState().activeId;
    registerTabHandles(id, {
      editMetadata: note.editMetadata,
      exportPdf: async () => null,
      focus: () => {},
      getCaret: () => 0,
      insertText: () => {},
      setSource: () => {},
    });

    const changeTags = async (update: (current: string[]) => string[]) => {
      await changeNoteMetadata(note.store.state.path, ({ tags }) => ({
        tags: update(tags),
      }));
    };

    onTestFinished(() => {
      closeTab(id);
    });
    const changing = changeTags((current) => [...current, "added"]);

    expect(parseNote(note.store.state.content).frontmatter.tags).toStrictEqual([
      "kept",
      "added",
    ]);

    held.reject(Object.assign(new Error("disk full"), { kind: "failed" }));

    await expect(changing).rejects.toThrow("disk full");
    expect(parseNote(note.store.state.content).frontmatter.tags).toStrictEqual([
      "kept",
      "added",
    ]);
    expect(note.store.state.status).toBe("failed");
  });
});

describe("note choices", () => {
  beforeEach(() => {
    for (const tab of getTabState().tabs) {
      closeTab(tab.id);
    }

    localStorage.clear();
  });

  it("should remember successful choices and leave automatic tab changes alone", () => {
    openNote("initial.md");
    const initial = getTabState().activeId;

    expect([...readVisits("/notes").keys()]).toStrictEqual([]);

    registerLoadedNote(initial, "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual(["initial.md"]);

    openNote("chosen.md", true);
    const chosen = getTabState().activeId;

    expect([...readVisits("/notes").keys()]).toStrictEqual(["initial.md"]);

    registerLoadedNote(chosen, "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual([
      "chosen.md",
      "initial.md",
    ]);

    activateTab(initial);

    expect([...readVisits("/notes").keys()]).toStrictEqual([
      "initial.md",
      "chosen.md",
    ]);

    showTab(chosen);
    moveTab(chosen, 0);
    closeTab(chosen);

    expect([...readVisits("/notes").keys()]).toStrictEqual([
      "initial.md",
      "chosen.md",
    ]);

    reopenTab();
    registerLoadedNote(chosen, "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual([
      "chosen.md",
      "initial.md",
    ]);

    activateTab(initial);
    openNote("chosen.md");

    expect([...readVisits("/notes").keys()]).toStrictEqual([
      "chosen.md",
      "initial.md",
    ]);
  });

  it("should ignore cancelled and unreadable openings, drafts and external files", () => {
    openNote("cancelled.md", true);
    const cancelled = getTabState().activeId;
    openNote("failed.md", true);
    registerLoadedNote(cancelled, "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual([]);

    closeTab(getTabState().activeId);
    registerLoadedNote(cancelled, "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual([]);

    openTab("external", "/outside.md");
    openDraft();

    expect([...readVisits("/notes").keys()]).toStrictEqual([]);
  });

  it("should count a showing draft's first file but not a background draft", () => {
    openDraft();
    const draft = getTabState().activeId;
    renameTab(draft, "first.md", "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual(["first.md"]);

    openNote("second.md", true);
    registerLoadedNote(getTabState().activeId, "/notes");
    openDraft();
    const background = getTabState().activeId;
    activateTab(draft);
    renameTab(background, "background.md", "/notes");

    expect([...readVisits("/notes").keys()]).not.toContain("background.md");
  });

  it("should restore tabs without recording visits and keep choices in the loaded library", () => {
    localStorage.setItem(
      "tabs",
      serializeTabs({
        activeId: "restored",
        carets: {},
        tabs: [{ id: "restored", kind: "note", path: "a.md" }],
      })
    );
    restoreTabs();
    registerLoadedNote("restored", "/notes");

    expect([...readVisits("/notes").keys()]).toStrictEqual([]);

    activateTab("restored");

    expect([...readVisits("/notes").keys()]).toStrictEqual(["a.md"]);

    closeTab("restored");
    openNote("b.md");
    registerLoadedNote(getTabState().activeId, "/other");

    expect([...readVisits("/other").keys()]).toStrictEqual(["b.md"]);
    expect([...readVisits("/notes").keys()]).toStrictEqual(["a.md"]);
  });
});

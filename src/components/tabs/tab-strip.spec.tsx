import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createStore } from "@tanstack/react-store";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense } from "react";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import { Titlebar } from "@/components/titlebar";
import { readVisits } from "@/lib/recent-notes";
import {
  closeTab,
  getTabState,
  registerLoadedNote,
  registerTabHandles,
  registerTabSnapshot,
  restoreTabs,
} from "@/lib/tabs/store";
import type { TabSnapshot } from "@/lib/tabs/store";
import type { Tab } from "@/lib/tabs/tab";
import { tabPanelId } from "@/lib/tabs/tab";
import type { NoteMeta_Serialize } from "@/server/adapters/bindings";

import { TabStrip } from "./tab-strip";

type NoteMeta = Omit<NoteMeta_Serialize, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

async function mountStrip(
  tabs: Tab[],
  activeId = tabs[0]?.id ?? "",
  notes: NoteMeta[] = [],
  notesDir = "/notes"
) {
  mockIPC((command) => {
    if (command === "get_notes_dir") {
      return notesDir;
    }

    if (command === "list_notes") {
      return notes;
    }

    if (command.startsWith("plugin:")) {
      return 0;
    }

    throw new Error(`unexpected command: ${command}`);
  });

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const { container } = render(
    <QueryClientProvider client={client}>
      <Suspense fallback={null}>
        <Titlebar>
          <TabStrip activeId={activeId} tabs={tabs} />
        </Titlebar>
      </Suspense>
    </QueryClientProvider>
  );

  await screen.findAllByRole("tab");

  return container;
}

describe("tab strip", () => {
  afterEach(() => {
    clearMocks();
  });

  it.each([
    { drag: false, visits: ["a.md"] },
    { drag: true, visits: [] },
  ])(
    "should count a tab click but leave history alone during a drag: $drag",
    async ({ drag, visits }) => {
      for (const tab of getTabState().tabs) {
        closeTab(tab.id);
      }

      localStorage.removeItem("recent-notes:/notes");
      const first = "a";
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "b",
          carets: {},
          tabs: [
            { id: first, kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      registerLoadedNote(first, "/notes");
      onTestFinished(() => {
        for (const tab of getTabState().tabs) {
          closeTab(tab.id);
        }

        localStorage.removeItem("recent-notes:/notes");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();
      const target = screen.getByRole("tab", { name: "a" });
      await user.pointer({
        coords: { x: 0, y: 0 },
        keys: "[MouseLeft>]",
        target,
      });

      expect(getTabState().activeId).toBe(first);
      expect([...readVisits("/notes").keys()]).toStrictEqual([]);

      if (drag) {
        await user.pointer({ coords: { x: 10, y: 0 }, target });
      }

      await user.pointer({ keys: "[/MouseLeft]", target });

      expect([...readVisits("/notes").keys()]).toStrictEqual(visits);
    }
  );

  describe("tab labels", () => {
    it("should use the indexed title for a note until the live title loads", async () => {
      const user = userEvent.setup();
      await mountStrip(
        [
          { id: "taste", kind: "note", path: "taste.md" },
          { id: "ideas", kind: "note", path: "ideas.md" },
        ],
        "taste",
        [
          {
            createdAt: 0,
            folder: "",
            path: "ideas.md",
            pinned: false,
            snippet: null,
            tags: [],
            title: "Ideas",
            updatedAt: 0,
          },
          {
            createdAt: 0,
            folder: "",
            path: "taste.md",
            pinned: false,
            snippet: null,
            tags: [],
            title: "TASTE",
            updatedAt: 0,
          },
        ]
      );

      expect(await screen.findByRole("tab", { name: "TASTE" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Ideas" })).toBeVisible();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        await screen.findByRole("menuitemradio", { name: "TASTE" })
      ).toBeVisible();

      const snapshot = createStore<TabSnapshot>({
        pinned: false,
        reason: undefined,
        sourceMode: false,
        status: "saved",
        tags: [],
        title: "Live title",
      });

      act(() => {
        onTestFinished(
          registerTabSnapshot(
            "taste",
            createStore(() => snapshot.get())
          )
        );
      });

      expect(screen.getByRole("tab", { name: "Live title" })).toBeVisible();
    });

    it.each([String.raw`C:\notes\draft.md`, "/notes/draft.md"])(
      "should use the filename until the live title loads for %s",
      async (path) => {
        const user = userEvent.setup();
        await mountStrip([{ id: "draft", kind: "external", path }]);

        expect(screen.getByRole("tab", { name: "draft" })).toBeVisible();

        await user.click(screen.getByRole("button", { name: "show tabs" }));

        expect(
          await screen.findByRole("menuitemradio", { name: "draft" })
        ).toBeVisible();

        const snapshot = createStore<TabSnapshot>({
          pinned: false,
          reason: undefined,
          sourceMode: false,
          status: "saved",
          tags: [],
          title: "Live title",
        });

        act(() => {
          onTestFinished(
            registerTabSnapshot(
              "draft",
              createStore(() => snapshot.get())
            )
          );
        });

        expect(screen.getByRole("tab", { name: "Live title" })).toBeVisible();
        expect(
          screen.getByRole("menuitemradio", { name: "Live title" })
        ).toBeVisible();
      }
    );
  });

  describe("tab list", () => {
    it("should list every open tab with the showing one checked", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
        { id: "b", kind: "note", path: "b.md" },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        await screen.findByRole("menuitemradio", { name: "a" })
      ).toBeChecked();
      expect(
        screen.getByRole("menuitemradio", { name: "b" })
      ).not.toBeChecked();
    });

    it("should list tabs under their folders with root notes first", async () => {
      await mountStrip(
        [
          { id: "a", kind: "note", path: "work/a.md" },
          { id: "b", kind: "note", path: "b.md" },
          { id: "c", kind: "note", path: "ideas/c.md" },
          { id: "d", kind: "note", path: "work/d.md" },
          { id: "e", kind: "draft", path: "" },
        ],
        "d"
      );
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      const groups = within(await screen.findByRole("menu")).getAllByRole(
        "group"
      );

      expect(
        groups.map((group) =>
          within(group)
            .getAllByRole("menuitemradio")
            .map((item) => item.textContent)
        )
      ).toStrictEqual([["b", "untitled"], ["a", "d"], ["c"]]);
      expect(
        within(screen.getByRole("group", { name: "work" })).getByRole(
          "menuitemradio",
          { name: "d" }
        )
      ).toBeChecked();
      expect(screen.getByRole("group", { name: "ideas" })).toBeInTheDocument();
    });

    it("should list tabs from one folder with no headings", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "work/a.md" },
        { id: "b", kind: "note", path: "work/b.md" },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        await screen.findByRole("menuitemradio", { name: "b" })
      ).toBeInTheDocument();
      expect(screen.queryByText("work")).not.toBeInTheDocument();
    });

    it("should group a file by its library folder inside the library and its absolute folder outside", async () => {
      await mountStrip([
        { id: "a", kind: "csv", path: "/notes/data/x.csv" },
        { id: "b", kind: "external", path: "/elsewhere/y.md" },
        { id: "c", kind: "code", path: "/notes-archive/z.ts" },
        { id: "d", kind: "external", path: "/w.md" },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        within(await screen.findByRole("group", { name: "data" })).getByRole(
          "menuitemradio",
          { name: "x.csv" }
        )
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole("group", { name: "/elsewhere" })).getByRole(
          "menuitemradio",
          { name: "y" }
        )
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole("group", { name: "/notes-archive" })).getByRole(
          "menuitemradio",
          { name: "z.ts" }
        )
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole("group", { name: "/" })).getByRole(
          "menuitemradio",
          { name: "w" }
        )
      ).toBeInTheDocument();
    });

    it("should head a Windows file outside the library by its folder", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
        { id: "b", kind: "csv", path: String.raw`C:\Users\me\x.csv` },
        { id: "c", kind: "code", path: String.raw`\\?\UNC\server\share\s.ts` },
        { id: "d", kind: "external", path: String.raw`C:\y.md` },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        within(
          await screen.findByRole("group", { name: String.raw`C:\Users\me` })
        ).getByRole("menuitemradio", { name: "x.csv" })
      ).toBeInTheDocument();
      expect(
        within(
          screen.getByRole("group", { name: String.raw`\\server\share` })
        ).getByRole("menuitemradio", { name: "s.ts" })
      ).toBeInTheDocument();
      expect(
        within(screen.getByRole("group", { name: "C:\\" })).getByRole(
          "menuitemradio",
          { name: "y" }
        )
      ).toBeInTheDocument();
    });

    it("should group a Windows file Rust keeps verbatim by its library folder", async () => {
      await mountStrip(
        [
          { id: "a", kind: "note", path: "a.md" },
          { id: "b", kind: "csv", path: String.raw`\\?\C:\notes\deep\x.csv` },
        ],
        "a",
        [],
        String.raw`C:\notes`
      );
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        within(await screen.findByRole("group", { name: "deep" })).getByRole(
          "menuitemradio",
          { name: "x.csv" }
        )
      ).toBeInTheDocument();
    });

    it("should group a file in a notes dir at a drive root by its library folder", async () => {
      await mountStrip(
        [
          { id: "a", kind: "note", path: "a.md" },
          { id: "b", kind: "csv", path: String.raw`D:\x\a.csv` },
        ],
        "a",
        [],
        "D:\\"
      );
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      expect(
        within(await screen.findByRole("group", { name: "x" })).getByRole(
          "menuitemradio",
          { name: "a.csv" }
        )
      ).toBeInTheDocument();
    });

    it("should keep a backslash in a Unix file name out of its folder", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
        { id: "b", kind: "csv", path: String.raw`/notes/a\b.csv` },
        { id: "c", kind: "note", path: "work/c.md" },
        { id: "d", kind: "csv", path: String.raw`/tmp/a\b.csv` },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));

      const groups = within(await screen.findByRole("menu")).getAllByRole(
        "group"
      );

      expect(
        groups.map(
          (group) => within(group).getAllByRole("menuitemradio").length
        )
      ).toStrictEqual([2, 1, 1]);
      expect(screen.getByRole("group", { name: "/tmp" })).toBeInTheDocument();
    });

    it("should show the tab picked from a folder's group", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "work/b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(
        within(await screen.findByRole("group", { name: "work" })).getByRole(
          "menuitemradio",
          { name: "b" }
        )
      );

      expect(getTabState().activeId).toBe("b");
    });

    it("should keep the showing tab when an arrow key is pressed on new note", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      act(() => {
        screen.getByRole("button", { name: "new note" }).focus();
      });
      await user.keyboard("{ArrowRight}{End}");

      expect(getTabState().activeId).toBe("a");
      expect(screen.getByRole("button", { name: "new note" })).toHaveFocus();
    });

    it("should keep the showing tab when an arrow key moves through a tab's context menu", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      await user.pointer({
        keys: "[MouseRight]",
        target: screen.getByRole("tab", { name: "a" }),
      });
      await screen.findByRole("menuitem", { name: "close" });
      await user.keyboard("{ArrowDown}{ArrowRight}");

      expect(getTabState().activeId).toBe("a");
    });

    it("should show the tab picked from the list", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "b" }));

      expect(getTabState().activeId).toBe("b");

      await waitFor(() => {
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      });
    });

    it("should close the list when the showing tab is picked", async () => {
      await mountStrip([{ id: "a", kind: "note", path: "a.md" }]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "a" }));

      await waitFor(() => {
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      });
    });

    it("should put focus in the note when the showing tab is picked", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [{ id: "a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
      });
      const panel = document.createElement("div");
      panel.id = tabPanelId("a");
      const note = document.createElement("textarea");
      panel.append(note);
      document.body.append(panel);
      onTestFinished(() => {
        panel.remove();
      });
      registerTabHandles("a", {
        exportPdf: async () => null,
        focus: () => {
          note.focus();
        },
        getCaret: () => 0,
        insertText: () => {},
        setSource: () => {},
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "a" }));

      await waitFor(() => {
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      });

      expect(note).toHaveFocus();
    });

    it("should leave focus on the chevron when the picked note cannot take it", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [{ id: "a", kind: "note", path: "a.md" }],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
      });
      const panel = document.createElement("div");
      panel.id = tabPanelId("a");
      panel.inert = true;
      const note = document.createElement("textarea");
      panel.append(note);
      document.body.append(panel);
      onTestFinished(() => {
        panel.remove();
      });
      registerTabHandles("a", {
        exportPdf: async () => null,
        focus: () => {
          note.focus();
        },
        getCaret: () => 0,
        insertText: () => {},
        setSource: () => {},
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "a" }));

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "show tabs" })).toHaveFocus();
      });
    });

    it("should leave focus on the chevron after a shortcut pick the note cannot take", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      const panel = document.createElement("div");
      panel.id = tabPanelId("a");
      const note = document.createElement("textarea");
      panel.append(note);
      document.body.append(panel);
      onTestFinished(() => {
        panel.remove();
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();

      act(() => {
        note.focus();
      });
      await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
      const item = await screen.findByRole("menuitemradio", { name: "b" });
      panel.inert = true;
      await user.click(item);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "show tabs" })).toHaveFocus();
      });
    });

    it("should return focus to where it was on esc after the shortcut opens the list", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
        { id: "b", kind: "note", path: "b.md" },
      ]);
      const user = userEvent.setup();

      await user.click(screen.getByRole("button", { name: "show tabs" }));
      await user.click(await screen.findByRole("menuitemradio", { name: "b" }));
      act(() => {
        screen.getByRole("tab", { name: "a" }).focus();
      });
      await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
      await screen.findByRole("menu");
      await user.keyboard("{Escape}");

      await waitFor(() => {
        expect(screen.getByRole("tab", { name: "a" })).toHaveFocus();
      });
    });

    it("should open the list with its shortcut", async () => {
      await mountStrip([{ id: "a", kind: "note", path: "a.md" }]);
      const user = userEvent.setup();

      await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");

      expect(
        await screen.findByRole("menuitemradio", { name: "a" })
      ).toBeVisible();
    });

    // 220px is one short of the 221px two tabs need: two 96px tabs, the
    // list's 1px line, then the 4px before the 24px new note button.
    it.each([
      { shown: ["c", "d"], width: 221 },
      { shown: ["d"], width: 220 },
    ])(
      "should show only the tabs that fit a $width px strip whole, holding the showing one",
      async ({ shown, width }) => {
        const Platform = globalThis.ResizeObserver;
        const reports: ResizeObserverCallback[] = [];

        // happy-dom lays nothing out and never reports, so the test does both.
        Object.assign(globalThis, {
          ResizeObserver: class extends Platform {
            constructor(onResize: ResizeObserverCallback) {
              super(onResize);
              reports.push(onResize);
            }
          },
        });
        onTestFinished(() => {
          Object.assign(globalThis, { ResizeObserver: Platform });
        });
        await mountStrip(
          [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
            { id: "c", kind: "note", path: "c.md" },
            { id: "d", kind: "note", path: "d.md" },
          ],
          "d"
        );
        // The room the strip has: the tablist sizes to its tabs inside it.
        const strip = screen.getByRole("tablist").parentElement;

        if (strip === null) {
          throw new Error("the tablist has no strip around it");
        }

        Object.defineProperty(strip, "clientWidth", { value: width });

        act(() => {
          for (const report of reports) {
            report([], new Platform(report));
          }
        });

        expect(
          screen.getAllByRole("tab").map((tab) => tab.textContent)
        ).toStrictEqual(shown);
      }
    );
  });

  describe("tab glyphs", () => {
    it.each([
      { glyph: "lucide-file-text", kind: "note", source: false },
      { glyph: "lucide-file-symlink", kind: "external", source: false },
      { glyph: "lucide-code-xml", kind: "note", source: true },
      { glyph: "lucide-code-xml", kind: "external", source: true },
    ] as const)(
      "should show $glyph for a $kind tab with source $source",
      async ({ glyph, kind, source }) => {
        localStorage.setItem(
          "tabs",
          JSON.stringify({
            activeId: "a",
            carets: {},
            tabs: [{ id: "a", kind, path: "/notes/a.md" }],
          })
        );
        restoreTabs();
        onTestFinished(() => {
          closeTab("a");
        });

        const snapshot = createStore<TabSnapshot>({
          pinned: false,
          reason: undefined,
          sourceMode: source,
          status: "saved",
          tags: [],
          title: "a",
        });

        onTestFinished(
          registerTabSnapshot(
            "a",
            createStore(() => snapshot.get())
          )
        );
        await mountStrip(getTabState().tabs);

        expect(
          screen.getByRole("tab", { name: "a" }).querySelector("svg")
        ).toHaveClass(glyph);
      }
    );

    it("should show the note glyph on a draft", async () => {
      await mountStrip([{ id: "draft", kind: "draft", path: "" }]);

      expect(screen.getByRole("tab").querySelector("svg")).toHaveClass(
        "lucide-file-text"
      );
    });

    it("should put the dot in the glyph's place when a save fails", async () => {
      const snapshot = createStore<TabSnapshot>({
        pinned: false,
        reason: "disk full",
        sourceMode: true,
        status: "failed",
        tags: [],
        title: "a",
      });

      onTestFinished(
        registerTabSnapshot(
          "a",
          createStore(() => snapshot.get())
        )
      );
      await mountStrip([{ id: "a", kind: "note", path: "a.md" }]);

      const tab = screen.getByRole("tab", {
        name: "could not save: disk full a",
      });

      expect(tab.querySelector("svg")).toBeNull();
    });

    it("should select an inactive tab when its glyph is clicked", async () => {
      localStorage.setItem(
        "tabs",
        JSON.stringify({
          activeId: "a",
          carets: {},
          tabs: [
            { id: "a", kind: "note", path: "a.md" },
            { id: "b", kind: "note", path: "b.md" },
          ],
        })
      );
      restoreTabs();
      onTestFinished(() => {
        closeTab("a");
        closeTab("b");
      });
      await mountStrip(getTabState().tabs);
      const user = userEvent.setup();
      const glyph = screen.getByRole("tab", { name: "b" }).querySelector("svg");

      if (glyph === null) {
        throw new Error("tab b has no glyph");
      }

      await user.click(glyph);

      expect(getTabState().activeId).toBe("b");
    });
  });

  /**
   * Tauri's injected handler reads `data-tauri-drag-region` off the pressed
   * element's ancestors: a `deep` band moves the window from any descendant, a
   * clickable element blocks the walk unless it carries the attribute itself,
   * and `false` blocks it outright.
   */
  describe("titlebar drag region", () => {
    it("should hand a press on the band to the window", async () => {
      const container = await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
      ]);

      expect(container.firstElementChild).toHaveAttribute(
        "data-tauri-drag-region",
        "deep"
      );
    });

    it("should keep a tab among neighbours off the window drag", async () => {
      await mountStrip([
        { id: "a", kind: "note", path: "a.md" },
        { id: "b", kind: "note", path: "b.md" },
      ]);
      const tabs = screen.getAllByRole("tab");

      expect(tabs).toHaveLength(2);

      for (const tab of tabs) {
        expect(tab).not.toHaveAttribute("data-tauri-drag-region");
        expect(tab.parentElement).toHaveAttribute(
          "data-tauri-drag-region",
          "false"
        );
      }
    });

    it("should hand a lone tab's press to the window", async () => {
      await mountStrip([{ id: "a", kind: "note", path: "a.md" }]);
      const tab = screen.getByRole("tab");

      expect(tab).toHaveAttribute("data-tauri-drag-region", "deep");
      expect(tab.parentElement).not.toHaveAttribute("data-tauri-drag-region");
    });
  });
});

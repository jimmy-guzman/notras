import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createStore } from "@tanstack/react-store";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";

import type { Frontmatter } from "@/core/frontmatter";
import {
  closeTab,
  getTabState,
  registerTabHandles,
  registerTabSnapshot,
  restoreTabs,
  restoredCaret,
} from "@/lib/tabs/store";
import type { TabSnapshot } from "@/lib/tabs/store";
import {
  closeNotePanel,
  openNotePanel,
  showNotePanelTab,
} from "@/lib/ui/note-panel";

import { NotePanel } from "./note-panel";

/** A note tab whose tag edits land in the returned list. */
function openNoteTab() {
  localStorage.setItem(
    "tabs",
    JSON.stringify({
      activeId: "a",
      carets: {},
      tabs: [{ id: "a", kind: "note", path: "a.md" }],
    })
  );
  restoreTabs();
  const written: string[][] = [];
  const current: Frontmatter = { pinned: false, tags: [], title: undefined };

  const sourceMode = createStore(false);

  registerTabSnapshot(
    "a",
    createStore((): TabSnapshot => ({
      pinned: false,
      reason: undefined,
      sourceMode: sourceMode.get(),
      status: "saved",
      tags: [],
      title: "A",
    }))
  );
  registerTabHandles("a", {
    editMetadata: async (edit) => {
      written.push(edit(current).tags ?? []);
      await Promise.resolve();
    },
    exportPdf: async () => null,
    focus: () => {},
    getCaret: () => 0,
    insertText: () => {},
    setSource: (on) => {
      sourceMode.setState(() => on);
    },
  });
  showNotePanelTab("tags");
  onTestFinished(() => {
    closeTab("a");
    showNotePanelTab("outline");
    clearMocks();
    localStorage.removeItem("tabs");
  });

  return written;
}

function mountPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  onTestFinished(() => {
    client.clear();
  });
  render(
    <QueryClientProvider client={client}>
      <NotePanel tab={getTabState().tabs[0]} />
    </QueryClientProvider>
  );

  return { client, user: userEvent.setup() };
}

describe("note panel tags", () => {
  it("should add the typed tag on Enter when a longer tag starts with it", async () => {
    const written = openNoteTab();
    mockIPC((command) => {
      if (command === "list_tags") {
        return [{ count: 1, tag: "foobar" }];
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();

    await user.type(screen.getByRole("textbox", { name: "add a tag" }), "foo");
    await screen.findByRole("button", { name: "foobar" });
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(written).toStrictEqual([["foo"]]);
    });
  });

  it("should add no tag on the Enter WebKit sends after compositionend to confirm a candidate", async () => {
    const written = openNoteTab();
    mockIPC((command) => {
      if (command === "list_tags") {
        return [];
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();
    const input = screen.getByRole("textbox", { name: "add a tag" });

    await user.type(input, "foo");
    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });

    expect(input).toHaveValue("foo");
    expect(written).toStrictEqual([]);

    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(written).toStrictEqual([["foo"]]);
    });
  });

  it("should say why tag suggestions failed and load them again on retry", async () => {
    openNoteTab();
    let reads = 0;
    mockIPC((command) => {
      if (command === "list_tags") {
        reads += 1;

        if (reads === 1) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return [{ count: 1, tag: "foobar" }];
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();

    expect(await screen.findByText("the disk is busy")).toBeInTheDocument();

    act(() => {
      screen.getByRole("button", { name: "retry" }).focus();
    });
    await user.keyboard("{Enter}");
    await user.keyboard("foo");

    expect(
      await screen.findByRole("button", { name: "foobar" })
    ).toBeInTheDocument();
    expect(screen.queryByText("the disk is busy")).not.toBeInTheDocument();
  });
});

/** A note's row in the native graph. */
function noteAt(path: string, title: string) {
  return {
    createdAt: 0,
    folder: path.includes("/") ? path.slice(0, path.indexOf("/")) : "",
    path,
    pinned: false,
    snippet: null,
    tags: [],
    title,
    updatedAt: 0,
  };
}

/** The native graph around a.md, connected as given with bee.md in it. */
function graphOfA(
  ...connections: [
    from: string,
    kind: "link" | "mention",
    to: string,
    context: string,
  ][]
) {
  return {
    connections: connections.map(([from, kind, to, context]) => ({
      from,
      kind,
      lines: [{ at: 0, context, line: 1 }],
      to,
    })),
    missing: [],
    notes: [
      noteAt("a.md", "A"),
      noteAt("ant.md", "Ant"),
      noteAt("bee.md", "Bee"),
      noteAt("work/bee.md", "Bee"),
    ],
  };
}

describe("note panel links", () => {
  it("should keep the links on screen when a refresh fails", async () => {
    openNoteTab();
    showNotePanelTab("links");
    let reads = 0;
    mockIPC((command) => {
      if (command === "read_connections") {
        reads += 1;

        if (reads > 1) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return graphOfA(["bee.md", "link", "a.md", "see a"]);
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { client } = mountPanel();

    await screen.findByText("Bee");
    await act(async () => {
      await client.invalidateQueries();
    });

    expect(reads).toBe(2);
    expect(screen.getByText("Bee")).toBeInTheDocument();
    expect(screen.queryByText("the disk is busy")).not.toBeInTheDocument();
  });

  it("should say why the links failed and load them again on retry", async () => {
    openNoteTab();
    showNotePanelTab("links");
    let reads = 0;
    mockIPC((command) => {
      if (command === "read_connections") {
        reads += 1;

        if (reads === 1) {
          throw Object.assign(new Error("the disk is busy"), {
            kind: "failed",
          });
        }

        return graphOfA(["bee.md", "link", "a.md", "see a"]);
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();

    expect(await screen.findByText("the disk is busy")).toBeInTheDocument();

    act(() => {
      screen.getByRole("button", { name: "retry" }).focus();
    });
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("button", { name: /Bee/u })).toHaveFocus();
    expect(screen.queryByText("the disk is busy")).not.toBeInTheDocument();
  });

  it.each([
    {
      connections: [["bee.md", "link", "a.md", "see a"]],
      name: "Bee see a links to this note",
    },
    {
      connections: [["a.md", "link", "bee.md", "see bee"]],
      name: "Bee see bee linked from this note",
    },
    {
      connections: [
        ["a.md", "link", "bee.md", "see bee"],
        ["bee.md", "link", "a.md", "see a"],
      ],
      name: "Bee see a linked both ways",
    },
    {
      connections: [
        ["a.md", "link", "bee.md", "see bee"],
        ["bee.md", "mention", "a.md", "a in passing"],
      ],
      name: "Bee see bee linked from this note",
    },
    {
      connections: [["bee.md", "mention", "a.md", "a in passing"]],
      name: "Bee a in passing mentions this note",
    },
  ] satisfies {
    connections: Parameters<typeof graphOfA>;
    name: string;
  }[])(
    "should give a note one row, as $name",
    async ({ connections, name }) => {
      openNoteTab();
      showNotePanelTab("links");
      mockIPC((command) => {
        if (command === "read_connections") {
          return graphOfA(...connections);
        }

        throw new Error(`unexpected command: ${command}`);
      });
      const { user } = mountPanel();

      const list = await screen.findByRole("list", {
        name: "links and mentions",
      });

      const row = within(list).getByRole("button");

      expect(row).toHaveAccessibleName(name);

      await user.hover(row);

      expect(
        await screen.findByText(/^(?:link|mention)/u, {
          selector: '[data-slot="tooltip-content"]',
        })
      ).toBeVisible();
    }
  );

  it("should list notes that only mention this one after every linked note", async () => {
    openNoteTab();
    showNotePanelTab("links");
    mockIPC((command) => {
      if (command === "read_connections") {
        return graphOfA(
          ["a.md", "link", "ant.md", "see ant"],
          ["bee.md", "mention", "a.md", "a in passing"],
          ["work/bee.md", "link", "a.md", "see a"]
        );
      }

      throw new Error(`unexpected command: ${command}`);
    });
    mountPanel();

    const list = await screen.findByRole("list", {
      name: "links and mentions",
    });

    const [first, second, third, ...rest] = within(list).getAllByRole("button");

    expect(first).toHaveAccessibleName("Bee work see a links to this note");
    expect(second).toHaveAccessibleName("Ant see ant linked from this note");
    expect(third).toHaveAccessibleName("Bee a in passing mentions this note");
    expect(rest).toStrictEqual([]);
  });

  it("should open a linked note beside the current one", async () => {
    openNoteTab();
    showNotePanelTab("links");
    mockIPC((command) => {
      if (command === "read_connections") {
        return graphOfA(["a.md", "link", "bee.md", "see bee"]);
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();

    const row = await screen.findByRole("button", { name: /^Bee/u });

    onTestFinished(() => {
      for (const tab of getTabState().tabs.filter(
        (candidate) => candidate.id !== "a"
      )) {
        closeTab(tab.id);
      }
    });
    await user.tab();

    expect(row).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(getTabState().tabs.map((tab) => tab.path)).toStrictEqual([
      "a.md",
      "bee.md",
    ]);
  });

  it("should open a note at its line about this one", async () => {
    openNoteTab();
    showNotePanelTab("links");
    mockIPC((command) => {
      if (command === "read_connections") {
        const graph = graphOfA(["bee.md", "link", "a.md", "two"]);

        return {
          ...graph,
          connections: graph.connections.map((connection) => ({
            ...connection,
            lines: connection.lines.map((line) => ({ ...line, line: 2 })),
          })),
        };
      }

      if (command === "read_note") {
        return { content: "one\ntwo\nthree", revision: "r", updatedAt: 0 };
      }

      throw new Error(`unexpected command: ${command}`);
    });
    const { user } = mountPanel();

    await user.click(await screen.findByRole("button", { name: /^Bee/u }));

    onTestFinished(() => {
      for (const tab of getTabState().tabs.filter(
        (candidate) => candidate.id !== "a"
      )) {
        closeTab(tab.id);
      }
    });
    await waitFor(() => {
      expect(getTabState().tabs.map((tab) => tab.path)).toStrictEqual([
        "a.md",
        "bee.md",
      ]);
    });

    expect(restoredCaret(getTabState().activeId)).toBe("one\ntwo".length);
  });

  it("should wait for links without showing an empty result", () => {
    openNoteTab();
    showNotePanelTab("links");
    const graph = Promise.withResolvers<ReturnType<typeof graphOfA>>();
    mockIPC(async (command) => {
      if (command === "read_connections") {
        return await graph.promise;
      }

      throw new Error(`unexpected command: ${command}`);
    });
    mountPanel();

    expect(screen.getByText("loading links…")).toBeInTheDocument();
    expect(screen.queryByText("no links or mentions")).not.toBeInTheDocument();
  });

  it("should show no list when nothing links to the note", async () => {
    openNoteTab();
    showNotePanelTab("links");
    mockIPC((command) => {
      if (command === "read_connections") {
        return graphOfA();
      }

      throw new Error(`unexpected command: ${command}`);
    });
    mountPanel();

    expect(await screen.findByText("no links or mentions")).toBeInTheDocument();
    expect(screen.getByText(/Link a note with/u)).toHaveTextContent(
      "Link a note with [[ and it shows here."
    );
    expect(
      screen.queryByRole("list", { name: "links and mentions" })
    ).not.toBeInTheDocument();
  });
});

describe("note panel footer", () => {
  it("should light the view picked from the footer", async () => {
    openNoteTab();
    showNotePanelTab("outline");
    const { user } = mountPanel();

    await user.click(screen.getByRole("button", { name: "markdown source" }));

    expect(
      screen.getByRole("button", { name: "markdown source" })
    ).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: "note" }));

    expect(screen.getByRole("button", { name: "note" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(
      screen.getByRole("button", { name: "markdown source" })
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("should keep the view when its lit toggle is clicked", async () => {
    openNoteTab();
    showNotePanelTab("outline");
    const { user } = mountPanel();

    await user.click(screen.getByRole("button", { name: "markdown source" }));
    await user.click(screen.getByRole("button", { name: "markdown source" }));

    expect(
      screen.getByRole("button", { name: "markdown source" })
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("should keep the footer when no notes link here", async () => {
    openNoteTab();
    showNotePanelTab("links");
    mockIPC((command) => {
      if (command === "read_connections") {
        return graphOfA();
      }

      throw new Error(`unexpected command: ${command}`);
    });
    mountPanel();

    expect(await screen.findByText("no links or mentions")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "view" })).toBeInTheDocument();
  });

  it("should offer the source for a file opened from outside", () => {
    localStorage.setItem(
      "tabs",
      JSON.stringify({
        activeId: "x",
        carets: {},
        tabs: [{ id: "x", kind: "external", path: "/elsewhere/x.md" }],
      })
    );
    restoreTabs();
    onTestFinished(() => {
      closeTab("x");
      localStorage.removeItem("tabs");
    });
    mountPanel();

    expect(
      screen.getByRole("button", { name: "markdown source" })
    ).toBeInTheDocument();
  });

  it("should hand focus to the first link once they load, past the footer", async () => {
    openNoteTab();

    const graph = Promise.withResolvers<ReturnType<typeof graphOfA>>();

    mockIPC(async (command) => {
      if (command === "read_connections") {
        return await graph.promise;
      }

      throw new Error(`unexpected command: ${command}`);
    });
    openNotePanel("links");
    onTestFinished(() => {
      closeNotePanel();
    });
    mountPanel();

    await waitFor(() => {
      expect(screen.getByRole("complementary")).toHaveFocus();
    });
    act(() => {
      graph.resolve(graphOfA(["bee.md", "link", "a.md", "see a"]));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Bee/u })).toHaveFocus();
    });
  });
});

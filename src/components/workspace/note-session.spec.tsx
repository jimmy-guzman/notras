import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { clearMocks, mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Editor as TiptapEditor } from "@tiptap/core";
import { createElement, StrictMode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { TabStrip } from "@/components/tabs/tab-strip";
import { Toaster } from "@/components/ui/toast";
import type { ConflictStash } from "@/data/conflict-stash";
import { noteQueries, notesDirQuery, tabOpeningQuery } from "@/data/queries";
import { openNoteAtLine } from "@/lib/open-note-at-line";
import { flushPendingWrites } from "@/lib/pending-flush";
import { readVisits, rememberNote } from "@/lib/recent-notes";
import {
  activateTab,
  closeTab,
  getTabHandles,
  getTabState,
  moveTab,
  openDraft,
  openNote,
  openTab,
  reclassifyTabs,
  refreshTabs,
  reopenTab,
  useTabState,
} from "@/lib/tabs/store";
import { tabPanelId } from "@/lib/tabs/tab";

import { NoteSession } from "./note-session";

function savesContent(
  args: InvokeArgs | undefined
): args is { content: string } {
  return (
    args !== undefined && "content" in args && typeof args.content === "string"
  );
}

const tab = { id: "t1", kind: "note", path: "a.md" } as const;
const UNFOLDED_CONTEXT = /# Errands\s+one\s+two/u;

/** The files the fake host holds, by path, the way `read_note` and `read_external` answer them. */
const disk = new Map<
  string,
  { content: string; revision: string; updatedAt: number }
>();

/** Every path `disk` was asked for, in order. */
const diskReads: string[] = [];

function readsPath(args: InvokeArgs | undefined): args is { path: string } {
  return args !== undefined && "path" in args && typeof args.path === "string";
}

function movesNote(
  args: InvokeArgs | undefined
): args is { folder: string; path: string } {
  return readsPath(args) && "folder" in args && typeof args.folder === "string";
}

function stashesOurs(
  args: InvokeArgs | undefined
): args is { stash: { ours: string } } {
  return (
    args !== undefined &&
    "stash" in args &&
    typeof args.stash === "object" &&
    args.stash !== null &&
    "ours" in args.stash &&
    typeof args.stash.ours === "string"
  );
}

/** Answer file reads from `disk`, and every other command through `respond`. */
function withDisk(
  respond: Parameters<typeof mockIPC>[0]
): Parameters<typeof mockIPC>[0] {
  const missing = vi.fn<() => Promise<never>>().mockRejectedValue({
    kind: "not-found",
    message: "No such file",
  });

  return async (command, args) => {
    if (command !== "read_note" && command !== "read_external") {
      return await respond(command, args);
    }

    if (!readsPath(args)) {
      throw new Error(`${command} carried no path`);
    }

    diskReads.push(args.path);

    return disk.get(args.path) ?? (await missing());
  };
}

/** The session for `id` as the store holds it now, the way the workspace mounts one. */
function LiveSession({ id }: { id: string }) {
  const { tabs } = useTabState();
  const live = tabs.find((entry) => entry.id === id);

  return live === undefined ? null : <NoteSession active tab={live} />;
}

function mountSession(content?: string) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

  openNote(tab.path);
  const id = getTabState().activeId;

  if (content !== undefined) {
    disk.set(tab.path, { content, revision: "r0", updatedAt: 1 });
    client.setQueryData(tabOpeningQuery(id, "note", tab.path).queryKey, {
      file: { content, revision: "r0", updatedAt: new Date(1) },
      stash: null,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");
  }

  render(
    createElement(
      StrictMode,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(LiveSession, { id })
      )
    )
  );

  return client;
}

function panel(id: string = getTabState().activeId) {
  return document.querySelector(`[id="${tabPanelId(id)}"]`);
}

async function settle() {
  await waitFor(() => {
    expect(panel()).toBeInTheDocument();
  });
}

async function editor(id: string = getTabState().activeId) {
  await waitFor(() => {
    expect(
      document
        .querySelector(`[id="${tabPanelId(id)}"]`)
        ?.querySelector(".ProseMirror")
    ).toBeInTheDocument();
  });

  const surface = document
    .querySelector(`[id="${tabPanelId(id)}"]`)
    ?.querySelector(".ProseMirror");

  if (
    surface === undefined ||
    surface === null ||
    !("editor" in surface) ||
    !(surface.editor instanceof TiptapEditor)
  ) {
    throw new Error("the editor did not mount");
  }

  return surface.editor;
}

/**
 * Type at the end of the note's text. A bare "end" would land in the empty
 * paragraph the trailing-node extension appends after a note that ends in a
 * heading.
 */
function typeAtEnd(liveEditor: TiptapEditor, text: string) {
  let end = 0;
  liveEditor.state.doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent !== "") {
      end = pos + node.nodeSize - 1;
    }
  });
  liveEditor.chain().focus(end).insertContent(text).run();
}

function sessionHandles(id: string = getTabState().activeId) {
  const handles = getTabHandles(id);

  if (handles === undefined) {
    throw new Error("the session did not mount");
  }

  return handles;
}

function refuse(command: string): never {
  throw new Error(`unexpected command: ${command}`);
}

/** A fresh draft mounted the way the workspace does it, answering IPC through `respond` after the calls every draft makes. */
function mountDraft(respond: Parameters<typeof mockIPC>[0]) {
  openDraft();
  const id = getTabState().activeId;
  const commands: string[] = [];
  mockIPC(async (command, args) => {
    commands.push(command);

    if (command === "list_notes") {
      return [];
    }

    if (command.startsWith("plugin:")) {
      return 0;
    }

    return await respond(command, args);
  });

  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

  client.setQueryData(notesDirQuery.queryKey, "/notes");
  onTestFinished(() => {
    client.clear();
  });
  render(
    <QueryClientProvider client={client}>
      <LiveSession id={id} />
      <Toaster />
    </QueryClientProvider>
  );

  return { commands, id };
}

function review() {
  return screen.queryByRole("region", { name: "review overlapping edits" });
}

async function mountConflict(
  content: string,
  onDisk: string,
  ipc: Parameters<typeof mockIPC>[0] = () => null
) {
  mockIPC(
    withDisk((command, args) => {
      if (
        command === "stash_conflict" ||
        command === "clear_conflict" ||
        command === "read_conflict"
      ) {
        return ipc(command, args) ?? null;
      }

      return ipc(command, args);
    })
  );
  const client = mountSession(content);
  const liveEditor = await editor();
  act(() => {
    typeAtEnd(liveEditor, "Typed ");
  });
  disk.set(tab.path, { content: onDisk, revision: "r1", updatedAt: 2 });
  act(() => {
    refreshTabs((entry) => entry.path === tab.path);
  });
  await waitFor(() => {
    expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
  });

  return { client, liveEditor };
}

describe(NoteSession, () => {
  let reads = 0;

  beforeEach(() => {
    reads = 0;
    localStorage.removeItem("recent-notes:/notes");

    const denied = vi.fn<() => Promise<never>>().mockRejectedValue({
      kind: "failed",
      message: "Permission denied",
    });

    mockIPC(async (command) => {
      if (command === "read_note") {
        reads += 1;

        return await denied();
      }

      throw new Error(`unexpected command: ${command}`);
    });
  });

  afterEach(() => {
    cleanup();

    for (const entry of getTabState().tabs) {
      closeTab(entry.id);
    }

    disk.clear();
    diskReads.length = 0;
    clearMocks();
  });

  it.each([
    { kind: "move", path: "folder/original.md" },
    { kind: "retitle", path: "renamed.md" },
  ] as const)(
    "should carry history when a $kind finishes after its tab closes",
    async ({ kind, path }) => {
      const started = Promise.withResolvers<null>();
      const held = Promise.withResolvers<unknown>();
      mockIPC(async (command) => {
        if (command === "save_note" && kind === "move") {
          return {
            kind: "committed",
            receipt: {
              path: "original.md",
              revision: "r1",
              updatedAt: 1,
              warnings: [],
            },
          };
        }

        if (command === "move_note" || command === "save_note") {
          started.resolve(null);

          return await held.promise;
        }

        if (command === "read_note") {
          return { content: "# Original", revision: "r0", updatedAt: 0 };
        }

        if (command === "read_conflict" || command === "clear_conflict") {
          return null;
        }

        if (command === "list_notes") {
          return [];
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      client.setQueryData(notesDirQuery.queryKey, "/notes");
      onTestFinished(() => {
        client.clear();
      });
      openNote("original.md");
      const id = getTabState().activeId;
      render(
        <QueryClientProvider client={client}>
          <LiveSession id={id} />
        </QueryClientProvider>
      );
      await editor(id);

      expect([...readVisits("/notes").keys()]).toStrictEqual(["original.md"]);

      rememberNote("/notes", "other.md");
      const { changePath } = sessionHandles(id);

      if (changePath === undefined) {
        throw new Error("the loaded note has no path operation");
      }

      await act(async () => {
        const changed = changePath(
          kind === "move"
            ? { folder: "folder", kind }
            : { kind, title: "Renamed" }
        );

        await started.promise;
        closeTab(id);
        held.resolve(
          kind === "move"
            ? {
                file: { content: "# Original", revision: "r1", updatedAt: 1 },
                path: "folder/original.md",
                remainingSource: null,
                warnings: [],
              }
            : {
                kind: "committed",
                receipt: {
                  path: "renamed.md",
                  revision: "r1",
                  updatedAt: 1,
                  warnings: [],
                },
              }
        );
        await changed;
      });

      expect(getTabState().tabs.some((entry) => entry.id === id)).toBeFalsy();
      expect([...readVisits("/notes").keys()]).toStrictEqual([
        "other.md",
        path,
      ]);
    }
  );

  it.each([
    { recovery: "retry", visits: ["read.md"] },
    { recovery: "refresh", visits: [] },
  ])(
    "should count a successful retry but not automatic recovery after a failed opening: $recovery",
    async ({ recovery, visits }) => {
      let readable = false;
      let attempts = 0;
      mockIPC((command) => {
        if (command === "read_note") {
          attempts += 1;

          if (!readable) {
            throw Object.assign(new Error("Permission denied"), {
              kind: "failed",
            });
          }

          return {
            content: "# Read\n\nAvailable",
            revision: "r1",
            updatedAt: 1,
          };
        }

        if (command === "read_conflict") {
          return null;
        }

        if (command === "list_notes") {
          return [];
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      client.setQueryData(notesDirQuery.queryKey, "/notes");
      onTestFinished(() => {
        client.clear();
      });
      openNote("read.md");
      const id = getTabState().activeId;
      render(
        <QueryClientProvider client={client}>
          <LiveSession id={id} />
        </QueryClientProvider>
      );
      await screen.findByText("could not read this note");

      expect([...readVisits("/notes").keys()]).toStrictEqual([]);

      readable = true;
      await act(async () => {
        if (recovery === "retry") {
          await userEvent
            .setup()
            .click(screen.getByRole("button", { name: "try again" }));
        } else {
          refreshTabs((entry) => entry.path === "read.md");
        }
      });
      await editor(id);

      expect([...readVisits("/notes").keys()]).toStrictEqual(visits);

      rememberNote("/notes", "other.md");
      const before = attempts;
      act(() => {
        refreshTabs((entry) => entry.path === "read.md");
      });
      await waitFor(() => {
        expect(attempts).toBeGreaterThan(before);
      });

      expect([...readVisits("/notes").keys()]).toStrictEqual([
        "other.md",
        ...visits,
      ]);
    }
  );

  it("should edit and retain history while the note list is pending", async () => {
    const listed = Promise.withResolvers<[]>();
    const writes: unknown[] = [];
    mockIPC(
      withDisk(async (command, args) => {
        if (command === "list_notes") {
          return await listed.promise;
        }

        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "a.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set("a.md", {
      content: "# Available\n\nOriginal text",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(tab.id, "note", "a.md").queryKey, {
      file: {
        content: "# Available\n\nOriginal text",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(async () => {
      act(() => {
        listed.resolve([]);
      });
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
      </QueryClientProvider>
    );

    const liveEditor = await editor(tab.id);
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes).toHaveLength(1);

    act(() => {
      listed.resolve([]);
    });

    await expect(editor(tab.id)).resolves.toBe(liveEditor);

    act(() => {
      liveEditor.commands.undo();
    });

    expect(liveEditor.getText()).not.toContain("Typed");
  });

  it("should keep the session and save to the tab's new path when the notes folder moves under it", async () => {
    const writes: string[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "list_notes") {
          return [];
        }

        if (command === "save_note" && readsPath(args)) {
          writes.push(args.path);

          return {
            kind: "committed",
            receipt: {
              path: args.path,
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const client = mountSession("# Available\n\nOriginal text");
    onTestFinished(() => {
      client.clear();
    });
    const liveEditor = await editor();
    // Written while the watcher changed folders, so no event named it.
    disk.set("sub/a.md", {
      content: "# Available\n\nChanged in the gap",
      revision: "r1",
      updatedAt: 2,
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });
    await waitFor(() => {
      expect(liveEditor.getText()).toContain("Changed in the gap");
    });
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes).toStrictEqual(["sub/a.md"]);
    await expect(editor()).resolves.toBe(liveEditor);
  });

  it("should let a write in flight finish before the tab's new path takes over", async () => {
    const writes: string[] = [];
    const firstWrite = Promise.withResolvers<null>();
    mockIPC(
      withDisk(async (command, args) => {
        if (command === "list_notes") {
          return [];
        }

        if (command === "save_note" && readsPath(args)) {
          writes.push(args.path);

          if (writes.length === 1) {
            await firstWrite.promise;
          }

          return {
            kind: "committed",
            receipt: {
              path: args.path,
              revision: `r${writes.length + 1}`,
              updatedAt: writes.length + 1,
              warnings: [],
            },
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const client = mountSession("# Available\n\nOriginal text");
    onTestFinished(() => {
      client.clear();
    });
    const liveEditor = await editor();
    disk.set("sub/a.md", {
      content: "# Available\n\nOriginal text",
      revision: "r0",
      updatedAt: 1,
    });
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    const flushing = flushPendingWrites();
    await waitFor(() => {
      expect(writes).toStrictEqual(["a.md"]);
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });
    firstWrite.resolve(null);
    await act(async () => {
      await flushing;
    });
    act(() => {
      typeAtEnd(liveEditor, "again ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(getTabState().tabs.map((open) => open.path)).toStrictEqual([
      "sub/a.md",
    ]);
    expect(writes).toStrictEqual(["a.md", "sub/a.md"]);
  });

  it("should move a stored review to the tab's new path when the notes folder moves under it", async () => {
    const stashes: string[] = [];

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      (command, args) => {
        if (
          (command === "stash_conflict" || command === "clear_conflict") &&
          readsPath(args)
        ) {
          stashes.push(`${command}:${args.path}`);

          return null;
        }

        if (command === "list_notes") {
          return [];
        }

        throw new Error(`unexpected command: ${command}`);
      }
    );

    onTestFinished(() => {
      client.clear();
    });
    disk.set("sub/a.md", {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });

    // The new copy lands before the old one goes.
    await waitFor(() => {
      expect(stashes).toStrictEqual([
        "stash_conflict:a.md",
        "stash_conflict:sub/a.md",
        "clear_conflict:a.md",
      ]);
    });

    expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
  });

  it("should keep the old review copy until a later stash lands at the new path", async () => {
    const stashes: string[] = [];
    let refuseNewPath = true;

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      (command, args) => {
        if (
          (command === "stash_conflict" || command === "clear_conflict") &&
          readsPath(args)
        ) {
          stashes.push(`${command}:${args.path}`);

          if (
            command === "stash_conflict" &&
            args.path === "sub/a.md" &&
            refuseNewPath
          ) {
            refuseNewPath = false;
            throw new Error("Disk is full");
          }

          return null;
        }

        if (command === "list_notes") {
          return [];
        }

        throw new Error(`unexpected command: ${command}`);
      }
    );

    onTestFinished(() => {
      client.clear();
    });
    disk.set("sub/a.md", {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });
    await waitFor(() => {
      expect(stashes).toStrictEqual([
        "stash_conflict:a.md",
        "stash_conflict:sub/a.md",
      ]);
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(stashes).toStrictEqual([
      "stash_conflict:a.md",
      "stash_conflict:sub/a.md",
      "stash_conflict:sub/a.md",
      "clear_conflict:a.md",
    ]);
  });

  it("should file a review copy that lands after the tab moved as stale", async () => {
    const user = userEvent.setup();
    const stashes: string[] = [];
    const writes: string[] = [];
    const held = Promise.withResolvers<null>();
    let oldPathStashes = 0;

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      async (command, args) => {
        if (
          (command === "stash_conflict" || command === "clear_conflict") &&
          readsPath(args)
        ) {
          stashes.push(`${command}:${args.path}`);

          if (command === "stash_conflict" && args.path === "a.md") {
            oldPathStashes += 1;

            // The second one is a blur flush caught by the folder change.
            if (oldPathStashes === 2) {
              await held.promise;
            }
          }

          return null;
        }

        if (command === "save_note" && readsPath(args)) {
          writes.push(args.path);

          return {
            kind: "committed",
            receipt: {
              path: args.path,
              revision: "r2",
              updatedAt: 3,
              warnings: [],
            },
          };
        }

        if (command === "list_notes") {
          return [];
        }

        throw new Error(`unexpected command: ${command}`);
      }
    );

    onTestFinished(() => {
      client.clear();
    });
    disk.set("sub/a.md", {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });
    const flushing = flushPendingWrites();
    await waitFor(() => {
      expect(oldPathStashes).toBe(2);
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });
    await waitFor(() => {
      expect(stashes).toContain("stash_conflict:sub/a.md");
    });
    held.resolve(null);
    await act(async () => {
      await flushing;
    });
    await user.click(screen.getByRole("button", { name: "review" }));
    await user.type(
      screen.getByRole("textbox", { name: "result for place 1" }),
      "body, both"
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes).toStrictEqual(["sub/a.md"]);
    expect(stashes).toContain("clear_conflict:sub/a.md");
    expect(stashes.at(-1)).toBe("clear_conflict:sub/a.md");
  });

  it("should retry clearing an old review copy on a later clean save", async () => {
    const user = userEvent.setup();
    const stashes: string[] = [];
    let oldPathClears = 0;

    for (const open of getTabState().tabs) {
      closeTab(open.id);
    }

    const { client, liveEditor } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      (command, args) => {
        if (
          (command === "stash_conflict" || command === "clear_conflict") &&
          readsPath(args)
        ) {
          stashes.push(`${command}:${args.path}`);

          if (command === "clear_conflict" && args.path === "a.md") {
            oldPathClears += 1;

            if (oldPathClears < 3) {
              throw new Error("Disk is busy");
            }
          }

          return null;
        }

        if (command === "save_note" && readsPath(args)) {
          return {
            kind: "committed",
            receipt: {
              path: args.path,
              revision: `r${stashes.length}`,
              updatedAt: stashes.length,
              warnings: [],
            },
          };
        }

        if (command === "list_notes") {
          return [];
        }

        throw new Error(`unexpected command: ${command}`);
      }
    );

    onTestFinished(() => {
      client.clear();
    });
    disk.set("sub/a.md", {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });

    await act(async () => {
      await reclassifyTabs(
        async () => [{ kind: "note", path: "sub/a.md" }],
        "/notes"
      );
    });
    await waitFor(() => {
      expect(oldPathClears).toBe(1);
    });
    await user.click(screen.getByRole("button", { name: "review" }));
    await user.type(
      screen.getByRole("textbox", { name: "result for place 1" }),
      "body, both"
    );
    await user.keyboard("{Control>}{Enter}{/Control}");
    await act(async () => {
      await flushPendingWrites();
    });
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(oldPathClears).toBe(3);
    expect(stashes.at(-1)).toBe("clear_conflict:a.md");
  });

  it("should open a file link through the note that holds it", async () => {
    const opened: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "open_linked_file") {
          opened.push(args);

          return null;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content: "# A\n\n[spec](../docs/my%20spec.pdf)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery("t3", "note", "projects/a.md").queryKey,
      {
        file: {
          content: "# A\n\n[spec](../docs/my%20spec.pdf)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t3", kind: "note", path: "projects/a.md" }}
        />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t3");
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(opened).toStrictEqual([
        { destination: "../docs/my%20spec.pdf", from: "projects/a.md" },
      ]);
    });

    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should report a file link the library refused with its reason", async () => {
    const missing = vi.fn<() => Promise<never>>().mockRejectedValue({
      kind: "not-found",
      message: "No such file",
    });

    mockIPC(
      withDisk(async (command) => {
        if (command === "open_linked_file") {
          return await missing();
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("a.md", {
      content: "# A\n\n[spec](docs/spec.pdf)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(tab.id, "note", "a.md").queryKey, {
      file: {
        content: "# A\n\n[spec](docs/spec.pdf)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(tab.id);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(await screen.findByText("could not open file")).toBeInTheDocument();
    expect(screen.getByText("No such file")).toBeInTheDocument();
  });

  it("should open a file link from an external tab against the file", async () => {
    const opened: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "open_external_file") {
          opened.push(args);

          return null;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[spec](./spec.pdf)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t4", "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[spec](./spec.pdf)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t4", kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t4");
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(opened).toStrictEqual([
        { destination: "./spec.pdf", document: path },
      ]);
    });

    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should open a csv link from a note as a csv tab beside it rather than in the system app", async () => {
    mockIPC(
      withDisk((command) => {
        if (command === "resolve_linked_file") {
          return {
            open: { kind: "csv", path: "/notes/attachments/q3 sales.csv" },
            to: "tab",
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    openNote("projects/a.md");
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content: "# A\n\n[data](../attachments/q3%20sales.csv)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery(origin, "note", "projects/a.md").queryKey,
      {
        file: {
          content: "# A\n\n[data](../attachments/q3%20sales.csv)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: origin, kind: "note", path: "projects/a.md" }}
        />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toStrictEqual([
        ["note", "projects/a.md"],
        ["csv", "/notes/attachments/q3 sales.csv"],
      ]);
    });

    expect(getTabState().activeId).not.toBe(origin);
    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should open a code link from a note as a code tab at the path the host resolves, rather than in the system app", async () => {
    const resolved: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_linked_file") {
          resolved.push(args);

          return {
            open: { kind: "code", path: "/real/attachments/app config.json" },
            to: "tab",
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    openNote("projects/a.md");
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content: "# A\n\n[config](../attachments/app%20config.json)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery(origin, "note", "projects/a.md").queryKey,
      {
        file: {
          content: "# A\n\n[config](../attachments/app%20config.json)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: origin, kind: "note", path: "projects/a.md" }}
        />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toStrictEqual([
        ["note", "projects/a.md"],
        ["code", "/real/attachments/app config.json"],
      ]);
    });

    expect(resolved).toStrictEqual([
      { path: "/notes/attachments/app config.json" },
    ]);
    expect(getTabState().activeId).not.toBe(origin);
    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should open a note named like a [[#heading]] link pressed before the note list loads", async () => {
    const { promise: listed, resolve: list } =
      Promise.withResolvers<unknown[]>();

    mockIPC(
      withDisk(async (command) => {
        if (command === "list_notes") {
          return await listed;
        }

        if (command === "read_conflict" || command === "clear_conflict") {
          return null;
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    openNote("a.md");
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set("a.md", {
      content: "[[#1 priority]]",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "note", "a.md").queryKey, {
      file: {
        content: "[[#1 priority]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "note", path: "a.md" }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(1);
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    list([
      {
        createdAt: 0,
        folder: "",
        path: "p.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "#1 priority",
        updatedAt: 1,
      },
    ]);

    await waitFor(() => {
      expect(getTabState().tabs.map((entry) => entry.path)).toContain("p.md");
    });

    expect(screen.queryByText("could not open link")).not.toBeInTheDocument();
  });

  it("should hand a code link to the system app by the path the host resolved when it cannot show the file", async () => {
    const opened: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_linked_file") {
          return { path: "/real/build/app.wasm", to: "app" };
        }

        if (command === "open_code") {
          opened.push(args);

          return null;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    openNote("projects/a.md");
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content: "# A\n\n[module](../build/app.wasm)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery(origin, "note", "projects/a.md").queryKey,
      {
        file: {
          content: "# A\n\n[module](../build/app.wasm)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: origin, kind: "note", path: "projects/a.md" }}
        />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(opened).toStrictEqual([{ path: "/real/build/app.wasm" }]);
    });

    expect(
      getTabState().tabs.map((entry) => [entry.kind, entry.path])
    ).toStrictEqual([["note", "projects/a.md"]]);
    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should say why a csv link's file could not open and open no tab", async () => {
    const check = vi
      .fn<() => Promise<never>>()
      .mockRejectedValue({ kind: "not-found", message: "No such file" });

    mockIPC(
      withDisk(async (command) => {
        if (command === "resolve_linked_file") {
          return await check();
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("a.md", {
      content: "# A\n\n[data](gone.csv)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t8", "note", "a.md").queryKey, {
      file: {
        content: "# A\n\n[data](gone.csv)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t8", kind: "note", path: "a.md" }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t8");
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(await screen.findByText("could not open file")).toBeInTheDocument();
    expect(screen.getByText("No such file")).toBeInTheDocument();
    expect(
      getTabState().tabs.some((entry) => entry.kind === "csv")
    ).toBeFalsy();
  });

  it("should open a csv link's file without the fragment or query it carries", async () => {
    const resolved: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_linked_file") {
          resolved.push(args);

          return { open: { kind: "csv", path: "/notes/q3.csv" }, to: "tab" };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("a.md", {
      content: "# A\n\n[data](q3.csv#top)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t7", "note", "a.md").queryKey, {
      file: {
        content: "# A\n\n[data](q3.csv#top)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t7", kind: "note", path: "a.md" }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t7");
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toContainEqual(["csv", "/notes/q3.csv"]);
    });

    expect(resolved).toStrictEqual([{ path: "/notes/q3.csv" }]);
  });

  it.each([
    {
      href: "../outside.csv",
      reason: "../outside.csv climbs out of the notes folder",
      refusal: "climbs out of the notes folder",
    },
    {
      href: ".hidden/data.csv",
      reason: String.raw`File path parts cannot contain \ or :, or start with a dot`,
      refusal: "holds a part the library refuses",
    },
  ])("should refuse a csv link that $refusal", async ({ href, reason }) => {
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("a.md", {
      content: `# A\n\n[data](${href})`,
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t5", "note", "a.md").queryKey, {
      file: {
        content: `# A\n\n[data](${href})`,
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t5", kind: "note", path: "a.md" }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t5");
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(await screen.findByText("could not open file")).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(
      getTabState().tabs.some((entry) => entry.kind === "csv")
    ).toBeFalsy();
  });

  it("should say that a file could not open when an external tab's csv link is refused", async () => {
    const resolve = vi
      .fn<() => Promise<never>>()
      .mockRejectedValue({ kind: "failed", message: "That path is a folder" });

    mockIPC(
      withDisk(async (command) => {
        if (command === "resolve_external_link") {
          return await resolve();
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    openTab("external", path, true);
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[data](../data.csv)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[data](../data.csv)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(await screen.findByText("could not open file")).toBeInTheDocument();
    expect(screen.getByText("That path is a folder")).toBeInTheDocument();
    expect(screen.queryByText("could not open note")).not.toBeInTheDocument();
  });

  it("should open a csv link from an external tab as the csv tab the host resolves", async () => {
    const resolved: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_external_link") {
          resolved.push(args);

          return {
            open: { kind: "csv", path: "/Users/me/data.csv" },
            to: "tab",
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    openTab("external", path, true);
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[data](../data.csv)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[data](../data.csv)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toStrictEqual([
        ["external", path],
        ["csv", "/Users/me/data.csv"],
      ]);
    });

    expect(resolved).toStrictEqual([
      { destination: "../data.csv", document: path },
    ]);
  });

  it("should open a code link from an external tab as the code tab the host resolves", async () => {
    const resolved: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_external_link") {
          resolved.push(args);

          return {
            open: { kind: "code", path: "/Users/me/src/cli.ts" },
            to: "tab",
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    openTab("external", path, true);
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[cli](../src/cli.ts)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[cli](../src/cli.ts)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toStrictEqual([
        ["external", path],
        ["code", "/Users/me/src/cli.ts"],
      ]);
    });

    expect(resolved).toStrictEqual([
      { destination: "../src/cli.ts", document: path },
    ]);
  });

  it("should hand an external tab's code link to the system app when the host cannot show the file", async () => {
    const opened: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_external_link") {
          return { path: "/Users/me/build/app.wasm", to: "app" };
        }

        if (command === "open_code") {
          opened.push(args);

          return null;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    openTab("external", path, true);
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[module](../build/app.wasm)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[module](../build/app.wasm)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(opened).toStrictEqual([{ path: "/Users/me/build/app.wasm" }]);
    });

    expect(
      getTabState().tabs.map((entry) => [entry.kind, entry.path])
    ).toStrictEqual([["external", path]]);
    expect(screen.queryByText("could not open file")).not.toBeInTheDocument();
  });

  it("should open a markdown link from an external tab beside it, as the tab it already is", async () => {
    const resolved: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "resolve_external_link") {
          resolved.push(args);

          return {
            open: { kind: "external", path: "/Users/me/other.md" },
            to: "tab",
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    openTab("external", path, true);
    const origin = getTabState().activeId;
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n[other](../other.md)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin, "external", path).queryKey, {
      file: {
        content: "# Ext\n\n[other](../other.md)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: origin, kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.map((entry) => [entry.kind, entry.path])
      ).toStrictEqual([
        ["external", path],
        ["external", "/Users/me/other.md"],
      ]);
    });

    expect(getTabState().activeId).not.toBe(origin);
    expect(screen.queryByText("could not open note")).not.toBeInTheDocument();
    expect(resolved).toStrictEqual([
      { destination: "../other.md", document: "/Users/me/docs/note.md" },
    ]);
  });

  it("should refuse a pasted image in an external tab", async () => {
    const commands: string[] = [];
    mockIPC(
      withDisk((command) => {
        commands.push(command);

        return null;
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, { content: "# Ext\n\ntext", revision: "r0", updatedAt: 1 });
    client.setQueryData(tabOpeningQuery("t8", "external", path).queryKey, {
      file: {
        content: "# Ext\n\ntext",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t8", kind: "external", path }} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t8");
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
        type: "image/png",
      })
    );
    act(() => {
      liveEditor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, clipboardData })
      );
    });

    expect(
      await screen.findByText("could not paste image")
    ).toBeInTheDocument();
    expect(
      screen.getByText("Attachments live in the notes folder")
    ).toBeInTheDocument();
    expect(commands).toStrictEqual([]);
    expect(liveEditor.state.doc.textContent).toBe("Exttext");
  });

  it("should export the rich view as a pdf and refuse from markdown source", async () => {
    const commands: [string, unknown][] = [];
    let printed: string | undefined;
    mockIPC(
      withDisk((command, args) => {
        commands.push([command, args]);

        if (command === "plugin:dialog|save") {
          return "/exports/a.pdf";
        }

        if (command === "pdf_layout_width") {
          return 672;
        }

        printed = document.querySelector(".print-sheet")?.textContent ?? "";

        return null;
      })
    );
    mountSession("---\ntags: [study]\n---\n# Errands\n\none");
    await editor();

    await expect(sessionHandles().exportPdf()).resolves.toBe("/exports/a.pdf");

    expect(commands.map(([command]) => command)).toStrictEqual([
      "plugin:dialog|save",
      "pdf_layout_width",
      "export_pdf",
    ]);
    expect(commands[0]?.[1]).toMatchObject({
      options: { defaultPath: "a.pdf" },
    });
    expect(commands[2]?.[1]).toStrictEqual({
      path: "/exports/a.pdf",
      title: "Errands",
    });
    expect(printed).toBe("Errandsone");
    expect(document.querySelector(".print-sheet")).toBeNull();

    commands.length = 0;
    act(() => {
      sessionHandles().setSource(true);
    });
    await editor();

    await expect(sessionHandles().exportPdf()).rejects.toThrow(
      "Leave Markdown source first"
    );
    expect(commands).toStrictEqual([]);
  });

  it.each([
    { sourceMode: false, view: "the note" },
    { sourceMode: true, view: "markdown source" },
  ])(
    "should put the caret on a saved line below unsaved text in $view",
    async ({ sourceMode }) => {
      mockIPC(withDisk(() => null));
      mountSession(
        "---\ntags: [a]\n---\n# Log\n\n\n\nfirst\n\n- see Atlas\n- more"
      );
      const liveEditor = await editor();
      act(() => {
        liveEditor.commands.insertContentAt(0, "<p>added</p><p>text</p>", {
          contentType: "html",
        });
      });

      if (sourceMode) {
        act(() => {
          sessionHandles().setSource(true);
        });
        await editor();
      }

      await act(async () => {
        await openNoteAtLine(tab.path, 10);
      });

      const { getBody, getCaret } = sessionHandles();

      expect(getBody?.()).toContain("added\n\ntext");
      expect(getBody?.()?.slice(0, getCaret())).toMatch(/\n- see Atlas$/u);
    }
  );

  it("should color code in an exported pdf", async () => {
    let printed: string | null | undefined;
    mockIPC(
      withDisk((command) => {
        if (command === "plugin:dialog|save") {
          return "/exports/a.pdf";
        }

        if (command === "pdf_layout_width") {
          return 672;
        }

        printed = document.querySelector(
          ".print-sheet .syntax-token"
        )?.textContent;

        return null;
      })
    );
    mountSession("# Code\n\n```ts\nconst a = 1;\n```");
    await editor();

    await expect(sessionHandles().exportPdf()).resolves.toBe("/exports/a.pdf");

    expect(printed).toBe("const ");
  });

  it("should render an image relative to the note and drop one the note cannot reach", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content:
        "# A\n\n![shot](./my%20shot.png)\n\n![up](../../up.png)\n\n![abs](/etc/x.png)\n\n![anchor](#x)\n\n![web](https://example.com/a.png)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery("t5", "note", "projects/a.md").queryKey,
      {
        file: {
          content:
            "# A\n\n![shot](./my%20shot.png)\n\n![up](../../up.png)\n\n![abs](/etc/x.png)\n\n![anchor](#x)\n\n![web](https://example.com/a.png)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t5", kind: "note", path: "projects/a.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t5");

    const sources = screen
      .getAllByRole("img")
      .map((image) => image.getAttribute("src"));

    expect(sources).toStrictEqual([
      "asset://localhost/%2Fnotes%2Fprojects%2Fmy%20shot.png",
      null,
      null,
      null,
      null,
    ]);
  });

  it("should say why an image does not show in its place", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    disk.set("projects/a.md", {
      content:
        "# A\n\n![shot](./my%20shot.png)\n\n![up](../../up.png)\n\n![abs](/etc/x.png)\n\n![hidden](.hidden/x.png)\n\n![empty]()\n\n![drive](c:/x.png)\n\n![web](https://example.com/a.png)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery("t5", "note", "projects/a.md").queryKey,
      {
        file: {
          content:
            "# A\n\n![shot](./my%20shot.png)\n\n![up](../../up.png)\n\n![abs](/etc/x.png)\n\n![hidden](.hidden/x.png)\n\n![empty]()\n\n![drive](c:/x.png)\n\n![web](https://example.com/a.png)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t5", kind: "note", path: "projects/a.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t5");

    expect(
      screen.getByText("../../up.png climbs out of the notes folder")
    ).toBeInTheDocument();
    expect(
      screen.getByText("/etc/x.png is an absolute path")
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        String.raw`Image path parts cannot contain \ or :, or start with a dot`
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText("Images from the web do not load")
    ).toBeInTheDocument();
    expect(screen.getByText("This image has no path")).toBeInTheDocument();
    expect(
      screen.getByText("c:/x.png is an absolute path")
    ).toBeInTheDocument();
    expect(screen.queryByText("No image is at ./my shot.png")).toBeNull();

    act(() => {
      screen
        .getByRole("img", { name: "shot" })
        .dispatchEvent(new Event("error"));
    });

    expect(
      screen.getByText("No image is at ./my shot.png")
    ).toBeInTheDocument();
  });

  it("should show an embedded note's body without its frontmatter, and read it again after a change", async () => {
    const atlas = {
      createdAt: 1,
      folder: "",
      path: "atlas.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "Atlas",
      updatedAt: 1,
    };

    mockIPC(
      withDisk((command) => {
        if (command === "list_notes") {
          return [atlas];
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      { ...atlas, createdAt: new Date(1), updatedAt: new Date(1) },
    ]);
    disk.set("atlas.md", {
      content: "---\ntitle: Atlas\n---\nfirst body",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t6", "note", "host.md").queryKey, {
      file: {
        content: "see ![[Atlas]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t6", kind: "note", path: "host.md" }} />
      </QueryClientProvider>
    );
    await editor("t6");

    await waitFor(() => {
      expect(screen.getByText("first body")).toBeInTheDocument();
    });

    expect(screen.queryByText("title: Atlas")).toBeNull();

    disk.set("atlas.md", {
      content: "---\ntitle: Atlas\n---\nsecond body",
      revision: "r1",
      updatedAt: 2,
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: noteQueries.index });
    });

    await waitFor(() => {
      expect(screen.getByText("second body")).toBeInTheDocument();
    });
  });

  it("should say in an embed's place that its title names no note, or why its note could not be read", async () => {
    const listed = {
      createdAt: 1,
      folder: "",
      path: "locked.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "Locked",
      updatedAt: 1,
    };

    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      { ...listed, createdAt: new Date(1), updatedAt: new Date(1) },
    ]);
    client.setQueryData(tabOpeningQuery("t7", "note", "host.md").queryKey, {
      file: {
        content: "![[Nowhere]]\n\n![[Locked]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t7", kind: "note", path: "host.md" }} />
      </QueryClientProvider>
    );
    await editor("t7");

    await waitFor(() => {
      expect(
        screen.getByText('No note is named "nowhere"')
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByText("No such file")).toBeInTheDocument();
    });
  });

  it.each([
    "photo.png",
    "photo (1).png",
    "my%20photo.png",
    "50%25.png",
    "a(b.png",
    "a)b.png",
  ])("should show the image an embed names as %s", async (name) => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: [`attachments/${name}`], unreadable: [] };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(
      tabOpeningQuery("t11", "note", "trips/host.md").queryKey,
      {
        file: {
          content: `![[${name}]]`,
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t11", kind: "note", path: "trips/host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t11");

    const image = await screen.findByRole("img", { name });

    expect(decodeURIComponent(image.getAttribute("src") ?? "")).toContain(
      `/notes/attachments/${name}`
    );
  });

  it("should draw an image inside an embedded note from that note's folder, and leave a note there as a pill", async () => {
    mockConvertFileSrc("macos");

    const atlas = {
      createdAt: 1,
      folder: "trips",
      path: "trips/atlas.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "Atlas",
      updatedAt: 1,
    };

    const deeper = {
      ...atlas,
      folder: "",
      path: "deeper.md",
      title: "Deeper",
    };

    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return {
            paths: ["home/photo.png", "trips/photo.png"],
            unreadable: [],
          };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      { ...atlas, createdAt: new Date(1), updatedAt: new Date(1) },
      { ...deeper, createdAt: new Date(1), updatedAt: new Date(1) },
    ]);
    disk.set("trips/atlas.md", {
      content: "![[photo.png]]\n\nsee ![[Deeper]]",
      revision: "r0",
      updatedAt: 1,
    });
    disk.set("deeper.md", {
      content: "deeper body",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery("t16", "note", "home/host.md").queryKey,
      {
        file: {
          content: "![[Atlas]]",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t16", kind: "note", path: "home/host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t16");

    const image = await screen.findByRole("img", { name: "photo.png" });

    expect(decodeURIComponent(image.getAttribute("src") ?? "")).toContain(
      "/notes/trips/photo.png"
    );
    await expect(
      screen.findByText("deeper body", {}, { timeout: 300 })
    ).rejects.toThrow("Unable to find");
  });

  it("should show an image found beside a folder that could not be read", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: ["attachments/photo.png"], unreadable: ["locked"] };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(tabOpeningQuery("t15", "note", "host.md").queryKey, {
      file: {
        content: "![[photo.png]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t15", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t15");

    expect(
      await screen.findByRole("img", { name: "photo.png" })
    ).toBeInTheDocument();
  });

  it("should draw an image embed at the width its `|400` asks for", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: ["attachments/photo.png"], unreadable: [] };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(tabOpeningQuery("t15", "note", "host.md").queryKey, {
      file: {
        content: "![[photo.png|400x300]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t15", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t15");

    expect(
      await screen.findByRole("img", { name: "photo.png" })
    ).toHaveAttribute("width", "400");
  });

  it("should draw an image embed whose name holds a `#`", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: ["attachments/shot #1.png"], unreadable: [] };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(tabOpeningQuery("t15", "note", "host.md").queryKey, {
      file: {
        content: "![[shot #1.png]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t15", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t15");

    expect(
      await screen.findByRole("img", { name: "shot #1.png" })
    ).toBeInTheDocument();
  });

  it("should draw an image embed with a size too long to read at its own width", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: ["attachments/photo.png"], unreadable: [] };
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(tabOpeningQuery("t15", "note", "host.md").queryKey, {
      file: {
        content: "![[photo.png|1000000000000000000000]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t15", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t15");

    expect(
      await screen.findByRole("img", { name: "photo.png" })
    ).not.toHaveAttribute("width");
  });

  it("should open no note from an image embed the library could not list, and still open a note whose read failed", async () => {
    const listed = {
      createdAt: 1,
      folder: "",
      path: "locked.png.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "locked.png",
      updatedAt: 1,
    };

    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          throw Object.assign(new Error("Permission denied"), {
            kind: "failed",
          });
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      { ...listed, createdAt: new Date(1), updatedAt: new Date(1) },
    ]);
    client.setQueryData(tabOpeningQuery("t14", "note", "host.md").queryKey, {
      file: {
        content: "![[gone.png]]\n\n![[locked.png]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t14", kind: "note", path: "host.md" }}
        />
        <Toaster />
      </QueryClientProvider>
    );
    const instance = await editor("t14");

    await screen.findByText("Permission denied");
    await screen.findByText("No such file");

    act(() => {
      instance.commands.setTextSelection(1);
      instance.commands.keyboardShortcut("Mod-Shift-o");
    });
    act(() => {
      instance.commands.setTextSelection(4);
      instance.commands.keyboardShortcut("Mod-Shift-o");
    });

    await waitFor(() => {
      expect(
        getTabState().tabs.some(
          (entry) => entry.kind === "note" && entry.path === "locked.png.md"
        )
      ).toBeTruthy();
    });

    expect(
      screen.queryByText('No note is named "gone.png"')
    ).not.toBeInTheDocument();
  });

  it("should show a note named like an image before any image", async () => {
    const listed = {
      createdAt: 1,
      folder: "",
      path: "photo.png.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "photo.png",
      updatedAt: 1,
    };

    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      { ...listed, createdAt: new Date(1), updatedAt: new Date(1) },
    ]);
    disk.set("photo.png.md", {
      content: "a note, not a picture",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t12", "note", "host.md").queryKey, {
      file: {
        content: "![[photo.png]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t12", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t12");

    await waitFor(() => {
      expect(screen.getByText("a note, not a picture")).toBeInTheDocument();
    });
  });

  it("should say in an embed's place that no image has its name, or which folder it could not read", async () => {
    let unreadable: string[] = [];

    mockIPC(
      withDisk((command) => {
        if (command === "list_images") {
          return { paths: [], unreadable };
        }

        if (command === "list_notes") {
          return [];
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(tabOpeningQuery("t13", "note", "host.md").queryKey, {
      file: {
        content: "![[Gone.png]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t13", kind: "note", path: "host.md" }}
        />
      </QueryClientProvider>
    );
    await editor("t13");

    await waitFor(() => {
      expect(
        screen.getByText('No image is named "gone.png"')
      ).toBeInTheDocument();
    });

    unreadable = ["locked"];

    await act(async () => {
      await client.invalidateQueries({ queryKey: noteQueries.all });
    });

    await waitFor(() => {
      expect(
        screen.getByText("Could not read these folders: locked")
      ).toBeInTheDocument();
    });
  });

  it("should resolve an embed from the note's new folder after it moves", async () => {
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(noteQueries.list().queryKey, [
      {
        createdAt: new Date(1),
        folder: "a",
        path: "a/plan.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Plan",
        updatedAt: new Date(1),
      },
      {
        createdAt: new Date(1),
        folder: "b",
        path: "b/plan.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Plan",
        updatedAt: new Date(1),
      },
    ]);
    disk.set("a/plan.md", {
      content: "the a plan",
      revision: "r0",
      updatedAt: 1,
    });
    disk.set("b/plan.md", {
      content: "the b plan",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t8", "note", "a/host.md").queryKey, {
      file: { content: "![[Plan]]", revision: "r0", updatedAt: new Date(1) },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });

    const session = render(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t8", kind: "note", path: "a/host.md" }}
        />
      </QueryClientProvider>
    );

    await editor("t8");
    await waitFor(() => {
      expect(screen.getByText("the a plan")).toBeInTheDocument();
    });

    session.rerender(
      <QueryClientProvider client={client}>
        <NoteSession
          active
          tab={{ id: "t8", kind: "note", path: "b/host.md" }}
        />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("the b plan")).toBeInTheDocument();
    });
  });

  it("should say in an external file's embed that embeds show in library notes only", async () => {
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    client.setQueryData(tabOpeningQuery("t9", "external", path).queryKey, {
      file: {
        content: "see ![[Atlas]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t9", kind: "external", path }} />
      </QueryClientProvider>
    );
    await editor("t9");

    expect(
      screen.getByText("Embeds show in library notes only")
    ).toBeInTheDocument();
  });

  it("should send an external file's image to the scheme with the document and the source", async () => {
    mockConvertFileSrc("macos");
    mockIPC(
      withDisk((command) => {
        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    const path = "/Users/me/docs/note.md";
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "# Ext\n\n![shot](../my%20shot.png)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery("t6", "external", path).queryKey, {
      file: {
        content: "# Ext\n\n![shot](../my%20shot.png)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={{ id: "t6", kind: "external", path }} />
      </QueryClientProvider>
    );
    const liveEditor = await editor("t6");

    expect(screen.getByRole("img").getAttribute("src")).toBe(
      "external-image://localhost/?doc=%2FUsers%2Fme%2Fdocs%2Fnote.md&src=..%2Fmy+shot.png"
    );

    const sources: string[] = [];
    liveEditor.state.doc.descendants((node) => {
      if (node.type.name === "image") {
        sources.push(String(node.attrs.src));
      }

      return true;
    });

    expect(sources).toStrictEqual(["../my%20shot.png"]);
  });

  it("should open a wikilink beside the note and keep that note open", async () => {
    openNote("a.md", true);

    const origin = getTabState().tabs.find(
      (entry) => entry.id === getTabState().activeId
    );

    if (origin === undefined) {
      throw new Error("the originating tab did not open");
    }

    mockIPC(
      withDisk((command) => {
        if (command === "list_notes") {
          return [
            {
              createdAt: 1,
              folder: "",
              path: "target.md",
              pinned: false,
              snippet: null,
              tags: [],
              title: "Target",
              updatedAt: 1,
            },
          ];
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set("a.md", {
      content: "# Available\n\n[[Target]]",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(origin.id, "note", "a.md").queryKey, {
      file: {
        content: "# Available\n\n[[Target]]",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={origin} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(origin.id);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    await waitFor(() => {
      expect(
        getTabState().tabs.find((entry) => entry.id === getTabState().activeId)
          ?.path
      ).toBe("target.md");
    });

    expect(getTabState().tabs.map((entry) => entry.path)).toStrictEqual([
      "a.md",
      "target.md",
    ]);
    expect(
      getTabState().tabs.find((entry) => entry.path === "target.md")?.opener
    ).toBe(origin.id);
  });

  it("should report a failed pending link lookup without treating the destination as missing", async () => {
    const listed = Promise.withResolvers<[]>();
    mockIPC(
      withDisk(async (command) => {
        if (command === "list_notes") {
          return await listed.promise;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set("a.md", {
      content: "# Available\n\n[Target](target.md)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(tab.id, "note", "a.md").queryKey, {
      file: {
        content: "# Available\n\n[Target](target.md)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(async () => {
      act(() => {
        listed.resolve([]);
      });
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
        <Toaster />
      </QueryClientProvider>
    );
    const liveEditor = await editor(tab.id);
    act(() => {
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });

    expect(
      screen.queryByText("No note is at target.md")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("could not open note")).not.toBeInTheDocument();

    act(() => {
      listed.reject({ kind: "failed", message: "index unavailable" });
    });

    expect(await screen.findByText("could not open note")).toBeInTheDocument();
    expect(screen.getByText("index unavailable")).toBeInTheDocument();
    expect(
      screen.queryByText("No note is at target.md")
    ).not.toBeInTheDocument();
    await expect(editor(tab.id)).resolves.toBe(liveEditor);
  });

  it.each([
    { change: "switching tabs", completion: "resolve", open: ["chosen.md"] },
    { change: "switching tabs", completion: "reject", open: ["chosen.md"] },
    { change: "switching away and back", completion: "resolve", open: [] },
    { change: "switching away and back", completion: "reject", open: [] },
    { change: "closing the session", completion: "resolve", open: [] },
    { change: "closing the session", completion: "reject", open: [] },
  ])(
    "should ignore a delayed link $completion after $change",
    async ({ change, completion, open }) => {
      const listed = Promise.withResolvers<unknown[]>();
      mockIPC(
        withDisk(async (command) => {
          if (command === "list_notes") {
            return await listed.promise;
          }

          throw new Error(`unexpected command: ${command}`);
        })
      );

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      client.setQueryData(notesDirQuery.queryKey, "/notes");
      disk.set("a.md", {
        content: "# Available\n\n[Target](target.md)",
        revision: "r0",
        updatedAt: 1,
      });
      client.setQueryData(tabOpeningQuery(tab.id, "note", "a.md").queryKey, {
        file: {
          content: "# Available\n\n[Target](target.md)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      });
      onTestFinished(async () => {
        act(() => {
          listed.resolve([]);
        });
        client.clear();
      });
      render(<Toaster />);

      const session = render(
        <QueryClientProvider client={client}>
          <NoteSession active tab={tab} />
        </QueryClientProvider>
      );

      const liveEditor = await editor(tab.id);
      act(() => {
        liveEditor.commands.setTextSelection(
          liveEditor.state.doc.content.size - 2
        );
        liveEditor.commands.keyboardShortcut("Mod-Shift-o");
      });

      if (change === "switching tabs") {
        act(() => {
          openNote("chosen.md");
        });
      } else if (change === "switching away and back") {
        act(() => {
          openNote("chosen.md");
        });
        session.rerender(
          <QueryClientProvider client={client}>
            <NoteSession active={false} tab={tab} />
          </QueryClientProvider>
        );
        act(() => {
          closeTab(getTabState().activeId);
        });
        session.rerender(
          <QueryClientProvider client={client}>
            <NoteSession active tab={tab} />
          </QueryClientProvider>
        );
      } else {
        session.unmount();
      }

      act(() => {
        if (completion === "reject") {
          listed.reject({ kind: "failed", message: "lookup unavailable" });
        } else {
          listed.resolve([
            {
              createdAt: 1,
              folder: "",
              path: "target.md",
              pinned: false,
              snippet: null,
              tags: [],
              title: "Target",
              updatedAt: 1,
            },
          ]);
        }
      });

      expect(getTabState().tabs.map((entry) => entry.path)).toStrictEqual(open);
      expect(screen.queryByText("lookup unavailable")).not.toBeInTheDocument();
    }
  );

  it.each([
    {
      active: "target.md",
      change: "closing a background tab",
      completion: "resolve",
    },
    {
      active: "a.md",
      change: "closing a background tab",
      completion: "reject",
    },
    { active: "target.md", change: "reordering tabs", completion: "resolve" },
    { active: "a.md", change: "reordering tabs", completion: "reject" },
    {
      active: "target.md",
      change: "opening a tab while keeping the origin active",
      completion: "resolve",
    },
    {
      active: "a.md",
      change: "opening a tab while keeping the origin active",
      completion: "reject",
    },
  ])(
    "should retain a pending link $completion after $change",
    async ({ active, change, completion }) => {
      openNote("background.md", true);
      const background = getTabState().activeId;
      openNote("a.md", true);

      const origin = getTabState().tabs.find(
        (entry) => entry.id === getTabState().activeId
      );

      if (origin === undefined) {
        throw new Error("the originating tab did not open");
      }

      const listed = Promise.withResolvers<unknown[]>();
      mockIPC(
        withDisk(async (command) => {
          if (command === "list_notes") {
            return await listed.promise;
          }

          throw new Error(`unexpected command: ${command}`);
        })
      );

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      client.setQueryData(notesDirQuery.queryKey, "/notes");
      disk.set("a.md", {
        content: "# Available\n\n[Target](target.md)",
        revision: "r0",
        updatedAt: 1,
      });
      client.setQueryData(tabOpeningQuery(origin.id, "note", "a.md").queryKey, {
        file: {
          content: "# Available\n\n[Target](target.md)",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      });
      onTestFinished(async () => {
        act(() => {
          listed.resolve([]);
        });
        client.clear();
      });
      render(
        <QueryClientProvider client={client}>
          <NoteSession active tab={origin} />
          <Toaster />
        </QueryClientProvider>
      );
      const liveEditor = await editor(origin.id);
      act(() => {
        liveEditor.commands.setTextSelection(
          liveEditor.state.doc.content.size - 2
        );
        liveEditor.commands.keyboardShortcut("Mod-Shift-o");
      });
      act(() => {
        if (change === "closing a background tab") {
          closeTab(background);
        } else if (change === "reordering tabs") {
          moveTab(background, 1);
        } else {
          openNote("another.md", true);
          activateTab(origin.id);
        }
      });
      act(() => {
        if (completion === "reject") {
          listed.reject({ kind: "failed", message: "lookup unavailable" });
        } else {
          listed.resolve([
            {
              createdAt: 1,
              folder: "",
              path: "target.md",
              pinned: false,
              snippet: null,
              tags: [],
              title: "Target",
              updatedAt: 1,
            },
          ]);
        }
      });
      await waitFor(() => {
        expect(
          getTabState().tabs.find(
            (entry) => entry.id === getTabState().activeId
          )?.path
        ).toBe(active);
      });
      await waitFor(() => {
        expect(screen.queryByText("lookup unavailable") !== null).toBe(
          completion === "reject"
        );
      });
    }
  );

  it("should follow only the most recently activated link while its lookup is pending", async () => {
    const listed = Promise.withResolvers<unknown[]>();
    mockIPC(
      withDisk(async (command) => {
        if (command === "list_notes") {
          return await listed.promise;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set("a.md", {
      content: "# Available\n\n[First](first.md) [Second](second.md)",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(tabOpeningQuery(tab.id, "note", "a.md").queryKey, {
      file: {
        content: "# Available\n\n[First](first.md) [Second](second.md)",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    onTestFinished(async () => {
      act(() => {
        listed.resolve([]);
      });
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
      </QueryClientProvider>
    );
    const liveEditor = await editor(tab.id);
    act(() => {
      liveEditor.commands.setTextSelection(13);
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
      liveEditor.commands.setTextSelection(
        liveEditor.state.doc.content.size - 2
      );
      liveEditor.commands.keyboardShortcut("Mod-Shift-o");
    });
    act(() => {
      listed.resolve([
        {
          createdAt: 1,
          folder: "",
          path: "first.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "First",
          updatedAt: 1,
        },
        {
          createdAt: 1,
          folder: "",
          path: "second.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Second",
          updatedAt: 1,
        },
      ]);
    });
    await waitFor(() => {
      expect(getTabState().tabs.map((entry) => entry.path)).toStrictEqual([
        "second.md",
      ]);
    });
  });

  it.each([false, true])(
    "should undo a rename across saving and editor mode changes from source mode %s",
    async (sourceMode) => {
      const writes: unknown[] = [];

      const held = Promise.withResolvers<{
        kind: "committed";
        receipt: {
          path: string;
          revision: string;
          updatedAt: number;
          warnings: never[];
        };
      }>();

      mockIPC(
        withDisk(async (command, args) => {
          if (command !== "save_note") {
            return null;
          }

          writes.push(args);

          return writes.length === 1
            ? await held.promise
            : {
                kind: "committed",
                receipt: {
                  path: "a.md",
                  revision: "r3",
                  updatedAt: 3,
                  warnings: [],
                },
              };
        })
      );
      mountSession("# Errands\n\nbody");
      await editor();

      if (sourceMode) {
        act(() => {
          sessionHandles().setSource(true);
        });
      }

      const surface = await editor();
      const { changePath } = sessionHandles();

      if (changePath === undefined) {
        throw new Error("the session has no rename action");
      }

      let renaming: Promise<void> | undefined;
      act(() => {
        renaming = changePath({ kind: "retitle", title: "Weekend errands" });
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(surface.state.doc.textContent).toContain("Weekend errands");

      act(() => {
        surface.commands.setTextSelection(surface.state.doc.content.size - 1);
        surface.commands.insertContent(" plus typing");
      });
      const selection = surface.state.selection.from;
      await act(async () => {
        held.resolve({
          kind: "committed",
          receipt: {
            path: "weekend-errands-2.md",
            revision: "r2",
            updatedAt: 2,
            warnings: [],
          },
        });
        await renaming;
      });

      await expect(editor()).resolves.toBe(surface);
      expect(surface.state.selection.from).toBe(selection);
      expect(surface.state.doc.textContent).toContain("plus typing");

      act(() => {
        surface.commands.undo();
      });

      expect(surface.state.doc.textContent).not.toContain("plus typing");
      expect(surface.state.doc.textContent).toContain("Weekend errands");

      act(() => {
        sessionHandles().setSource(!sourceMode);
      });
      const other = await editor();
      act(() => {
        other.commands.undo();
      });

      expect(other.state.doc.textContent).toContain("Errands");
      expect(other.state.doc.textContent).not.toContain("Weekend");

      await act(async () => {
        await expect(flushPendingWrites()).resolves.toBeTruthy();
      });

      expect(writes.at(-1)).toStrictEqual({
        content: "# Errands\n\nbody",
        expected: "r2",
        name: { kind: "filename", value: "a.md" },
        path: "weekend-errands-2.md",
      });

      act(() => {
        other.commands.redo();
      });

      expect(other.state.doc.textContent).toContain("Weekend errands");

      await act(async () => {
        await flushPendingWrites();
      });
    }
  );

  it.each([false, true])(
    "should rename for a heading touch even when its final text is unchanged in source mode %s",
    async (sourceMode) => {
      const writes: unknown[] = [];
      mockIPC(
        withDisk((command, args) => {
          if (command === "save_note") {
            writes.push(args);

            return {
              kind: "committed",
              receipt: {
                path: "errands.md",
                revision: "r2",
                updatedAt: 2,
                warnings: [],
              },
            };
          }

          return null;
        })
      );
      mountSession("# Errands\n\nbody");
      await editor();

      if (sourceMode) {
        act(() => {
          sessionHandles().setSource(true);
        });
      }

      const surface = await editor();
      act(() => {
        const position = sourceMode ? 10 : 8;
        surface.commands.setTextSelection(position);
        surface
          .chain()
          .insertContent(" ")
          .deleteRange({ from: position, to: position + 1 })
          .run();
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        name: { kind: "content" },
        path: "a.md",
      });
    }
  );

  it("should recompute the filename when formatting changes the heading", async () => {
    const writes: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "errands.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        return null;
      })
    );
    mountSession("# Errands\n\nbody");
    const surface = await editor();
    act(() => {
      surface.chain().setTextSelection({ from: 1, to: 8 }).toggleBold().run();
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes.at(-1)).toMatchObject({ name: { kind: "content" } });
  });

  it.each([false, true])(
    "should rename first-line edits and keep lower-body edits unnamed in source mode %s",
    async (sourceMode) => {
      const writes: unknown[] = [];
      mockIPC(
        withDisk((command, args) => {
          if (command === "save_note") {
            writes.push(args);

            return {
              kind: "committed",
              receipt: {
                path: "a.md",
                revision: `r${writes.length}`,
                updatedAt: writes.length + 1,
                warnings: [],
              },
            };
          }

          return null;
        })
      );
      mountSession("buy milk\n\nbody");
      await editor();

      if (sourceMode) {
        act(() => {
          sessionHandles().setSource(true);
        });
      }

      const surface = await editor();
      act(() => {
        typeAtEnd(surface, " more");
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(writes).toMatchObject([{ name: null }]);

      act(() => {
        surface.commands.insertContentAt(5, "oat ");
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(writes.at(-1)).toMatchObject({ name: { kind: "content" } });
    }
  );

  it("should label and rename an external tab from its readable first line", async () => {
    const path = "/outside/imported.md";
    const outside = { id: "outside-title", kind: "external", path } as const;
    const writes: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "write_external") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "/outside/buy-oat-milk.md",
              revision: "r1",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    onTestFinished(() => {
      client.clear();
    });
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    disk.set(path, {
      content: "buy **milk**\n\nbody",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(
      tabOpeningQuery(outside.id, "external", path).queryKey,
      {
        file: {
          content: "buy **milk**\n\nbody",
          revision: "r0",
          updatedAt: new Date(1),
        },
        stash: null,
      }
    );
    render(
      <QueryClientProvider client={client}>
        <TabStrip activeId={outside.id} tabs={[outside]} />
        <NoteSession active tab={outside} />
      </QueryClientProvider>
    );
    await screen.findByRole("tab", { name: "buy milk" });
    const surface = await editor(outside.id);
    act(() => {
      surface.commands.insertContentAt(5, "oat ");
    });
    await screen.findByRole("tab", { name: "buy oat milk" });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes).toMatchObject([{ name: { kind: "content" }, path }]);
  });

  it("should send no save when a note that ends in a list is only opened", async () => {
    const writes: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: tab.path,
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        return null;
      })
    );
    mountSession("# Errands\n\n- milk");
    await editor();
    await act(async () => {
      await expect(flushPendingWrites()).resolves.toBeTruthy();
    });

    expect(writes).toStrictEqual([]);
  });

  it("should save the complete document from either editor mode", async () => {
    const writes: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: tab.path,
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        return null;
      })
    );
    mountSession("---\ntags: [old]\n---\nbody");
    await editor();
    act(() => {
      sessionHandles().setSource(true);
    });
    const source = await editor();
    act(() => {
      source.commands.selectAll();
      source.commands.insertContent("---\ntags: [edited]\n---\nbody");
    });
    act(() => {
      sessionHandles().setSource(false);
    });
    const rich = await editor();
    act(() => {
      rich.commands.setTextSelection(rich.state.doc.content.size - 1);
      rich.commands.insertContent(" plus typing");
    });
    await act(async () => {
      await expect(flushPendingWrites()).resolves.toBeTruthy();
    });

    expect(writes).toStrictEqual([
      {
        content: "---\ntags: [edited]\n---\nbody plus typing",
        expected: "r0",
        name: { kind: "content" },
        path: "a.md",
      },
    ]);

    act(() => {
      rich.commands.insertContent(" again");
    });
    await act(async () => {
      await expect(flushPendingWrites()).resolves.toBeTruthy();
    });

    expect(writes.at(-1)).toStrictEqual({
      content: "---\ntags: [edited]\n---\nbody plus typing again",
      expected: "r2",
      name: { kind: "content" },
      path: "a.md",
    });
  });

  it("should keep newer source edits while an earlier save is in flight", async () => {
    const first = Promise.withResolvers<{
      kind: "committed";
      receipt: {
        path: string;
        revision: string;
        updatedAt: number;
        warnings: [];
      };
    }>();

    const writes: unknown[] = [];
    mockIPC(
      withDisk(async (command, args) => {
        if (command === "save_note") {
          writes.push(args);

          return writes.length === 1
            ? await first.promise
            : {
                kind: "committed",
                receipt: {
                  path: tab.path,
                  revision: "r3",
                  updatedAt: 3,
                  warnings: [],
                },
              };
        }

        return null;
      })
    );
    mountSession("body");
    await editor();
    act(() => {
      sessionHandles().setSource(true);
    });
    const source = await editor();
    act(() => {
      source.commands.selectAll();
      source.commands.insertContent("---\ntags: [first]\n---\nbody");
    });
    const flushing = flushPendingWrites();
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      source.commands.selectAll();
      source.commands.insertContent("---\ntags: [second]\n---\nbody");
    });
    act(() => {
      sessionHandles().setSource(false);
    });
    const rich = await editor();
    act(() => {
      rich.commands.setTextSelection(rich.state.doc.content.size - 1);
      rich.commands.insertContent(" later");
    });
    await act(async () => {
      first.resolve({
        kind: "committed",
        receipt: { path: tab.path, revision: "r2", updatedAt: 2, warnings: [] },
      });

      await expect(flushing).resolves.toBeTruthy();
    });

    expect(writes).toStrictEqual([
      {
        content: "---\ntags: [first]\n---\nbody",
        expected: "r0",
        name: { kind: "content" },
        path: "a.md",
      },
      {
        content: "---\ntags: [second]\n---\nbody later",
        expected: "r2",
        name: { kind: "content" },
        path: "a.md",
      },
    ]);
  });

  it("should show why the first read failed and offer to try again", async () => {
    mountSession();
    await settle();

    expect(panel()?.getAttribute("role")).toBe("tabpanel");
    expect(panel()?.textContent).toContain("could not read this note");
    expect(panel()?.textContent).toContain("Permission denied");
    expect(panel()?.querySelector("button")?.textContent).toBe("try again");
  });

  it("should read again when asked", async () => {
    mountSession();
    await settle();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "try again" }));
    await settle();

    await waitFor(() => {
      expect(reads).toBe(2);
    });

    expect(panel()?.textContent).toContain("could not read this note");
  });

  it("should retain source spelling and undo through repeated rich and source switches", async () => {
    const writes: string[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "save_note") {
          if (!savesContent(args)) {
            throw new Error("save content missing");
          }

          writes.push(args.content);

          return {
            kind: "committed",
            receipt: {
              path: "a.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        return null;
      })
    );
    mountSession("*hello*");
    await editor();
    act(() => {
      sessionHandles().setSource(true);
    });
    const source = await editor();
    act(() => {
      source.commands.selectAll();
      source.commands.insertContent("_hello_");
    });
    act(() => {
      sessionHandles().setSource(false);
    });
    await editor();
    act(() => {
      sessionHandles().setSource(true);
    });
    const remounted = await editor();

    expect(remounted.state.doc.textContent).toBe("_hello_");

    act(() => {
      remounted.commands.undo();
    });

    expect(remounted.state.doc.textContent).toBe("*hello*");

    act(() => {
      remounted.commands.redo();
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes.at(-1)).toBe("_hello_");
  });

  it("should land undo where the step began and redo where the caret was before the undo", async () => {
    mountSession("one\n\ntwo");
    const liveEditor = await editor();

    const endOfTwo = () => {
      let end = 0;
      liveEditor.state.doc.descendants((node, pos) => {
        if (node.isTextblock && node.textContent !== "") {
          end = pos + node.nodeSize - 1;
        }
      });

      return end;
    };

    act(() => {
      liveEditor.commands.setTextSelection(4);
    });
    act(() => {
      liveEditor.commands.insertContent("A");
    });
    act(() => {
      liveEditor.commands.setTextSelection(endOfTwo());
    });
    act(() => {
      liveEditor.commands.insertContent("B");
    });

    expect(liveEditor.state.doc.textContent).toBe("oneAtwoB");

    act(() => {
      liveEditor.commands.undo();
    });

    expect(liveEditor.state.doc.textContent).toBe("oneAtwo");
    expect(liveEditor.state.selection.from).toBe(endOfTwo());

    act(() => {
      liveEditor.commands.setTextSelection(1);
    });
    act(() => {
      liveEditor.commands.redo();
    });

    expect(liveEditor.state.doc.textContent).toBe("oneAtwoB");
    expect(liveEditor.state.selection.from).toBe(endOfTwo());

    act(() => {
      liveEditor.commands.undo();
    });

    expect(liveEditor.state.doc.textContent).toBe("oneAtwo");
    expect(liveEditor.state.selection.from).toBe(1);
  });

  it("should combine a change elsewhere in the note with unsaved typing", async () => {
    mockIPC(withDisk(refuse));
    const client = mountSession("# Errands\n\nbody");
    const liveEditor = await editor();
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    disk.set(tab.path, {
      content: "# Chores\n\nbody",
      revision: "r1",
      updatedAt: 2,
    });
    act(() => {
      refreshTabs((entry) => entry.path === tab.path);
    });
    await waitFor(() => {
      expect(liveEditor.getText()).toContain("Chores");
    });

    expect(liveEditor.getText()).toContain("bodyTyped");
    expect(
      screen.queryByText("this note changed on disk")
    ).not.toBeInTheDocument();

    client.clear();
  });

  it("should announce a change that overlaps unsaved typing", async () => {
    mockIPC(withDisk(refuse));
    const client = mountSession("# Errands\n\nbody");
    const liveEditor = await editor();
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    disk.set(tab.path, {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });
    act(() => {
      refreshTabs((entry) => entry.path === tab.path);
    });
    await waitFor(() => {
      expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
    });

    expect(liveEditor.getText()).toContain("bodyTyped");
    expect(liveEditor.getText()).not.toContain("on disk");

    client.clear();
  });

  it("should show why the note could not be saved until the next write lands", async () => {
    let denied = true;

    const refused = vi.fn<() => Promise<never>>().mockRejectedValue({
      kind: "failed",
      message: "Permission denied",
    });

    mockIPC(
      withDisk(async (command) => {
        if (command !== "save_note") {
          return null;
        }

        if (denied) {
          return await refused();
        }

        return {
          kind: "committed",
          receipt: { path: "a.md", revision: "r2", updatedAt: 2, warnings: [] },
        };
      })
    );
    mountSession("# Errands\n\nbody");
    const liveEditor = await editor();
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(
      screen.getByText("this note could not be saved")
    ).toBeInTheDocument();
    expect(screen.getByText("Permission denied")).toBeInTheDocument();

    denied = false;
    act(() => {
      typeAtEnd(liveEditor, "more ");
    });

    expect(
      screen.getByText("this note could not be saved")
    ).toBeInTheDocument();

    await act(async () => {
      await flushPendingWrites();
    });

    expect(
      screen.queryByText("this note could not be saved")
    ).not.toBeInTheDocument();
  });

  it("should save again from the alert's retry without another keystroke", async () => {
    const user = userEvent.setup();
    let denied = true;

    const refused = vi.fn<() => Promise<never>>().mockRejectedValue({
      kind: "failed",
      message: "Permission denied",
    });

    mockIPC(
      withDisk(async (command) => {
        if (command !== "save_note") {
          return null;
        }

        if (denied) {
          return await refused();
        }

        return {
          kind: "committed",
          receipt: { path: "a.md", revision: "r2", updatedAt: 2, warnings: [] },
        };
      })
    );
    mountSession("# Errands\n\nbody");
    const liveEditor = await editor();
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });

    expect(
      screen.getByText("this note could not be saved")
    ).toBeInTheDocument();

    denied = false;
    await user.click(screen.getByRole("button", { name: "retry" }));
    await waitFor(() => {
      expect(
        screen.queryByText("this note could not be saved")
      ).not.toBeInTheDocument();
    });
  });

  it("should say why when the alert's retry fails again", async () => {
    const user = userEvent.setup();

    const refused = vi.fn<() => Promise<never>>().mockRejectedValue({
      kind: "failed",
      message: "Permission denied",
    });

    mockIPC(
      withDisk(async (command) => {
        if (command !== "save_note") {
          return null;
        }

        return await refused();
      })
    );
    mountSession("# Errands\n\nbody");
    render(createElement(Toaster));
    const liveEditor = await editor();
    act(() => {
      typeAtEnd(liveEditor, "Typed ");
    });
    await act(async () => {
      await flushPendingWrites();
    });
    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByRole("dialog", { name: "could not save this note" })
    ).toHaveTextContent("Permission denied");
  });

  it("should open the review from the banner, hide the note, and come back on escape", async () => {
    const user = userEvent.setup();

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk"
    );

    expect(review()).toHaveAttribute("inert");

    await user.click(screen.getByRole("button", { name: "review" }));

    expect(review()).not.toHaveAttribute("inert");
    expect(
      panel()?.querySelector(".ProseMirror")?.closest("[inert]")
    ).not.toBeNull();
    expect(
      screen.getByRole("heading", { name: "1 place changed here and on disk" })
    ).toBeInTheDocument();
    expect(screen.getByText("1 of 1 still need a result")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "resolve" })).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: "result for place 1" })
    ).toHaveFocus();

    await user.keyboard("{Escape}");

    expect(review()).toHaveAttribute("inert");
    expect(
      panel()?.querySelector(".ProseMirror")?.closest("[inert]")
    ).toBeNull();
    expect(screen.getByRole("button", { name: "review" })).toHaveFocus();

    client.clear();
  });

  it("should keep a typed result across back and reopening", async () => {
    const user = userEvent.setup();

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk"
    );

    await user.click(screen.getByRole("button", { name: "review" }));
    await user.type(
      screen.getByRole("textbox", { name: "result for place 1" }),
      "body, both"
    );
    await user.click(screen.getByRole("button", { name: "back" }));
    await user.click(screen.getByRole("button", { name: "review" }));

    expect(
      screen.getByRole("textbox", { name: "result for place 1" })
    ).toHaveValue("body, both");
    expect(screen.getByText("Every place has a result")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "resolve" })).toBeEnabled();

    client.clear();
  });

  it("should fill the result from either side and show a deleted side as nothing", async () => {
    const user = userEvent.setup();
    const { client } = await mountConflict("# Errands\n\nbody", "# Errands\n");
    await user.click(screen.getByRole("button", { name: "review" }));

    expect(screen.getByText("nothing")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "use this, mine" }));
    const result = screen.getByRole("textbox", { name: "result for place 1" });

    expect(result).toHaveValue("bodyTyped");
    expect(result).toHaveFocus();

    await user.click(
      screen.getByRole("button", { name: "use this, the version on disk" })
    );

    expect(result).toHaveValue("");
    expect(screen.getByText("Every place has a result")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "resolve" })).toBeEnabled();

    client.clear();
  });

  it("should close the review when a later change combines, and open the next one on the banner", async () => {
    const user = userEvent.setup();

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk"
    );

    await user.click(screen.getByRole("button", { name: "review" }));

    expect(review()).not.toHaveAttribute("inert");

    disk.set(tab.path, {
      content: "# Chores\n\nbody",
      revision: "r2",
      updatedAt: 3,
    });
    act(() => {
      refreshTabs((entry) => entry.path === tab.path);
    });
    await waitFor(() => {
      expect(review()).not.toBeInTheDocument();
    });
    disk.set(tab.path, {
      content: "# Chores\n\nbody, on disk again",
      revision: "r3",
      updatedAt: 4,
    });
    act(() => {
      refreshTabs((entry) => entry.path === tab.path);
    });
    await waitFor(() => {
      expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
    });

    expect(review()).toHaveAttribute("inert");

    client.clear();
  });

  it("should show a heading place at heading size and fold long unchanged runs", async () => {
    const user = userEvent.setup();

    const { client } = await mountConflict(
      "# Errands\n\none\n\ntwo\n\nthree\n\nfour\n\nbody",
      "# Errands\n\none\n\ntwo\n\nthree\n\nfour\n\nbody, on disk"
    );

    await user.click(screen.getByRole("button", { name: "review" }));
    await user.click(
      screen.getByRole("button", { name: "10 unchanged lines" })
    );

    expect(screen.getByText(UNFOLDED_CONTEXT)).toBeInTheDocument();

    client.clear();
    cleanup();

    const heading = await mountConflict("# Errands", "# Chores");
    await user.click(screen.getByRole("button", { name: "review" }));

    expect(screen.getByText("# Chores")).toHaveAttribute("data-heading", "1");
    expect(screen.getByText("# ErrandsTyped")).toHaveAttribute(
      "data-heading",
      "1"
    );
    expect(
      screen.getByRole("textbox", { name: "result for place 1" })
    ).toHaveAttribute("data-heading", "1");

    heading.client.clear();
  });

  it("should resolve a place, save the composed note, and clear the stored review", async () => {
    const user = userEvent.setup();
    const calls: string[] = [];
    const writes: unknown[] = [];

    const { client, liveEditor } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      (command, args) => {
        calls.push(command);

        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "a.md",
              revision: "r2",
              updatedAt: 3,
              warnings: [],
            },
          };
        }

        return null;
      }
    );

    await user.click(screen.getByRole("button", { name: "review" }));
    await user.type(
      screen.getByRole("textbox", { name: "result for place 1" }),
      "body, both"
    );
    await user.keyboard("{Control>}{Enter}{/Control}");

    expect(review()).not.toBeInTheDocument();
    expect(
      screen.queryByText("this note changed on disk")
    ).not.toBeInTheDocument();
    expect(liveEditor.getText()).toContain("body, both");
    expect(liveEditor.getText()).not.toContain("on disk");

    await act(async () => {
      await flushPendingWrites();
    });

    expect(writes).toStrictEqual([
      expect.objectContaining({ content: "# Errands\n\nbody, both" }),
    ]);
    expect(calls.filter((call) => call === "clear_conflict")).toHaveLength(1);
    expect(liveEditor.isFocused).toBeTruthy();

    client.clear();
  });

  it("should reopen a note with its stored review and the banner", async () => {
    mockIPC(
      withDisk((command) =>
        command === "save_note"
          ? { file: disk.get(tab.path), kind: "conflict" }
          : null
      )
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    disk.set(tab.path, {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });

    const stored: ConflictStash = {
      base: {
        content: "# Errands\n\nbody",
        revision: "r0",
        updatedAt: new Date(1),
      },
      ours: "# Errands\n\nbody, mine",
    };

    client.setQueryData(tabOpeningQuery(tab.id, "note", tab.path).queryKey, {
      file: {
        content: "# Errands\n\nbody, on disk",
        revision: "r1",
        updatedAt: new Date(2),
      },
      stash: stored,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    render(
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(NoteSession, { active: true, tab })
        )
      )
    );
    const liveEditor = await editor(tab.id);

    expect(liveEditor.getText()).toContain("body, mine");

    await waitFor(() => {
      expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
    });
    client.clear();
  });

  it("should read a reopened tab's stored review afresh rather than from its first opening", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let stored: ConflictStash | null = null;
    mockIPC(
      withDisk((command) => (command === "read_conflict" ? stored : null))
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    onTestFinished(() => {
      client.clear();
    });
    disk.set("errands.md", {
      content: "# Errands\n\nbody, on disk",
      revision: "r1",
      updatedAt: 2,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    openNote("errands.md");
    const id = getTabState().activeId;
    render(
      <QueryClientProvider client={client}>
        <LiveSession id={id} />
      </QueryClientProvider>
    );
    const opened = await editor(id);

    expect(opened.getText()).toContain("body, on disk");

    act(() => {
      closeTab(id);
    });
    stored = {
      base: {
        content: "# Errands\n\nbody",
        revision: "r0",
        updatedAt: new Date(1),
      },
      ours: "# Errands\n\nbody, mine",
    };
    await act(async () => {
      // The opening query's zero gcTime discards it on a zero timer once the
      // closed session lets go.
      await vi.advanceTimersByTimeAsync(0);
      reopenTab();
    });

    expect(getTabState().activeId).toBe(id);

    const reopened = await editor(id);

    expect(reopened.getText()).toContain("body, mine");

    await waitFor(() => {
      expect(screen.getByText("this note changed on disk")).toBeInTheDocument();
    });
  });

  it("should show the initial merge of stored edits and the current file in the rich editor", async () => {
    const writes: unknown[] = [];
    mockIPC(
      withDisk((command, args) => {
        if (command === "save_note") {
          writes.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "a.md",
              revision: "r2",
              updatedAt: 3,
              warnings: [],
            },
          };
        }

        return null;
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    disk.set(tab.path, {
      content: "# Updated title\n\nbody",
      revision: "r1",
      updatedAt: 2,
    });

    const stored: ConflictStash = {
      base: {
        content: "# Errands\n\nbody",
        revision: "r0",
        updatedAt: new Date(1),
      },
      ours: "# Errands\n\nmy body",
    };

    client.setQueryData(tabOpeningQuery(tab.id, "note", tab.path).queryKey, {
      file: {
        content: "# Updated title\n\nbody",
        revision: "r1",
        updatedAt: new Date(2),
      },
      stash: stored,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
      </QueryClientProvider>
    );
    const liveEditor = await editor(tab.id);
    await waitFor(() => {
      expect(liveEditor.getText()).toContain("Updated title");
      expect(liveEditor.getText()).toContain("my body");
    });
    await act(async () => {
      expect(await flushPendingWrites()).toBeTruthy();
    });

    expect(writes).toMatchObject([{ content: "# Updated title\n\nmy body" }]);

    client.clear();
  });

  it("should not open a note until its stored review is known", async () => {
    const asked = Promise.withResolvers<null>();
    mockIPC(
      withDisk(async (command) => {
        if (command === "read_conflict") {
          asked.resolve(null);

          return await Promise.withResolvers().promise;
        }

        return null;
      })
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    disk.set(tab.path, {
      content: "# Errands\n\nbody",
      revision: "r0",
      updatedAt: 1,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");
    render(
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(NoteSession, { active: true, tab })
        )
      )
    );
    await act(async () => {
      await asked.promise;
    });

    expect(panel(tab.id)).toBeNull();

    client.clear();
  });

  it("should reopen a note without the review it resolved", async () => {
    const user = userEvent.setup();
    let stashedOurs: string | undefined;

    const { client } = await mountConflict(
      "# Errands\n\nbody",
      "# Errands\n\nbody, on disk",
      (command, args) => {
        if (command === "stash_conflict") {
          if (!stashesOurs(args)) {
            throw new Error("the stored review carried no text");
          }

          stashedOurs = args.stash.ours;

          return null;
        }

        if (command === "clear_conflict") {
          stashedOurs = undefined;

          return null;
        }

        if (command === "read_conflict") {
          return stashedOurs === undefined
            ? null
            : {
                base: {
                  content: "# Errands\n\nbody",
                  revision: "r0",
                  updatedAt: 1,
                },
                ours: stashedOurs,
              };
        }

        if (command === "save_note") {
          if (!savesContent(args)) {
            throw new Error("save content missing");
          }

          disk.set(tab.path, {
            content: args.content,
            revision: "r2",
            updatedAt: 3,
          });

          return {
            kind: "committed",
            receipt: {
              path: "a.md",
              revision: "r2",
              updatedAt: 3,
              warnings: [],
            },
          };
        }

        return null;
      }
    );

    await waitFor(() => {
      expect(stashedOurs).toBe("# Errands\n\nbodyTyped");
    });
    await user.click(screen.getByRole("button", { name: "review" }));
    await user.type(
      screen.getByRole("textbox", { name: "result for place 1" }),
      "body, both"
    );
    await user.click(screen.getByRole("button", { name: "resolve" }));
    await act(async () => {
      await flushPendingWrites();
    });
    act(() => {
      closeTab(getTabState().activeId);
    });
    openNote(tab.path);
    const reopened = getTabState().activeId;
    render(
      <QueryClientProvider client={client}>
        <LiveSession id={reopened} />
      </QueryClientProvider>
    );
    const surface = await editor(reopened);

    expect(surface.getText()).toContain("body, both");
    expect(
      screen.queryByText("this note changed on disk")
    ).not.toBeInTheDocument();

    client.clear();
  });

  it("should keep the editor across a rename while the renamed review is unknown", async () => {
    mockIPC(
      withDisk(async (command) =>
        command === "read_conflict"
          ? await Promise.withResolvers().promise
          : null
      )
    );

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    for (const path of [tab.path, "errands.md"]) {
      disk.set(path, {
        content: "# Errands\n\nbody",
        revision: "r0",
        updatedAt: 1,
      });
    }

    client.setQueryData(tabOpeningQuery(tab.id, "note", tab.path).queryKey, {
      file: {
        content: "# Errands\n\nbody",
        revision: "r0",
        updatedAt: new Date(1),
      },
      stash: null,
    });
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(notesDirQuery.queryKey, "/notes");

    const session = (path: string) =>
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(NoteSession, { active: true, tab: { ...tab, path } })
        )
      );

    const view = render(session(tab.path));
    const liveEditor = await editor(tab.id);
    view.rerender(session("errands.md"));
    await Promise.resolve();

    expect(panel(tab.id)).not.toBeNull();
    await expect(editor(tab.id)).resolves.toBe(liveEditor);

    client.clear();
  });

  it("should keep the tab and its editor when a note moves into a folder and back", async () => {
    let moving = Promise.withResolvers<null>();
    let moved = Promise.withResolvers<null>();
    mockIPC(
      withDisk(async (command, args) => {
        if (command === "move_note") {
          if (!movesNote(args)) {
            throw new Error("the move carried no path or folder");
          }

          const { folder, path: from } = args;
          const file = disk.get(from);

          if (file === undefined) {
            throw new Error(`nothing at ${from}`);
          }

          const name = from.split("/").at(-1) ?? from;
          const to = folder === "" ? name : `${folder}/${name}`;
          disk.delete(from);
          disk.set(to, file);
          moving.resolve(null);
          await moved.promise;

          return { file, path: to, remainingSource: null, warnings: [] };
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        return refuse(command);
      })
    );
    mountSession("# Errands\n\nbody");
    const id = getTabState().activeId;
    const liveEditor = await editor(id);
    const { changePath } = sessionHandles(id);

    if (changePath === undefined) {
      throw new Error("the loaded note has no path operation");
    }

    const watched = new Set([tab.path, "folder/a.md"]);

    const intoFolder = changePath({ folder: "folder", kind: "move" });
    await act(async () => {
      await moving.promise;
    });
    const beforeInto = diskReads.length;
    act(() => {
      refreshTabs((entry) => entry.kind === "note" && watched.has(entry.path));
    });
    await waitFor(() => {
      expect(diskReads.slice(beforeInto)).toStrictEqual([tab.path]);
    });

    expect(disk.has(tab.path)).toBeFalsy();

    await act(async () => {
      moved.resolve(null);
      await intoFolder;
    });
    act(() => {
      refreshTabs((entry) => entry.kind === "note" && watched.has(entry.path));
    });

    moving = Promise.withResolvers<null>();
    moved = Promise.withResolvers<null>();
    const back = changePath({ folder: "", kind: "move" });
    await act(async () => {
      await moving.promise;
    });
    const beforeBack = diskReads.length;
    act(() => {
      refreshTabs((entry) => entry.kind === "note" && watched.has(entry.path));
    });
    await waitFor(() => {
      expect(diskReads.slice(beforeBack)).toStrictEqual(["folder/a.md"]);
    });
    await act(async () => {
      moved.resolve(null);
      await back;
    });
    const beforeSettled = diskReads.length;
    act(() => {
      refreshTabs((entry) => entry.kind === "note" && watched.has(entry.path));
    });
    await waitFor(() => {
      expect(diskReads.slice(beforeSettled)).toStrictEqual([tab.path]);
    });

    expect(getTabState().tabs.find((entry) => entry.id === id)).toMatchObject({
      kind: "note",
      path: tab.path,
    });
    await expect(editor(id)).resolves.toBe(liveEditor);
    expect(liveEditor.getText()).toContain("Errands");
    expect(liveEditor.getText()).toContain("body");
  });

  describe("draft", () => {
    it("should mount an empty, focused editor without reading or creating a file", async () => {
      const { commands, id } = mountDraft(refuse);

      const surface = await editor(id);

      expect(surface.state.doc.textContent).toBe("");
      expect(surface.view.dom).toHaveFocus();
      expect(commands).not.toContain("read_note");
      expect(commands).not.toContain("create_note");
      expect(getTabState().tabs.find((entry) => entry.id === id)?.kind).toBe(
        "draft"
      );
    });

    it("should create the file on the first save and become that note in the same editor", async () => {
      const creates: unknown[] = [];
      const saves: unknown[] = [];

      const { id } = mountDraft((command, args) => {
        if (command === "create_note") {
          creates.push(args);

          return {
            path: "hello.md",
            revision: "r1",
            updatedAt: 1,
            warnings: [],
          };
        }

        if (command === "save_note") {
          saves.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "hello.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        if (command === "read_note") {
          return {
            content: "# Hello",
            pinned: false,
            revision: "r1",
            tags: [],
            title: "Hello",
            updatedAt: 1,
          };
        }

        if (command === "read_conflict") {
          return null;
        }

        return refuse(command);
      });

      const surface = await editor(id);

      expect([...readVisits("/notes").keys()]).toStrictEqual([]);

      act(() => {
        surface.commands.insertContent({
          attrs: { level: 1 },
          content: [{ text: "Hello", type: "text" }],
          type: "heading",
        });
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect([...readVisits("/notes").keys()]).toStrictEqual(["hello.md"]);

      rememberNote("/notes", "other.md");

      expect(creates).toStrictEqual([
        { options: { content: "# Hello", name: null } },
      ]);

      await waitFor(() => {
        expect(
          getTabState().tabs.find((entry) => entry.id === id)
        ).toMatchObject({ kind: "note", path: "hello.md" });
      });

      await expect(editor(id)).resolves.toBe(surface);

      await waitFor(() => {
        expect(sessionHandles(id).changePath).toBeDefined();
      });

      act(() => {
        typeAtEnd(surface, " there");
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(creates).toHaveLength(1);
      expect(saves).toHaveLength(1);
      expect(saves[0]).toMatchObject({ path: "hello.md" });
      expect([...readVisits("/notes").keys()]).toStrictEqual([
        "other.md",
        "hello.md",
      ]);
    });

    it("should land typing during the create in the created file on the next save", async () => {
      const held = Promise.withResolvers<unknown>();
      const saves: (InvokeArgs | undefined)[] = [];

      const { id } = mountDraft(async (command, args) => {
        if (command === "create_note") {
          return await held.promise;
        }

        if (command === "save_note") {
          saves.push(args);

          return {
            kind: "committed",
            receipt: {
              path: "hello.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        if (command === "read_note") {
          return {
            content: "# Hello",
            pinned: false,
            revision: "r1",
            tags: [],
            title: "Hello",
            updatedAt: 1,
          };
        }

        if (command === "read_conflict") {
          return null;
        }

        return refuse(command);
      });

      const surface = await editor(id);

      act(() => {
        surface.commands.insertContent("# Hello");
      });
      let flushing: Promise<boolean> | undefined;
      act(() => {
        flushing = flushPendingWrites();
      });
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        typeAtEnd(surface, " there");
      });
      await act(async () => {
        held.resolve({
          path: "hello.md",
          revision: "r1",
          updatedAt: 1,
          warnings: [],
        });
        await flushing;
      });

      expect(saves).toHaveLength(1);

      const [save] = saves;

      if (!savesContent(save)) {
        throw new Error("the save carried no content");
      }

      expect(save).toMatchObject({ path: "hello.md" });
      expect(save.content).toContain("Hello there");
      await expect(editor(id)).resolves.toBe(surface);
    });

    it("should write nothing while the draft holds only whitespace", async () => {
      const { commands, id } = mountDraft(refuse);
      const surface = await editor(id);

      act(() => {
        surface.commands.insertContent(" ");
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(commands).not.toContain("create_note");
      expect(getTabState().tabs.find((entry) => entry.id === id)?.kind).toBe(
        "draft"
      );
    });

    it("should create nothing when an untouched draft closes", async () => {
      const { commands, id } = mountDraft(refuse);
      await editor(id);

      act(() => {
        closeTab(id);
      });
      await act(async () => {
        await flushPendingWrites();
      });

      expect(commands).not.toContain("create_note");
      expect(
        getTabState().tabs.find((entry) => entry.id === id)
      ).toBeUndefined();
    });
  });
});

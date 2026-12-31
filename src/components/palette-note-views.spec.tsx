import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { Command, CommandList } from "@/components/ui/command";
import { NoteSession } from "@/components/workspace/note-session";
import { parseNote } from "@/core/frontmatter";
import { noteQueries } from "@/data/queries";
import { flushPendingWrites } from "@/lib/pending-flush";
import {
  closeTab,
  getTabState,
  openNote,
  useTabSnapshot,
} from "@/lib/tabs/store";

import { DeleteView, MoveView, TagsView } from "./palette-note-views";

function savesContent(
  args: InvokeArgs | undefined
): args is { content: string } {
  return (
    args !== undefined && "content" in args && typeof args.content === "string"
  );
}

function SessionTags({
  id,
  onQueryChange,
  query,
}: {
  id: string;
  onQueryChange: (query: string) => void;
  query: string;
}) {
  const snapshot = useTabSnapshot(id);

  return snapshot === undefined ? null : (
    <TagsView
      attached={snapshot.tags}
      onDone={() => {}}
      onQueryChange={onQueryChange}
      path="atlas.md"
      query={query}
      title={snapshot.title}
    />
  );
}

function mount(view: ReactNode, client: QueryClient) {
  onTestFinished(() => {
    client.clear();
  });

  return render(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        Command,
        { label: "note action", shouldFilter: false },
        createElement(CommandList, null, view)
      )
    )
  );
}

describe("palette note views", () => {
  afterEach(() => {
    for (const tab of getTabState().tabs) {
      closeTab(tab.id);
    }

    clearMocks();
  });

  it("should select the matching existing folder without offering root or a duplicate new folder", async () => {
    const user = userEvent.setup();
    const moved: string[] = [];

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(
      noteQueries.list().queryKey,
      ["root.md", "Client Work/a.md", "Client Work/2026/b.md"].map((path) => ({
        createdAt: new Date(1),
        folder: path.slice(0, Math.max(0, path.lastIndexOf("/"))),
        path,
        pinned: false,
        snippet: null,
        tags: [],
        title: "Note",
        updatedAt: new Date(1),
      }))
    );
    client.setQueryData(noteQueries.folders().queryKey, [
      "Client Work",
      "Client Work/2026",
    ]);

    const { container: host } = mount(
      createElement(MoveView, {
        onCancel: () => {},
        onMove: (folder) => {
          moved.push(folder);
        },
        onMoveToNewFolder: () => {
          moved.push("new");
        },
        query: "client work",
      }),
      client
    );

    expect(host.textContent).not.toContain("notes root");
    expect(host.textContent).not.toContain("new folder");

    const selected = screen.getByRole("option", { selected: true });

    expect(selected.textContent).toContain("Client Work");

    await user.click(selected);

    expect(moved).toStrictEqual(["Client Work"]);
  });

  it("should keep loading folders while an older notes failure sits beside cached notes", () => {
    mockIPC(async () => await Promise.withResolvers<never>().promise);
    onTestFinished(clearMocks);

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(noteQueries.list().queryKey, []);
    client
      .getQueryCache()
      .find({ queryKey: noteQueries.list().queryKey })
      ?.setState({ error: new Error("index unavailable"), status: "error" });

    const { container: host } = mount(
      createElement(MoveView, {
        onCancel: () => {},
        onMove: () => {},
        onMoveToNewFolder: () => {},
        query: "",
      }),
      client
    );

    expect(host.textContent).toContain("loading folders…");
    expect(host.textContent).not.toContain("index unavailable");
  });

  it("should offer an existing empty folder instead of creating it", async () => {
    const user = userEvent.setup();
    const moved: string[] = [];

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(noteQueries.list().queryKey, [
      {
        createdAt: new Date(1),
        folder: "",
        path: "note.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Note",
        updatedAt: new Date(1),
      },
    ]);
    client.setQueryData(noteQueries.folders().queryKey, ["inbox"]);

    const { container: host } = mount(
      createElement(MoveView, {
        onCancel: () => {},
        onMove: (folder) => {
          moved.push(folder);
        },
        onMoveToNewFolder: () => {
          moved.push("new");
        },
        query: "inbox",
      }),
      client
    );

    expect(host.textContent).not.toContain("new folder");

    const selected = screen.getByRole("option", { selected: true });

    expect(selected.textContent).toBe("inbox");

    await user.click(selected);

    expect(moved).toStrictEqual(["inbox"]);
  });

  it.each([
    { option: "work 2", selected: "false", state: "available" },
    { option: "work", selected: "true", state: "pending" },
    { option: "work", selected: "true", state: "failed" },
  ])(
    "should expose tag attachment and edit tags with $state suggestions",
    async ({ option, selected, state }) => {
      const vocabulary = Promise.withResolvers<[]>();
      const writes: string[] = [];
      mockIPC(async (command, args) => {
        if (command === "list_tags") {
          return await vocabulary.promise;
        }

        if (command === "list_notes") {
          return [];
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command === "read_conflict") {
          return null;
        }

        if (command === "read_note") {
          return {
            content: "---\ntags:\n  - work\n---\n# Atlas\n",
            pinned: false,
            tags: ["work"],
            title: "Atlas",
            updatedAt: 1,
          };
        }

        if (command === "save_note" && savesContent(args)) {
          writes.push(args.content);

          return {
            kind: "committed",
            receipt: {
              path: "atlas.md",
              revision: "r2",
              updatedAt: 2,
              warnings: [],
            },
          };
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      if (state === "available") {
        client.setQueryData(noteQueries.tags().queryKey, [
          { count: 1, tag: "review" },
          { count: 2, tag: "work" },
        ]);
      }

      openNote("atlas.md");
      const [tab] = getTabState().tabs;

      if (tab === undefined) {
        throw new Error("the note did not open");
      }

      onTestFinished(async () => {
        act(() => {
          vocabulary.resolve([]);
        });
        client.clear();
      });
      const changeQuery = vi.fn<(query: string) => void>();

      const view = (query: string) => (
        <QueryClientProvider client={client}>
          <NoteSession active tab={tab} />
          <Command label="note action" shouldFilter={false}>
            <CommandList>
              <SessionTags
                id={tab.id}
                onQueryChange={changeQuery}
                query={query}
              />
            </CommandList>
          </Command>
        </QueryClientProvider>
      );

      const { rerender } = render(view(""));
      await screen.findByRole("heading", { name: "Atlas" });

      if (state === "failed") {
        act(() => {
          vocabulary.reject({
            kind: "failed",
            message: "tag index unavailable",
          });
        });
      }

      await waitFor(() => {
        expect(
          screen.queryByText("could not load tag suggestions") !== null
        ).toBe(state === "failed");
      });
      const user = userEvent.setup();

      const attached = screen.getByRole("option", { name: option });

      expect(attached.textContent).toContain("work");
      expect(attached).toHaveAttribute("aria-selected", selected);
      expect(attached).toHaveAttribute("aria-checked", "true");

      await user.click(attached);
      await act(async () => {
        await flushPendingWrites();
      });

      expect(
        writes.map((content) => parseNote(content).frontmatter.tags)
      ).toStrictEqual([[]]);

      rerender(view("newtag"));
      await user.click(screen.getByRole("option", { name: 'add "newtag"' }));
      await act(async () => {
        await flushPendingWrites();
      });

      expect(
        writes.map((content) => parseNote(content).frontmatter.tags)
      ).toStrictEqual([[], ["newtag"]]);
      expect(changeQuery).toHaveBeenCalledWith("");
    }
  );

  it("should retry failed tag suggestions with enter instead of removing a tag", async () => {
    let reads = 0;
    const writes: string[] = [];
    mockIPC((command, args) => {
      if (command === "list_tags") {
        reads += 1;

        throw new Error("tag index unavailable");
      }

      if (command === "list_notes") {
        return [];
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command === "read_conflict") {
        return null;
      }

      if (command === "read_note") {
        return {
          content: "---\ntags:\n  - work\n---\n# Atlas\n",
          pinned: false,
          tags: ["work"],
          title: "Atlas",
          updatedAt: 1,
        };
      }

      if (command === "save_note" && savesContent(args)) {
        writes.push(args.content);

        return {
          kind: "committed",
          receipt: {
            path: "atlas.md",
            revision: "r2",
            updatedAt: 2,
            warnings: [],
          },
        };
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    onTestFinished(() => {
      client.clear();
    });

    openNote("atlas.md");
    const [tab] = getTabState().tabs;

    if (tab === undefined) {
      throw new Error("the note did not open");
    }

    render(
      <QueryClientProvider client={client}>
        <NoteSession active tab={tab} />
        <Command label="note action" shouldFilter={false}>
          <CommandList>
            <SessionTags id={tab.id} onQueryChange={() => {}} query="" />
          </CommandList>
        </Command>
      </QueryClientProvider>
    );

    await screen.findByRole("heading", { name: "Atlas" });
    const retry = await screen.findByRole("button", { name: "retry" });
    const failedReads = reads;

    act(() => {
      retry.focus();
    });
    await userEvent.setup().keyboard("{Enter}");
    await act(async () => {
      await flushPendingWrites();
    });

    await waitFor(() => {
      expect(reads).toBe(failedReads + 1);
    });

    expect(writes).toStrictEqual([]);
    expect(screen.getByRole("option", { name: "work" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("should default deletion confirmation to cancel", async () => {
    const user = userEvent.setup();
    const actions: string[] = [];
    const client = new QueryClient();
    mount(
      createElement(DeleteView, {
        onCancel: () => {
          actions.push("cancel");
        },
        onConfirm: () => {
          actions.push("delete");
        },
        title: "Atlas",
      }),
      client
    );
    const selected = screen.getByRole("option", { selected: true });

    expect(selected.textContent).toBe("cancel");

    await user.click(selected);

    expect(actions).toStrictEqual(["cancel"]);
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { Command, CommandList } from "@/components/ui/command";
import { Toaster } from "@/components/ui/toast";
import type { NoteMeta } from "@/core/notes";
import { parseSearch } from "@/core/search";
import { indexStatusQuery } from "@/data/index-status";
import { noteQueries } from "@/data/queries";
import { createQueryClient } from "@/lib/query-client";

import { PaletteSearch } from "./palette-search";

function mount(query: string, error?: Error) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

  client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });

  if (query.trim() !== "") {
    client.setQueryData(noteQueries.list().queryKey, []);
    client.setQueryData(noteQueries.folders().queryKey, []);
  }

  client.setQueryData(noteQueries.tags().queryKey, []);
  const options = noteQueries.search(parseSearch(query));

  if (error === undefined) {
    client.setQueryData(options.queryKey, []);
  } else {
    mockIPC((command) => {
      if (command === "search_notes") {
        throw Object.assign(error, { kind: "failed" });
      }

      throw new Error(`unexpected command: ${command}`);
    });
  }

  onTestFinished(() => {
    client.clear();
    clearMocks();
  });

  const search = (value: string) =>
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        Command,
        { shouldFilter: false },
        createElement(
          CommandList,
          null,
          createElement(PaletteSearch, {
            notesDir: "/notes",
            onCreate: () => {},
            onQueryChange: () => {},
            onSelectNote: () => {},
            query: value,
          })
        )
      )
    );

  const { container, rerender } = render(search(query));

  return {
    host: container,
    rerender: (value: string) => {
      rerender(search(value));
    },
  };
}

describe("palette search states", () => {
  it("should offer folder choices only once their notes have loaded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const notes = Promise.withResolvers<unknown[]>();
    const folders = Promise.withResolvers<string[]>();
    mockIPC(async (command) => {
      if (command === "list_notes") {
        return await notes.promise;
      }

      if (command === "list_folders") {
        return await folders.promise;
      }

      throw new Error(`unexpected command: ${command}`);
    });
    onTestFinished(clearMocks);
    const { rerender } = mount("");
    rerender("folder:");

    await act(async () => {
      folders.resolve(["work"]);
      // TanStack Query tells its observers on a zero timer.
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText("loading suggestions…")).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /work/u })).toBeNull();

    await act(async () => {
      notes.resolve([
        {
          createdAt: 0,
          folder: "work",
          path: "work/plan.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Plan",
          updatedAt: 1,
        },
      ]);
      await notes.promise;
    });

    expect(
      await screen.findByRole("option", { name: "work 1" })
    ).toBeInTheDocument();
  });

  it("should request the full note list before ranking and limiting idle results", async () => {
    const recent = [
      {
        createdAt: 0,
        folder: "",
        path: "recent.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Recent",
        updatedAt: 1,
      },
    ];

    const list = vi.fn<(payload?: InvokeArgs) => typeof recent>(() => recent);
    mockIPC((command, payload) => {
      if (command === "list_notes") {
        return list(payload);
      }

      throw new Error(`unexpected command: ${command}`);
    });
    onTestFinished(clearMocks);
    mount("");

    expect(
      await screen.findByRole("option", { name: "Recent" })
    ).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith({
      filters: {},
    });
  });

  it("should show the fresh idle list after clearing a search without a cached list", async () => {
    const held = Promise.withResolvers<unknown[]>();
    mockIPC(async (command) => {
      if (command === "list_notes") {
        return await held.promise;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });
    client.setQueryData(noteQueries.search(parseSearch("old")).queryKey, [
      {
        createdAt: new Date(0),
        folder: "",
        path: "old.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Old",
        updatedAt: new Date(0),
      },
    ]);
    onTestFinished(() => {
      held.resolve([]);
      client.clear();
      clearMocks();
    });

    const search = (query: string) => (
      <QueryClientProvider client={client}>
        <Command shouldFilter={false}>
          <CommandList>
            <PaletteSearch
              notesDir="/notes"
              onCreate={() => {}}
              onQueryChange={() => {}}
              onSelectNote={() => {}}
              query={query}
            />
          </CommandList>
        </Command>
      </QueryClientProvider>
    );

    const view = render(search("old"));

    expect(screen.getByRole("option", { name: "Old" })).toBeInTheDocument();

    view.rerender(search(""));

    expect(screen.getByRole("option", { name: "Old" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );

    act(() => {
      held.resolve([
        {
          createdAt: 0,
          folder: "",
          path: "fresh.md",
          pinned: false,
          snippet: null,
          tags: [],
          title: "Fresh",
          updatedAt: 0,
        },
      ]);
    });

    expect(
      await screen.findByRole("option", { name: "Fresh" })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "Old" })
    ).not.toBeInTheDocument();
  });

  it("should show idle notes after retrying a failed first read", async () => {
    let attempts = 0;
    mockIPC((command) => {
      if (command === "list_notes") {
        attempts += 1;

        if (attempts === 1) {
          throw Object.assign(new Error("Index unavailable"), {
            kind: "failed",
          });
        }

        return [
          {
            createdAt: 0,
            folder: "",
            path: "fresh.md",
            pinned: false,
            snippet: null,
            tags: [],
            title: "Fresh",
            updatedAt: 0,
          },
        ];
      }

      throw new Error(`unexpected command: ${command}`);
    });
    onTestFinished(clearMocks);
    mount("");
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "retry" }));

    expect(
      await screen.findByRole("option", { name: "Fresh" })
    ).toBeInTheDocument();
  });

  it("should mark the matched text in a result snippet", () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });
    client.setQueryData(noteQueries.search(parseSearch("needle")).queryKey, [
      {
        createdAt: new Date(0),
        folder: "",
        path: "haystack.md",
        pinned: false,
        snippet: "a \u0001needle\u0002 here",
        tags: [],
        title: "Haystack",
        updatedAt: new Date(0),
      },
    ]);
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <Command shouldFilter={false}>
          <CommandList>
            <PaletteSearch
              notesDir="/notes"
              onCreate={() => {}}
              onQueryChange={() => {}}
              onSelectNote={() => {}}
              query="needle"
            />
          </CommandList>
        </Command>
      </QueryClientProvider>
    );

    expect(screen.getByText("needle").tagName).toBe("MARK");
    expect(screen.getByRole("option")).toHaveTextContent("a needle here");
  });

  it("should highlight the matched part of a path", () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });
    client.setQueryData(noteQueries.search(parseSearch("plan.md")).queryKey, [
      {
        createdAt: new Date(0),
        folder: "work",
        matchedPath: "work/\u0001plan.md\u0002",
        path: "work/plan.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Atlas",
        updatedAt: new Date(0),
      },
    ]);
    onTestFinished(() => {
      client.clear();
    });
    render(
      <QueryClientProvider client={client}>
        <Command shouldFilter={false}>
          <CommandList>
            <PaletteSearch
              notesDir="/notes"
              onCreate={() => {}}
              onQueryChange={() => {}}
              onSelectNote={() => {}}
              query="plan.md"
            />
          </CommandList>
        </Command>
      </QueryClientProvider>
    );

    expect(screen.getByText("plan.md").tagName).toBe("MARK");
    expect(screen.getByRole("option")).toHaveTextContent("Atlaswork/plan.md");
  });

  it("should offer creation only for a completed unfiltered empty result", () => {
    const { host, rerender } = mount("budget");

    expect(host.textContent).toContain('create "budget"');

    rerender("other");

    expect(host.textContent).not.toContain("searching notes");
    expect(host.textContent).not.toContain("nothing found");
    expect(host.textContent).not.toContain("create");
  });

  it("should say indexing while a first search waits on the scan", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });

    client.setQueryData(indexStatusQuery.queryKey, { state: "scanning" });
    client.setQueryData(noteQueries.tags().queryKey, []);
    mockIPC(async (command) => {
      if (command === "search_notes") {
        return await Promise.withResolvers().promise;
      }

      throw new Error(`unexpected command: ${command}`);
    });
    onTestFinished(() => {
      clearMocks();
      client.clear();
    });

    const { container } = render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          Command,
          { shouldFilter: false },
          createElement(
            CommandList,
            null,
            createElement(PaletteSearch, {
              notesDir: "/notes",
              onCreate: () => {},
              onQueryChange: () => {},
              onSelectNote: () => {},
              query: "budget",
            })
          )
        )
      )
    );

    expect(container.textContent).toContain("indexing notes");
    expect(container.textContent).not.toContain("nothing found");
    expect(container.textContent).not.toContain("create");

    act(() => {
      client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });
    });
    await waitFor(() => {
      expect(container.textContent).not.toContain("indexing notes");
    });

    expect(container.textContent).not.toContain("nothing found");
  });

  it("should show incomplete input without offering creation", () => {
    const { host } = mount("folder:");

    expect(host.textContent).toContain("incomplete filter");
    expect(host.textContent).not.toContain("create");
  });

  it("should show an unresolved filter as empty without offering creation", () => {
    const { host } = mount("folder:missing");

    expect(host.textContent).toContain("nothing found");
    expect(host.textContent).not.toContain("create");
  });

  it.each(["zzz -coffee", "zzz OR yyy", '"zzz yyy"'])(
    "should show %s as empty without offering creation",
    (query) => {
      const { host } = mount(query);

      expect(host.textContent).toContain("nothing found");
      expect(screen.queryByRole("option", { name: /create/u })).toBeNull();
    }
  );

  it.each(["coffee or tea", "well-known", "--all", "client -> server"])(
    "should offer to create %s",
    (query) => {
      mount(query);

      expect(screen.getByRole("option")).toHaveTextContent(`create "${query}"`);
    }
  );

  it("should show the read failure reason without offering creation", async () => {
    const { host } = mount("folder:work", new Error("index unavailable"));
    await waitFor(() => {
      expect(host.textContent).toContain("could not search notes");
    });

    expect(host.textContent).toContain("index unavailable");
    expect(host.textContent).not.toContain("create");
  });
});

describe("palette search", () => {
  it("should keep cached notes usable and toast once when a refresh fails", async () => {
    const user = userEvent.setup();
    const client = createQueryClient();

    const options = noteQueries.search(parseSearch("budget"));
    client.setQueryData(options.queryKey, [
      {
        createdAt: new Date(0),
        folder: "",
        path: "budget.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Budget",
        updatedAt: new Date(0),
      },
    ]);
    client.setQueryData(indexStatusQuery.queryKey, { state: "ready" });
    mockIPC((command) => {
      if (command !== "search_notes") {
        throw new Error(`unexpected command: ${command}`);
      }

      throw Object.assign(new Error("index unavailable"), { kind: "failed" });
    });
    onTestFinished(() => {
      clearMocks();
      client.clear();
    });
    const select = vi.fn<(note: NoteMeta) => void>();
    render(
      <QueryClientProvider client={client}>
        <Command shouldFilter={false}>
          <CommandList>
            <PaletteSearch
              notesDir="/notes"
              onCreate={() => {}}
              onQueryChange={() => {}}
              onSelectNote={select}
              query="budget"
            />
          </CommandList>
        </Command>
        <Toaster />
      </QueryClientProvider>
    );
    await act(async () => {
      await client.invalidateQueries({ queryKey: options.queryKey });
    });

    expect(await screen.findByText("index unavailable")).toBeInTheDocument();
    expect(screen.getAllByText("could not search notes")).toHaveLength(1);

    const row = screen.getByRole("option", { name: "Budget" });

    expect(row).toHaveAttribute("aria-disabled", "false");
    expect(
      screen.queryByRole("option", { name: /create/u })
    ).not.toBeInTheDocument();

    await user.click(row);

    expect(select).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path: "budget.md" })
    );
  });

  it("should start an initial filtered search without unrelated recent rows", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    client.setQueryData(noteQueries.tags().queryKey, [
      { count: 1, tag: "work" },
    ]);
    client.setQueryData(noteQueries.list().queryKey, [
      {
        createdAt: new Date(0),
        folder: "",
        path: "recent.md",
        pinned: false,
        snippet: null,
        tags: ["work"],
        title: "Recent",
        updatedAt: new Date(0),
      },
    ]);
    const read = Promise.withResolvers<NoteMeta[]>();

    const request = Promise.allSettled([
      client.query({
        ...noteQueries.search(parseSearch("#missing")),
        queryFn: async () => await read.promise,
      }),
    ]);

    onTestFinished(async () => {
      await act(async () => {
        read.resolve([]);
        await request;
      });
      client.clear();
    });

    const { container: host } = render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          Command,
          { shouldFilter: false },
          createElement(
            CommandList,
            null,
            createElement(PaletteSearch, {
              notesDir: "/notes",
              onCreate: () => {},
              onQueryChange: () => {},
              onSelectNote: () => {},
              query: "#missing",
            })
          )
        )
      )
    );

    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(host.textContent).not.toContain("Recent");
    expect(host.textContent).not.toContain("nothing found");
    expect(host.textContent).not.toContain("searching notes");
  });
});

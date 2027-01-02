import { QueryClientProvider } from "@tanstack/react-query";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { createQueryClient } from "@/lib/query-client";

import { SearchWindow } from "./search-window";

const unhandled = Symbol("unhandled command");

type IpcReply = null | object | string | typeof unhandled;

function mount(
  onInvoke: (command: string, args?: InvokeArgs) => IpcReply,
  shouldMockEvents = true
) {
  mockWindows("search");
  mockIPC(
    (command, args) => {
      const answer = onInvoke(command, args);

      if (answer !== unhandled) {
        return answer;
      }

      switch (command) {
        case "get_notes_dir": {
          return "/notes";
        }

        case "index_status": {
          return { state: "ready" };
        }

        case "list_notes": {
          return [];
        }

        default: {
          throw new Error(command);
        }
      }
    },
    { shouldMockEvents }
  );

  const client = createQueryClient();

  const { unmount } = render(
    <QueryClientProvider client={client}>
      <SearchWindow />
      <Toaster />
    </QueryClientProvider>
  );

  onTestFinished(() => {
    unmount();
    client.clear();
    clearMocks();
  });
}

describe("floating note search", () => {
  it("should dismiss with Escape after the focused input gives way to a folder error", async () => {
    let failed = false;
    let dismissed = false;
    mount((command): IpcReply => {
      if (command === "get_notes_dir" && failed) {
        throw new Error("The folder is unavailable");
      }

      if (command === "dismiss_search") {
        dismissed = true;

        return null;
      }

      return unhandled;
    });

    expect(
      await screen.findByRole("combobox", { name: "search notes" })
    ).toHaveFocus();

    failed = true;
    await act(async () => {
      await emit("notes-changed", { paths: [] });
    });
    await screen.findByText("could not load notes folder");
    await userEvent.setup().keyboard("{Escape}");

    expect(dismissed).toBeTruthy();
  });

  it("should focus search and open a body result with Enter", async () => {
    const opened: InvokeArgs[] = [];
    mount((command, args): IpcReply => {
      if (command === "search_notes") {
        return [
          {
            createdAt: 0,
            folder: "",
            path: "plan.md",
            pinned: false,
            snippet: "The \u0001itinerary\u0002",
            tags: [],
            title: "Plan",
            updatedAt: 0,
          },
        ];
      }

      if (command === "open_search_result" && args !== undefined) {
        opened.push(args);

        return null;
      }

      return unhandled;
    });

    const input = await screen.findByRole("combobox", { name: "search notes" });

    expect(input).toHaveFocus();

    const user = userEvent.setup();
    await user.keyboard("itinerary");
    await screen.findByRole("option", { name: /Plan/u });
    await user.keyboard("{Enter}");

    expect(opened).toStrictEqual([
      {
        selection: {
          notes_dir: "/notes",
          path: "plan.md",
          snippet: "The \u0001itinerary\u0002",
          title: "Plan",
        },
      },
    ]);
  });

  it("should close the picker with Escape", async () => {
    let dismissed = false;
    mount((command): IpcReply => {
      if (command === "dismiss_search") {
        dismissed = true;

        return null;
      }

      return unhandled;
    });

    await screen.findByRole("combobox", { name: "search notes" });
    await userEvent.setup().keyboard("{Escape}");

    expect(dismissed).toBeTruthy();
  });

  it("should show a search failure and retry the same query", async () => {
    const attempts: (InvokeArgs | undefined)[] = [];
    mount((command, args): IpcReply => {
      if (command === "search_notes") {
        attempts.push(args);

        if (attempts.length === 1) {
          throw new Error("Index unavailable");
        }

        return [];
      }

      return unhandled;
    });

    await screen.findByRole("combobox", { name: "search notes" });
    const user = userEvent.setup();
    await user.keyboard("itinerary");
    await screen.findByText("could not search notes");
    act(() => {
      screen.getByRole("button", { name: "retry" }).focus();
    });
    await user.keyboard("{Enter}");

    const request = {
      search: { filters: [], incomplete: false, query: "itinerary" },
    };

    await waitFor(() => {
      expect(attempts).toStrictEqual([request, request]);
    });

    expect(await screen.findByText("nothing found")).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "search notes" })
    ).toHaveFocus();
  });

  it("should wait for the new library before making its results selectable", async () => {
    let directory = "/old";
    const opened: InvokeArgs[] = [];
    const next = Promise.withResolvers<object[]>();
    mount((command, args): IpcReply => {
      if (command === "get_notes_dir") {
        return directory;
      }

      if (command === "list_notes") {
        return directory === "/new"
          ? next.promise
          : [
              {
                createdAt: 0,
                folder: "",
                path: "plan.md",
                pinned: false,
                snippet: null,
                tags: [],
                title: "Old plan",
                updatedAt: 0,
              },
            ];
      }

      if (command === "open_search_result" && args !== undefined) {
        opened.push(args);

        return null;
      }

      return unhandled;
    });

    await screen.findByRole("option", { name: "Old plan" });

    directory = "/new";
    await act(async () => {
      await emit("notes-changed", { paths: [] });
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("option", { name: "Old plan" })
      ).not.toBeInTheDocument();
    });
    const user = userEvent.setup();
    await user.keyboard("{Enter}");

    expect(opened).toStrictEqual([]);

    next.resolve([
      {
        createdAt: 0,
        folder: "",
        path: "plan.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "New plan",
        updatedAt: 0,
      },
    ]);
    await screen.findByRole("option", { name: "New plan" });
    await user.keyboard("{Enter}");

    expect(opened).toStrictEqual([
      {
        selection: {
          notes_dir: "/new",
          path: "plan.md",
          snippet: null,
          title: "New plan",
        },
      },
    ]);
  });

  it("should hide results while confirming a folder change", async () => {
    let changed = false;
    const nextDirectory = Promise.withResolvers<string>();
    const opened: InvokeArgs[] = [];
    mount((command, args): IpcReply => {
      if (command === "get_notes_dir") {
        return changed ? nextDirectory.promise : "/old";
      }

      if (command === "list_notes") {
        return [
          {
            createdAt: 0,
            folder: "",
            path: "plan.md",
            pinned: false,
            snippet: null,
            tags: [],
            title: changed ? "New plan" : "Old plan",
            updatedAt: 0,
          },
        ];
      }

      if (command === "open_search_result" && args !== undefined) {
        opened.push(args);

        return null;
      }

      return unhandled;
    });

    await screen.findByRole("option", { name: "Old plan" });
    const user = userEvent.setup();
    changed = true;
    await act(async () => {
      await emit("notes-changed", { paths: [] });
    });

    expect(await screen.findByText("loading notes folder…")).toBeVisible();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "search notes" })
    ).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(opened).toStrictEqual([]);

    nextDirectory.resolve("/new");
    await screen.findByRole("option", { name: "New plan" });
    await user.keyboard("{Enter}");

    expect(opened).toStrictEqual([
      {
        selection: {
          notes_dir: "/new",
          path: "plan.md",
          snippet: null,
          title: "New plan",
        },
      },
    ]);
  });

  it("should keep the original input while rechecking a folder that changes away and back", async () => {
    let notesDir = "/old";
    let directoryReads = 0;
    let returning = false;
    const temporary = Promise.withResolvers<string>();
    const returnedIndex = Promise.withResolvers<object[]>();

    const original = {
      createdAt: 0,
      folder: "",
      path: "plan.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "Old plan",
      updatedAt: 0,
    };

    mount((command): IpcReply => {
      if (command === "get_notes_dir") {
        directoryReads += 1;

        return notesDir === "/temporary" ? temporary.promise : "/old";
      }

      if (command === "search_notes") {
        return returning
          ? returnedIndex.promise
          : [
              notesDir === "/old"
                ? original
                : { ...original, title: "Temporary plan" },
            ];
      }

      return unhandled;
    });

    const user = userEvent.setup();
    await screen.findByRole("combobox", { name: "search notes" });
    await user.keyboard("plan");
    await screen.findByRole("option", { name: "Old plan" });
    await act(async () => {
      notesDir = "/temporary";
      await emit("notes-changed", { paths: [] });
    });
    await waitFor(() => {
      expect(directoryReads).toBe(2);
    });

    expect(screen.queryByRole("option")).not.toBeInTheDocument();

    await act(async () => {
      notesDir = "/old";
      returning = true;
      await emit("notes-changed", { paths: [] });
    });
    await waitFor(() => {
      expect(
        screen.queryByText("loading notes folder…")
      ).not.toBeInTheDocument();
    });

    expect(screen.getByRole("combobox", { name: "search notes" })).toHaveValue(
      "plan"
    );
    expect(screen.queryByRole("option")).not.toBeInTheDocument();

    temporary.resolve("/temporary");
    returnedIndex.resolve([{ ...original, title: "Returned plan" }]);

    expect(
      await screen.findByRole("option", { name: "Returned plan" })
    ).toBeVisible();
    expect(
      screen.queryByRole("option", { name: "Temporary plan" })
    ).not.toBeInTheDocument();
  });

  it("should read the folder after the picker can receive changes", async () => {
    const registration = Promise.withResolvers<number>();
    const subscription = Promise.withResolvers<null>();
    const reads: string[] = [];
    let folder = "/old";
    mount((command, args): IpcReply => {
      if (command === "plugin:event|listen") {
        if (args && "event" in args && args.event === "notes-changed") {
          subscription.resolve(null);

          return registration.promise;
        }

        return null;
      }

      if (command === "plugin:event|unlisten") {
        return null;
      }

      if (command === "get_notes_dir") {
        reads.push(folder);

        return folder;
      }

      return unhandled;
    }, false);

    await subscription.promise;

    expect(await screen.findByText("loading notes folder…")).toBeVisible();
    expect(reads).toStrictEqual([]);

    folder = "/new";
    registration.resolve(1);
    await screen.findByRole("combobox", { name: "search notes" });

    expect(reads).toStrictEqual(["/new"]);
  });

  it("should show the first note indexed while the picker stays open", async () => {
    let notes: object[] = [];
    mount((command): IpcReply =>
      command === "list_notes" ? notes : unhandled
    );
    await screen.findByText("There are no notes in this folder");
    notes = [
      {
        createdAt: 0,
        folder: "",
        path: "plan.md",
        pinned: false,
        snippet: null,
        tags: [],
        title: "Plan",
        updatedAt: 0,
      },
    ];
    await act(async () => {
      await emit("notes-changed", { paths: ["plan.md"] });
    });

    expect(await screen.findByRole("option", { name: "Plan" })).toBeVisible();
  });

  it("should retry a failed folder load using the keyboard", async () => {
    let requests = 0;
    mount((command): IpcReply => {
      if (command === "get_notes_dir") {
        requests += 1;

        if (requests === 1) {
          throw Object.assign(new Error("The folder is unavailable"), {
            kind: "failed",
          });
        }

        return "/notes";
      }

      return unhandled;
    });
    const retry = await screen.findByRole("button", { name: "retry" });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "could not load notes folder"
    );

    const user = userEvent.setup();
    await user.tab();

    expect(retry).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(
      await screen.findByRole("combobox", { name: "search notes" })
    ).toHaveFocus();
  });

  it("should dismiss with escape while a retried folder load is running", async () => {
    const second = Promise.withResolvers<string>();
    let dismissed = false;
    let requests = 0;
    mount((command): IpcReply => {
      if (command === "get_notes_dir") {
        requests += 1;

        if (requests === 1) {
          throw Object.assign(new Error("The folder is unavailable"), {
            kind: "failed",
          });
        }

        return second.promise;
      }

      if (command === "dismiss_search") {
        dismissed = true;

        return null;
      }

      return unhandled;
    });
    await screen.findByRole("button", { name: "retry" });

    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    await user.keyboard("{Escape}");

    expect(dismissed).toBeTruthy();
  });

  it("should show progress while a search takes longer than the loading delay", async () => {
    const result = Promise.withResolvers<object[]>();
    mount((command): IpcReply =>
      command === "search_notes" ? result.promise : unhandled
    );
    await screen.findByRole("combobox", { name: "search notes" });
    await userEvent.setup().keyboard("itinerary");

    expect(await screen.findByText("searching notes…")).toBeVisible();

    result.resolve([]);
    await screen.findByText("nothing found");

    expect(screen.queryByText("searching notes…")).not.toBeInTheDocument();
  });

  it("should retry a failed folder subscription before showing results", async () => {
    let directoryReads = 0;
    let registrations = 0;
    mount((command, args): IpcReply => {
      if (command === "plugin:event|listen") {
        if (args && "event" in args && args.event === "notes-changed") {
          registrations += 1;

          if (registrations === 1) {
            throw Object.assign(new Error("The note listener is unavailable"), {
              kind: "failed",
            });
          }
        }

        return null;
      }

      if (command === "plugin:event|unlisten") {
        return null;
      }

      if (command === "get_notes_dir") {
        directoryReads += 1;

        return "/notes";
      }

      return unhandled;
    }, false);

    expect(
      await screen.findByText("The note listener is unavailable")
    ).toBeVisible();
    expect(directoryReads).toBe(0);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByRole("combobox", { name: "search notes" })
    ).toHaveFocus();
    expect(registrations).toBe(2);
    expect(directoryReads).toBe(1);
  });

  it("should log a bug in the folder subscription and show generic text for it", async () => {
    const messages: unknown[] = [];
    mount((command, args): IpcReply => {
      if (command === "plugin:event|listen") {
        throw Object.assign(new TypeError("no such block"), {
          stack: "listen@app.js:1:37",
        });
      }

      if (command === "plugin:log|log" && args && "message" in args) {
        messages.push(args.message);

        return null;
      }

      return unhandled;
    }, false);

    expect(
      await screen.findByText("could not receive search updates")
    ).toBeVisible();
    expect(screen.getByText("An unexpected error")).toBeVisible();

    await waitFor(() => {
      expect(messages).toStrictEqual([
        "could not receive search updates: TypeError: no such block\nlisten@app.js:1:37",
      ]);
    });
  });

  it("should refresh a list when an update arrives during its first read", async () => {
    let calls = 0;
    const first = Promise.withResolvers<object[]>();

    const updated = {
      createdAt: 0,
      folder: "",
      path: "plan.md",
      pinned: false,
      snippet: null,
      tags: [],
      title: "New plan",
      updatedAt: 0,
    };

    mount((command): IpcReply => {
      if (command === "list_notes") {
        calls += 1;

        return calls === 1 ? first.promise : [updated];
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(calls).toBe(1);
    });

    await act(async () => {
      await emit("notes-changed", { paths: ["plan.md"] });
      first.resolve([{ ...updated, title: "Old plan" }]);
    });

    expect(
      await screen.findByRole("option", { name: "New plan" })
    ).toBeVisible();
    expect(
      screen.queryByRole("option", { name: "Old plan" })
    ).not.toBeInTheDocument();
  });

  it("should use the new library when it changes during the first directory read", async () => {
    let reads = 0;
    const first = Promise.withResolvers<string>();
    const opened: InvokeArgs[] = [];
    mount((command, args): IpcReply => {
      if (command === "get_notes_dir") {
        reads += 1;

        return reads === 1 ? first.promise : "/new";
      }

      if (command === "list_notes") {
        return [
          {
            createdAt: 0,
            folder: "",
            path: "plan.md",
            pinned: false,
            snippet: null,
            tags: [],
            title: "New plan",
            updatedAt: 0,
          },
        ];
      }

      if (command === "open_search_result" && args !== undefined) {
        opened.push(args);

        return null;
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    await act(async () => {
      await emit("notes-changed", { paths: [] });
      first.resolve("/old");
    });
    await screen.findByRole("option", { name: "New plan" });
    await userEvent.setup().keyboard("{Enter}");

    expect(opened).toStrictEqual([
      {
        selection: {
          notes_dir: "/new",
          path: "plan.md",
          snippet: null,
          title: "New plan",
        },
      },
    ]);
  });
});

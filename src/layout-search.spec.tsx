import { QueryClientProvider } from "@tanstack/react-query";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { FileError } from "@/core/errors";
import { createQueryClient } from "@/lib/query-client";
import { closeTab, getTabState } from "@/lib/tabs/store";
import { noteFind } from "@/lib/ui/find";
import { closeNoteBrowser } from "@/lib/ui/note-browser";
import type {
  JotContinued,
  SearchSelection_Serialize,
} from "@/server/adapters/bindings";

import { Layout } from "./layout";

const unhandled = Symbol("unhandled command");

type IpcReply = null | object | string | typeof unhandled;

function mount(
  onInvoke: (command: string, args?: InvokeArgs) => IpcReply,
  shouldMockEvents = true
) {
  closeNoteBrowser();
  mockWindows("main");
  mockIPC(
    (command, args) => {
      const answer = onInvoke(command, args);

      if (answer !== unhandled) {
        return answer;
      }

      switch (command) {
        case "get_notes_dir": {
          return "/old";
        }

        case "get_theme": {
          return "default";
        }

        case "get_shortcuts": {
          return {};
        }

        case "index_status": {
          return { state: "ready" };
        }

        case "classify_open_paths":
        case "list_notes":
        case "list_tags":
        case "take_pending_jots":
        case "pending_open_files": {
          return [];
        }

        case "read_conflict":
        case "take_watch_failure": {
          return null;
        }

        case "save_note": {
          if (args && "path" in args) {
            return {
              kind: "committed",
              receipt: { path: args.path, revision: "saved", updatedAt: 2 },
            };
          }

          throw new Error("A note save requires its path");
        }

        default: {
          if (command.startsWith("plugin:")) {
            return 0;
          }

          throw new Error(command);
        }
      }
    },
    { shouldMockEvents }
  );

  const client = createQueryClient();

  const { container, unmount } = render(
    <QueryClientProvider client={client}>
      <Layout />
      <Toaster />
    </QueryClientProvider>
  );

  onTestFinished(async () => {
    await act(async () => {
      unmount();
      client.clear();
      noteFind.dismiss();

      for (const tab of getTabState().tabs) {
        closeTab(tab.id);
      }
    });

    clearMocks();
    localStorage.removeItem("tabs");
  });

  return container;
}

describe("watch failures", () => {
  const reason = "The system's file watch limit has been reached";

  it("should say why the notes folder was not watched from launch", async () => {
    const reasons = [reason];

    mount((command) => {
      if (command === "take_watch_failure") {
        return reasons.shift() ?? null;
      }

      return command === "pending_search_results" ? [] : unhandled;
    });

    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(
      screen.getByText("could not watch the notes folder")
    ).toBeInTheDocument();
  });

  it("should say why watching the notes folder stopped", async () => {
    const reasons: string[] = [];
    let takes = 0;

    mount((command) => {
      if (command === "take_watch_failure") {
        takes += 1;

        return reasons.shift() ?? null;
      }

      return command === "pending_search_results" ? [] : unhandled;
    });

    await waitFor(() => {
      expect(takes).toBe(1);
    });

    expect(
      screen.queryByText("could not watch the notes folder")
    ).not.toBeInTheDocument();

    reasons.push(reason);
    await act(async () => {
      await emit("watch-failed", null);
    });

    expect(await screen.findByText(reason)).toBeInTheDocument();
  });

  it("should say why it could not check whether the notes folder is watched", async () => {
    mount((command) => {
      if (command === "take_watch_failure") {
        throw new FileError({ kind: "failed", message: "Permission denied" });
      }

      return command === "pending_search_results" ? [] : unhandled;
    });

    expect(await screen.findByText("Permission denied")).toBeInTheDocument();
    expect(
      screen.getByText("could not check the notes folder watcher")
    ).toBeInTheDocument();
    expect(
      screen.queryByText("could not watch the notes folder")
    ).not.toBeInTheDocument();
  });

  it("should check again on request when it could not hear of watch failures", async () => {
    let registrations = 0;

    mount((command, args) => {
      if (command === "plugin:event|listen") {
        if (args && "event" in args && args.event === "watch-failed") {
          registrations += 1;

          if (registrations === 1) {
            throw new Error("The watch listener is unavailable");
          }
        }

        return null;
      }

      if (command === "take_watch_failure") {
        return reason;
      }

      return command === "pending_search_results" ? [] : unhandled;
    }, false);
    await screen.findByText("could not check the notes folder watcher");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(
      screen.getByText("could not watch the notes folder")
    ).toBeInTheDocument();
    expect(registrations).toBe(2);
  });

  it("should offer no retry for a watch failure that follows a failed check", async () => {
    let takes = 0;

    mount((command) => {
      if (command === "take_watch_failure") {
        takes += 1;

        if (takes === 1) {
          throw new FileError({ kind: "failed", message: "Permission denied" });
        }

        return reason;
      }

      return command === "pending_search_results" ? [] : unhandled;
    });
    await screen.findByText("Permission denied");

    await act(async () => {
      await emit("watch-failed", null);
    });

    expect(await screen.findByText(reason)).toBeInTheDocument();

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "retry" })
      ).not.toBeInTheDocument();
    });
  });

  it("should drop a watch failure once another folder is open", async () => {
    const reasons = [reason];
    let installed = "/old";

    mount((command) => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "pending_search_results": {
          return [];
        }

        case "set_notes_dir": {
          installed = "/new";

          return { directory: installed, files: [] };
        }

        case "take_watch_failure": {
          return reasons.shift() ?? null;
        }

        default: {
          return unhandled;
        }
      }
    });
    await screen.findByText(reason);

    await act(async () => {
      await emit("notes-dir-chosen", { path: "/new", request: "r1" });
    });

    await waitFor(() => {
      expect(screen.queryByText(reason)).not.toBeInTheDocument();
    });
  });
});

describe("global search delivery", () => {
  it.each(["startup", "event"])(
    "should open a body match delivered by %s",
    async (delivery) => {
      let drains = 0;

      const selection = {
        notes_dir: "/old",
        path: "plan.md",
        snippet: "The \u0001itinerary\u0002 for tomorrow",
        title: "Plan",
      };

      const reads: InvokeArgs[] = [];

      const view = mount((command, args): IpcReply => {
        if (command === "pending_search_results") {
          drains += 1;

          return delivery === "startup" || drains > 1 ? [selection] : [];
        }

        if (command === "read_note") {
          if (args !== undefined) {
            reads.push(args);
          }

          return {
            content: "# Plan\n\nThe itinerary for tomorrow",
            revision: "r1",
            updatedAt: 1,
          };
        }

        return unhandled;
      });

      await waitFor(() => {
        expect(drains).toBe(1);
      });

      if (delivery === "event") {
        await act(async () => {
          await emit("search-result-queued", null);
        });
      }

      await screen.findByText("Plan", { selector: "h1" });

      expect(reads[0]).toStrictEqual({
        expectedNotesDir: "/old",
        path: "plan.md",
      });

      await waitFor(() => {
        expect(view.querySelector(".note-find-active")).toHaveTextContent(
          "itinerary"
        );
      });
    }
  );

  it("should reject a selection if the active library changes between drain and read", async () => {
    let activeLibrary = "/old";
    let drains = 0;
    const drained = Promise.withResolvers<SearchSelection_Serialize[]>();
    mount((command, args): IpcReply => {
      if (command === "pending_search_results") {
        drains += 1;

        return drains > 1 ? drained.promise : [];
      }

      if (command === "read_note") {
        if (
          args &&
          "expectedNotesDir" in args &&
          args.expectedNotesDir !== activeLibrary &&
          args.expectedNotesDir !== null
        ) {
          throw Object.assign(new Error("The notes folder changed."), {
            kind: "failed",
          });
        }

        return {
          content:
            activeLibrary === "/old"
              ? "# Old library note"
              : "# New library note",
          revision: activeLibrary,
          updatedAt: 1,
        };
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(drains).toBe(1);
    });
    await act(async () => {
      await emit("search-result-queued", null);
    });
    await waitFor(() => {
      expect(drains).toBe(2);
    });
    activeLibrary = "/new";
    await act(async () => {
      drained.resolve([
        {
          notes_dir: "/old",
          path: "plan.md",
          snippet: null,
          title: "Old plan",
        },
      ]);
    });

    expect(
      await screen.findByText("The notes folder changed.", {
        selector: '[data-slot="empty-description"]',
      })
    ).toBeVisible();
    expect(screen.queryByText("New library note")).not.toBeInTheDocument();
  });

  it("should open valid results and report stale ones when the main folder cache lags", async () => {
    let installed = "/old";
    let drains = 0;
    mount((command, args): IpcReply => {
      if (command === "get_notes_dir") {
        return installed;
      }

      if (command === "pending_search_results") {
        drains += 1;

        if (drains === 1) {
          return [];
        }

        return [
          {
            notes_dir: "/old",
            path: "plan.md",
            snippet: null,
            title: "Old plan",
          },
          {
            notes_dir: "/new",
            path: "plan.md",
            snippet: null,
            title: "New plan",
          },
        ];
      }

      if (
        command === "read_note" &&
        args &&
        "expectedNotesDir" in args &&
        args.expectedNotesDir === installed
      ) {
        return { content: "# New plan", revision: "new", updatedAt: 1 };
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(drains).toBe(1);
    });
    installed = "/new";

    await act(async () => {
      await emit("search-result-queued", null);
    });

    expect(
      await screen.findByText("New plan", { selector: "h1" })
    ).toBeVisible();
    expect(await screen.findByText("The notes folder changed.")).toBeVisible();
  });

  it("should wait for Settings to reclassify an old same-path tab before opening the new note", async () => {
    let installed = "/old";
    let drains = 0;
    let fileDrains = 0;
    let newLibraryReads = 0;

    const classification = Promise.withResolvers<{
      directory: string;
      files: { kind: string; path: string }[];
    }>();

    const classifiedPaths: InvokeArgs[] = [];
    // A failure before the switch resolves would hold the queue the tests share.
    onTestFinished(() => {
      classification.resolve({ directory: "/new", files: [] });
    });
    mount((command, args): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "set_notes_dir": {
          installed = "/new";

          if (args !== undefined) {
            classifiedPaths.push(args);
          }

          return classification.promise;
        }

        case "pending_search_results": {
          drains += 1;

          return [
            {
              notes_dir: installed,
              path: "plan.md",
              snippet: null,
              title: "Plan",
            },
          ];
        }

        case "pending_open_files": {
          fileDrains += 1;

          return fileDrains === 1
            ? []
            : [{ kind: "external", path: "/old/opened.md" }];
        }

        case "read_note": {
          if (installed === "/new") {
            newLibraryReads += 1;
          }

          return installed === "/old"
            ? { content: "# Old plan\n\nkept", revision: "old", updatedAt: 1 }
            : { content: "# New plan", revision: "new", updatedAt: 1 };
        }

        case "read_external": {
          return {
            content:
              args && "path" in args && args.path === "/old/opened.md"
                ? "# Open With note"
                : "# Old plan",
            revision: "old",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    });
    await screen.findByText("Old plan", { selector: "h1" });
    const user = userEvent.setup();
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/new", request: "r1" });
    await waitFor(() => {
      expect(classifiedPaths).toStrictEqual([
        { openPaths: ["/old/plan.md"], path: "/new" },
      ]);
    });
    await act(async () => {
      await emit("search-result-queued", null);
      await emit("open-file", null);
      await emit("notes-changed", { paths: ["plan.md"] });
    });

    expect(drains).toBe(1);
    expect(fileDrains).toBe(1);
    expect(newLibraryReads).toBe(0);

    await act(async () => {
      classification.resolve({
        directory: "/new",
        files: [{ kind: "external", path: "/old/plan.md" }],
      });
    });
    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });

    expect(
      await screen.findByText("Open With note", { selector: "h1" })
    ).toBeVisible();

    await user.keyboard("{Control>}{Alt>}{ArrowLeft}{/Alt}{/Control}");

    expect(
      await screen.findByText("New plan", { selector: "h1" })
    ).toBeVisible();

    await user.keyboard("{Control>}{Alt>}{ArrowLeft}{/Alt}{/Control}");

    expect(
      await screen.findByText("Old plan", { selector: "h1" })
    ).toBeVisible();
  });

  it("should copy the same file path after changing to a nested library", async () => {
    let installed = "/vault";
    mount((command): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "pending_search_results": {
          return [
            {
              notes_dir: "/vault",
              path: "sub/plan.md",
              snippet: null,
              title: "Plan",
            },
          ];
        }

        case "set_notes_dir": {
          installed = "/vault/sub";

          return {
            directory: installed,
            files: [{ kind: "note", path: "plan.md" }],
          };
        }

        case "read_note": {
          return { content: "# Plan", revision: "one", updatedAt: 1 };
        }

        default: {
          return unhandled;
        }
      }
    });
    await screen.findByText("Plan", { selector: "h1" });
    const user = userEvent.setup();
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/vault/sub", request: "r1" });
    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });

    await user.pointer({
      keys: "[MouseRight]",
      target: screen.getByRole("tab", { name: "Plan" }),
    });
    await user.click(
      await screen.findByRole("menuitem", { name: "copy path" })
    );

    expect(await navigator.clipboard.readText()).toBe("/vault/sub/plan.md");
  });

  it("should read a moved note only from the folder its path belongs to", async () => {
    let installed = "/vault";
    let misplacedReads = 0;

    const second = Promise.withResolvers<{
      directory: string;
      files: { kind: string; path: string }[];
    }>();

    mount((command, args): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "pending_search_results": {
          return [
            {
              notes_dir: "/vault",
              path: "sub/plan.md",
              snippet: null,
              title: "Plan",
            },
          ];
        }

        case "set_notes_dir": {
          if (installed === "/vault") {
            installed = "/vault/sub";

            return {
              directory: installed,
              files: [{ kind: "note", path: "plan.md" }],
            };
          }

          installed = "/elsewhere";

          return second.promise;
        }

        case "read_note": {
          const oldPathInFirstSwitch =
            installed === "/vault/sub" &&
            args !== undefined &&
            "path" in args &&
            args.path === "sub/plan.md";

          if (oldPathInFirstSwitch || installed === "/elsewhere") {
            misplacedReads += 1;
          }

          return { content: "# Plan\n\nkept", revision: "one", updatedAt: 1 };
        }

        case "read_external": {
          return { content: "# Plan\n\nkept", revision: "one", updatedAt: 1 };
        }

        default: {
          return unhandled;
        }
      }
    });
    await screen.findByText("Plan", { selector: "h1" });
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/vault/sub", request: "r1" });
    await emit("notes-dir-chosen", { path: "/elsewhere", request: "r2" });
    await waitFor(() => {
      expect(installed).toBe("/elsewhere");
    });
    await act(async () => {
      second.resolve({
        directory: "/elsewhere",
        files: [{ kind: "external", path: "/vault/sub/plan.md" }],
      });
    });
    await waitFor(() => {
      expect(answers).toContainEqual({ outcome: "done", request: "r2" });
    });

    expect(misplacedReads).toBe(0);
  });

  it("should retry the drained selection after a transient directory failure", async () => {
    let drains = 0;
    let failDirectory = false;
    mount((command): IpcReply => {
      if (command === "pending_search_results") {
        drains += 1;

        return drains === 2
          ? [
              {
                notes_dir: "/old",
                path: "plan.md",
                snippet: null,
                title: "Plan",
              },
            ]
          : [];
      }

      if (command === "get_notes_dir" && failDirectory) {
        failDirectory = false;
        throw Object.assign(new Error("The notes folder is unavailable"), {
          kind: "failed",
        });
      }

      if (command === "read_note") {
        return { content: "# Plan", revision: "one", updatedAt: 1 };
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(drains).toBe(1);
    });
    failDirectory = true;
    await act(async () => {
      await emit("search-result-queued", null);
    });

    expect(
      await screen.findByText("The notes folder is unavailable")
    ).toBeVisible();

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(await screen.findByText("Plan", { selector: "h1" })).toBeVisible();
  });

  it("should apply returned host paths without another classification call after the folder switch", async () => {
    let installed = "/old";
    mount((command): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "pending_search_results": {
          return [
            {
              notes_dir: "/old",
              path: "plan.md",
              snippet: null,
              title: "Old plan",
            },
          ];
        }

        case "set_notes_dir": {
          installed = "/new";

          return {
            directory: installed,
            files: [{ kind: "external", path: "/old/plan.md" }],
          };
        }

        case "classify_open_paths": {
          throw new Error("Classification cannot be done after the switch");
        }

        case "read_note": {
          return installed === "/old"
            ? { content: "# Old plan", revision: "old", updatedAt: 1 }
            : { content: "# New plan", revision: "new", updatedAt: 1 };
        }

        case "read_external": {
          return { content: "# Old plan", revision: "old", updatedAt: 1 };
        }

        default: {
          return unhandled;
        }
      }
    });
    await screen.findByText("Old plan", { selector: "h1" });
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/new", request: "r1" });
    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });
    await act(async () => {
      await emit("notes-changed", { paths: [] });
    });

    expect(
      await screen.findByText("Old plan", { selector: "h1" })
    ).toBeVisible();
    expect(
      screen.queryByText("New plan", { selector: "h1" })
    ).not.toBeInTheDocument();
  });

  it("should open a jot queued before the workspace finishes starting", async () => {
    const startup = Promise.withResolvers<string>();
    const jots: JotContinued[] = [];
    const reads: (InvokeArgs | undefined)[] = [];
    mount((command, args): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return startup.promise;
        }

        case "take_pending_jots": {
          return jots.splice(0);
        }

        case "pending_search_results": {
          return [];
        }

        case "classify_open_paths": {
          return [{ kind: "note", path: "jot.md" }];
        }

        case "read_note": {
          reads.push(args);

          return {
            content: "saved while starting",
            revision: "saved",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    });

    await act(async () => {
      jots.push({ caret: 4, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });

    expect(screen.queryByRole("button", { name: "browse notes" })).toBeNull();

    await act(async () => {
      startup.resolve("/old");
    });

    expect(
      await screen.findByText("saved while starting", { selector: "p" })
    ).toBeVisible();

    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(4);
    });

    expect(reads[0]).toStrictEqual({
      expectedNotesDir: "/old",
      path: "jot.md",
    });
    expect(jots).toStrictEqual([]);
  });

  it("should retry a queued jot when its first delivery fails", async () => {
    const jots = [{ caret: 3, hostPath: "/old/jot.md" }];
    let deliveries = 0;
    mount((command): IpcReply => {
      switch (command) {
        case "take_pending_jots": {
          deliveries += 1;

          if (deliveries === 1) {
            throw new Error("Internal IPC failure");
          }

          return jots.splice(0);
        }

        case "pending_search_results": {
          return [];
        }

        case "classify_open_paths": {
          return [{ kind: "note", path: "jot.md" }];
        }

        case "read_note": {
          return {
            content: "saved and retried",
            revision: "saved",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    });

    expect(await screen.findByText("An unexpected error")).toBeVisible();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByText("saved and retried", { selector: "p" })
    ).toBeVisible();
    expect(jots).toStrictEqual([]);
  });

  it("should register the jot listener again when retrying startup delivery", async () => {
    const jots = [{ caret: 3, hostPath: "/old/jot.md" }];
    let registrations = 0;
    mount((command, args): IpcReply => {
      switch (command) {
        case "plugin:event|listen": {
          if (args && "event" in args && args.event === "jot-queued") {
            registrations += 1;

            if (registrations === 1) {
              throw new Error("The capture listener is unavailable");
            }
          }

          return null;
        }

        case "take_pending_jots": {
          return jots.splice(0);
        }

        case "pending_search_results": {
          return [];
        }

        case "classify_open_paths": {
          return [{ kind: "note", path: "jot.md" }];
        }

        case "read_note": {
          return {
            content: "saved before listener was ready",
            revision: "saved",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    }, false);

    expect(await screen.findByText("An unexpected error")).toBeVisible();

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByText("saved before listener was ready", {
        selector: "p",
      })
    ).toBeVisible();
    expect(registrations).toBe(2);
  });

  it("should continue the original jot after the library changes during its handoff", async () => {
    let installed = "/old";
    let switching = false;
    const change = Promise.withResolvers<{ directory: string; files: [] }>();
    // A failure before the switch resolves would hold the queue the tests share.
    onTestFinished(() => {
      change.resolve({ directory: "/new", files: [] });
    });
    const classified: object[] = [];
    const jots: JotContinued[] = [];
    mount((command, args): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "take_pending_jots": {
          return jots.splice(0);
        }

        case "pending_search_results": {
          return [];
        }

        case "set_notes_dir": {
          switching = true;

          return change.promise;
        }

        case "classify_open_paths": {
          if (args !== undefined) {
            classified.push(args);
          }

          return installed === "/old"
            ? [{ kind: "note", path: "jot.md" }]
            : [{ kind: "external", path: "/old/jot.md" }];
        }

        case "read_note": {
          return {
            content:
              installed === "/old" ? "old jot stays here" : "new unrelated jot",
            revision: installed,
            updatedAt: 1,
          };
        }

        case "read_external": {
          return {
            content: "old jot stays here",
            revision: "old",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    });

    await screen.findByRole("button", { name: "browse notes" });
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/new", request: "r1" });
    await waitFor(() => {
      expect(switching).toBeTruthy();
    });
    await act(async () => {
      jots.push({ caret: 4, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });

    expect(classified).toStrictEqual([]);

    await act(async () => {
      installed = "/new";
      change.resolve({ directory: installed, files: [] });
      await emit("notes-changed", { paths: [] });
    });

    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });

    expect(
      await screen.findByText("old jot stays here", { selector: "p" })
    ).toBeVisible();
    expect(screen.queryByText("new unrelated jot")).not.toBeInTheDocument();
    expect(classified).toStrictEqual([{ paths: ["/old/jot.md"] }]);

    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(4);
    });
  });

  it("should keep the handoff caret when its tab becomes external", async () => {
    let installed = "/old";
    let switching = false;

    const change = Promise.withResolvers<{
      directory: string;
      files: { kind: "external"; path: string }[];
    }>();

    const classified: object[] = [];
    const jots: JotContinued[] = [];
    mount((command, args): IpcReply => {
      switch (command) {
        case "get_notes_dir": {
          return installed;
        }

        case "take_pending_jots": {
          return jots.splice(0);
        }

        case "pending_search_results": {
          return [];
        }

        case "set_notes_dir": {
          switching = true;

          return change.promise;
        }

        case "classify_open_paths": {
          if (args !== undefined) {
            classified.push(args);
          }

          return installed === "/old"
            ? [{ kind: "note", path: "jot.md" }]
            : [{ kind: "external", path: "/old/jot.md" }];
        }

        case "read_note": {
          return {
            content:
              installed === "/old" ? "old jot stays here" : "new unrelated jot",
            revision: installed,
            updatedAt: 1,
          };
        }

        case "read_external": {
          return {
            content: "old jot stays here",
            revision: "old",
            updatedAt: 1,
          };
        }

        default: {
          return unhandled;
        }
      }
    });

    await screen.findByRole("button", { name: "browse notes" });
    await act(async () => {
      jots.push({ caret: 4, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });
    await screen.findByText("old jot stays here", { selector: "p" });
    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(4);
    });
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/new", request: "r1" });
    await waitFor(() => {
      expect(switching).toBeTruthy();
    });
    await act(async () => {
      installed = "/new";
      change.resolve({
        directory: installed,
        files: [{ kind: "external", path: "/old/jot.md" }],
      });
      await emit("notes-changed", { paths: [] });
    });

    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });

    expect(
      await screen.findByText("old jot stays here", { selector: "p" })
    ).toBeVisible();
    expect(screen.queryByText("new unrelated jot")).not.toBeInTheDocument();
    expect(classified).toStrictEqual([{ paths: ["/old/jot.md"] }]);

    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(4);
    });
  });

  it("should place a jot caret in the replacement editor while the external read is pending", async () => {
    let folder = "/old";
    let openingExternal = false;
    let classifications = 0;

    const external = Promise.withResolvers<{
      content: string;
      revision: string;
      updatedAt: number;
    }>();

    const jots: JotContinued[] = [];
    const searches: SearchSelection_Serialize[] = [];
    mount((command, args): IpcReply => {
      switch (command) {
        case "classify_open_paths": {
          classifications += 1;

          return folder === "/old"
            ? [{ kind: "note", path: "jot.md" }]
            : [{ kind: "external", path: "/old/jot.md" }];
        }

        case "get_notes_dir": {
          return folder;
        }

        case "pending_search_results": {
          return searches.splice(0);
        }

        case "read_external": {
          openingExternal = true;

          return external.promise;
        }

        case "read_note": {
          return {
            content:
              args && "path" in args && args.path === "plan.md"
                ? "a plan in the new folder"
                : "old jot stays here",
            revision: folder,
            updatedAt: 1,
          };
        }

        case "take_pending_jots": {
          return jots.splice(0);
        }

        default: {
          return unhandled;
        }
      }
    });

    await screen.findByRole("button", { name: "browse notes" });
    await act(async () => {
      jots.push({ caret: 4, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });
    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(4);
    });
    const tabId = getTabState().activeId;

    await act(async () => {
      folder = "/new";
      searches.push({
        notes_dir: "/new",
        path: "plan.md",
        snippet: null,
        title: "Plan",
      });
      await emit("search-result-queued");
    });
    await screen.findByText("a plan in the new folder", { selector: "p" });
    await waitFor(() => {
      expect(openingExternal).toBeTruthy();
    });

    await act(async () => {
      jots.push({ caret: 8, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });

    expect(classifications).toBe(3);

    await act(async () => {
      external.resolve({
        content: "old jot stays here",
        revision: "old",
        updatedAt: 1,
      });
    });

    expect(
      await screen.findByText("old jot stays here", { selector: "p" })
    ).toBeVisible();
    expect(getTabState().activeId).toBe(tabId);

    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(8);
    });
  });

  it("should report a saved capture that has no Markdown target", async () => {
    const jots: JotContinued[] = [];
    mount((command): IpcReply => {
      if (command === "take_pending_jots") {
        return jots.splice(0);
      }

      return command === "pending_search_results" ? [] : unhandled;
    });
    await screen.findByRole("button", { name: "browse notes" });

    await act(async () => {
      jots.push({ caret: 4, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });

    expect(
      await screen.findByText("The saved file is no longer a Markdown note")
    ).toBeVisible();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("should retry a drained jot when classification fails", async () => {
    const jots = [{ caret: 3, hostPath: "/old/jot.md" }];
    let classifications = 0;
    mount((command): IpcReply => {
      if (command === "take_pending_jots") {
        return jots.splice(0);
      }

      if (command === "pending_search_results") {
        return [];
      }

      if (command === "classify_open_paths") {
        classifications += 1;

        if (classifications === 1) {
          throw Object.assign(new Error("Temporary classification error."), {
            kind: "failed",
          });
        }

        return [{ kind: "note", path: "jot.md" }];
      }

      if (command === "read_note") {
        return {
          content: "saved and retried",
          revision: "saved",
          updatedAt: 1,
        };
      }

      return unhandled;
    });
    await screen.findByText("Temporary classification error.");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByText("saved and retried", { selector: "p" })
    ).toBeVisible();
  });

  it("should retry search listener registration and open the queued result", async () => {
    let registrations = 0;

    const selections = [
      { notes_dir: "/old", path: "plan.md", snippet: null, title: "Plan" },
    ];

    mount((command, args): IpcReply => {
      if (command === "plugin:event|listen") {
        if (args && "event" in args && args.event === "search-result-queued") {
          registrations += 1;

          if (registrations === 1) {
            throw new Error("The search listener is unavailable");
          }
        }

        return null;
      }

      if (command === "pending_search_results") {
        return selections.splice(0);
      }

      if (command === "read_note") {
        return { content: "# Recovered plan", revision: "r1", updatedAt: 1 };
      }

      return unhandled;
    }, false);
    await screen.findByText("could not receive search results");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByText("Recovered plan", { selector: "h1" })
    ).toBeVisible();
  });

  it("should restore the caret when a queued jot is already open", async () => {
    const opens = [{ kind: "note", path: "jot.md" }];
    const jots: JotContinued[] = [];
    mount((command): IpcReply => {
      if (command === "pending_open_files") {
        return opens.splice(0);
      }

      if (command === "take_pending_jots") {
        return jots.splice(0);
      }

      if (command === "pending_search_results") {
        return [];
      }

      if (command === "classify_open_paths") {
        return [{ kind: "note", path: "jot.md" }];
      }

      if (command === "read_note") {
        return {
          content: "more than one word",
          revision: "saved",
          updatedAt: 1,
        };
      }

      return unhandled;
    });
    await screen.findByText("more than one word", { selector: "p" });
    const oldId = getTabState().activeId;
    await act(async () => {
      jots.push({ caret: 8, hostPath: "/old/jot.md" });
      await emit("jot-queued");
    });

    expect(getTabState().activeId).toBe(oldId);

    await waitFor(() => {
      expect(document.getSelection()?.anchorOffset).toBe(8);
    });
  });

  it("should restart an opening read when the note stays in the new library", async () => {
    let installed = "/old";
    let drains = 0;
    let oldReads = 0;
    const updatedReads: (InvokeArgs | undefined)[] = [];
    const old = Promise.withResolvers<object>();
    mount((command, args): IpcReply => {
      if (command === "get_notes_dir") {
        return installed;
      }

      if (command === "set_notes_dir") {
        installed = "/old/nested";

        return {
          directory: installed,
          files: [{ kind: "note", path: "plan.md" }],
        };
      }

      if (command === "pending_search_results") {
        drains += 1;

        return drains === 1
          ? [
              {
                notes_dir: "/old",
                path: "nested/plan.md",
                snippet: null,
                title: "Plan",
              },
            ]
          : [];
      }

      if (command === "read_note") {
        if (
          args &&
          "expectedNotesDir" in args &&
          args.expectedNotesDir === "/old"
        ) {
          oldReads += 1;

          return old.promise;
        }

        updatedReads.push(args);

        return { content: "# Updated plan", revision: "r1", updatedAt: 1 };
      }

      return unhandled;
    });
    await waitFor(() => {
      expect(oldReads).toBe(1);
    });
    const answers: unknown[] = [];
    await listen("notes-dir-switch", ({ payload }) => {
      answers.push(payload);
    });
    await emit("notes-dir-chosen", { path: "/old/nested", request: "r1" });
    await waitFor(() => {
      expect(answers).toStrictEqual([
        { outcome: "started", request: "r1" },
        { outcome: "done", request: "r1" },
      ]);
    });

    expect(getTabState().tabs[0]).toMatchObject({
      kind: "note",
      openingNotesDir: "/old/nested",
      path: "plan.md",
    });

    await act(async () => {
      old.reject({ kind: "failed", message: "The notes folder changed." });
    });

    expect(
      await screen.findByText("Updated plan", { selector: "h1" })
    ).toBeVisible();
    expect(updatedReads[0]).toStrictEqual({
      expectedNotesDir: "/old/nested",
      path: "plan.md",
    });
  });
});

import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { getNote } from "./get-note";
import { getNotes } from "./get-notes";
import { noteQueries, tabOpeningQuery } from "./queries";

describe("queries", () => {
  afterEach(clearMocks);

  describe("embed", () => {
    it("should finish an embed whose first read joined a list refresh another change cancelled", async () => {
      const heldList = Promise.withResolvers<[]>();

      let holdList = false;

      mockIPC(async (command) => {
        if (command === "list_notes") {
          return holdList ? await heldList.promise : [];
        }

        if (command === "list_images") {
          return { paths: ["attachments/a.png"], unreadable: [] };
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
        },
      });

      const notes = new QueryObserver(client, noteQueries.list());

      const embed = new QueryObserver(
        client,
        noteQueries.embed("a.png", "note.md")
      );

      onTestFinished(notes.subscribe(vi.fn<() => void>()));
      await client.query(noteQueries.list());

      holdList = true;

      void client.invalidateQueries({ queryKey: noteQueries.index });
      onTestFinished(embed.subscribe(vi.fn<() => void>()));
      void client.invalidateQueries({ queryKey: noteQueries.index });
      heldList.resolve([]);

      await vi.waitFor(() => {
        expect(embed.getCurrentResult().data?.image).toBeTruthy();
      });
    });
  });

  describe("saved query boundary", () => {
    it("should omit absent filters and preserve supplied filter values", async () => {
      const calls: unknown[] = [];
      mockIPC((command, args) => {
        expect(command).toBe("list_notes");
        calls.push(args);

        return [];
      });

      await getNotes();
      await getNotes({
        folder: "work",
        includePreview: false,
        limit: 0,
        pinnedOnly: false,
        query: "",
        tag: "planning",
      });

      expect(calls).toStrictEqual([
        { filters: {} },
        {
          filters: {
            folder: "work",
            includePreview: false,
            limit: 0,
            pinnedOnly: false,
            query: "",
            tag: "planning",
          },
        },
      ]);
    });

    it("should read file content and revision and preserve missing-file failures", async () => {
      const calls: unknown[] = [];
      mockIPC((command, args) => {
        calls.push({ args, command });

        return {
          content: "# file bytes",
          revision: "r1",
          updatedAt: 1000,
        };
      });
      await expect(getNote("a.md")).resolves.toStrictEqual({
        content: "# file bytes",
        revision: "r1",
        updatedAt: new Date(1000),
      });
      expect(calls).toStrictEqual([
        {
          args: { expectedNotesDir: null, path: "a.md" },
          command: "read_note",
        },
      ]);
      mockIPC(
        vi
          .fn<Parameters<typeof mockIPC>[0]>()
          .mockRejectedValue({ kind: "not-found", message: "No such file" })
      );
      await expect(getNote("missing.md")).rejects.toMatchObject({
        kind: "not-found",
        message: "No such file",
      });
    });

    it("should send structured search filters and convert the ranked metadata", async () => {
      const client = new QueryClient();
      const calls: unknown[] = [];

      const search = {
        filters: [{ kind: "tag", value: "work" }],
        incomplete: false,
        query: "needle",
      } satisfies Parameters<typeof noteQueries.search>[0];

      mockIPC((command, args) => {
        calls.push({ args, command });

        return [
          {
            createdAt: 0,
            folder: "work",
            path: "work/a.md",
            pinned: true,
            snippet: "\u0001needle\u0002",
            tags: ["work"],
            title: "A",
            updatedAt: 1000,
          },
        ];
      });
      const result = await client.query(noteQueries.search(search));
      expect(result[0]).toMatchObject({
        createdAt: new Date(0),
        path: "work/a.md",
        snippet: "\u0001needle\u0002",
        updatedAt: new Date(1000),
      });
      expect(calls).toStrictEqual([
        { args: { search }, command: "search_notes" },
      ]);
      client.clear();
    });

    it("should invalidate saved queries together while leaving a tab's opening read alone", async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
      });

      mockIPC((command) => {
        if (command === "read_note") {
          return {
            content: "# Atlas",
            revision: "r1",
            updatedAt: 1000,
          };
        }

        if (command === "read_graph") {
          return { mentionsError: null, picture: null };
        }

        return command === "read_conflict" ? null : [];
      });
      await client.query(tabOpeningQuery("tab-1", "note", "atlas.md"));
      await client.query(noteQueries.graph({ kind: "note", path: "atlas.md" }));
      await client.query(noteQueries.tags());
      await client.invalidateQueries({ queryKey: noteQueries.index });
      expect(
        client.getQueryState(
          noteQueries.graph({ kind: "note", path: "atlas.md" }).queryKey
        )?.isInvalidated
      ).toBeTruthy();
      expect(
        client.getQueryState(noteQueries.tags().queryKey)?.isInvalidated
      ).toBeTruthy();
      expect(
        client.getQueryState(
          tabOpeningQuery("tab-1", "note", "atlas.md").queryKey
        )?.isInvalidated
      ).toBeFalsy();
      client.clear();
    });
  });
});

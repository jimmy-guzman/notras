import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";

import { getRelatedNotes } from "./get-related-notes";

function noteAt(path: string, updatedAt: number) {
  return {
    createdAt: 0,
    folder: "",
    path,
    pinned: false,
    snippet: null,
    tags: [],
    title: path,
    updatedAt,
  };
}

const lineAt = (line: number, at = 0) => ({
  at,
  context: "a line",
  line,
});

describe("related notes", () => {
  afterEach(clearMocks);

  it("should list links here and mentions newest first and links out in the order written", async () => {
    mockIPC((command, args) => {
      expect(command).toBe("read_connections");
      expect(args).toStrictEqual({ path: "m.md" });

      return {
        connections: [
          { from: "a.md", kind: "link", lines: [lineAt(1)], to: "m.md" },
          { from: "b.md", kind: "link", lines: [lineAt(1)], to: "m.md" },
          { from: "c.md", kind: "mention", lines: [lineAt(1)], to: "m.md" },
          { from: "d.md", kind: "mention", lines: [lineAt(1)], to: "m.md" },
          { from: "m.md", kind: "link", lines: [lineAt(1)], to: "d.md" },
          { from: "m.md", kind: "link", lines: [lineAt(2)], to: "a.md" },
        ],
        missing: [],
        notes: [
          noteAt("a.md", 1000),
          noteAt("b.md", 4000),
          noteAt("c.md", 2000),
          noteAt("d.md", 3000),
          noteAt("m.md", 0),
        ],
      };
    });

    const { inbound, mentions, outbound } = await getRelatedNotes("m.md");

    expect(inbound.map(({ note }) => note.path)).toStrictEqual([
      "b.md",
      "a.md",
    ]);
    expect(mentions.map(({ note }) => note.path)).toStrictEqual([
      "d.md",
      "c.md",
    ]);
    expect(outbound.map(({ note }) => note.path)).toStrictEqual([
      "d.md",
      "a.md",
    ]);
    expect(outbound[0]?.note.updatedAt).toStrictEqual(new Date(3000));
  });

  it("should list a note that links and mentions among the links only", async () => {
    mockIPC(() => ({
      connections: [
        { from: "a.md", kind: "link", lines: [lineAt(1)], to: "m.md" },
        { from: "a.md", kind: "mention", lines: [lineAt(2)], to: "m.md" },
      ],
      missing: [],
      notes: [noteAt("a.md", 0), noteAt("m.md", 0)],
    }));

    const { inbound, mentions } = await getRelatedNotes("m.md");

    expect(inbound).toHaveLength(1);
    expect(mentions).toStrictEqual([]);
  });

  it("should list a line once however often it names the note", async () => {
    mockIPC(() => ({
      connections: [
        {
          from: "a.md",
          kind: "link",
          lines: [lineAt(1, 0), lineAt(1, 9), lineAt(4)],
          to: "m.md",
        },
      ],
      missing: [],
      notes: [noteAt("a.md", 0), noteAt("m.md", 0)],
    }));

    const { inbound } = await getRelatedNotes("m.md");

    expect(inbound[0]?.lines).toStrictEqual([lineAt(1, 0), lineAt(4)]);
  });

  it.each([
    [
      "has no lines",
      [],
      [noteAt("a.md", 0), noteAt("m.md", 0)],
      "A connection has no source line",
    ],
    [
      "names an unknown note",
      [lineAt(1)],
      [noteAt("m.md", 0)],
      "A connection names a note the graph does not hold",
    ],
  ])(
    "should fail on a connection that %s, as a bug for the code that catches it",
    async (_, lines, notes, bug) => {
      const called: string[] = [];
      mockIPC((command) => {
        called.push(command);

        return {
          connections: [{ from: "m.md", kind: "link", lines, to: "a.md" }],
          missing: [],
          notes,
        };
      });

      await expect(getRelatedNotes("m.md")).rejects.toThrow(bug);
      expect(called).toStrictEqual(["read_connections"]);
    }
  );

  it("should leave out a note this one only mentions", async () => {
    mockIPC(() => ({
      connections: [
        { from: "m.md", kind: "mention", lines: [lineAt(1)], to: "a.md" },
      ],
      missing: [],
      notes: [noteAt("a.md", 0), noteAt("m.md", 0)],
    }));

    await expect(getRelatedNotes("m.md")).resolves.toStrictEqual({
      inbound: [],
      mentions: [],
      outbound: [],
    });
  });
});

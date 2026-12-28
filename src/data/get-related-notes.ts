import type { ConnectedNote, ConnectionLine } from "@/core/links";
import type { NoteMeta } from "@/core/notes";
import { commands } from "@/server/adapters/bindings";
import type { NoteGraph_Serialize as NoteGraph } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

/** A line that names a note twice is one place to go. */
function eachOnce(lines: ConnectionLine[]): ConnectedNote["lines"] {
  const [first, ...rest] = lines.filter(
    ({ line }, index) => line !== lines[index - 1]?.line
  );

  if (first === undefined) {
    throw new Error("A connection has no source line");
  }

  return [first, ...rest];
}

function newestFirst(left: { note: NoteMeta }, right: { note: NoteMeta }) {
  return right.note.updatedAt.getTime() - left.note.updatedAt.getTime();
}

function relatedTo(path: string, { connections, notes }: NoteGraph) {
  const noteAt = (other: string) => {
    const note = notes.find((candidate) => candidate.path === other);

    if (note === undefined) {
      throw new Error("A connection names a note the graph does not hold");
    }

    return note;
  };

  const pointing = (kind: "link" | "mention") =>
    connections
      .flatMap((connection) =>
        connection.to === path && connection.kind === kind
          ? [
              {
                lines: eachOnce(connection.lines),
                note: noteAt(connection.from),
              },
            ]
          : []
      )
      .toSorted(newestFirst);

  const inbound = pointing("link");
  const linking = new Set(inbound.map(({ note }) => note.path));

  return {
    inbound,
    mentions: pointing("mention").filter(({ note }) => !linking.has(note.path)),
    outbound: connections.flatMap(({ from, kind, lines, to }) =>
      from === path && kind === "link"
        ? [{ lines: eachOnce(lines), note: noteAt(to) }]
        : []
    ),
  };
}

/**
 * How the note at `path` connects: the notes that link to it, the ones that
 * name it in their text without a link, and the ones it links to. The first
 * two are newest first, and the last is in the order the note links to them.
 */
export async function getRelatedNotes(path: string) {
  return await nativeCommand(async () =>
    relatedTo(path, await commands.readConnections(path))
  );
}

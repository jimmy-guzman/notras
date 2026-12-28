import { sourceRow } from "@/components/editor/source-change";
import { toast } from "@/components/ui/toast";
import { parseNote } from "@/core/frontmatter";
import { getNote } from "@/data/get-note";
import {
  getTabHandles,
  getTabState,
  openNote,
  openNoteAtCaret,
} from "@/lib/tabs/store";
import { reasonOf } from "@/lib/ui/failure";

let latest: symbol | undefined;

/** The body an open tab holds for a note, which can be ahead of its file. */
function openBody(path: string) {
  const tab = getTabState().tabs.find(
    (open) => open.kind === "note" && open.path === path
  );

  return tab === undefined ? undefined : getTabHandles(tab.id)?.getBody?.();
}

/** The offset in `body` where a line of the file `content` ends, or null when an edit replaced the line. The line's start is ahead of any list or quote marker, where no caret can go. */
function lineEnd(content: string, line: number, body: string) {
  const lines = content.split("\n");
  const saved = parseNote(content).body.split("\n");
  const row = line - 1 - (lines.length - saved.length);

  if (row < 0) {
    return 0;
  }

  const rows = body.split("\n");
  const at = sourceRow(saved, rows, row);

  return at === null
    ? null
    : rows
        .slice(0, at + 1)
        .join("\n")
        .trimEnd().length;
}

/** Opens a note in a new tab with its caret on `line`, counted from 1 in its file, or says why it could not. Does nothing when another tab was chosen while the file was read. */
export async function openNoteAtLine(path: string, line: number) {
  const request = Symbol(path);
  latest = request;
  const origin = getTabState().activeId;

  const isCurrent = () =>
    latest === request && getTabState().activeId === origin;

  try {
    const { content } = await getNote(path);

    if (!isCurrent()) {
      return;
    }

    const caret = lineEnd(
      content,
      line,
      openBody(path) ?? parseNote(content).body
    );

    if (caret === null) {
      openNote(path, true);
    } else {
      openNoteAtCaret("note", path, caret);
    }
  } catch (error) {
    if (isCurrent()) {
      toast.add({
        description: reasonOf(error),
        title: "could not open the note",
        type: "error",
      });
    }
  }
}

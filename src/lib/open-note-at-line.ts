import { toast } from "@/components/ui/toast";
import { parseNote } from "@/core/frontmatter";
import { getNote } from "@/data/get-note";
import { openNoteAtCaret } from "@/lib/tabs/store";
import { reasonOf } from "@/lib/ui/failure";

/** The offset in a note's body where a line of its file ends. The line's start is ahead of any list or quote marker, where no caret can go. */
function lineEnd(content: string, line: number) {
  const { body } = parseNote(content);
  const end = content.split("\n").slice(0, line).join("\n").trimEnd().length;

  return Math.max(0, end - (content.length - body.length));
}

/** Opens a note in a new tab with its caret on `line`, counted from 1 in its file, or says why it could not. */
export async function openNoteAtLine(path: string, line: number) {
  try {
    const { content } = await getNote(path);

    openNoteAtCaret("note", path, lineEnd(content, line));
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not open the note",
      type: "error",
    });
  }
}

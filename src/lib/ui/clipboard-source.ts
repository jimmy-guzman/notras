import { nativeCommand } from "@/data/native-command";
import { commands } from "@/server/adapters/bindings";
import type { ClipboardSource_Serialize as ClipboardSource } from "@/server/adapters/bindings";

export type { ClipboardSource_Serialize as ClipboardSource } from "@/server/adapters/bindings";

export type ReadClipboardSource = (
  text: string
) => Promise<ClipboardSource | null>;

export type ReadClipboardText = () => Promise<string | null>;

/** Read where the text belonging to this paste event was copied from. */
export async function readClipboardSource(
  text: string
): Promise<ClipboardSource | null> {
  return await nativeCommand(
    async () => await commands.readClipboardSource(text)
  );
}

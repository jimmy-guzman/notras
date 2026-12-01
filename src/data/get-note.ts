import { commands } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

export async function getNote(path: string, expectedNotesDir?: string) {
  return await nativeCommand(
    async () => await commands.readNote(path, expectedNotesDir ?? null)
  );
}

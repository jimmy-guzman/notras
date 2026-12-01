import { commands } from "@/server/adapters/bindings";
import type { NotesDirChange, PendingOpen } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

export async function getNotesDir(): Promise<string> {
  return await nativeCommand(async () => await commands.getNotesDir());
}

export async function classifyOpenPaths(
  paths: string[]
): Promise<PendingOpen[]> {
  return await nativeCommand(
    async () => await commands.classifyOpenPaths(paths)
  );
}

export async function setNotesDir(
  path: string,
  openPaths: string[] = []
): Promise<NotesDirChange> {
  return await nativeCommand(
    async () => await commands.setNotesDir(path, openPaths)
  );
}

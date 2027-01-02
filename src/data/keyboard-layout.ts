import { commands } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

/** What each key types on the system's keyboard layout, by `KeyboardEvent.code`. */
export async function getKeyboardLayout(): Promise<Map<string, string>> {
  const typed = await nativeCommand(
    async () => await commands.keyboardLayout()
  );

  return new Map(Object.entries(typed));
}

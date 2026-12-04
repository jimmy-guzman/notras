import type { Theme } from "@/server/adapters/bindings";
import { commands } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

/** Every theme, in the order lists show them. A theme Rust adds fails the type check until it is here. */
export const themes = Object.values({
  catppuccin: "catppuccin",
  inki: "inki",
} satisfies { [Name in Theme]: Name });

export async function getTheme(): Promise<Theme> {
  return await nativeCommand(async () => await commands.getTheme());
}

export async function setTheme(theme: Theme): Promise<void> {
  await nativeCommand(async () => await commands.setTheme(theme));
}

import type { Theme } from "@/server/adapters/bindings";
import { commands } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

/** Every theme and the label lists show it by, in the order lists show them. A theme Rust adds fails the type check until it is here. */
export const themes = Object.values({
  ayu: { label: "ayu", name: "ayu" },
  catppuccin: { label: "catppuccin", name: "catppuccin" },
  default: { label: "default", name: "default" },
  dracula: { label: "dracula", name: "dracula" },
  github: { label: "github", name: "github" },
  gruvbox: { label: "gruvbox", name: "gruvbox" },
  one: { label: "one", name: "one" },
  "rose-pine": { label: "rosé pine", name: "rose-pine" },
  "tokyo-night": { label: "tokyo night", name: "tokyo-night" },
} satisfies { [Name in Theme]: { label: string; name: Name } });

export async function getTheme(): Promise<Theme> {
  return await nativeCommand(async () => await commands.getTheme());
}

export async function setTheme(theme: Theme): Promise<void> {
  await nativeCommand(async () => await commands.setTheme(theme));
}

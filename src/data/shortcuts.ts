import {
  defineAppHotkeys,
  isHotkeySequence,
  normalizeHotkey,
} from "@tanstack/react-hotkeys";
import type { AppHotkeyInput, CustomHotkeys } from "@tanstack/react-hotkeys";

import { commands, SHORTCUTS_ANYWHERE } from "@/server/adapters/bindings";
import type { Shortcut } from "@/server/adapters/bindings";

import { nativeCommand } from "./native-command";

/** The groups the shortcut list shows, in the order it shows them. */
export const SHORTCUT_GROUPS = [
  "general",
  "note",
  "note panel",
  "note browser",
  "tabs",
  "from any app",
] as const;

/**
 * Every action a shortcut runs, with its default chord and its group, keyed by
 * the name the app shows it under. Rust owns the names, so an action it adds
 * fails the type check until it is here. The user's changed chords sit over
 * these through `HotkeysProvider`. Rust registers the `SHORTCUTS_ANYWHERE`
 * chords with the system, so no window registers them.
 */
export const shortcuts = defineAppHotkeys({
  "browse folders": {
    hotkey: "Mod+Alt+1",
    meta: { group: "note browser", name: "browse folders" },
  },
  "browse history": {
    hotkey: "Mod+Alt+3",
    meta: { group: "note browser", name: "browse history" },
  },
  "browse notes": {
    hotkey: "Mod+\\",
    meta: { group: "note browser", name: "browse notes" },
  },
  "browse pinned": {
    hotkey: "Mod+Alt+4",
    meta: { group: "note browser", name: "browse pinned" },
  },
  "browse tags": {
    hotkey: "Mod+Alt+2",
    meta: { group: "note browser", name: "browse tags" },
  },
  "close other tabs": {
    hotkey: "Mod+Alt+Shift+W",
    meta: { group: "tabs", name: "close other tabs" },
  },
  "close tab": { hotkey: "Mod+W", meta: { group: "tabs", name: "close tab" } },
  "find a note": {
    hotkey: "Mod+P",
    meta: { group: "general", name: "find a note" },
  },
  "find in note": {
    hotkey: "Mod+F",
    meta: { group: "note", name: "find in note" },
  },
  "graph view": {
    hotkey: "Mod+Alt+G",
    meta: { group: "note", name: "graph view" },
  },
  // Named for the panel's toggle, the place it opens; the palette's "show
  // links to this note…" row stays in the palette, so it carries no chord.
  links: {
    hotkey: "Mod+Shift+L",
    meta: { group: "note panel", name: "links" },
  },
  "markdown source": {
    hotkey: "Mod+E",
    meta: { group: "note", name: "markdown source" },
  },
  "move tab left": {
    hotkey: "Mod+Alt+Shift+ArrowLeft",
    meta: { group: "tabs", name: "move tab left" },
  },
  "move tab right": {
    hotkey: "Mod+Alt+Shift+ArrowRight",
    meta: { group: "tabs", name: "move tab right" },
  },
  "new note": { hotkey: "Mod+N", meta: { group: "general", name: "new note" } },
  "next tab": {
    hotkey: "Mod+Alt+ArrowRight",
    meta: { group: "tabs", name: "next tab" },
  },
  // The browser's chord with Shift, for the panel on the other side.
  "note panel": {
    hotkey: "Mod+Shift+[Backslash]",
    meta: { group: "note panel", name: "note panel" },
  },
  outline: {
    hotkey: "Mod+Shift+H",
    meta: { group: "note panel", name: "outline" },
  },
  pin: { hotkey: "Mod+Shift+D", meta: { group: "note", name: "pin" } },
  "previous tab": {
    hotkey: "Mod+Alt+ArrowLeft",
    meta: { group: "tabs", name: "previous tab" },
  },
  "quick capture": {
    hotkey: SHORTCUTS_ANYWHERE["quick capture"],
    meta: { group: "from any app", name: "quick capture" },
  },
  "reopen last closed tab": {
    hotkey: "Mod+Shift+T",
    meta: { group: "tabs", name: "reopen last closed tab" },
  },
  "run an action": {
    hotkey: "Mod+Shift+P",
    meta: { group: "general", name: "run an action" },
  },
  "search notes": {
    hotkey: SHORTCUTS_ANYWHERE["search notes"],
    meta: { group: "from any app", name: "search notes" },
  },
  settings: { hotkey: "Mod+,", meta: { group: "general", name: "settings" } },
  "show tabs": {
    hotkey: "Mod+Shift+A",
    meta: { group: "tabs", name: "show tabs" },
  },
  tags: { hotkey: "Mod+Shift+Y", meta: { group: "note panel", name: "tags" } },
} satisfies {
  [Name in Shortcut]: AppHotkeyInput & {
    meta: { group: (typeof SHORTCUT_GROUPS)[number]; name: Name };
  };
});

/** The chords the user changed, by action. */
export type CustomShortcuts = CustomHotkeys<typeof shortcuts>;

export async function getShortcuts(): Promise<CustomShortcuts> {
  const saved = await nativeCommand(async () => await commands.getShortcuts());

  return Object.fromEntries(
    Object.entries(saved).map(([id, chord]) => [id, normalizeHotkey(chord)])
  );
}

export async function setShortcuts(changed: CustomShortcuts): Promise<void> {
  const chords = Object.fromEntries(
    Object.entries(changed).map(([id, hotkey]) => {
      if (hotkey === null || hotkey === undefined || isHotkeySequence(hotkey)) {
        throw new Error(`${id} can only change to one chord`);
      }

      return [id, hotkey];
    })
  );

  await nativeCommand(async () => await commands.setShortcuts(chords));
}

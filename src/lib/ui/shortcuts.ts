import { useHotkeyRegistrations } from "@tanstack/react-hotkeys";

/** ⌘9 is the last tab rather than the ninth, which is the macOS convention. */
export const TAB_JUMPS = [
  ["Mod+1", 0],
  ["Mod+2", 1],
  ["Mod+3", 2],
  ["Mod+4", 3],
  ["Mod+5", 4],
  ["Mod+6", 5],
  ["Mod+7", 6],
  ["Mod+8", 7],
  ["Mod+9", -1],
] as const;

/** The browser's keys for the next and previous tab, beside the shortcuts that can change. */
export const TAB_CYCLES = [
  ["Control+Tab", "next", "next tab"],
  ["Control+Shift+Tab", "previous", "previous tab"],
] as const;

/**
 * Every live binding, keyed by the action name its `meta` carries, so a
 * surface that already names an action can find its chords without
 * restating them, including a chord the user changed. An action with no
 * binding is simply absent. Registration changes are published after
 * commit, so readers can also register shortcuts without updating themselves
 * during render.
 */
export function useChordsByName() {
  return Map.groupBy(
    useHotkeyRegistrations().filter(
      (registration) => registration.kind === "chord"
    ),
    ({ options }) => options.meta?.name
  );
}

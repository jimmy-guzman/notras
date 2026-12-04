import { detectPlatform, useFormatForDisplay } from "@tanstack/react-hotkeys";
import type { HotkeyChord } from "@tanstack/react-hotkeys";

import { Kbd } from "@/components/ui/kbd";
import { useChordsByName } from "@/lib/ui/shortcuts";
import type { Shortcut } from "@/server/adapters/bindings";

interface ChordProps {
  /** A registered hotkey, e.g. `Mod+Shift+Y`, drawn for the running platform. */
  hotkey: HotkeyChord;
}

/** One chord, one box. */
export function Chord({ hotkey }: ChordProps) {
  const formatForDisplay = useFormatForDisplay();
  const platform = detectPlatform();

  return (
    <Kbd>
      {formatForDisplay(hotkey, {
        platform,
        separatorToken: platform === "mac" ? "" : "+",
      })}
    </Kbd>
  );
}

/** The chord an action runs on now, the user's own when they changed it, or nothing while no window registers it. */
export function ShortcutChord({ name }: { name: Shortcut }) {
  const registration = useChordsByName().get(name)?.[0];

  return registration === undefined ? null : (
    <Chord hotkey={registration.hotkey} />
  );
}

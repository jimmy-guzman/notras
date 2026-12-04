import { HotkeysProvider } from "@tanstack/react-hotkeys";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { shortcutsQuery } from "@/data/queries";
import { shortcuts } from "@/data/shortcuts";
import { useFirstReadFailure } from "@/lib/ui/first-read-failure";

/**
 * The window's shortcuts, with the saved chords over the defaults. The
 * defaults run until the saved chords are read, and a failed read is
 * reported with a retry.
 */
export function SavedShortcuts({ children }: { children: ReactNode }) {
  const read = useQuery(shortcutsQuery);

  useFirstReadFailure(read, "could not read the shortcuts");

  return (
    <HotkeysProvider appHotkeys={shortcuts} customHotkeys={read.data}>
      {children}
    </HotkeysProvider>
  );
}

import { HotkeysProvider } from "@tanstack/react-hotkeys";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { shortcutsQuery } from "@/data/queries";
import { shortcuts } from "@/data/shortcuts";

/**
 * The window's shortcuts, with the saved chords over the defaults. The
 * defaults run until the saved chords are read.
 */
export function SavedShortcuts({ children }: { children: ReactNode }) {
  const { data } = useQuery(shortcutsQuery);

  return (
    <HotkeysProvider appHotkeys={shortcuts} customHotkeys={data}>
      {children}
    </HotkeysProvider>
  );
}

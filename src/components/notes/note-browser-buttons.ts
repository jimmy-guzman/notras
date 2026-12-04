import {
  FolderIcon,
  HashIcon,
  PinIcon,
  RotateCcwClockIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { NOTE_BROWSER_MODES } from "@/lib/ui/note-browser";
import type { NoteBrowserMode } from "@/lib/ui/note-browser";
import type { Shortcut } from "@/server/adapters/bindings";

const BUTTONS = {
  folders: { Icon: FolderIcon, label: "browse folders" },
  history: { Icon: RotateCcwClockIcon, label: "browse history" },
  pinned: { Icon: PinIcon, label: "browse pinned" },
  tags: { Icon: HashIcon, label: "browse tags" },
} as const satisfies Record<
  NoteBrowserMode,
  { Icon: LucideIcon; label: Shortcut }
>;

/** A button for each of the browser's modes, in order. A label is also the name of its shortcut. */
export const NOTE_BROWSER_BUTTONS = NOTE_BROWSER_MODES.map((mode) => ({
  ...BUTTONS[mode],
  mode,
}));

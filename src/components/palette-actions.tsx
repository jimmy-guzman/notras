import type { LucideIcon } from "lucide-react";

import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
} from "@/components/ui/command";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { writeRecentActions } from "@/lib/recent-actions";
import type { useChordsByName } from "@/lib/ui/shortcuts";

import { Chord, ShortcutChord } from "./chord";
import { Mark } from "./mark";

/**
 * What an action needs on screen before it is offered. A note action reads
 * frontmatter, so an external file cannot answer it; a tab action acts on the
 * open set, which an external file answers as well as a note does; a file
 * action needs a path on disk, which a draft does not have yet. A filed
 * action needs a note that sits in a folder. A viewer action needs a read-only
 * tab on screen, a csv or a code file.
 */
export type PaletteScope =
  | "editor"
  | "file"
  | "filed"
  | "none"
  | "note"
  | "tab"
  | "viewer";

export interface PaletteAction {
  Icon: LucideIcon;
  label: string;
  needs: PaletteScope;
  onSelect: () => void;
  text: string;
  value: string;
}

interface ActionsViewProps {
  actions: PaletteAction[];
  chordsByName: ReturnType<typeof useChordsByName>;
  history: string[];
  onHistoryChange: (next: string[]) => void;
  query: string;
}

export function ActionsView({
  actions,
  chordsByName,
  history,
  onHistoryChange,
  query,
}: ActionsViewProps) {
  const recent =
    query.trim() === ""
      ? history
          .flatMap((value) =>
            actions.filter((action) => action.value === value)
          )
          .slice(0, 5)
      : [];

  const recentValues = new Set(recent.map((action) => action.value));

  const groups = [
    { actions: recent, heading: "recent" },
    {
      actions: actions.filter((action) => !recentValues.has(action.value)),
      heading: "actions",
    },
  ];

  return (
    <>
      <CommandEmpty variant="notice">
        <Empty>
          <EmptyHeader>
            <EmptyMedia>
              <Mark expression="meh" size={32} />
            </EmptyMedia>
            <EmptyTitle>nothing found</EmptyTitle>
            <EmptyDescription>
              <ShortcutChord name="find a note" /> to search notes
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </CommandEmpty>
      {groups.map((group) =>
        group.actions.length === 0 ? null : (
          <CommandGroup heading={group.heading} key={group.heading}>
            {group.actions.map(({ Icon, label, onSelect, text, value }) => {
              const chords = chordsByName.get(label);

              return (
                <CommandItem
                  key={value}
                  onSelect={() => {
                    const next = [
                      value,
                      ...history.filter((previous) => previous !== value),
                    ];

                    writeRecentActions(next);
                    onHistoryChange(next);
                    onSelect();
                  }}
                  value={value}
                >
                  <Icon />
                  {text}
                  {chords === undefined ? null : (
                    <CommandShortcut>
                      {chords.map(({ hotkey, id }) => (
                        <Chord hotkey={hotkey} key={id} />
                      ))}
                    </CommandShortcut>
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
        )
      )}
    </>
  );
}

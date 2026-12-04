import { PaletteIcon } from "lucide-react";

import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import { themes } from "@/data/theme";
import type { Theme } from "@/server/adapters/bindings";

/** Every theme to pick from, the saved one checked. */
export function PaletteThemes({
  current,
  onPick,
  query,
}: {
  current: Theme | undefined;
  onPick: (theme: Theme) => void;
  query: string;
}) {
  return (
    <>
      <CommandEmpty>no matching themes</CommandEmpty>
      <CommandGroup heading="theme">
        {themes.flatMap((choice) =>
          choice.includes(query.trim().toLowerCase()) ? (
            <CommandItem
              aria-checked={choice === current}
              data-checked={choice === current}
              key={choice}
              onSelect={() => {
                onPick(choice);
              }}
              value={`theme-${choice}`}
            >
              <PaletteIcon />
              {choice}
            </CommandItem>
          ) : (
            []
          )
        )}
      </CommandGroup>
    </>
  );
}

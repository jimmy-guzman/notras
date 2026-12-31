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
  const matching = themes.filter(({ label, name }) =>
    [label, name].some((text) => text.includes(query.trim().toLowerCase()))
  );

  return (
    <>
      <CommandEmpty>no matching themes</CommandEmpty>
      {matching.length === 0 ? null : (
        <CommandGroup heading="theme">
          {matching.map(({ label, name }) => (
            <CommandItem
              aria-checked={name === current}
              data-checked={name === current}
              key={name}
              onSelect={() => {
                onPick(name);
              }}
              value={`theme-${name}`}
            >
              <PaletteIcon />
              {label}
            </CommandItem>
          ))}
        </CommandGroup>
      )}
    </>
  );
}

import {
  ArrowLeftIcon,
  ArrowRightIcon,
  FolderIcon,
  HashIcon,
  LinkIcon,
  TextSearchIcon,
} from "lucide-react";

import {
  CommandDetail,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";

const filters = [
  { Icon: FolderIcon, label: "folder", prefix: "folder:" },
  { Icon: HashIcon, label: "tag", prefix: "#" },
  { Icon: ArrowLeftIcon, label: "links to a note", prefix: "to:" },
  { Icon: ArrowRightIcon, label: "links from a note", prefix: "from:" },
  { Icon: TextSearchIcon, label: "phrase in prose", prefix: "mention:" },
  { Icon: LinkIcon, label: "link destination", prefix: "link:" },
];

export function PaletteFilters({
  onSelect,
  query,
}: {
  onSelect: (prefix: string) => void;
  query: string;
}) {
  const matching = filters.filter(({ label, prefix }) =>
    `${label} ${prefix}`.includes(query.trim().toLowerCase())
  );

  return (
    <>
      <CommandEmpty>no matching filters</CommandEmpty>
      {matching.length === 0 ? null : (
        <CommandGroup heading="search by">
          {matching.map(({ Icon, label, prefix }) => (
            <CommandItem key={prefix} onSelect={onSelect} value={prefix}>
              <Icon />
              <span className="flex-1">{label}</span>
              <CommandDetail>{prefix}</CommandDetail>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
    </>
  );
}

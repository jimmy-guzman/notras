import { useDebouncedValue } from "@tanstack/react-pacer";
import { useQuery } from "@tanstack/react-query";
import { FileTextIcon, FolderIcon, HashIcon, PlusIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import { Highlighted, NoteLabel } from "@/components/notes/note-label";
import { Button } from "@/components/ui/button";
import { CommandGroup, CommandItem } from "@/components/ui/command";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { filenameFromTitle } from "@/core/notes";
import type { NoteMeta } from "@/core/notes";
import {
  insertSearchFilter,
  parseSearch,
  searchFolders,
  searchSuggestion,
} from "@/core/search";
import type { SearchFilter } from "@/core/search";
import { indexStatusQuery } from "@/data/index-status";
import { noteQueries } from "@/data/queries";
import { recentNotes, useVisits } from "@/lib/recent-notes";
import { reasonOf } from "@/lib/ui/failure";

import { Mark } from "./mark";

const VISIBLE_TAGS = 3;

function tagLabel(tags: string[]) {
  const shown = tags
    .slice(0, VISIBLE_TAGS)
    .map((tag) => `#${tag}`)
    .join(" ");

  const hidden = tags.length - VISIBLE_TAGS;

  return hidden > 0 ? `${shown} +${hidden}` : shown;
}

interface NoteItemProps {
  disabled: boolean;
  note: NoteMeta;
  onSelect: (note: NoteMeta) => void;
}

function NoteItem({ disabled, note, onSelect }: NoteItemProps) {
  const select = () => {
    if (!disabled) {
      onSelect(note);
    }
  };

  return (
    <CommandItem disabled={disabled} onSelect={select} value={note.path}>
      <FileTextIcon />
      <div className="flex min-w-0 flex-1 flex-col">
        <NoteLabel note={note}>
          {note.tags.length === 0 ? null : (
            <span className="text-muted-foreground truncate text-xs">
              {tagLabel(note.tags)}
            </span>
          )}
        </NoteLabel>
        {note.snippet === null ? null : (
          <Highlighted
            className="text-muted-foreground truncate text-xs"
            text={note.snippet}
          />
        )}
      </div>
    </CommandItem>
  );
}

interface PickerChoice {
  count?: number;
  detail?: string;
  label: string;
  value: string;
}

const NOTES_TO_FILTER = { Icon: FileTextIcon, heading: "notes to filter by" };

const PRESENTATION: Record<
  SearchFilter["kind"],
  { Icon: LucideIcon; heading: string }
> = {
  folder: { Icon: FolderIcon, heading: "folders" },
  from: NOTES_TO_FILTER,
  link: NOTES_TO_FILTER,
  mention: NOTES_TO_FILTER,
  tag: { Icon: HashIcon, heading: "tags" },
  to: NOTES_TO_FILTER,
};

function pickerChoices(
  filter: SearchFilter,
  notes: NoteMeta[],
  folders: string[],
  tags: { count: number; tag: string }[]
) {
  const choices: PickerChoice[] = (() => {
    if (filter.kind === "folder") {
      return searchFolders(folders, notes).map(({ count, folder }) => ({
        count,
        label: folder,
        value: folder,
      }));
    }

    if (filter.kind === "tag") {
      return tags.map(({ count, tag }) => ({
        count,
        label: tag,
        value: tag,
      }));
    }

    if (filter.kind === "to" || filter.kind === "from") {
      return notes.map(({ path, title }) => ({
        detail: path,
        label: title,
        value: path,
      }));
    }

    return [];
  })();

  const taken = choices.some(({ value }) => value === filter.value);
  const presentation = PRESENTATION[filter.kind];

  const offered = choices.filter(({ label, value }) =>
    `${label} ${value}`.toLowerCase().includes(filter.value.toLowerCase())
  );

  return taken || offered.length === 0
    ? undefined
    : { ...presentation, choices: offered };
}

function filterHelp(kind: SearchFilter["kind"] | undefined) {
  if (kind === "mention") {
    return 'Type a phrase, for example mention:"Ada Lovelace"';
  }

  if (kind === "link") {
    return "Type part of a destination, for example link:github.com";
  }

  return "Type a folder, tag, or note to filter by";
}

const NO_NOTES: NoteMeta[] = [];
const NO_FOLDERS: string[] = [];

function stopCommandKeys(event: React.KeyboardEvent) {
  if (event.key !== "Escape") {
    event.stopPropagation();
  }
}

const RECENT_NOTES_LIMIT = 20;

function refreshRecentNotes(
  previous: NoteMeta[],
  current: NoteMeta[],
  ready: NoteMeta[],
  showing: string | undefined
) {
  const retained = previous.flatMap((note) =>
    current.filter(
      (entry) => entry.path === note.path && entry.path !== showing
    )
  );

  const retainedPaths = new Set(retained.map(({ path }) => path));

  return [
    ...retained,
    ...ready.filter(({ path }) => !retainedPaths.has(path)),
  ].slice(0, RECENT_NOTES_LIMIT);
}

function useDisplayedNotes(
  currentNotes: NoteMeta[],
  idle: boolean,
  pending: boolean,
  query: string,
  notesDir: string,
  showing: string | undefined
) {
  const visits = useVisits(notesDir);

  const readyNotes = idle
    ? recentNotes(currentNotes, visits)
        .filter((note) => note.path !== showing)
        .slice(0, RECENT_NOTES_LIMIT)
    : currentNotes;

  const [displayed, setDisplayed] = useState({
    from: currentNotes,
    idle,
    notes: readyNotes,
    query,
    ready: !pending,
    showing,
  });

  if (pending && displayed.idle !== idle) {
    setDisplayed({ ...displayed, idle, ready: false });
  }

  if (
    !pending &&
    (displayed.from !== currentNotes ||
      displayed.idle !== idle ||
      displayed.query !== query ||
      displayed.showing !== showing ||
      !displayed.ready)
  ) {
    const notes =
      idle && displayed.idle && displayed.ready && displayed.from !== NO_NOTES
        ? refreshRecentNotes(displayed.notes, currentNotes, readyNotes, showing)
        : readyNotes;

    setDisplayed({
      from: currentNotes,
      idle,
      notes,
      query,
      ready: true,
      showing,
    });
  }

  return {
    resultQuery: displayed.query,
    visible: displayed.notes,
  };
}

function useSearchResults(
  query: string,
  showPicker: boolean,
  notesDir: string,
  showing: string | undefined
) {
  const [debounced] = useDebouncedValue(query, { wait: 150 });
  const search = parseSearch(query);
  const idle = query.trim() === "";

  const recent = useQuery({
    ...noteQueries.list(),
    enabled: idle,
  });

  const searched = useQuery({
    ...noteQueries.search(parseSearch(debounced)),
    enabled: !(idle || search.incomplete || showPicker) && debounced === query,
  });

  const result = idle ? recent : searched;
  const showingResults = !(search.incomplete || showPicker);
  const waitingForDebounce = !idle && debounced !== query;
  const pending = showingResults && (waitingForDebounce || result.isPending);
  const failed = (idle || debounced === query) && result.isLoadingError;

  const currentNotes =
    search.incomplete || showPicker ? NO_NOTES : (result.data ?? NO_NOTES);

  const { resultQuery, visible } = useDisplayedNotes(
    currentNotes,
    idle,
    pending,
    query,
    notesDir,
    showing
  );

  const reading = showingResults && !waitingForDebounce && result.isFetching;
  const indexStatus = useQuery(indexStatusQuery);

  const indexing =
    pending && visible.length === 0 && indexStatus.data?.state === "scanning";

  return {
    failed,
    indexing,
    pending,
    readingQuery: reading ? query : undefined,
    result,
    resultQuery,
    visible,
  };
}

function useFilterChoices(candidate: ReturnType<typeof searchSuggestion>) {
  const suggestions = useQuery({
    ...noteQueries.list(),
    enabled:
      candidate !== undefined &&
      ["folder", "to", "from"].includes(candidate.kind),
  });

  const tags = useQuery({
    ...noteQueries.tags(),
    enabled: candidate?.kind === "tag",
  });

  const folders = useQuery({
    ...noteQueries.folders(),
    enabled: candidate?.kind === "folder",
  });

  // Folder choices need the notes too, for their counts.
  const choicesQueries = (() => {
    if (candidate?.kind === "tag") {
      return [tags];
    }

    return candidate?.kind === "folder"
      ? [folders, suggestions]
      : [suggestions];
  })();

  const needsChoices =
    candidate !== undefined &&
    ["folder", "to", "from", "tag"].includes(candidate.kind);

  const choicesPending =
    needsChoices && choicesQueries.some((query) => query.isPending);

  const choicesError = needsChoices
    ? choicesQueries.find((query) => query.isLoadingError)?.error
    : undefined;

  // Choices wait for all their data, so no count draws before its notes.
  const picker =
    candidate === undefined || choicesPending
      ? undefined
      : pickerChoices(
          candidate,
          suggestions.data ?? NO_NOTES,
          folders.data ?? NO_FOLDERS,
          tags.data ?? []
        );

  const retryChoices = async () => {
    await Promise.all(
      choicesQueries.map(async (query) => await query.refetch())
    );
  };

  return { choicesError, choicesPending, picker, retryChoices };
}

interface NoteResultsProps {
  candidate: ReturnType<typeof searchSuggestion>;
  onCreate?: (() => void) | undefined;
  onSelectNote: (note: NoteMeta) => void;
  query: string;
  results: ReturnType<typeof useSearchResults>;
}

function NoteResults({
  candidate,
  onCreate,
  onSelectNote,
  query,
  results,
}: NoteResultsProps) {
  const search = parseSearch(query);
  const idle = query.trim() === "";
  const { failed, pending, result, resultQuery, visible } = results;

  const retry = async () => {
    await result.refetch();
  };

  const offerCreate =
    onCreate !== undefined &&
    !(idle || pending || search.incomplete) &&
    result.isSuccess &&
    search.filters.length === 0 &&
    visible.length === 0;

  const status = (() => {
    if (search.incomplete) {
      return {
        description: filterHelp(candidate?.kind),
        title: "incomplete filter",
      };
    }

    if (failed) {
      return {
        description: reasonOf(result.error),
        title: "could not search notes",
      };
    }

    if (idle) {
      return {
        description:
          onCreate === undefined
            ? "There are no notes in this folder"
            : "Create a note with the new note action",
        title: "nothing found",
      };
    }

    return {
      description: "Try different words or remove a filter",
      title: "nothing found",
    };
  })();

  return (
    <>
      {!pending && (visible.length === 0 || failed) && !offerCreate ? (
        <Empty aria-live="polite">
          <EmptyHeader>
            <EmptyMedia>
              <Mark expression="meh" size={32} />
            </EmptyMedia>
            <EmptyTitle>{status.title}</EmptyTitle>
            <EmptyDescription>{status.description}</EmptyDescription>
          </EmptyHeader>
          {failed && !search.incomplete ? (
            <EmptyContent onKeyDown={stopCommandKeys}>
              <Button
                onClick={() => {
                  void retry();
                }}
                size="sm"
                variant="outline"
              >
                retry
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : null}
      {visible.length > 0 || offerCreate ? (
        <CommandGroup
          heading={resultQuery.trim() === "" ? "recent" : "notes"}
          key={resultQuery}
        >
          {visible.map((note) => (
            <NoteItem
              disabled={pending}
              key={note.path}
              note={note}
              onSelect={onSelectNote}
            />
          ))}
          {offerCreate ? (
            <CommandItem onSelect={onCreate} value="create-note">
              <PlusIcon />
              <span className="truncate">
                create &quot;{query.trim()}&quot;
              </span>
              <span className="text-muted-foreground truncate text-xs">
                {filenameFromTitle(query.trim())}.md
              </span>
            </CommandItem>
          ) : null}
        </CommandGroup>
      ) : null}
    </>
  );
}

interface PaletteSearchProps {
  cursor?: number;
  notesDir: string;
  onCreate?: (() => void) | undefined;
  onLoadingChange?: (loading: boolean) => void;
  onQueryChange: (query: string) => void;
  onResultQueryChange?: (query: string) => void;
  onSelectNote: (note: NoteMeta) => void;
  query: string;
  /** The note the showing tab holds, left out of recent notes. */
  showing?: string;
}

export function PaletteSearch({
  cursor,
  notesDir,
  onCreate,
  onLoadingChange,
  onQueryChange,
  onSelectNote,
  onResultQueryChange,
  query,
  showing,
}: PaletteSearchProps) {
  const candidate = searchSuggestion(query, cursor);

  const { choicesError, choicesPending, picker, retryChoices } =
    useFilterChoices(candidate);

  const showPicker = picker !== undefined;
  const choicesFailed = choicesError !== undefined;
  const choosingFilter = showPicker || choicesPending || choicesFailed;
  const results = useSearchResults(query, choosingFilter, notesDir, showing);
  const { indexing, pending, readingQuery, resultQuery } = results;
  useLayoutEffect(() => {
    // oxlint-disable-next-line react-doctor/no-prop-callback-in-effect -- the parent resets its list's scroll position and sets no state
    onResultQueryChange?.(resultQuery);
  }, [onResultQueryChange, resultQuery]);
  useLayoutEffect(() => {
    onLoadingChange?.(false);

    const timer = setTimeout(() => {
      if (readingQuery !== undefined) {
        onLoadingChange?.(true);
      }
    }, 500);

    return () => {
      clearTimeout(timer);
      onLoadingChange?.(false);
    };
  }, [onLoadingChange, readingQuery]);

  const pickFilter = (value: string) => {
    if (candidate !== undefined) {
      onQueryChange(
        insertSearchFilter(query, { kind: candidate.kind, value }, cursor)
      );
    }
  };

  return (
    <div aria-busy={pending || choicesPending}>
      {choicesPending ? (
        <output className="text-muted-foreground block p-4 text-sm">
          loading suggestions…
        </output>
      ) : null}
      {choicesFailed ? (
        <output className="block p-4 text-sm">
          <span className="block">could not load suggestions</span>
          <span className="block">{reasonOf(choicesError)}</span>
          <Button
            onClick={() => {
              void retryChoices();
            }}
            size="sm"
            variant="ghost"
          >
            retry
          </Button>
        </output>
      ) : null}
      {indexing ? (
        <output className="text-muted-foreground block p-4 text-sm">
          indexing notes…
        </output>
      ) : null}
      {choosingFilter ? null : (
        <NoteResults
          candidate={candidate}
          onCreate={onCreate}
          onSelectNote={onSelectNote}
          query={query}
          results={results}
        />
      )}
      {showPicker ? (
        <CommandGroup heading={picker.heading}>
          {picker.choices.map(({ count, detail, label, value }) => (
            <CommandItem key={value} onSelect={pickFilter} value={value}>
              <picker.Icon />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{label}</span>
                {detail === undefined ? null : (
                  <span className="text-muted-foreground truncate text-xs">
                    {detail}
                  </span>
                )}
              </div>
              {count === undefined ? null : (
                <span className="text-muted-foreground text-xs tabular-nums">
                  {count}
                </span>
              )}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
    </div>
  );
}

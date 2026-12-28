import { useQuery } from "@tanstack/react-query";
import {
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  HashIcon,
  PencilIcon,
  TagPlusIcon,
  Trash2Icon,
} from "lucide-react";

import { NoteLabel } from "@/components/notes/note-label";
import { Button } from "@/components/ui/button";
import {
  CommandDetail,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import { toast } from "@/components/ui/toast";
import { contextFrom } from "@/core/links";
import type { ConnectedNote } from "@/core/links";
import { filenameFromTitle } from "@/core/notes";
import { searchFolders } from "@/core/search";
import { noteQueries } from "@/data/queries";
import { changeNoteMetadata } from "@/lib/tabs/store";
import { reasonOf } from "@/lib/ui/failure";

const COUNT_CLASS = "w-8 shrink-0 text-right";

interface FolderItemProps {
  count: number;
  folder: string;
  onMove: (folder: string) => void;
}

function FolderItem({ count, folder, onMove }: FolderItemProps) {
  const move = () => {
    onMove(folder);
  };

  return (
    <CommandItem onSelect={move} value={`move-${folder}`}>
      <FolderIcon />
      <span className="flex-1 truncate">{folder}</span>
      <CommandDetail className={COUNT_CLASS}>
        {count === 0 ? null : count}
      </CommandDetail>
    </CommandItem>
  );
}

interface TagChoiceItemProps {
  attached: boolean;
  count: number | undefined;
  name: string;
  onToggle: (name: string) => void;
}

function TagChoiceItem({
  attached,
  count,
  name,
  onToggle,
}: TagChoiceItemProps) {
  const toggle = () => {
    onToggle(name);
  };

  return (
    <CommandItem
      aria-checked={attached}
      data-checked={attached}
      onSelect={toggle}
      value={`tag-${name}`}
    >
      <HashIcon />
      <span className="flex-1 truncate">{name}</span>
      <CommandDetail className={COUNT_CLASS}>{count}</CommandDetail>
    </CommandItem>
  );
}

interface DeleteViewProps {
  onCancel: () => void;
  onConfirm: () => void;
  title: string;
}

export function DeleteView({ onCancel, onConfirm, title }: DeleteViewProps) {
  return (
    <CommandGroup heading={`delete "${title}"?`} variant="title">
      <CommandItem onSelect={onCancel} value="cancel-delete">
        cancel
      </CommandItem>
      <CommandItem onSelect={onConfirm} value="confirm-delete">
        <Trash2Icon className="text-destructive" />
        delete forever
      </CommandItem>
    </CommandGroup>
  );
}

interface MoveViewProps {
  onCancel: () => void;
  onMove: (folder: string) => void;
  onMoveToNewFolder: () => void;
  query: string;
}

export function MoveView({
  onCancel,
  onMove,
  onMoveToNewFolder,
  query,
}: MoveViewProps) {
  const notes = useQuery(noteQueries.list());
  const known = useQuery(noteQueries.folders());

  const retry = async () => {
    await Promise.all([notes.refetch(), known.refetch()]);
  };

  if (notes.data === undefined || known.data === undefined) {
    // Only a query with nothing to show can fail the view; a stale error
    // beside cached data waits for the other query instead.
    const failure =
      [notes, known].find((read) => read.isLoadingError)?.error ?? null;

    return (
      <output className="block p-4 text-sm">
        {failure === null ? (
          "loading folders…"
        ) : (
          <>
            <span className="block">could not load folders</span>
            <span className="block">{reasonOf(failure)}</span>
            <Button
              onClick={() => {
                void retry();
              }}
              size="sm"
              variant="ghost"
            >
              retry
            </Button>
          </>
        )}
      </output>
    );
  }

  const folders = searchFolders(known.data, notes.data);
  const draftFolder = query.trim();

  const matches = folders.filter(({ folder }) =>
    folder.toLowerCase().includes(draftFolder.toLowerCase())
  );

  const exists = folders.some(
    ({ folder }) => folder.toLowerCase() === draftFolder.toLowerCase()
  );

  return (
    <CommandGroup heading="move to">
      {matches.map(({ count, folder }) => (
        <FolderItem
          count={count}
          folder={folder}
          key={folder}
          onMove={onMove}
        />
      ))}
      {draftFolder === "" || exists ? null : (
        <CommandItem onSelect={onMoveToNewFolder} value="move-new">
          <FolderPlusIcon />
          new folder &quot;{draftFolder}&quot;
        </CommandItem>
      )}
      <CommandItem onSelect={onCancel} value="cancel-move">
        cancel
      </CommandItem>
    </CommandGroup>
  );
}

interface RenameViewProps {
  onCancel: () => void;
  onConfirm: () => void;
  query: string;
  title: string;
}

export function RenameView({
  onCancel,
  onConfirm,
  query,
  title,
}: RenameViewProps) {
  const draftTitle = query.trim();

  return (
    <CommandGroup heading={`rename "${title}"`} variant="title">
      {draftTitle === "" ? null : (
        <CommandItem onSelect={onConfirm} value="confirm-rename">
          <PencilIcon />
          <span className="truncate">rename to &quot;{draftTitle}&quot;</span>
          <CommandDetail>{filenameFromTitle(draftTitle)}.md</CommandDetail>
        </CommandItem>
      )}
      <CommandItem onSelect={onCancel} value="cancel-rename">
        cancel
      </CommandItem>
    </CommandGroup>
  );
}

interface TagsViewProps {
  attached: string[];
  onDone: () => void;
  onQueryChange: (query: string) => void;
  path: string;
  query: string;
  title: string;
}

export function TagsView({
  attached,
  onDone,
  onQueryChange,
  path,
  query,
  title,
}: TagsViewProps) {
  const vocabulary = useQuery(noteQueries.tags());

  const counts = new Map(
    vocabulary.data?.map(({ count, tag }) => [tag, count])
  );

  const draftTag = query.trim().toLowerCase();

  const choices = [...new Set([...counts.keys(), ...attached])]
    .toSorted()
    .filter((name) => name.includes(draftTag));

  const toggle = async (name: string) => {
    try {
      await changeNoteMetadata(path, ({ tags }) => ({
        tags: tags.includes(name)
          ? tags.filter((tag) => tag !== name)
          : [...tags, name],
      }));
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not update tags",
        type: "error",
      });
    }
  };

  const add = async () => {
    onQueryChange("");

    try {
      await changeNoteMetadata(path, ({ tags }) => ({
        tags: [...tags, draftTag],
      }));
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not update tags",
        type: "error",
      });
    }
  };

  const retry = async () => {
    await vocabulary.refetch();
  };

  const attachedNames = new Set(attached);

  return (
    <>
      {vocabulary.isPending ? (
        <output className="text-muted-foreground block p-4 text-sm">
          loading tag suggestions…
        </output>
      ) : null}
      {vocabulary.isLoadingError ? (
        <output className="block p-4 text-sm">
          <span className="block">could not load tag suggestions</span>
          <span className="block">{reasonOf(vocabulary.error)}</span>
          <Button
            onClick={() => {
              void retry();
            }}
            size="sm"
            variant="ghost"
          >
            retry
          </Button>
        </output>
      ) : null}
      <CommandGroup heading={`tags for "${title}"`} variant="title">
        {choices.map((name) => (
          <TagChoiceItem
            attached={attachedNames.has(name)}
            count={
              vocabulary.data === undefined
                ? undefined
                : (counts.get(name) ?? 0)
            }
            key={name}
            name={name}
            onToggle={(tag) => {
              void toggle(tag);
            }}
          />
        ))}
        {draftTag === "" || choices.includes(draftTag) ? null : (
          <CommandItem
            onSelect={() => {
              void add();
            }}
            value="tag-new"
          >
            <TagPlusIcon />
            add &quot;{draftTag}&quot;
          </CommandItem>
        )}
        <CommandItem onSelect={onDone} value="cancel-tags">
          done
        </CommandItem>
      </CommandGroup>
    </>
  );
}

interface PointingItemProps extends ConnectedNote {
  onOpen: (path: string, line: number) => void;
}

function PointingItem({ lines, note, onOpen }: PointingItemProps) {
  const [first] = lines;

  return (
    <CommandItem
      className="items-start"
      onSelect={() => {
        onOpen(note.path, first.line);
      }}
      value={`link-${note.path}`}
    >
      <FileTextIcon className="mt-0.5" />
      <span className="flex min-w-0 flex-col">
        <NoteLabel note={note} />
        <CommandDetail>{contextFrom(first)}</CommandDetail>
      </span>
    </CommandItem>
  );
}

interface LinksToViewProps {
  onOpen: (path: string, line: number) => void;
  path: string;
  query: string;
  title: string;
}

/** The notes that link to this one, then those that only name it; choosing one opens it at the line that does. */
export function LinksToView({ onOpen, path, query, title }: LinksToViewProps) {
  const links = useQuery(noteQueries.related(path));
  const needle = query.trim().toLowerCase();

  // Leads with the line that matched, so the row shows it and opens at it.
  const matching = (notes: ConnectedNote[] = []): ConnectedNote[] =>
    notes.flatMap(({ lines, note }) => {
      const [first, ...rest] = lines.filter((line) =>
        line.context.toLowerCase().includes(needle)
      );

      if (first !== undefined) {
        return [{ lines: [first, ...rest], note }];
      }

      return note.title.toLowerCase().includes(needle) ? [{ lines, note }] : [];
    });

  const inbound = matching(links.data?.inbound);
  const mentions = matching(links.data?.mentions);

  const none =
    links.data?.inbound.length === 0 && links.data.mentions.length === 0;

  const retry = async () => {
    await links.refetch();
  };

  return (
    <>
      {links.isPending ? (
        <output className="text-muted-foreground block p-4 text-sm">
          loading links…
        </output>
      ) : null}
      {/* Rows already loaded stay through a failed refresh, which the query
          cache reports on its own. */}
      {links.isLoadingError ? (
        <output className="block p-4 text-sm">
          <span className="block">could not load links</span>
          <span className="block">{reasonOf(links.error)}</span>
          <Button
            onClick={() => {
              void retry();
            }}
            size="sm"
            variant="ghost"
          >
            retry
          </Button>
        </output>
      ) : null}
      {none ? (
        <p className="text-muted-foreground p-4 text-sm">no notes link here</p>
      ) : null}
      {links.data !== undefined &&
      !none &&
      inbound.length + mentions.length === 0 ? (
        <p className="text-muted-foreground p-4 text-sm">no links match</p>
      ) : null}
      {inbound.length === 0 ? null : (
        <CommandGroup heading={`links to "${title}"`} variant="title">
          {inbound.map(({ lines, note }) => (
            <PointingItem
              key={note.path}
              lines={lines}
              note={note}
              onOpen={onOpen}
            />
          ))}
        </CommandGroup>
      )}
      {mentions.length === 0 ? null : (
        <CommandGroup heading={`mentions of "${title}"`} variant="title">
          {mentions.map(({ lines, note }) => (
            <PointingItem
              key={note.path}
              lines={lines}
              note={note}
              onOpen={onOpen}
            />
          ))}
        </CommandGroup>
      )}
    </>
  );
}

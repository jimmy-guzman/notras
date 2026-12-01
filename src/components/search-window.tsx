import {
  QueryClientProvider,
  keepPreviousData,
  useQuery,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Command, CommandInput, CommandList } from "@/components/ui/command";
import { toast } from "@/components/ui/toast";
import type { NoteMeta } from "@/core/notes";
import { applyIndexStatus } from "@/data/index-status";
import { getNotesDir } from "@/data/notes-dir";
import { noteQueries, notesDirQuery } from "@/data/queries";
import { disposeLater } from "@/lib/dispose-later";
import { createQueryClient } from "@/lib/query-client";
import { reasonOf } from "@/lib/ui/failure";
import { commands, events } from "@/server/adapters/bindings";

import { PaletteSearch } from "./palette-search";

async function dismissSearch() {
  try {
    await commands.dismissSearch();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not dismiss search",
      type: "error",
    });
  }
}

async function reportSubscriptionFailure(subscription: Promise<() => void>) {
  try {
    await subscription;
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not receive search updates",
      type: "error",
    });
  }
}

function SearchLibrary({
  children,
  indexRevision,
}: {
  children: ReactNode;
  indexRevision: number;
}) {
  // A folder-wide change retires the cache even if the folder path comes back.
  // oxlint-disable-next-line react/hook-use-state -- the cache belongs to this mount
  const [client] = useState(createQueryClient);

  const seenRevision = useRef(indexRevision);

  useEffect(() => {
    if (seenRevision.current === indexRevision) {
      return;
    }

    seenRevision.current = indexRevision;

    async function refreshIndex() {
      // With no cached data, invalidation alone joins the first request.
      await client.cancelQueries(
        {
          predicate: (query) => query.state.data === undefined,
          queryKey: noteQueries.index,
        },
        { silent: true }
      );
      await client.invalidateQueries({ queryKey: noteQueries.index });
    }

    void refreshIndex();
  }, [client, indexRevision]);

  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- disposeLater stops the listener once registered
  useEffect(() => {
    const status = events.indexStatus.listen(({ payload }) => {
      void applyIndexStatus(client, payload);
    });

    void reportSubscriptionFailure(status);

    return disposeLater(status);
  }, [client]);

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function SearchPicker({
  checkingDirectory,
  directoryRevision,
  indexRevision,
  notesDir,
}: {
  checkingDirectory: boolean;
  directoryRevision: number;
  indexRevision: number;
  notesDir: string;
}) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [cursor, setCursor] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const opening = useRef(false);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    input.current?.focus();
  }, []);

  const open = async ({ path, snippet, title }: NoteMeta) => {
    if (opening.current) {
      return;
    }

    opening.current = true;

    try {
      await commands.openSearchResult({
        notes_dir: notesDir,
        path,
        snippet,
        title,
      });
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not open note",
        type: "error",
      });
    }

    opening.current = false;
  };

  return (
    <>
      <CommandInput
        aria-label="search notes"
        onSelect={(event) => {
          setCursor(event.currentTarget.selectionStart ?? undefined);
        }}
        onValueChange={setQuery}
        placeholder="search notes…"
        ref={input}
        value={query}
      />
      <CommandList aria-busy={checkingDirectory} ref={list}>
        {checkingDirectory ? null : (
          <SearchLibrary indexRevision={indexRevision} key={directoryRevision}>
            <PaletteSearch
              cursor={cursor}
              notesDir={notesDir}
              onLoadingChange={setLoading}
              onQueryChange={(value) => {
                setQuery(value);
                setCursor(undefined);
              }}
              onResultQueryChange={() => {
                list.current?.scrollTo(0, 0);
              }}
              onSelectNote={(note) => {
                void open(note);
              }}
              query={query}
            />
          </SearchLibrary>
        )}
      </CommandList>
      {checkingDirectory || loading ? (
        <output className="text-muted-foreground block px-3 py-2 text-xs">
          {checkingDirectory ? "loading notes folder…" : "searching notes…"}
        </output>
      ) : null}
    </>
  );
}

export function SearchWindow() {
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const [indexRevision, setIndexRevision] = useState(0);

  const [subscriptionFailure, setSubscriptionFailure] = useState<{
    error: unknown;
    retry: () => void;
    title: string;
  }>();

  const directory = useQuery({
    enabled: directoryRevision > 0,
    meta: notesDirQuery.meta,
    placeholderData: keepPreviousData,
    queryFn: getNotesDir,
    queryKey: [...notesDirQuery.queryKey, directoryRevision],
  });

  const shell = useRef<HTMLDivElement>(null);

  const failure = directory.isError
    ? {
        error: directory.error,
        retry: directory.refetch,
        title: "could not load notes folder",
      }
    : subscriptionFailure;

  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- disposeLater stops the listener once registered
  useEffect(() => {
    let disposed = false;
    let notes: Promise<() => void> | undefined;

    const startDirectoryRead = async () => {
      if (disposed || notes !== undefined) {
        return;
      }

      try {
        notes = events.notesChanged.listen(({ payload }) => {
          if (disposed) {
            return;
          }

          if (payload.paths.length === 0) {
            setDirectoryRevision((revision) => revision + 1);
          } else {
            setIndexRevision((revision) => revision + 1);
          }
        });

        // A directory checked before registration could miss a folder change.
        await notes;

        if (!disposed) {
          setDirectoryRevision((revision) => Math.max(revision, 1));
        }
      } catch (error) {
        notes = undefined;

        if (!disposed) {
          setSubscriptionFailure({
            error,
            retry: () => {
              setSubscriptionFailure(undefined);
              void startDirectoryRead();
            },
            title: "could not receive search updates",
          });
        }
      }
    };

    void startDirectoryRead();

    return () => {
      disposed = true;

      if (notes !== undefined) {
        disposeLater(notes)();
      }
    };
  }, []);

  useEffect(() => {
    if (
      !directory.isSuccess &&
      shell.current &&
      !shell.current.contains(document.activeElement)
    ) {
      shell.current.focus();
    }
  }, [directory.isSuccess]);

  return (
    <Command
      className="h-svh"
      label="search notes"
      ref={shell}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void dismissSearch();
        }
      }}
      shouldFilter={false}
    >
      {failure ? (
        <div className="p-4">
          <p>{failure.title}</p>
          <p>{reasonOf(failure.error)}</p>
          <Button
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.stopPropagation();
              }
            }}
            onClick={() => {
              void failure.retry();
            }}
            variant="ghost"
          >
            retry
          </Button>
        </div>
      ) : null}
      {directory.isPending && failure === undefined ? (
        <output className="text-muted-foreground block p-4 text-sm">
          loading notes folder…
        </output>
      ) : null}
      {directory.isSuccess ? (
        <SearchPicker
          checkingDirectory={directory.isPlaceholderData}
          directoryRevision={directoryRevision}
          indexRevision={indexRevision}
          key={directory.data}
          notesDir={directory.data}
        />
      ) : null}
    </Command>
  );
}

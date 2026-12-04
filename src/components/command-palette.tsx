import { detectPlatform } from "@tanstack/react-hotkeys";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { cn } from "cn";
import {
  ChevronDownIcon,
  Code2Icon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileOutputIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderOutputIcon,
  Link2Icon,
  ListEndIcon,
  ListXIcon,
  MoonIcon,
  NotebookPenIcon,
  PaletteIcon,
  PanelLeftIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  SunIcon,
  SunMoonIcon,
  TagIcon,
  Trash2Icon,
  Undo2Icon,
  WaypointsIcon,
  XIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { NOTE_BROWSER_BUTTONS } from "@/components/notes/note-browser-buttons";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
} from "@/components/ui/command";
import type { DialogHandle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { noteFolder } from "@/core/notes";
import type { NoteMeta } from "@/core/notes";
import { setAppearance } from "@/data/appearance";
import { createNote } from "@/data/create-note";
import { deleteNote } from "@/data/delete-note";
import { openCode } from "@/data/open-code";
import { openCsv } from "@/data/open-csv";
import { appearanceQuery, themeQuery } from "@/data/queries";
import { reindexAll } from "@/data/reindex";
import { setTheme } from "@/data/theme";
import { readRecentActions } from "@/lib/recent-actions";
import { forgetNote } from "@/lib/recent-notes";
import { copyTabPath } from "@/lib/tabs/copy-path";
import {
  changeNoteMetadata,
  closeNoteTab,
  closeOtherTabs,
  closeTab,
  closeTabsAfter,
  getTabHandles,
  openDraft,
  openNote as openInTab,
  reopenTab,
  useTabSnapshot,
  useTabState,
} from "@/lib/tabs/store";
import { tabFullPath } from "@/lib/tabs/tab";
import { reasonOf } from "@/lib/ui/failure";
import { openNoteFind, openSearchResult } from "@/lib/ui/find";
import {
  showNoteBrowserMode,
  toggleNoteBrowser,
  useNoteBrowser,
} from "@/lib/ui/note-browser";
import { useChordsByName } from "@/lib/ui/shortcuts";
import { setTabListOpen } from "@/lib/ui/tab-list";
import { pressView, useTabView } from "@/lib/ui/view";
import { findUpdate, offerUpdate, updatesSupported } from "@/lib/updater";
import { commands } from "@/server/adapters/bindings";
import type { Appearance } from "@/server/adapters/bindings";

import { ActionsView } from "./palette-actions";
import type { PaletteAction, PaletteScope } from "./palette-actions";
import { PaletteFilters } from "./palette-filters";
import {
  DeleteView,
  LinksToView,
  MoveView,
  RenameView,
  TagsView,
} from "./palette-note-views";
import { PaletteSearch } from "./palette-search";
import { PaletteThemes } from "./palette-themes";

const APPEARANCES = [
  { Icon: SunMoonIcon, appearance: "auto" },
  { Icon: SunIcon, appearance: "light" },
  { Icon: MoonIcon, appearance: "dark" },
] satisfies { Icon: LucideIcon; appearance: Appearance }[];

const DARK_SCHEME = "(prefers-color-scheme: dark)";

function subscribeToScheme(onChange: () => void) {
  const query = matchMedia(DARK_SCHEME);
  query.addEventListener("change", onChange);

  return () => {
    query.removeEventListener("change", onChange);
  };
}

function schemeOnScreen(): Appearance {
  return matchMedia(DARK_SCHEME).matches ? "dark" : "light";
}

function toggleActionText(enabled: boolean, mode: string) {
  return `${enabled ? "turn off" : "turn on"} ${mode}`;
}

/** Which door opened the palette: ⌘P finds a note, ⌘⇧P runs an action. */
export type PaletteMode = "actions" | "find";

type PaletteView =
  | "actions"
  | "delete"
  | "filters"
  | "find"
  | "links"
  | "move"
  | "rename"
  | "tags"
  | "themes";

function PaletteFooter({
  label,
  loading,
  onSelect,
}: {
  label: string;
  loading: boolean;
  onSelect: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between border-t px-3 py-2">
      <Button onClick={onSelect} size="sm" variant="ghost">
        {label}
      </Button>
      <span className="flex size-4 items-center justify-center">
        {loading ? <Spinner aria-label="searching notes" /> : null}
      </span>
    </div>
  );
}

/**
 * Shows `children` as last rendered while `open`. The popup stays on screen
 * through its exit animation, and a pick changes what the rows read in the
 * same update that closes the palette.
 */
function HeldOnClose({
  children,
  open,
}: {
  children: React.ReactNode;
  open: boolean;
}): React.ReactNode {
  const [held, setHeld] = useState(children);

  if (open && held !== children) {
    setHeld(children);
  }

  return open ? children : held;
}

interface CommandPaletteProps {
  /** Shared with the bar's search button, which opens and closes the palette. */
  handle: DialogHandle;
  mode: PaletteMode;
  notesDir: string;
  onOpenChange: (open: boolean) => void;
  onOpenSettings: () => void;
  open: boolean;
}

// oxlint-disable-next-line complexity, react-doctor/no-giant-component -- the split is tracked in #203
export function CommandPalette({
  handle,
  mode,
  notesDir,
  onOpenChange,
  onOpenSettings,
  open,
}: CommandPaletteProps) {
  const { activeId, tabs } = useTabState();
  // A snapshot changes on every keystroke and this component is mounted for
  // the life of the window, so it subscribes only while it is open.
  const activeSnapshot = useTabSnapshot(open ? activeId : "");
  const tabView = useTabView(open ? activeId : "");
  const chordsByName = useChordsByName();
  const queryClient = useQueryClient();

  // Read at launch rather than on open, so the rows never shift under the
  // pointer when the read lands. The setting exists on macOS alone.
  const { data: appearance } = useQuery({
    ...appearanceQuery,
    enabled: detectPlatform() === "mac",
  });

  const { data: theme } = useQuery(themeQuery);

  const { mutate: writeTheme } = useMutation({
    mutationFn: setTheme,
    mutationKey: themeQuery.queryKey,
    onError: (error) => {
      toast.add({
        description: reasonOf(error),
        title: "could not change theme",
        type: "error",
      });
    },
    onSettled: async () => {
      if (queryClient.isMutating({ mutationKey: themeQuery.queryKey }) > 1) {
        return;
      }

      await queryClient.invalidateQueries({ queryKey: themeQuery.queryKey });
    },
    // Two quick picks must reach Rust in the order they were made.
    scope: { id: "theme" },
  });

  // The webview's media query follows the forced appearance, so this is the
  // scheme on screen in every mode.
  const shown = useSyncExternalStore(subscribeToScheme, schemeOnScreen);

  const activeTab = tabs.find((tab) => tab.id === activeId);
  const currentPath = activeTab?.kind === "note" ? activeTab.path : undefined;

  const currentNote =
    currentPath === undefined || activeSnapshot === undefined
      ? undefined
      : {
          path: currentPath,
          pinned: activeSnapshot.pinned,
          tags: activeSnapshot.tags,
          title: activeSnapshot.title,
        };

  // cmdk's `onSelect` carries no event, so the modifier is read off the
  // gesture that triggered it, in the capture phase to beat cmdk's own handler.
  const newTabRef = useRef(false);

  const [query, setQuery] = useState("");

  // Held here rather than in ActionsView, so a pick's update is frozen with
  // the rest of the rows while the palette fades out.
  const [recentActions, setRecentActions] = useState(readRecentActions);

  const [view, setView] = useState<PaletteView>(mode);
  const [filterQuery, setFilterQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [searchLoading, setSearchLoading] = useState(false);

  const resetSearchScroll = () => {
    if (listRef.current !== null) {
      listRef.current.scrollTop = 0;
    }
  };

  useLayoutEffect(() => {
    inputRef.current?.focus();

    if (view === "rename") {
      inputRef.current?.select();
    }
  }, [view]);

  const trackCursor = (event: React.SyntheticEvent<HTMLInputElement>) => {
    setCursor(
      event.currentTarget.selectionStart ?? event.currentTarget.value.length
    );
  };

  const changeQuery = (next: string) => {
    setQuery(next);
    setCursor(inputRef.current?.selectionStart ?? next.length);
  };

  const applySuggestion = (next: string) => {
    setQuery(next);
    setCursor(next.length);
    inputRef.current?.focus();
  };

  const close = () => {
    onOpenChange(false);
  };

  const backToActions = () => {
    setQuery("");
    setView("actions");
  };

  const back = () => {
    if (view === "filters") {
      setFilterQuery("");
      setView("find");
    } else {
      backToActions();
    }
  };

  const showFilters = () => {
    setFilterQuery("");
    setView("filters");
  };

  const chooseFilter = (prefix: string) => {
    setQuery(
      (previous) =>
        `${previous.trimEnd()}${previous.trim() === "" ? "" : " "}${prefix}`
    );
    setView("find");
  };

  const trackNewTab = (event: React.KeyboardEvent | React.MouseEvent) => {
    newTabRef.current = event.metaKey || event.ctrlKey;
  };

  const handleOpenChange: NonNullable<
    React.ComponentProps<typeof CommandDialog>["onOpenChange"]
  > = (next, details) => {
    if (
      !next &&
      details.reason === "escape-key" &&
      view !== "actions" &&
      view !== "find"
    ) {
      details.cancel();
      back();

      return;
    }

    onOpenChange(next);
  };

  const openNote = (note: NoteMeta) => {
    const newTab = newTabRef.current;

    newTabRef.current = false;
    close();
    // Scoped to the folder the list came from, which a folder switch still
    // installing would otherwise read the path against.
    openSearchResult(note, newTab, notesDir);
  };

  const runAction = async (what: string, action: () => Promise<void>) => {
    close();

    try {
      await action();
    } catch (error) {
      toast.add({ description: reasonOf(error), title: what, type: "error" });
    }
  };

  const matchesQuery = (label: string) =>
    label.toLowerCase().includes(query.trim().toLowerCase());

  const confirmDelete = () => {
    if (currentNote === undefined) {
      return;
    }

    void runAction("could not delete note", async () => {
      await deleteNote(currentNote.path);
      forgetNote(notesDir, currentNote.path);
      closeNoteTab(currentNote.path);
      toast.add({ title: "note deleted", type: "success" });
    });
  };

  const moveToFolder = (folder: string) => {
    if (currentNote === undefined) {
      return;
    }

    void runAction("could not move note", async () => {
      const session = getTabHandles(activeId);

      if (session?.changePath === undefined) {
        throw new Error("The note is still opening");
      }

      await session.changePath({ folder, kind: "move" });
    });
  };

  const moveToNewFolder = () => {
    moveToFolder(query.trim());
  };

  const confirmRename = () => {
    if (currentNote === undefined) {
      return;
    }

    void runAction("could not rename note", async () => {
      const session = getTabHandles(activeId);

      if (session?.changePath === undefined) {
        throw new Error("The note is still opening");
      }

      await session.changePath({ kind: "retitle", title: query.trim() });
    });
  };

  // `create` de-duplicates by appending a counter, so a stale index or a
  // title that differs from its filename never overwrites the existing note.
  const createFromQuery = () => {
    const title = query.trim();

    void runAction("could not create note", async () => {
      const { path } = await createNote({ title });

      openInTab(path, true);
    });
  };

  const noteBrowserOpen = useNoteBrowser();

  // pdf.rs prints through AppKit, so the row exists where AppKit does.
  const exportPdfAction: PaletteAction = {
    Icon: FileOutputIcon,
    label: "export pdf",
    needs: "editor",
    onSelect: () => {
      void runAction("could not export pdf", async () => {
        const path = await getTabHandles(activeId)?.exportPdf();

        if (path !== undefined && path !== null) {
          toast.add({ title: "pdf exported", type: "success" });
        }
      });
    },
    text: "export pdf…",
    value: "export-pdf",
  };

  const actions: PaletteAction[] = [
    {
      Icon: PanelLeftIcon,
      label: "browse notes",
      needs: "none",
      onSelect: () => {
        close();
        toggleNoteBrowser();
      },
      text: noteBrowserOpen ? "close note browser" : "browse notes",
      value: "browse-notes",
    },
    {
      Icon: SearchIcon,
      label: "find in note",
      needs: "editor",
      onSelect: () => {
        close();
        openNoteFind();
      },
      text: "find in note",
      value: "find-in-note",
    },
    {
      Icon: PlusIcon,
      label: "new note",
      needs: "none",
      onSelect: () => {
        close();
        openDraft();
      },
      text: "new note",
      value: "new-note",
    },
    {
      Icon: PinIcon,
      label: "pin",
      needs: "note",
      onSelect: () => {
        if (currentNote === undefined) {
          return;
        }

        void runAction("could not update pin", async () => {
          await changeNoteMetadata(currentNote.path, ({ pinned }) => ({
            pinned: !pinned,
          }));
        });
      },
      text: currentNote?.pinned === true ? "unpin note" : "pin note",
      value: "toggle-pin",
    },
    {
      Icon: TagIcon,
      label: "edit tags",
      needs: "note",
      onSelect: () => {
        setQuery("");
        setView("tags");
      },
      text: "edit tags…",
      value: "edit-tags",
    },
    {
      Icon: Link2Icon,
      label: "show links to this note",
      needs: "note",
      onSelect: () => {
        setQuery("");
        setView("links");
      },
      text: "show links to this note…",
      value: "show-links",
    },
    {
      Icon: PencilIcon,
      label: "rename note",
      needs: "note",
      onSelect: () => {
        setQuery(currentNote?.title ?? "");
        setView("rename");
      },
      text: "rename note…",
      value: "rename-note",
    },
    {
      Icon: FolderInputIcon,
      label: "move to folder",
      needs: "note",
      onSelect: () => {
        setQuery("");
        setView("move");
      },
      text: "move to folder…",
      value: "move-note",
    },
    {
      Icon: FolderOutputIcon,
      label: "remove from folder",
      needs: "filed",
      onSelect: () => {
        moveToFolder("");
      },
      text: "remove from folder",
      value: "remove-from-folder",
    },
    {
      Icon: Trash2Icon,
      label: "delete note",
      needs: "note",
      onSelect: () => {
        setQuery("");
        setView("delete");
      },
      text: "delete note…",
      value: "delete-note",
    },
    {
      Icon: FolderOpenIcon,
      label: "reveal in finder",
      needs: "file",
      onSelect: () => {
        if (activeTab === undefined) {
          return;
        }

        void runAction("could not reveal file", async () => {
          await revealItemInDir(tabFullPath(activeTab, notesDir));
        });
      },
      text: "reveal in finder",
      value: "reveal-in-finder",
    },
    {
      Icon: Code2Icon,
      label: "markdown source",
      needs: "tab",
      onSelect: () => {
        close();
        pressView(activeId, "source");
      },
      text: toggleActionText(tabView === "source", "markdown source"),
      value: "toggle-source",
    },
    {
      Icon: WaypointsIcon,
      label: "graph view",
      needs: "note",
      onSelect: () => {
        close();
        pressView(activeId, "graph");
      },
      text: toggleActionText(tabView === "graph", "graph view"),
      value: "toggle-graph",
    },
    {
      Icon: ChevronDownIcon,
      label: "show tabs",
      needs: "tab",
      onSelect: () => {
        close();
        setTabListOpen(true);
      },
      text: "show tabs",
      value: "show-tabs",
    },
    {
      Icon: XIcon,
      label: "close tab",
      needs: "tab",
      onSelect: () => {
        close();
        closeTab(activeId);
      },
      text: "close tab",
      value: "close-tab",
    },
    {
      Icon: ListXIcon,
      label: "close other tabs",
      needs: "tab",
      onSelect: () => {
        close();
        closeOtherTabs(activeId);
      },
      text: "close other tabs",
      value: "close-other-tabs",
    },
    {
      Icon: ListEndIcon,
      label: "close tabs to the right",
      needs: "tab",
      onSelect: () => {
        close();
        closeTabsAfter(activeId);
      },
      text: "close tabs to the right",
      value: "close-tabs-after",
    },
    ...(detectPlatform() === "mac" ? [exportPdfAction] : []),
    {
      Icon: ExternalLinkIcon,
      label: "open in default app",
      needs: "viewer",
      onSelect: () => {
        if (activeTab === undefined) {
          return;
        }

        const { kind, path } = activeTab;

        void runAction("could not open file", async () => {
          await (kind === "csv" ? openCsv(path) : openCode(path));
        });
      },
      text: "open in default app",
      value: "open-in-default-app",
    },
    {
      Icon: CopyIcon,
      label: "copy path",
      needs: "file",
      onSelect: () => {
        close();

        if (activeTab !== undefined) {
          void copyTabPath(tabFullPath(activeTab, notesDir));
        }
      },
      text: "copy path",
      value: "copy-path",
    },
    {
      Icon: Undo2Icon,
      label: "reopen last closed tab",
      needs: "none",
      onSelect: () => {
        close();
        reopenTab();
      },
      text: "reopen last closed tab",
      value: "reopen-tab",
    },
    {
      Icon: NotebookPenIcon,
      label: "quick capture",
      needs: "none",
      onSelect: () => {
        void runAction("could not open quick capture", async () => {
          await commands.showCapture();
        });
      },
      text: "quick capture",
      value: "quick-capture",
    },
    {
      Icon: SettingsIcon,
      label: "settings",
      needs: "none",
      onSelect: () => {
        close();
        onOpenSettings();
      },
      text: "settings",
      value: "settings",
    },
    // A row for the look already on screen would change nothing you can see.
    ...(detectPlatform() === "mac"
      ? APPEARANCES.flatMap(({ Icon, appearance: choice }) =>
          choice === appearance || choice === shown
            ? []
            : [
                {
                  Icon,
                  label: `${choice} appearance`,
                  needs: "none",
                  onSelect: () => {
                    void runAction("could not change appearance", async () => {
                      await setAppearance(choice);
                      await queryClient.invalidateQueries({
                        queryKey: appearanceQuery.queryKey,
                      });
                    });
                  },
                  text: `${choice} appearance`,
                  value: `appearance-${choice}`,
                } satisfies PaletteAction,
              ]
        )
      : []),
    {
      Icon: PaletteIcon,
      label: "theme",
      needs: "none",
      onSelect: () => {
        setQuery("");
        setView("themes");
      },
      text: "theme…",
      value: "theme",
    },
    {
      Icon: RefreshCwIcon,
      label: "reindex library",
      needs: "none",
      onSelect: () => {
        void runAction("could not reindex library", async () => {
          await reindexAll();
          toast.add({ title: "library reindexed", type: "success" });
        });
      },
      text: "reindex library",
      value: "reindex",
    },
    {
      Icon: DownloadIcon,
      label: "check for updates",
      needs: "none",
      // An explicit check reports whether it ran, including in development.
      onSelect: () => {
        void runAction("could not check for updates", async () => {
          if (!updatesSupported()) {
            toast.add({
              title: "update checks are off in development",
              type: "info",
            });

            return;
          }

          const update = await findUpdate();

          if (update === null) {
            toast.add({ title: "notras is up to date", type: "success" });

            return;
          }

          offerUpdate(update);
        });
      },
      text: "check for updates…",
      value: "check-for-updates",
    },
    ...NOTE_BROWSER_BUTTONS.map(
      ({ Icon, label, mode: browserMode }): PaletteAction => ({
        Icon,
        label,
        needs: "none",
        onSelect: () => {
          close();
          showNoteBrowserMode(browserMode);
        },
        text: label,
        value: label.replace(" ", "-"),
      })
    ),
  ];

  const filterMode = view === "filters";
  const hasFooter = view === "find" || filterMode;
  const listView = view !== "rename" && view !== "delete";
  const inputValue = filterMode ? filterQuery : query;
  const changeInput = filterMode ? setFilterQuery : changeQuery;
  const footerAction = filterMode ? back : showFilters;
  const footerLabel = filterMode ? "back to notes" : "add filter";

  const reachable = {
    editor: getTabHandles(activeId) !== undefined,
    file: activeTab !== undefined && activeTab.kind !== "draft",
    filed: currentNote !== undefined && noteFolder(currentNote.path) !== "",
    none: true,
    note: currentNote !== undefined,
    tab: activeTab !== undefined,
    viewer: activeTab?.kind === "csv" || activeTab?.kind === "code",
  } satisfies Record<PaletteScope, boolean>;

  const noteView = (() =>
    currentNote === undefined ? null : (
      <>
        {view === "delete" ? (
          <DeleteView
            onCancel={backToActions}
            onConfirm={confirmDelete}
            title={currentNote.title}
          />
        ) : null}
        {view === "move" ? (
          <MoveView
            onCancel={backToActions}
            onMove={moveToFolder}
            onMoveToNewFolder={moveToNewFolder}
            query={query}
          />
        ) : null}
        {view === "rename" ? (
          <RenameView
            onCancel={backToActions}
            onConfirm={confirmRename}
            query={query}
            title={currentNote.title}
          />
        ) : null}
        {view === "links" ? (
          <LinksToView
            onOpen={(path) => {
              close();
              // Beside the note being read, so that note stays open.
              openInTab(path, true);
            }}
            path={currentNote.path}
            query={query}
            title={currentNote.title}
          />
        ) : null}
        {view === "tags" ? (
          <TagsView
            attached={currentNote.tags}
            onDone={backToActions}
            onQueryChange={setQuery}
            path={currentNote.path}
            query={query}
            title={currentNote.title}
          />
        ) : null}
      </>
    ))();

  return (
    <CommandDialog
      className={cn(
        "top-[min(20dvh,8rem)] flex max-h-[calc(80dvh-1rem)] flex-col",
        { "h-96": listView }
      )}
      description="Search notes and run actions"
      handle={handle}
      onOpenChange={handleOpenChange}
      open={open}
      title="command palette"
    >
      <HeldOnClose open={open}>
        <Command
          className={cn(
            "h-auto min-h-0 **:data-[slot=command-input-wrapper]:shrink-0",
            { "flex-1": listView }
          )}
          // The cursor starts on the saved theme, so enter keeps it. cmdk reads
          // the start only when it mounts, so a theme read late mounts it again.
          defaultValue={
            view === "themes" && theme !== undefined
              ? `theme-${theme}`
              : undefined
          }
          key={`${view}-${String(theme !== undefined)}`}
          label={
            {
              actions: "run an action",
              delete: "confirm deletion",
              filters: "add a search filter",
              find: "find a note",
              links: "show links to this note",
              move: "move to folder",
              rename: "rename note",
              tags: "edit tags",
              themes: "choose a theme",
            }[view]
          }
          onKeyDownCapture={trackNewTab}
          onMouseDownCapture={trackNewTab}
          shouldFilter={false}
        >
          <CommandInput
            data-slot="input-group-control"
            onSelect={trackCursor}
            onValueChange={changeInput}
            placeholder={
              {
                actions: "run an action…",
                delete: "confirm deletion",
                filters: "search filters…",
                find: "find a note…",
                links: "filter links…",
                move: "move to folder… (type a new name to create it)",
                rename: "new title…",
                tags: "find or create a tag…",
                themes: "find a theme…",
              }[view]
            }
            readOnly={view === "delete"}
            ref={inputRef}
            value={inputValue}
          />
          <CommandList
            className={cn("min-h-0", { "max-h-none flex-1": listView })}
            ref={listRef}
          >
            {noteView}

            {view === "filters" ? (
              <PaletteFilters onSelect={chooseFilter} query={filterQuery} />
            ) : null}

            {view === "themes" ? (
              <PaletteThemes
                current={theme}
                onPick={(choice) => {
                  close();
                  writeTheme(choice);
                }}
                query={query}
              />
            ) : null}

            {view === "find" ? (
              <PaletteSearch
                cursor={cursor}
                notesDir={notesDir}
                onCreate={createFromQuery}
                onLoadingChange={setSearchLoading}
                onQueryChange={applySuggestion}
                onResultQueryChange={resetSearchScroll}
                onSelectNote={openNote}
                query={query}
                showing={currentPath}
              />
            ) : null}

            {view === "actions" ? (
              <ActionsView
                actions={actions.filter(
                  (action) =>
                    reachable[action.needs] &&
                    (matchesQuery(action.text) || matchesQuery(action.label))
                )}
                chordsByName={chordsByName}
                history={recentActions}
                onHistoryChange={setRecentActions}
                query={query}
              />
            ) : null}
          </CommandList>
        </Command>
        {hasFooter ? (
          <PaletteFooter
            label={footerLabel}
            loading={searchLoading}
            onSelect={footerAction}
          />
        ) : null}
      </HeldOnClose>
    </CommandDialog>
  );
}

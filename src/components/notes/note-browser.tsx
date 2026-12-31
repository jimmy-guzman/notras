import { useQuery } from "@tanstack/react-query";
import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from "@tanstack/virtual-core";
import type { Range, VirtualItem } from "@tanstack/virtual-core";
import { cn } from "cn";
import {
  ArchiveIcon,
  CalendarDaysIcon,
  ClockFadingIcon,
  ClockIcon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  HashIcon,
  PinIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";

import { ShortcutChord } from "@/components/chord";
import { FailureNotice } from "@/components/failure-notice";
import { Mark } from "@/components/mark";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sidebar,
  SidebarContent,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { ToggleGroup } from "@/components/ui/toggle-group";
import { PanelToggle } from "@/components/workspace/note-panel";
import type { NoteMeta } from "@/core/notes";
import { searchFolders } from "@/core/search";
import { indexStatusQuery } from "@/data/index-status";
import { noteQueries, notesDirQuery } from "@/data/queries";
import { notesByDay } from "@/lib/note-history";
import type { HistoryDay } from "@/lib/note-history";
import { useTabState } from "@/lib/tabs/store";
import { reasonOf } from "@/lib/ui/failure";
import { openSearchResult } from "@/lib/ui/find";
import {
  closeNoteBrowser,
  showNoteBrowserMode,
  useNoteBrowser,
  useNoteBrowserArrival,
  useNoteBrowserMode,
} from "@/lib/ui/note-browser";

import { NOTE_BROWSER_BUTTONS } from "./note-browser-buttons";

/** One line at the row's `min-h-7`, the height a row has before one is measured. */
const ROW_ESTIMATE_PX = 28;

/** The space above the first row and below the last. */
const LIST_PADDING_PX = 4;

/** A row that folds open to show what it holds, which is built only once it opens. */
interface BranchNode {
  Icon: LucideIcon;
  /** The icon while the branch is open, for an icon that can show it. */
  OpenIcon?: LucideIcon;
  children: () => TreeNode[];
  count: number;
  key: string;
  kind: "branch";
  label: string;
}

interface NoteNode {
  kind: "note";
  note: NoteMeta;
  /** Off where every row is pinned, so the mark would tell no row from the next. */
  showPin: boolean;
}

type TreeNode = BranchNode | NoteNode;

/** A row that shows, with its place among the rows of the branch that holds it. */
interface Row {
  depth: number;
  key: string;
  node: TreeNode;
  position: number;
  size: number;
}

/** The rows that show, in order: each node, then the rows of an open branch beneath it. A note can sit under several tags, so its key names the branch too. */
function rowsOf(
  nodes: TreeNode[],
  opened: Set<string>,
  depth = 0,
  parent = ""
): Row[] {
  return nodes.flatMap((node, index) => {
    const row = {
      depth,
      // A tag or a file name can hold any separator, so the pair is encoded whole.
      key:
        node.kind === "branch"
          ? node.key
          : JSON.stringify([parent, node.note.path]),
      node,
      position: index + 1,
      size: nodes.length,
    };

    return node.kind === "branch" && opened.has(node.key)
      ? [row, ...rowsOf(node.children(), opened, depth + 1, node.key)]
      : [row];
  });
}

/** The row a key moves the focus to, or undefined for a key that moves nothing. Left goes to the branch that holds the row, as in Finder. */
function rowForKey(key: string, at: number, rows: Row[], depth: number) {
  if (key === "ArrowLeft") {
    const parent = rows
      .slice(0, at)
      .findLastIndex((row) => row.depth === depth - 1);

    return parent === -1 ? undefined : parent;
  }

  const last = rows.length - 1;

  const next = {
    ArrowDown: Math.min(at + 1, last),
    ArrowUp: Math.max(at - 1, 0),
    End: last,
    Home: 0,
  };

  return Object.entries(next).find(([name]) => name === key)?.[1];
}

/** The row that holds the focus, or is about to take it. */
function rowFocus() {
  let kept: string | null = null;

  return {
    keep: (key: string) => {
      kept = key;
    },
    kept: () => kept,
  };
}

/** The range to build, plus the focused row, so the keys keep working from a row scrolled out of view. */
function keepFocused(rows: Row[], focus: ReturnType<typeof rowFocus>) {
  return (range: Range) => {
    const indexes = defaultRangeExtractor(range);
    const kept = rows.findIndex((row) => row.key === focus.kept());

    return kept === -1 || indexes.includes(kept)
      ? indexes
      : [...indexes, kept].toSorted((left, right) => left - right);
  };
}

/** The height every row is laid out at. Each row is one truncated line, so one built row's height is every row's, 44px on a coarse pointer. */
function rowHeight() {
  let height = ROW_ESTIMATE_PX;

  return {
    get: () => height,
    set: (next: number) => {
      height = next;
    },
  };
}

/** Lays every row out at a row's height when that differs from the one in use. A row out of the layout measures 0, which says nothing. */
function fitRows(
  row: Element,
  height: ReturnType<typeof rowHeight>,
  virtualizer: Virtualizer<HTMLElement, HTMLLIElement>
) {
  if (
    !(row instanceof HTMLElement) ||
    row.offsetHeight === 0 ||
    row.offsetHeight === height.get()
  ) {
    return;
  }

  height.set(row.offsetHeight);
  virtualizer.measure();
}

interface RowWindow {
  focus: ReturnType<typeof rowFocus>;
  height: ReturnType<typeof rowHeight>;
  items: VirtualItem[];
  /** Watches the built rows, since a pointer that turns coarse resizes them with no render. */
  observer: ResizeObserver;
  rows: Row[];
  total: number;
  virtualizer: Virtualizer<HTMLElement, HTMLLIElement>;
}

/**
 * Which rows sit near the viewport, and how tall the list is drawn.
 *
 * The core virtualizer rather than its React hook: the hook answers with
 * methods the React Compiler cannot memoize, so it bails out of any component
 * calling it. Reading the window into state on each change keeps the render a
 * function of state, which the compiler can follow. The window carries the
 * rows its items index, so a render never pairs a new list with an old window.
 */
function useRowWindow(viewport: HTMLElement | null, rows: Row[]) {
  const [window, setWindow] = useState<RowWindow>(() => {
    const height = rowHeight();

    const virtualizer = new Virtualizer<HTMLElement, HTMLLIElement>({
      count: 0,
      estimateSize: () => height.get(),
      getScrollElement: () => viewport,
      observeElementOffset,
      observeElementRect,
      overscan: 10,
      paddingEnd: LIST_PADDING_PX,
      paddingStart: LIST_PADDING_PX,
      scrollToFn: elementScroll,
    });

    return {
      focus: rowFocus(),
      height,
      items: [],
      observer: new ResizeObserver((entries) => {
        for (const { target } of entries) {
          fitRows(target, height, virtualizer);
        }
      }),
      rows: [],
      total: 0,
      virtualizer,
    };
  });

  const { focus, height, observer, virtualizer } = window;

  // `measure` is the one call that pushes a fresh window without a scroll.
  useLayoutEffect(() => {
    virtualizer.setOptions({
      ...virtualizer.options,
      count: rows.length,
      getScrollElement: () => viewport,
      onChange: (instance) => {
        setWindow((last) => ({
          ...last,
          items: instance.getVirtualItems(),
          rows,
          total: instance.getTotalSize(),
        }));
      },
      rangeExtractor: keepFocused(rows, focus),
    });
    virtualizer._willUpdate();
    virtualizer.measure();
  }, [focus, rows, viewport, virtualizer]);

  useEffect(() => virtualizer._didMount(), [virtualizer]);

  /** Fits every row to a built row's height as it mounts, and again whenever it resizes. */
  const measureRow = (row: HTMLLIElement | null) => {
    if (row !== null) {
      fitRows(row, height, virtualizer);
      observer.observe(row);
    }

    return () => {
      if (row !== null) {
        observer.unobserve(row);
      }
    };
  };

  return { ...window, measureRow };
}

/** A row's icon, name and mark: a note's title and pin, or a branch's label and count. */
function RowLabel({ node, open }: { node: TreeNode; open: boolean }) {
  if (node.kind === "note") {
    return (
      <>
        <FileTextIcon className="text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{node.note.title}</span>
        {node.note.pinned && node.showPin ? (
          <PinIcon aria-label="pinned" className="text-muted-foreground" />
        ) : null}
      </>
    );
  }

  const Icon = open && node.OpenIcon !== undefined ? node.OpenIcon : node.Icon;

  return (
    <>
      <Icon className="text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{node.label}</span>
      {node.count === 0 ? null : (
        <SidebarMenuBadge>{node.count}</SidebarMenuBadge>
      )}
    </>
  );
}

/** Focuses the content as a mode arrives, for its rows to take. With no row to take it the content keeps the focus, so Escape still closes the browser. */
function focusContent(content: HTMLDivElement | null) {
  content?.focus();
}

/** A focused row that leaves hands the focus back to the content, so Escape and the keys still work. */
function handBack(button: HTMLButtonElement | null) {
  return () => {
    const content = button?.closest<HTMLElement>("[data-slot=sidebar-content]");

    if (
      content === null ||
      content === undefined ||
      document.activeElement !== button
    ) {
      return;
    }

    // The row is still in the document while its ref detaches, so the hand-off waits for the removal.
    queueMicrotask(() => {
      if (content.isConnected && document.activeElement === document.body) {
        content.focus();
      }
    });
  };
}

function Rows({
  label,
  onToggle,
  opened,
  rows: listed,
  showing,
}: {
  label: string;
  onToggle: (key: string) => void;
  opened: Set<string>;
  rows: Row[];
  /** The path of the note that shows, whose row takes the focus as the list arrives. */
  showing: string | undefined;
}) {
  const [list, setList] = useState<HTMLUListElement | null>(null);

  const viewport =
    list?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null;

  const { focus, items, measureRow, rows, total, virtualizer } = useRowWindow(
    viewport,
    listed
  );

  /** Keeps a row built wherever the list scrolls, focuses it if it is built already, and scrolls it into view. */
  const focusRow = (index: number) => {
    const row = rows[index];

    if (row === undefined) {
      return;
    }

    focus.keep(row.key);
    list
      ?.querySelector<HTMLButtonElement>(`[data-index="${index}"] > button`)
      ?.focus({ preventScroll: true });
    virtualizer.scrollToIndex(index);
  };

  /** Moves the focus to a row for a key, building the window first so the row exists before the scroll lands. */
  const moveFocus = (index: number) => {
    const row = rows[index];

    if (row === undefined) {
      return;
    }

    focus.keep(row.key);
    // The virtualizer caches the built rows on its range and its extractor, so a fresh extractor makes it build the newly kept row.
    virtualizer.setOptions({
      ...virtualizer.options,
      rangeExtractor: keepFocused(rows, focus),
    });
    flushSync(() => {
      virtualizer.measure();
    });
    focusRow(index);
  };

  const arrival = Math.max(
    0,
    rows.findIndex(
      ({ node }) => node.kind === "note" && node.note.path === showing
    )
  );

  // The content holds the focus as a mode arrives, after a retry, and once a refresh removes the focused row. Its rows take it from there: a row not built yet is kept, and this effect focuses it on the render that builds it, while the content still holds the focus.
  useEffect(() => {
    const content = list?.closest<HTMLElement>("[data-slot=sidebar-content]");

    const arrive = () => {
      focusRow(arrival);
    };

    if (content !== null && document.activeElement === content) {
      arrive();
    }

    content?.addEventListener("focus", arrive);

    return () => {
      content?.removeEventListener("focus", arrive);
    };
  });

  return (
    <SidebarMenu
      aria-label={label}
      className="relative h-(--list-height)"
      ref={setList}
      style={{ "--list-height": `${total}px` }}
    >
      {items.map((item) => {
        const row = rows[item.index];

        if (row === undefined) {
          return null;
        }

        const { node } = row;
        const open = node.kind === "branch" && opened.has(node.key);
        const current = node.kind === "note" && node.note.path === showing;

        return (
          <SidebarMenuItem
            aria-level={row.depth + 1}
            aria-posinset={row.position}
            aria-setsize={row.size}
            data-index={item.index}
            key={row.key}
            className="absolute inset-x-0 top-0 translate-y-(--row-start)"
            ref={measureRow}
            style={{ "--row-start": `${item.start}px` }}
          >
            <SidebarMenuButton
              ref={handBack}
              aria-current={current ? "page" : undefined}
              aria-expanded={node.kind === "branch" ? open : undefined}
              depth={row.depth}
              isActive={current}
              onClick={(event) => {
                // WebKit does not focus a button on click, and the keys move from the focused row.
                event.currentTarget.focus();

                if (node.kind === "branch") {
                  onToggle(node.key);

                  return;
                }

                openSearchResult(node.note, event.metaKey || event.ctrlKey);
              }}
              onFocus={() => {
                focus.keep(row.key);
              }}
              onKeyDown={(event) => {
                // A modified arrow is a workspace chord, such as stepping between tabs.
                if (
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey
                ) {
                  return;
                }

                if (
                  node.kind === "branch" &&
                  event.key === (open ? "ArrowLeft" : "ArrowRight")
                ) {
                  event.preventDefault();
                  onToggle(node.key);

                  return;
                }

                const target = rowForKey(
                  event.key,
                  item.index,
                  rows,
                  row.depth
                );

                if (target !== undefined) {
                  event.preventDefault();
                  moveFocus(target);
                }
              }}
            >
              <RowLabel node={node} open={open} />
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

const DAY_ICONS: Record<HistoryDay, LucideIcon> = {
  older: ArchiveIcon,
  "previous 7 days": CalendarDaysIcon,
  today: ClockIcon,
  yesterday: ClockFadingIcon,
};

interface FolderCount {
  count: number;
  folder: string;
}

/** The folders and notes of the tree, each grouped by the folder that holds it, `""` for the root. */
interface Tree {
  folders: Map<string, FolderCount[]>;
  notes: Map<string, NoteMeta[]>;
}

/** The subfolders of a folder, then its notes. */
function folderNodes(tree: Tree, folder: string): TreeNode[] {
  return [
    ...(tree.folders.get(folder) ?? []).map((child): TreeNode => ({
      Icon: FolderIcon,
      OpenIcon: FolderOpenIcon,
      children: () => folderNodes(tree, child.folder),
      count: child.count,
      key: `folder:${child.folder}`,
      kind: "branch",
      label: child.folder.slice(child.folder.lastIndexOf("/") + 1),
    })),
    ...(tree.notes.get(folder) ?? []).map((note): TreeNode => ({
      kind: "note",
      note,
      showPin: true,
    })),
  ];
}

function Nothing({ children, title }: { children: ReactNode; title: string }) {
  return (
    <Empty aria-live="polite">
      <EmptyHeader>
        <EmptyMedia>
          <Mark expression="meh" size={32} />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function HistoryRows({
  notes,
  onToggle,
  opened,
  showing,
}: {
  notes: NoteMeta[];
  onToggle: (key: string) => void;
  opened: Set<string>;
  showing: string | undefined;
}) {
  const days = notesByDay(notes, useNoteBrowserArrival());

  return days.size === 0 ? (
    <Nothing title="no notes yet">
      Write a note with <ShortcutChord name="new note" /> and it shows here.
    </Nothing>
  ) : (
    <Rows
      label="history"
      onToggle={onToggle}
      opened={opened}
      rows={rowsOf(
        [...days].map(([day, saved]) => ({
          Icon: DAY_ICONS[day],
          children: () =>
            saved.map((note) => ({
              kind: "note",
              note,
              showPin: true,
            })),
          count: saved.length,
          key: `day:${day}`,
          kind: "branch",
          label: day,
        })),
        opened
      )}
      showing={showing}
    />
  );
}

/** The ancestors of a folder and the folder itself, so a branch deep in the tree shows. */
function folderChain(folder: string) {
  return folder === ""
    ? []
    : folder
        .split("/")
        .map((_, index, parts) => parts.slice(0, index + 1).join("/"));
}

function Browser() {
  const open = useSidebar();
  const mode = useNoteBrowserMode();
  const { activeId, tabs } = useTabState();
  const library = useQuery({ ...noteQueries.list(), enabled: open });
  const known = useQuery({ ...noteQueries.folders(), enabled: open });
  const status = useQuery({ ...indexStatusQuery, enabled: open });

  const showing = tabs.find((tab) => tab.id === activeId);
  const showingPath = showing?.kind === "note" ? showing.path : undefined;

  // Opened as a mode arrives, so the tree opens on the note that shows.
  const showingFolders =
    showingPath === undefined
      ? []
      : folderChain(
          showingPath.slice(0, Math.max(0, showingPath.lastIndexOf("/")))
        ).map((folder) => `folder:${folder}`);

  const [opened, setOpened] = useState(
    () => new Set([...showingFolders, "day:today", "day:yesterday"])
  );

  const arrival = `${mode}:${open}`;
  const [arrived, setArrived] = useState(arrival);

  if (arrived !== arrival) {
    setArrived(arrival);
    setOpened((keys) => new Set([...keys, ...showingFolders]));
  }

  const notes = library.data;

  // Only the folder tree reads the folder list, so the other modes neither wait on it nor fail with it.
  const folderNames = mode === "folders" ? known.data : [];
  const reads = mode === "folders" ? [library, known] : [library];
  const failure = reads.find((read) => read.isLoadingError);

  const toggle = (key: string) => {
    setOpened((keys) => {
      const next = new Set(keys);

      if (!next.delete(key)) {
        next.add(key);
      }

      return next;
    });
  };

  function rows(label: string, nodes: TreeNode[]) {
    return (
      <Rows
        label={label}
        onToggle={toggle}
        opened={opened}
        rows={rowsOf(nodes, opened)}
        showing={showingPath}
      />
    );
  }

  function rowsFor(unsorted: NoteMeta[], knownFolders: string[]) {
    const listed = unsorted.toSorted(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) || a.title.localeCompare(b.title)
    );

    if (mode === "folders") {
      const folders = searchFolders(knownFolders, listed);

      const tree: Tree = {
        folders: Map.groupBy(folders, ({ folder }) =>
          folder.slice(0, Math.max(0, folder.lastIndexOf("/")))
        ),
        notes: Map.groupBy(listed, (note) => note.folder),
      };

      return listed.length === 0 && folders.length === 0 ? (
        <Nothing title="no notes yet">
          Write a note with <ShortcutChord name="new note" /> and it shows here.
        </Nothing>
      ) : (
        rows("folders", folderNodes(tree, ""))
      );
    }

    if (mode === "tags") {
      const byTag = Map.groupBy(
        listed.flatMap((note) =>
          [...new Set(note.tags)].map((tag) => ({ note, tag }))
        ),
        ({ tag }) => tag
      );

      const tags = [...byTag].toSorted(([left], [right]) =>
        left < right ? -1 : 1
      );

      return tags.length === 0 ? (
        <Nothing title="no tags yet">
          Tag a note with <ShortcutChord name="tags" /> and it shows here.
        </Nothing>
      ) : (
        rows(
          "tags",
          tags.map(([tag, tagged]) => ({
            Icon: HashIcon,
            children: () =>
              tagged.map(({ note }) => ({
                kind: "note",
                note,
                showPin: true,
              })),
            count: tagged.length,
            key: `tag:${tag}`,
            kind: "branch",
            label: tag,
          }))
        )
      );
    }

    if (mode === "history") {
      return (
        <HistoryRows
          notes={listed}
          onToggle={toggle}
          opened={opened}
          showing={showingPath}
        />
      );
    }

    const pinned = listed.filter((note) => note.pinned);

    return pinned.length === 0 ? (
      <Nothing title="no pinned notes yet">
        Pin a note with <ShortcutChord name="pin" /> and it shows here.
      </Nothing>
    ) : (
      rows(
        "pinned notes",
        pinned.map((note) => ({ kind: "note", note, showPin: false }))
      )
    );
  }

  return (
    <Sidebar
      data-note-browser=""
      aria-label="browse notes"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeNoteBrowser();
        }
      }}
    >
      {open ? (
        <SidebarContent
          // A new key remounts the content, which takes the focus as a mode arrives.
          key={mode}
          ref={focusContent}
          tabIndex={-1}
        >
          {failure === undefined ? null : (
            // A plain block keeps the notice at the top, where the empty states sit.
            <div>
              <FailureNotice
                reason={reasonOf(failure.error)}
                retry={(event) => {
                  // The retry button leaves with the alert, so a keyboard retry hands the focus to the content for the rows to take.
                  if (document.activeElement === event.currentTarget) {
                    event.currentTarget
                      .closest<HTMLElement>("[data-slot=sidebar-content]")
                      ?.focus();
                  }

                  for (const read of reads) {
                    void read.refetch();
                  }
                }}
                title="could not load notes"
              />
            </div>
          )}
          {(notes === undefined || folderNames === undefined) &&
          failure === undefined ? (
            <output
              className={cn(
                "text-muted-foreground block px-3 py-2 text-sm",
                // A scan is already known to be long, so only a read holds back.
                status.data?.state !== "scanning" &&
                  "animate-in fade-in fill-mode-backwards delay-300"
              )}
            >
              {status.data?.state === "scanning"
                ? "indexing notes…"
                : "loading notes…"}
            </output>
          ) : null}
          {notes === undefined || folderNames === undefined ? null : (
            <ScrollArea className="min-h-0 flex-1">
              {rowsFor(notes, folderNames)}
            </ScrollArea>
          )}
        </SidebarContent>
      ) : null}
    </Sidebar>
  );
}

/** The browser's modes as buttons, one lit, for the band above the browser. */
export function NoteBrowserModes() {
  const mode = useNoteBrowserMode();

  return (
    <ToggleGroup
      aria-label="browse by"
      onValueChange={([picked]) => {
        // Base UI reports a click on the lit item as an empty value. The modes are a choice of one, so that click keeps the mode.
        if (picked !== undefined) {
          showNoteBrowserMode(picked);
        }
      }}
      spacing={0}
      value={[mode]}
      variant="mark-bottom"
    >
      {NOTE_BROWSER_BUTTONS.map(({ Icon, label, mode: value }) => (
        <PanelToggle Icon={Icon} key={value} label={label} value={value} />
      ))}
    </ToggleGroup>
  );
}

export function NoteBrowser() {
  const open = useNoteBrowser();
  const { data: notesDir } = useQuery({ ...notesDirQuery, enabled: open });

  return notesDir === undefined ? null : <Browser key={notesDir} />;
}

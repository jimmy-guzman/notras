import type {
  Announcements,
  DragEndEvent,
  DragStartEvent,
  Data,
} from "@dnd-kit/core";
import {
  closestCenter,
  DndContext,
  MeasuringStrategy,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement } from "@dnd-kit/modifiers";
import type { AnimateLayoutChanges } from "@dnd-kit/sortable";
import {
  defaultAnimateLayoutChanges,
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { useHotkey } from "@tanstack/react-hotkeys";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { cn } from "cn";
import {
  ChevronDownIcon,
  Code2Icon,
  FileCodeIcon,
  FileSpreadsheetIcon,
  FileSymlinkIcon,
  FileTextIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { BarButton } from "@/components/bar-button";
import { ShortcutChord } from "@/components/chord";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { noteFolder, noteTitle } from "@/core/notes";
import { noteQueries, notesDirQuery } from "@/data/queries";
import { shortcuts } from "@/data/shortcuts";
import { copyTabPath } from "@/lib/tabs/copy-path";
import {
  activateTab,
  closeOtherTabs,
  closeTab,
  closeTabsAfter,
  getTabHandles,
  getTabState,
  moveTab,
  openDraft,
  showTab,
  useTabSnapshot,
} from "@/lib/tabs/store";
import type { TabSnapshot } from "@/lib/tabs/store";
import type { Tab, TabStep } from "@/lib/tabs/tab";
import {
  fileKind,
  stepTab,
  tabButtonId,
  tabFullPath,
  tabPanelId,
  tabRun,
} from "@/lib/tabs/tab";
import { BAR_GLYPH } from "@/lib/ui/bar";
import { setTabListOpen, useTabListOpen } from "@/lib/ui/tab-list";

const STEPS = new Map<string, TabStep>([
  ["ArrowLeft", "previous"],
  ["ArrowRight", "next"],
  ["End", "end"],
  ["Home", "start"],
]);

const ACTIVATION_DISTANCE_PX = 4;

/** A tab's `min-w-24`, which decides how many fit whole. */
const TAB_MIN_PX = 96;

/** A tab's `max-w-56`. */
const TAB_MAX_PX = 224;

/** The new note button's `icon-xs` box after the last tab, the `ps-1` before it and the list's own line. */
const NEW_NOTE_PX = 29;

/** dnd-kit defaults to 250ms; the bars use 150ms. */
const TAB_TRANSITION = { duration: 150, easing: "ease" };

function isTabDrag(data: Data | undefined): data is { label: string } {
  return typeof data?.label === "string";
}

function draggedLabel(data: Data | undefined) {
  return isTabDrag(data) ? data.label : "";
}

/** dnd-kit's defaults announce the minted id. */
const ANNOUNCEMENTS: Announcements = {
  onDragCancel: ({ active }) =>
    `left ${draggedLabel(active.data.current)} where it was`,
  onDragEnd: ({ active, over }) =>
    over === null
      ? `left ${draggedLabel(active.data.current)} where it was`
      : `dropped ${draggedLabel(active.data.current)} on ${draggedLabel(over.data.current)}`,
  onDragOver: ({ active, over }) =>
    over === null
      ? undefined
      : `${draggedLabel(active.data.current)} is over ${draggedLabel(over.data.current)}`,
  onDragStart: ({ active }) => `picked up ${draggedLabel(active.data.current)}`,
};

/** Also animate an order change no drag made, which is what `⌘⌥⇧←/→` does. */
const animateLayoutChanges: AnimateLayoutChanges = (args) =>
  args.isSorting || args.wasDragging ? defaultAnimateLayoutChanges(args) : true;

const MARKER_GLYPH = "text-muted-foreground me-1.5 size-3 shrink-0";

interface TabMarkerProps {
  snapshot: TabSnapshot | undefined;
  tab: Tab;
}

/** The dot when a save failed or needs review, otherwise the view the tab shows. */
function TabMarker({ snapshot, tab }: TabMarkerProps) {
  if (snapshot?.status === "failed" || snapshot?.status === "conflict") {
    return (
      // The glyph's box, so swapping one for the other never moves the label.
      <span
        className={cn(MARKER_GLYPH, "inline-flex items-center justify-center")}
      >
        <span className="bg-destructive size-1.5 rounded-full">
          <span className="sr-only">
            {[
              snapshot.status === "failed" ? "could not save" : "needs review",
              snapshot.reason,
            ]
              .filter((part) => part !== undefined)
              .join(": ")}
          </span>
        </span>
      </span>
    );
  }

  if (snapshot?.sourceMode === true) {
    return <Code2Icon className={MARKER_GLYPH} />;
  }

  if (tab.kind === "csv") {
    return <FileSpreadsheetIcon className={MARKER_GLYPH} />;
  }

  if (tab.kind === "code") {
    return <FileCodeIcon className={MARKER_GLYPH} />;
  }

  return tab.kind === "external" ? (
    <FileSymlinkIcon className={MARKER_GLYPH} />
  ) : (
    <FileTextIcon className={MARKER_GLYPH} />
  );
}

/** The live title, then the indexed one before the session loads, then the filename. */
function useTabLabel(tab: Tab) {
  const snapshot = useTabSnapshot(tab.id);

  const { data: notes } = useQuery({
    ...noteQueries.list(),
    enabled: tab.kind === "note",
  });

  return (
    snapshot?.title ??
    notes?.find((note) => note.path === tab.path)?.title ??
    noteTitle(tab.path)
  );
}

interface TabItemProps {
  active: boolean;
  notesDir: string;
  /** The only tab has nowhere to go, so its press moves the window instead. */
  sole: boolean;
  tab: Tab;
}

function TabItem({ active, notesDir, sole, tab }: TabItemProps) {
  const { id } = tab;
  const snapshot = useTabSnapshot(id);
  const label = useTabLabel(tab);
  const viewId = `${tabButtonId(id)}-view`;

  const {
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({
    animateLayoutChanges,
    data: { label },
    disabled: sole,
    id,
    transition: TAB_TRANSITION,
  });

  const select = () => {
    activateTab(id);
  };

  /** A press selects, the way a native tab does, before any drag begins. */
  const startPress = (event: React.PointerEvent<HTMLButtonElement>) => {
    showTab(id);
    listeners?.onPointerDown?.(event);
  };

  const close = () => {
    closeTab(id);
  };

  const closeOthers = () => {
    closeOtherTabs(id);
  };

  const closeAfter = () => {
    closeTabsAfter(id);
  };

  const copyPath = () => {
    void copyTabPath(tabFullPath(tab, notesDir));
  };

  return (
    <ContextMenu>
      {/* Presentational so the tablist reads as holding tabs, with the close
          button a sibling of the tab rather than a child of it. */}
      <span
        className={cn(
          // The active tab's fill covers the bar's bottom line, joining it to the note.
          "group tab-motion hover:text-foreground relative flex max-w-56 min-w-24 flex-1 basis-0 items-center border-e has-[:focus-visible]:outline-1 has-[:focus-visible]:-outline-offset-2",
          active ? "bg-background text-foreground" : "hover:bg-foreground/4",
          isDragging && "shadow-drag z-10 cursor-grabbing"
        )}
        data-active={active || undefined}
        data-dragging={isDragging || undefined}
        ref={setNodeRef}
        role="presentation"
        style={{
          "--tab-transition": transition,
          "--tab-x": `${transform?.x ?? 0}px`,
        }}
      >
        <ContextMenuTrigger
          className="flex min-w-0 flex-1 items-center self-stretch"
          data-tauri-drag-region={sole ? undefined : "false"}
          render={<span role="presentation" />}
        >
          <button
            aria-controls={tabPanelId(id)}
            aria-describedby={viewId}
            aria-selected={active}
            // The whole box, with the close button floating over its end, so
            // every press outside that button is the tab's.
            className="flex min-w-0 flex-1 items-center self-stretch ps-3 pe-7 text-start focus-visible:outline-none"
            // `deep`, since a bare mark only counts a press on the button itself
            // and the label and glyph sit inside it.
            data-tauri-drag-region={sole ? "deep" : undefined}
            id={tabButtonId(id)}
            onClick={select}
            // The handle, so the close button beside it never starts a drag.
            onPointerDown={startPress}
            ref={setActivatorNodeRef}
            role="tab"
            tabIndex={active ? 0 : -1}
            type="button"
          >
            <TabMarker snapshot={snapshot} tab={tab} />
            <span className="truncate">{label}</span>
          </button>
          {/* Hidden and beside the tab, so the view describes it without joining its name or text. */}
          <span hidden id={viewId}>
            {snapshot?.sourceMode === true ? "markdown source" : "note"}
          </span>
          <button
            aria-label={`close ${label}`}
            className={cn(
              "hover:bg-foreground/8 hover:text-foreground absolute inset-y-0 end-1 my-auto inline-flex size-5 items-center justify-center rounded-sm opacity-0 transition duration-150 ease-out group-hover:opacity-100 before:absolute before:-inset-x-1 before:-inset-y-1.5 focus-visible:opacity-100",
              active && "text-muted-foreground opacity-100"
            )}
            data-tab-close
            onClick={close}
            tabIndex={-1}
            type="button"
          >
            <XIcon className={BAR_GLYPH} />
          </button>
        </ContextMenuTrigger>
      </span>
      <ContextMenuContent>
        <ContextMenuItem onClick={close}>close</ContextMenuItem>
        <ContextMenuItem onClick={closeOthers}>close others</ContextMenuItem>
        <ContextMenuItem onClick={closeAfter}>
          close to the right
        </ContextMenuItem>
        {tab.kind === "draft" ? null : (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={copyPath}>copy path</ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

const DRIVE = /^[a-z]:$/iu;

/**
 * The folder an absolute path sits in, split on `/` for a Unix path, which
 * starts with one and may hold a `\` in a name, and on `\` for Windows. A root
 * keeps its separator, so it never reads as the library root's `""`.
 */
function hostFolder(path: string) {
  const cut = path.lastIndexOf(path.startsWith("/") ? "/" : "\\");
  const folder = path.slice(0, cut);

  return folder === "" || DRIVE.test(folder) ? path.slice(0, cut + 1) : folder;
}

/**
 * A canonical Windows path read as its plain spelling. Rust keeps the `\\?\`
 * prefix on a share and where the plain spelling cannot reach the file, so a
 * heading reads it plain, and a long file under a short notes dir differs from
 * it by the prefix alone. Kept in parity with `unprefixed` in
 * `crates/notras-core/src/relative_path.rs`.
 */
function unprefixed(path: string) {
  return path.replace(/^\\\\\?\\UNC\\/u, "\\\\").replace(/^\\\\\?\\/u, "");
}

/**
 * The folder a tab's file sits in, as the library spells it inside the notes
 * dir, `""` at its root or for a draft, and absolute outside it. A csv or code
 * path is canonical, as the notes dir is, so a prefix check on their plain
 * spellings places it.
 */
function tabFolder(tab: Tab, notesDir: string) {
  if (fileKind(tab.kind) === "note") {
    return noteFolder(tab.path);
  }

  const host = unprefixed(tab.path);
  const plainRoot = unprefixed(notesDir);
  const separator = plainRoot.startsWith("/") ? "/" : "\\";

  const root = plainRoot.endsWith(separator)
    ? plainRoot.slice(0, -1)
    : plainRoot;

  const inside =
    host.startsWith(root) && host.charAt(root.length) === separator;

  return inside
    ? noteFolder(host.slice(root.length + 1).replaceAll(separator, "/"))
    : hostFolder(host);
}

interface TabListItemProps {
  tab: Tab;
}

function TabListItem({ tab }: TabListItemProps) {
  const label = useTabLabel(tab);

  return (
    <DropdownMenuRadioItem closeOnClick value={tab.id}>
      {label}
    </DropdownMenuRadioItem>
  );
}

interface TabListMenuProps {
  activeId: string;
  notesDir: string;
  tabs: Tab[];
}

/**
 * Every open tab, including the ones the strip has no room for, under its
 * folder once they span more than one. Root notes and drafts lead with no
 * heading, then each folder where its first tab sits in the strip.
 */
function TabListMenu({ activeId, notesDir, tabs }: TabListMenuProps) {
  const open = useTabListOpen();
  const picked = useRef(false);
  const chevron = useRef<HTMLButtonElement>(null);

  const groups = [
    ...Map.groupBy(tabs, (tab) => tabFolder(tab, notesDir)),
  ].toSorted(([left], [right]) => Number(left !== "") - Number(right !== ""));

  useHotkey(shortcuts["show tabs"], () => {
    setTabListOpen(true);
  });

  // The store outlives the strip, so a list left open would greet the next tab.
  useEffect(
    () => () => {
      setTabListOpen(false);
    },
    []
  );

  useEffect(() => {
    if (open) {
      picked.current = false;
    }
  }, [open]);

  const pick = (id: string) => {
    picked.current = true;
    activateTab(id);
  };

  // The note focuses through its handle, since returning it would skip the
  // editor's scroll restore. The chevron is returned, not true, because focus
  // from before ⌘⇧A may sit in a note the pick made inert.
  const focusOnClose = () => {
    if (!picked.current) {
      return true;
    }

    getTabHandles(getTabState().activeId)?.focus();

    const holder = document.activeElement;

    const landed =
      holder !== null &&
      holder !== document.body &&
      holder.closest('[role="menu"]') === null;

    return landed ? false : chevron.current;
  };

  return (
    <DropdownMenu onOpenChange={setTabListOpen} open={open}>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label="show tabs"
                  ref={chevron}
                  size="icon-xs"
                  variant="ghost"
                />
              }
            />
          }
        >
          <ChevronDownIcon className={BAR_GLYPH} />
        </TooltipTrigger>
        <TooltipContent>
          show tabs <ShortcutChord name="show tabs" />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent className="w-56" finalFocus={focusOnClose}>
        {groups.map(([folder, members]) => (
          <DropdownMenuRadioGroup
            key={folder}
            onValueChange={pick}
            value={activeId}
          >
            {groups.length > 1 && folder !== "" ? (
              <DropdownMenuLabel>{folder}</DropdownMenuLabel>
            ) : null}
            {members.map((tab) => (
              <TabListItem key={tab.id} tab={tab} />
            ))}
          </DropdownMenuRadioGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface TabListProps {
  activeId: string;
  tabs: Tab[];
}

function handleDragStart(event: DragStartEvent) {
  showTab(String(event.active.id));
}

/**
 * The open tabs, in the title bar where the note's title used to sit.
 *
 * One tab stop with arrow keys inside it.
 * dnd-kit owns tab dragging. A tab among neighbours
 * keeps its press for the tab drag, and a lone tab has nowhere to go, so it
 * hands the press to the window instead.
 */
function TabList({ activeId, tabs }: TabListProps) {
  const { data: notesDir } = useSuspenseQuery(notesDirQuery);
  // Every tab until first measured.
  const [fit, setFit] = useState(Number.POSITIVE_INFINITY);
  const [previous, setPrevious] = useState(0);
  const run = tabRun({ activeId, tabs }, fit, previous);
  const ids = tabs.map((tab) => tab.id);

  if (run.start !== previous) {
    setPrevious(run.start);
  }

  // No keyboard sensor: it wants the `attributes` spread, which would overwrite
  // the `role="tab"` wiring, and `⌘⌥⇧←/→` already reorders.
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: ACTIVATION_DISTANCE_PX },
    })
  );

  const observeWidth = (list: HTMLDivElement) => {
    // Synchronous, or a frame of cut tabs paints first.
    const observer = new ResizeObserver(() => {
      flushSync(() => {
        setFit(Math.floor((list.clientWidth - NEW_NOTE_PX) / TAB_MIN_PX));
      });
    });

    observer.observe(list);

    return () => {
      observer.disconnect();
    };
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = STEPS.get(event.key);

    // A tab's context menu is portaled out of the list but still bubbles its
    // keys here through React, and its arrows belong to the menu.
    if (
      step === undefined ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    ) {
      return;
    }

    const target = stepTab({ activeId, tabs }, step);

    if (target === undefined) {
      return;
    }

    event.preventDefault();
    // Synchronous, so the target is in the strip before it takes focus.
    flushSync(() => {
      activateTab(target.id);
    });
    // Focus follows, or `tabIndex` moves to the new tab while focus stays on
    // the old one and Enter fires whichever button was left behind.
    event.currentTarget
      .querySelector<HTMLElement>(`#${CSS.escape(tabButtonId(target.id))}`)
      ?.focus();
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;

    if (over === null || active.id === over.id) {
      return;
    }

    moveTab(String(active.id), ids.indexOf(String(over.id)));
  };

  return (
    <>
      <TabListMenu activeId={activeId} notesDir={notesDir} tabs={tabs} />
      <DndContext
        accessibility={{ announcements: ANNOUNCEMENTS }}
        collisionDetection={closestCenter}
        // What lets `animateLayoutChanges` see a change no drag made.
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        modifiers={[restrictToParentElement]}
        onDragEnd={handleDragEnd}
        onDragStart={handleDragStart}
        sensors={sensors}
      >
        <SortableContext
          items={run.tabs.map((tab) => tab.id)}
          strategy={horizontalListSortingStrategy}
        >
          <div
            // Out of the bar's padding, so a tab is as tall as the bar.
            className="-my-1 flex h-8 min-w-0 flex-1 items-stretch overflow-clip"
            ref={observeWidth}
          >
            <div
              className="flex max-w-(--tabs-max) min-w-0 flex-1 items-stretch border-s"
              onKeyDown={handleKeyDown}
              role="tablist"
              // Fills the room as the tabs do, but no wider than they can grow,
              // so new note follows the last one. Shrink-wrapping the tabs
              // instead sizes the list by their titles in WebKit, which cuts a
              // long title with room to spare.
              style={{
                "--tabs-max": `${run.tabs.length * TAB_MAX_PX + 1}px`,
              }}
              tabIndex={-1}
            >
              {run.tabs.map((tab) => (
                <TabItem
                  active={tab.id === activeId}
                  key={tab.id}
                  notesDir={notesDir}
                  sole={tabs.length === 1}
                  tab={tab}
                />
              ))}
            </div>
            <span className="flex shrink-0 items-center ps-1">
              <BarButton Icon={PlusIcon} label="new note" onClick={openDraft} />
            </span>
          </div>
        </SortableContext>
      </DndContext>
    </>
  );
}

interface TabStripProps {
  activeId: string;
  tabs: Tab[];
}

/** The open tabs. With none, nothing covers the titlebar's drag region. */
export function TabStrip({ activeId, tabs }: TabStripProps) {
  return tabs.length === 0 ? null : <TabList activeId={activeId} tabs={tabs} />;
}

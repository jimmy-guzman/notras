import { batch, createStore, useSelector } from "@tanstack/react-store";
import type { ReadonlyStore } from "@tanstack/react-store";

import type { SaveStatus } from "@/components/editor/use-autosave";
import { toast } from "@/components/ui/toast";
import type { FrontmatterEdit } from "@/core/frontmatter";
import { rememberNote } from "@/lib/recent-notes";
import { readStored } from "@/lib/storage";
import { reasonOf } from "@/lib/ui/failure";
import type { PendingOpen } from "@/server/adapters/bindings";

import type { ClosedTab, Tab, TabState } from "./tab";
import {
  closeDrafts,
  closeTab as closeInList,
  moveTabTo,
  openTab as openInList,
  openTabAt,
  PersistedTabsSchema,
  pushClosed,
  reclassifyTabFiles,
  replaceNotePath,
  serializeTabs,
  tabFullPath,
} from "./tab";

const STORAGE_KEY = "tabs";

/**
 * What a session lends the bars and the palette to act on it, read by id at the moment of
 * use. Never rendered, so registering one notifies nobody.
 */
export interface TabHandles {
  /** Present when a loaded note session can flush and follow a native path change. */
  changePath?: (
    change:
      | { kind: "move"; folder: string }
      | { kind: "retitle"; title: string }
  ) => Promise<void>;
  editMetadata?: (edit: FrontmatterEdit) => Promise<void>;
  /** Save the rich view as a PDF and answer its path, null when cancelled, or refuse with the reason the toast shows. */
  exportPdf: () => Promise<string | null>;
  focus: () => void;
  /** The markdown body `setCaret` counts its offset in, unsaved edits included. */
  getBody?: () => string | undefined;
  /** The caret's offset in this buffer's markdown, or -1. Read only when the set is persisted. */
  getCaret: () => number;
  /** Into whichever surface is live, since ⌘E swaps which one owns the caret. */
  insertText: (text: string) => void;
  /** Set the markdown body offset in a mounted editor. */
  setCaret?: (offset: number) => void;
  /** Show the source or the note. Switching carries the caret through the editor handle, which only the session holds. */
  setSource: (on: boolean) => void;
}

/** What a session publishes for the bars and the palette to draw. */
export interface TabSnapshot {
  pinned: boolean;
  /** Why the last save failed, or why a review could not be stored. */
  reason: string | undefined;
  sourceMode: boolean;
  status: SaveStatus;
  tags: string[];
  title: string;
}

const tabs = createStore<TabState>({ activeId: "", tabs: [] });

const snapshots = createStore<Record<string, ReadonlyStore<TabSnapshot>>>({});
const emptySnapshot = createStore<TabSnapshot | undefined>(undefined);

let closed: ClosedTab[] = [];
let chosenTab: string | undefined;
const loadedNotes = new Map<string, string>();

/** Carets read back at launch or handed over by a jot, each consumed once by the session that mounts. */
const restored = new Map<string, number>();

const handles = new Map<string, TabHandles>();
const refreshers = new Map<string, () => Promise<void>>();

export function getTabState() {
  return tabs.state;
}

/**
 * Write the open set to `localStorage`.
 *
 * Carets are read off the live sessions here rather than tracked as they move:
 * `getCaretSourceOffset` serializes a throwaway clone, far too much per
 * keystroke and nothing at all per open or quit.
 */
export function persistTabs() {
  const carets: Record<string, number> = {};

  for (const tab of getTabState().tabs) {
    const { id } = tab;
    const caret = handles.get(id)?.getCaret() ?? restored.get(id) ?? -1;

    if (caret >= 0) {
      carets[id] = caret;
    }
  }

  // Drafts are not restored, and the active id lands where closing them would.
  const persisted = closeDrafts(getTabState());

  localStorage.setItem(
    STORAGE_KEY,
    serializeTabs({
      activeId: persisted.activeId,
      carets,
      tabs: persisted.tabs,
    })
  );
}

function setState(next: TabState) {
  if (next.activeId === tabs.state.activeId && next.tabs === tabs.state.tabs) {
    return;
  }

  if (next.activeId !== chosenTab) {
    chosenTab = undefined;
  }

  // A tab that left takes both with it. Doing this here rather than at each
  // call site is what covers `openTab` replacing the active tab, where a
  // survivor would let the bars read a destroyed session.
  const open = new Set(next.tabs.map((tab) => tab.id));

  for (const id of loadedNotes.keys()) {
    if (!open.has(id)) {
      loadedNotes.delete(id);
    }
  }

  for (const id of handles.keys()) {
    if (!open.has(id)) {
      handles.delete(id);
    }
  }

  const dropped = Object.keys(snapshots.state).some((id) => !open.has(id));

  batch(() => {
    if (dropped) {
      snapshots.setState((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([id]) => open.has(id)))
      );
    }

    tabs.setState(() => next);
  });

  try {
    persistTabs();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not remember tabs",
      type: "error",
    });
  }
}

/**
 * Reopen last session's tabs, reporting whether any came back. A path that no
 * longer reads closes itself once its session tries it, so nothing is checked
 * against disk here.
 */
export function restoreTabs() {
  const parsed = readStored(
    STORAGE_KEY,
    PersistedTabsSchema,
    "could not read tabs"
  );

  if (parsed === undefined || parsed.tabs.length === 0) {
    return false;
  }

  const { activeId, carets, tabs: tabList } = parsed;

  for (const [id, caret] of Object.entries(carets)) {
    restored.set(id, caret);
  }

  const [first] = tabList;

  setState({
    activeId: tabList.some((tab) => tab.id === activeId)
      ? activeId
      : (first?.id ?? ""),
    tabs: tabList,
  });

  return true;
}

function applyTabClassifications(
  open: Tab[],
  classified: PendingOpen[],
  notesDir: string
) {
  const state = getTabState();
  const targets = new Map<string, PendingOpen>();
  const currentTabs = new Map(state.tabs.map((tab) => [tab.id, tab]));

  for (const [index, tab] of open.entries()) {
    const target = classified[index];
    const current = currentTabs.get(tab.id);

    // A tab that moved while the classifier answered keeps where it went.
    if (
      target !== undefined &&
      current?.kind === tab.kind &&
      current.path === tab.path &&
      current.openingNotesDir === tab.openingNotesDir
    ) {
      targets.set(tab.id, target);
    }
  }

  const next = reclassifyTabFiles(state, targets, notesDir);

  for (const tab of next.tabs) {
    if (currentTabs.get(tab.id)?.kind === tab.kind) {
      continue;
    }

    const caret = handles.get(tab.id)?.getCaret();

    // A kind change remounts the session even though the tab keeps its ID.
    handles.delete(tab.id);

    if (caret !== undefined && caret >= 0) {
      restored.set(tab.id, caret);
    }
  }

  setState(next);
}

/** Install the library and follow the files classified by that same switch. */
export async function switchTabLibrary(
  previousDir: string,
  install: (
    paths: string[]
  ) => Promise<{ directory: string; files: PendingOpen[] }>
): Promise<string> {
  const open = getTabState().tabs.filter((tab) => tab.kind !== "draft");

  const { directory, files } = await install(
    open.map((tab) => tabFullPath(tab, previousDir))
  );

  applyTabClassifications(open, files, directory);

  return directory;
}

/**
 * Make every open tab what its file is today. `notesDir` is the folder the
 * unscoped note tabs' paths are relative to. Scoped notes keep their file
 * identity until the classifier sets their new relative path and directory.
 */
export async function reclassifyTabs(
  classify: (paths: string[]) => Promise<PendingOpen[]>,
  notesDir: string,
  currentNotesDir = notesDir
) {
  const open = getTabState().tabs.filter((tab) => tab.kind !== "draft");

  if (open.length === 0) {
    return;
  }

  const classified = await classify(
    open.map((tab) => tabFullPath(tab, notesDir))
  );

  applyTabClassifications(open, classified, currentNotesDir);
}

/**
 * The caret this tab was left at. Reading does not consume, because the only
 * caller reads during render and `StrictMode` invokes that twice: consuming on
 * the first pass would hand the second pass nothing.
 */
export function restoredCaret(id: string) {
  return restored.get(id);
}

/** Drop it once the session has mounted, so a later reload starts clean. */
export function clearRestoredCaret(id: string) {
  restored.delete(id);
}

/** Whether a session has mounted for this tab, so the workspace keeps it mounted. */
export function hasTabSnapshot(id: string) {
  return snapshots.state[id] !== undefined;
}

export function useTabState() {
  return useSelector(tabs);
}

export function getTabSnapshot(id: string) {
  return snapshots.state[id]?.state;
}

export function useTabSnapshot(id: string) {
  const source = useSelector(snapshots, (all) => all[id]);

  return useSelector<TabSnapshot | undefined>(source ?? emptySnapshot);
}

export function getTabHandles(id: string) {
  return handles.get(id);
}

/** Nothing subscribes, so this does not emit. */
export function registerTabHandles(id: string, next: TabHandles) {
  handles.set(id, next);
}

/**
 * How a tab re-reads its file when the disk may have changed. The latest
 * registration wins, and releasing an older one leaves the newer in place.
 */
export function registerTabRefresh(id: string, refresh: () => Promise<void>) {
  refreshers.set(id, refresh);

  return () => {
    if (refreshers.get(id) === refresh) {
      refreshers.delete(id);
    }
  };
}

/** Ask every open tab that `holds` matches to re-read its file. */
export function refreshTabs(holds: (tab: Tab) => boolean) {
  for (const tab of getTabState().tabs) {
    if (holds(tab)) {
      void refreshers.get(tab.id)?.();
    }
  }
}

export function registerTabSnapshot(
  id: string,
  snapshot: ReadonlyStore<TabSnapshot>
) {
  snapshots.setState((prev) => ({ ...prev, [id]: snapshot }));

  return () => {
    if (snapshots.state[id] !== snapshot) {
      return;
    }

    snapshots.setState((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id))
    );
  };
}

/**
 * A tab's id, minted here rather than in `tab.ts` so the list algebra stays
 * pure and its spec can assert against literal ids.
 */
function newTab(kind: Tab["kind"], path: string): Tab {
  return { id: crypto.randomUUID(), kind, path };
}

function rememberChosenTab() {
  const tab = getTabState().tabs.find((entry) => entry.id === chosenTab);
  const notesDir = tab === undefined ? undefined : loadedNotes.get(tab.id);

  if (tab?.kind === "note" && notesDir !== undefined) {
    chosenTab = undefined;
    rememberNote(notesDir, tab.path);
  }
}

/** Complete a deliberate opening only after its document and stored review loaded. */
export function registerLoadedNote(id: string, notesDir: string): () => void {
  loadedNotes.set(id, notesDir);
  rememberChosenTab();

  return () => {
    loadedNotes.delete(id);
  };
}

/** A failed read cannot turn a later automatic refresh into a visit. */
export function cancelNoteVisit(id: string): void {
  loadedNotes.delete(id);

  if (chosenTab === id) {
    chosenTab = undefined;
  }
}

function chooseActiveTab() {
  chosenTab = getTabState().activeId;
  rememberChosenTab();
}

export function openTab(kind: Tab["kind"], path: string, inNewTab = false) {
  setState(openInList(getTabState(), newTab(kind, path), inNewTab));
  chooseActiveTab();
}

export function openNote(
  path: string,
  inNewTab = false,
  openingNotesDir?: string
) {
  if (openingNotesDir === undefined) {
    openTab("note", path, inNewTab);

    return;
  }

  setState(
    openInList(
      getTabState(),
      { ...newTab("note", path), openingNotesDir },
      inNewTab
    )
  );
  chooseActiveTab();
}

/** Open a note in a new tab with its caret at `caret`, an offset into its markdown. */
export function openNoteAtCaret(
  kind: "note" | "external",
  path: string,
  caret: number,
  openingNotesDir?: string
) {
  const tab = newTab(kind, path);

  if (openingNotesDir !== undefined) {
    tab.openingNotesDir = openingNotesDir;
  }

  const current = getTabState();
  const next = openInList(current, tab, true);
  const editor = handles.get(next.activeId);

  if (editor?.setCaret === undefined) {
    restored.set(next.activeId, caret);
  } else {
    editor.setCaret(caret);

    if (current.activeId === next.activeId) {
      editor.focus();
    }
  }

  setState(next);
  chooseActiveTab();
}

export function openDraft() {
  openTab("draft", "", true);
}

export function closeTab(id: string) {
  const index = getTabState().tabs.findIndex((entry) => entry.id === id);
  const tab = getTabState().tabs[index];

  // A draft leaves nothing behind, so there is nothing to reopen.
  if (tab !== undefined && tab.kind !== "draft") {
    closed = pushClosed(closed, tab, index);
  }

  setState(closeInList(getTabState(), id));
}

/** Close the tab holding a note path, if one is open. */
export function closeNoteTab(path: string) {
  const open = getTabState().tabs.find(
    (tab) => tab.kind === "note" && tab.path === path
  );

  if (open !== undefined) {
    closeTab(open.id);
  }
}

/** Put back the most recently closed tab, in the slot it came out of. */
export function reopenTab() {
  const [entry, ...rest] = closed;

  if (entry === undefined) {
    return;
  }

  closed = rest;
  setState(openTabAt(getTabState(), entry.tab, entry.index));
  chooseActiveTab();
}

/** Close every tab but `id`, which becomes active. */
export function closeOtherTabs(id: string) {
  const keep = getTabState().tabs.find((tab) => tab.id === id);

  if (keep === undefined) {
    return;
  }

  // Rightmost first, so the leftmost ends up on top and reopening walks back
  // left to right into a strip that regrows under it.
  for (const [index, tab] of [...getTabState().tabs.entries()].toReversed()) {
    if (tab.id !== id) {
      closed = pushClosed(closed, tab, index);
    }
  }

  setState({ activeId: id, tabs: [keep] });
}

/** Close everything to the right of `id`. */
export function closeTabsAfter(id: string) {
  const index = getTabState().tabs.findIndex((tab) => tab.id === id);

  if (index === -1) {
    return;
  }

  const kept = getTabState().tabs.slice(0, index + 1);

  const active = kept.some((tab) => tab.id === getTabState().activeId)
    ? getTabState().activeId
    : id;

  for (const [offset, tab] of [
    ...getTabState()
      .tabs.slice(index + 1)
      .entries(),
  ].toReversed()) {
    closed = pushClosed(closed, tab, index + 1 + offset);
  }

  setState({ activeId: active, tabs: kept });
}

export function moveTab(id: string, index: number) {
  setState(moveTabTo(getTabState(), id, index));
}

/** Show a tab without recording a visit. */
export function showTab(id: string): void {
  setState({ activeId: id, tabs: getTabState().tabs });
}

export function activateTab(id: string) {
  showTab(id);
  chooseActiveTab();
}

/** Follow a tab whose save gave it a new path: a rename, a move, or a draft's first file. */
export function renameTab(id: string, to: string, notesDir: string) {
  const previous = getTabState().tabs.find((tab) => tab.id === id);
  setState(replaceNotePath(getTabState(), id, to));

  if (previous?.kind === "draft" && getTabState().activeId === id) {
    chosenTab = undefined;
    rememberNote(notesDir, to);
  }
}

/** Edit metadata through the note that owns the live document. */
export async function changeNoteMetadata(
  path: string,
  edit: FrontmatterEdit
): Promise<void> {
  const tab = tabs.state.tabs.find(
    (entry) => entry.path === path && entry.kind === "note"
  );

  const apply =
    tab === undefined ? undefined : handles.get(tab.id)?.editMetadata;

  if (apply === undefined) {
    throw new Error("The note is still opening");
  }

  await apply(edit);
}

import { Debouncer } from "@tanstack/react-pacer";
import { createStore } from "@tanstack/react-store";
import pLimit from "p-limit";

import { FileError } from "@/core/errors";
import { ExpectedError } from "@/core/expected-error";
import { composeNote, parseNote, updateFrontmatter } from "@/core/frontmatter";
import type { FrontmatterEdit } from "@/core/frontmatter";
import { mergeDocuments } from "@/core/merge";
import { resolveTitle } from "@/core/notes";
import { FILE_SETTLE_MS } from "@/core/settle";
import type { ConflictStash } from "@/data/conflict-stash";
import { logIfUnexpected, reasonOf } from "@/lib/ui/failure";
import type { SaveName } from "@/server/adapters/bindings";

import { createNoteDocument } from "./note-document";
import type { DocumentEdit } from "./note-document";

const BODY_EDIT: DocumentEdit = { titleEdited: false };

export type SaveStatus = "conflict" | "dirty" | "failed" | "saved";

export type PathChange =
  | { kind: "move"; folder: string }
  | { kind: "retitle"; title: string };

export interface EditorContent {
  content: string;
  mode: "body" | "document";
}

interface FileContent {
  content: string;
  revision: string;
  updatedAt: Date;
}

interface SaveReceipt {
  path: string;
  revision: string;
  updatedAt: Date;
}

/** What a write did: published at the revision sent, or refused with the file now on disk. */
export type SaveOutcome =
  | { kind: "committed"; receipt: SaveReceipt }
  | { kind: "conflict"; file: FileContent };

export interface PersistencePorts {
  changePath: (
    path: string,
    change: { kind: "move"; folder: string }
  ) => Promise<{ path: string; file: FileContent }>;
  clearStash: (path: string) => Promise<void>;
  onCleanFileMissing?: () => void;
  onPathChanged: (to: string) => void;
  /** The file at `path` now. Rejects with a `not-found` `FileError` when nothing is there. */
  read: (path: string) => Promise<FileContent>;
  stash: (path: string, stash: ConflictStash) => Promise<void>;
  write: (
    path: string,
    content: string,
    name: SaveName | null,
    expected: string
  ) => Promise<SaveOutcome>;
}

interface PersistenceState {
  base: FileContent;
  changedAgain: boolean;
  edits: number;
  missing: boolean;
  path: string;
  pendingPaths: number;
  reason: string | undefined;
  sourceMode: boolean;
  status: SaveStatus;
  theirs: FileContent | undefined;
  /** Why the newest read failed for a reason other than a missing file. */
  unreadable: string | undefined;
  updatedAt: Date;
  writing: boolean;
}

export type NotePersistence = ReturnType<typeof createNotePersistence>;

type DocumentListener = (
  content: string,
  selection: { anchor: number; head: number } | undefined,
  sourceMode: boolean,
  /** The replacement applies the file as read from disk, which nobody typed. */
  fromDisk: boolean
) => void;

function refused() {
  return new ExpectedError("This note needs review before it can move");
}

/** A session's document and ordered writes; save receipts never edit its history. */
export function createNotePersistence(
  initial: FileContent & {
    path: string;
    stash?: ConflictStash;
  },
  ports: PersistencePorts
) {
  const resumed = initial.stash;
  let documentListener: DocumentListener | undefined;

  const document = createNoteDocument(
    resumed?.ours ?? initial.content,
    initial.path.split("/").at(-1) ?? initial.path,
    () => {
      changed();
    }
  );

  // A resumed review starts at its stored base and timestamp, so the file on
  // disk arrives as a newer observation and is combined or held again.
  const state = createStore<PersistenceState>({
    base: resumed?.base ?? {
      content: initial.content,
      revision: initial.revision,
      updatedAt: initial.updatedAt,
    },
    changedAgain: false,
    edits: resumed === undefined ? 0 : 1,
    missing: false,
    path: initial.path,
    pendingPaths: 0,
    reason: undefined,
    sourceMode: false,
    status: resumed === undefined ? "saved" : "dirty",
    theirs: undefined,
    unreadable: undefined,
    updatedAt: resumed?.base.updatedAt ?? initial.updatedAt,
    writing: false,
  });

  const store = createStore(() => {
    const current = state.get();

    return {
      base: current.base,
      changedAgain: current.changedAgain,
      content: document.content(),
      missing: current.missing,
      path: current.path,
      pendingPaths: current.pendingPaths,
      reason: current.reason,
      sourceMode: current.sourceMode,
      status: current.status,
      theirs: current.theirs,
      unreadable: current.unreadable,
      updatedAt: current.updatedAt,
      writing: current.writing,
    };
  });

  const snapshot = createStore(() => {
    const current = store.get();
    const parsed = parseNote(current.content);

    return {
      pinned: parsed.frontmatter.pinned,
      reason: current.reason,
      sourceMode: current.sourceMode,
      status: current.status,
      tags: parsed.frontmatter.tags,
      title: resolveTitle(current.path, parsed.body, parsed.frontmatter.title),
    };
  });

  let observation:
    | ({ ticket: number } & (
        | { kind: "file"; file: FileContent }
        | { kind: "missing" }
      ))
    | undefined;

  // Every read takes a ticket, and a path change or disposal takes one too, so
  // only the newest read of the current path is ever reconciled.
  let latest = 0;
  let settling = 0;
  let owners = 0;
  let edits = resumed === undefined ? 0 : 1;
  let savedEdits = 0;
  let savedName = document.nameId();
  let stashedAt = resumed === undefined ? undefined : initial.path;
  /** Copies a relocation left at old paths, kept until each clear succeeds. */
  const staleStashes = new Set<string>();
  /** Run after every queued write and path change, whichever way they settled. */
  const enqueue = pLimit(1);

  const inConflict = () => state.state.status === "conflict";

  const changed = () => {
    edits += 1;

    if (inConflict()) {
      state.setState((previous) => ({ ...previous, edits }));

      return;
    }

    // A keystroke keeps `failed`, or its alert would leave on the first one
    // and return after the pause, moving the note under the caret each time.
    state.setState((previous) =>
      previous.status === "failed"
        ? { ...previous, edits }
        : { ...previous, edits, reason: undefined, status: "dirty" }
    );
    debouncer.maybeExecute();
  };

  const followPath = (receipt: SaveReceipt) => {
    const from = state.state.path;
    state.setState((previous) => ({
      ...previous,
      path: receipt.path,
      updatedAt: receipt.updatedAt,
    }));

    if (from !== receipt.path) {
      latest += 1;
      ports.onPathChanged(receipt.path);
    }
  };

  const clearStaleStashes = async () => {
    await Promise.all(
      [...staleStashes].map(async (path) => {
        try {
          await ports.clearStash(path);
          staleStashes.delete(path);
        } catch {
          // Kept for the next try; the port logged the reason.
        }
      })
    );
  };

  const stashOurs = async () => {
    const { path } = state.state;

    try {
      await ports.stash(path, {
        base: state.state.base,
        ours: document.content(),
      });

      // A copy that landed after the tab moved is stale on arrival.
      if (state.state.path === path) {
        stashedAt = path;
      } else {
        staleStashes.add(path);
      }

      state.setState((previous) => ({ ...previous, reason: undefined }));
      await clearStaleStashes();

      return true;
    } catch (error) {
      logIfUnexpected("could not keep a copy of the edits", error);
      state.setState((previous) => ({
        ...previous,
        reason: reasonOf(error),
      }));

      return false;
    }
  };

  const clearStash = async () => {
    if (stashedAt !== undefined) {
      try {
        await ports.clearStash(stashedAt);
        stashedAt = undefined;
      } catch {
        // Left set so the next save tries again; the port logged the reason.
      }
    }

    await clearStaleStashes();
  };

  /** Take the path the tab now holds for the same file, after the notes folder moved under it. Answers whether the path changed. */
  const relocate = async (path: string) => {
    // Queued behind writes: a receipt for the old path would put it back.
    const run = async () => {
      if (path === state.state.path) {
        return false;
      }

      // A read in flight asked about the old path.
      latest += 1;
      state.setState((previous) => ({ ...previous, path }));

      if (!inConflict()) {
        return true;
      }

      // The stored review is keyed by path. The new copy lands before the old
      // one goes, so there is one on disk throughout.
      if (stashedAt !== undefined) {
        staleStashes.add(stashedAt);
      }

      staleStashes.delete(path);
      await stashOurs();

      return true;
    };

    return await enqueue(run);
  };

  const write = async () => {
    if (state.state.missing || inConflict()) {
      return;
    }

    if (edits <= savedEdits) {
      await clearStash();

      return;
    }

    const sentEdits = edits;
    const sentName = document.nameId();
    const content = document.content();
    const name = sentName === savedName ? null : document.naming();
    state.setState((previous) => ({ ...previous, writing: true }));

    try {
      const outcome = await ports.write(
        state.state.path,
        content,
        name,
        state.state.base.revision
      );

      if (outcome.kind === "conflict") {
        state.setState((previous) => ({
          ...previous,
          reason: undefined,
          status: "dirty",
          writing: false,
        }));
        absorb(outcome.file);

        return;
      }

      const { receipt } = outcome;
      document.acknowledgeName(
        sentName,
        receipt.path.split("/").at(-1) ?? receipt.path
      );
      savedName = sentName;
      state.setState((previous) => ({
        ...previous,
        base: {
          content,
          revision: receipt.revision,
          updatedAt: receipt.updatedAt,
        },
      }));
      followPath(receipt);
      savedEdits = sentEdits;
      state.setState((previous) => ({
        ...previous,
        reason: undefined,
        status: edits > savedEdits ? "dirty" : "saved",
        writing: false,
      }));
      await clearStash();
    } catch (error) {
      logIfUnexpected("could not save the note", error);
      state.setState((previous) => ({
        ...previous,
        reason: reasonOf(error),
        status: "failed",
        writing: false,
      }));
      throw error;
    } finally {
      reconcileFile();
    }
  };

  const tryWrite = async () => {
    try {
      await write();

      return true;
    } catch {
      return false;
    }
  };

  const save = async () => await enqueue(tryWrite);

  const debouncer = new Debouncer(
    () => {
      void save();
    },
    { wait: 800 }
  );

  const edit = (content: EditorContent, details: DocumentEdit = BODY_EDIT) => {
    const full =
      content.mode === "document"
        ? content.content
        : composeNote(parseNote(document.content()).raw, content.content);

    document.edit(full, details);
    changed();
  };

  const changePath = async (change: PathChange) => {
    debouncer.cancel();

    if (change.kind === "retitle") {
      document.rename(change.title);
      changed();
      documentListener?.(
        document.content(),
        undefined,
        state.state.sourceMode,
        false
      );
      debouncer.cancel();
      await enqueue(write);

      return;
    }

    state.setState((previous) => ({
      ...previous,
      pendingPaths: previous.pendingPaths + 1,
    }));

    const run = async () => {
      try {
        if (state.state.missing) {
          throw new ExpectedError("No such file");
        }

        if (inConflict()) {
          throw refused();
        }

        await write();

        if (inConflict()) {
          throw refused();
        }

        const receipt = await ports.changePath(state.state.path, change);
        state.setState((previous) => ({ ...previous, base: receipt.file }));
        followPath({
          path: receipt.path,
          revision: receipt.file.revision,
          updatedAt: receipt.file.updatedAt,
        });
      } finally {
        state.setState((previous) => ({
          ...previous,
          pendingPaths: previous.pendingPaths - 1,
        }));
        reconcileFile();
      }
    };

    await enqueue(run);
  };

  const flush = async () => {
    debouncer.cancel();

    while (!inConflict()) {
      // oxlint-disable-next-line no-await-in-loop -- quit must drain edits that arrived during the preceding write
      if (!(await save())) {
        return false;
      }

      if (state.state.missing || edits <= savedEdits) {
        return true;
      }
    }

    return await stashOurs();
  };

  const applyHistory = (direction: "undo" | "redo", execute = true) => {
    if (!execute) {
      return direction === "undo" ? document.canUndo() : document.canRedo();
    }

    if (!document[direction]()) {
      return false;
    }

    changed();
    documentListener?.(
      document.content(),
      document.selection(),
      state.state.sourceMode,
      false
    );

    return true;
  };

  const replaceDocument = (content: string, fromDisk: boolean) => {
    document.replace(content, fromDisk);
    documentListener?.(
      document.content(),
      undefined,
      state.state.sourceMode,
      fromDisk
    );
  };

  const absorb = (file: FileContent) => {
    const current = state.state;

    if (current.status === "saved") {
      replaceDocument(file.content, true);
      state.setState((previous) => ({
        ...previous,
        base: file,
        missing: false,
        updatedAt: file.updatedAt,
      }));

      return;
    }

    if (inConflict() && file.revision === current.theirs?.revision) {
      state.setState((previous) => ({
        ...previous,
        missing: false,
        updatedAt: file.updatedAt,
      }));

      return;
    }

    const merge = mergeDocuments(
      document.content(),
      current.base.content,
      file.content
    );

    if (merge.kind === "merged") {
      replaceDocument(merge.content, true);
      edits += 1;
      state.setState((previous) => ({
        ...previous,
        base: file,
        changedAgain: false,
        edits,
        missing: false,
        reason: previous.status === "failed" ? previous.reason : undefined,
        status: previous.status === "failed" ? "failed" : "dirty",
        theirs: undefined,
        updatedAt: file.updatedAt,
      }));
      debouncer.maybeExecute();

      return;
    }

    const again = inConflict();
    debouncer.cancel();
    state.setState((previous) => ({
      ...previous,
      changedAgain: again,
      missing: false,
      status: "conflict",
      theirs: file,
      updatedAt: file.updatedAt,
    }));

    if (!again) {
      void stashOurs();
    }
  };

  const reconcileContent = (file: FileContent) => {
    const current = state.state;
    const newer = file.updatedAt.getTime() > current.updatedAt.getTime();

    if (file.revision !== current.base.revision && newer) {
      absorb(file);

      return;
    }

    if (!(current.missing || newer)) {
      return;
    }

    state.setState((previous) => ({
      ...previous,
      missing: false,
      updatedAt: newer ? file.updatedAt : previous.updatedAt,
    }));
  };

  const reconcileFile = () => {
    if (
      observation === undefined ||
      state.state.pendingPaths !== 0 ||
      state.state.writing
    ) {
      return;
    }

    const read = observation;
    observation = undefined;

    if (read.ticket !== latest) {
      return;
    }

    if (read.kind === "file") {
      reconcileContent(read.file);

      return;
    }

    if (state.state.missing) {
      return;
    }

    const clean = state.state.status === "saved";
    state.setState((previous) => ({ ...previous, missing: true }));

    if (clean) {
      ports.onCleanFileMissing?.();
    }
  };

  const observe = async (path: string) => {
    try {
      return { file: await ports.read(path), kind: "file" } as const;
    } catch (error) {
      logIfUnexpected("could not read the note", error);

      return error instanceof FileError && error.kind === "not-found"
        ? ({ kind: "missing" } as const)
        : ({ kind: "failed", reason: reasonOf(error) } as const);
    }
  };

  const settle = async () => {
    // An autosave refused mid-write would combine with what it found. Put off
    // once per run of changes, so a file that never rests cannot hold it back.
    if (settling === 0 && state.state.status === "dirty") {
      debouncer.maybeExecute();
    }

    const settled = Promise.withResolvers<undefined>();
    settling += 1;
    setTimeout(settled.resolve, FILE_SETTLE_MS);
    await settled.promise;
    settling -= 1;
  };

  /**
   * Take in what is on disk now. Unsaved edits and a missing file wait for the
   * file to settle first, and a later refresh starts that wait over.
   */
  const refresh = async () => {
    const { path, status } = state.state;

    if (path === "") {
      return;
    }

    latest += 1;
    const ticket = latest;
    const early = status === "saved" ? await observe(path) : undefined;

    if (ticket !== latest) {
      return;
    }

    const unsettled = early === undefined || early.kind === "missing";

    if (unsettled) {
      await settle();
    }

    if (ticket !== latest) {
      return;
    }

    const read = unsettled ? await observe(path) : early;

    if (ticket !== latest) {
      return;
    }

    state.setState((previous) => ({
      ...previous,
      unreadable: read.kind === "failed" ? read.reason : undefined,
    }));

    if (read.kind === "failed") {
      return;
    }

    observation = { ...read, ticket };
    reconcileFile();
  };

  const resolve = async (content: string) => {
    const { theirs } = state.state;

    if (!inConflict() || theirs === undefined) {
      throw new ExpectedError("Nothing to review");
    }

    replaceDocument(content, false);
    edits += 1;
    state.setState((previous) => ({
      ...previous,
      base: theirs,
      changedAgain: false,
      edits,
      reason: undefined,
      status: "dirty",
      theirs: undefined,
    }));

    return await save();
  };

  const editMetadata = async (change: FrontmatterEdit) => {
    const next = updateFrontmatter(document.content(), change);
    document.edit(next, { separate: true, titleEdited: false });
    changed();
    documentListener?.(
      document.content(),
      undefined,
      state.state.sourceMode,
      false
    );

    if (!(await flush())) {
      throw new ExpectedError(
        state.state.reason ?? "The note could not be saved"
      );
    }
  };

  return {
    applyHistory,
    changePath,
    deferSelection: document.deferSelection,
    edit,
    editMetadata,
    flush,
    /** Hear every document replacement the session did not type, until the returned unsubscribe runs. */
    onDocumentChanged: (listener: DocumentListener) => {
      documentListener = listener;

      return () => {
        if (documentListener === listener) {
          documentListener = undefined;
        }
      };
    },
    /** Re-read the committed path; a failed read never rejects, and only the newest read counts. */
    refresh,
    relocate,
    resolve,
    retain: () => {
      owners += 1;

      // Armed here, not at construction: React can build an instance it never
      // retains, and nothing would release it to cancel the save.
      if (edits > savedEdits) {
        debouncer.maybeExecute();
      }

      return async () => {
        owners -= 1;

        try {
          await flush();
        } finally {
          if (owners === 0) {
            latest += 1;
            debouncer.cancel();
            document.destroy();
          }
        }
      };
    },
    save,
    setSourceMode: (sourceMode: boolean) => {
      state.setState((current) => ({ ...current, sourceMode }));
    },
    snapshot,
    sourceEditor: document.editor,
    store,
  };
}

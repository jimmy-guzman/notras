import {
  QueryObserver,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { NotifyOnChangeProps } from "@tanstack/react-query";
import { convertFileSrc } from "@tauri-apps/api/core";
import { cn } from "cn";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

import type { EditorHandle } from "@/components/editor/editor";
import { Editor } from "@/components/editor/editor";
import type { WatchEmbed } from "@/components/editor/embed";
import type { FindHandle } from "@/components/editor/find";
import type {
  DocumentEdit,
  SelectionReader,
} from "@/components/editor/note-document";
import { createNotePersistence } from "@/components/editor/note-persistence";
import type { SaveOutcome } from "@/components/editor/note-persistence";
import type { SourceEditorHandle } from "@/components/editor/source-editor";
import { SourceEditor } from "@/components/editor/source-editor";
import { useAutosave } from "@/components/editor/use-autosave";
import type { SaveStatus } from "@/components/editor/use-autosave";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { FileError } from "@/core/errors";
import { parseNote } from "@/core/frontmatter";
import {
  bareDestination,
  foldPath,
  hasScheme,
  isCsvPath,
  isImageName,
  isRelativeDestination,
  linkResolver,
} from "@/core/links";
import { noteTitle, wikilinkParts } from "@/core/notes";
import { clearConflictStash, stashConflict } from "@/data/conflict-stash";
import type { ConflictStash } from "@/data/conflict-stash";
import { createNote } from "@/data/create-note";
import { writeExternalNote } from "@/data/external-note";
import { moveNote } from "@/data/move-note";
import { openCode } from "@/data/open-code";
import { openExternalFile } from "@/data/open-external-file";
import { openLinkedFile } from "@/data/open-linked-file";
import { noteQueries, notesDirQuery, tabOpeningQuery } from "@/data/queries";
import { readSessionFile } from "@/data/read-session-file";
import type { SessionFile } from "@/data/read-session-file";
import { resolveExternalLink } from "@/data/resolve-external-link";
import { resolveLinkedFile } from "@/data/resolve-linked-file";
import { saveNote } from "@/data/save-note";
import { logBestEffort } from "@/lib/best-effort-log";
import { exportPdf } from "@/lib/export-pdf";
import { externalImageVersion, imageVersion } from "@/lib/image-reloads";
import { renameRecentNote } from "@/lib/recent-notes";
import {
  activateTab,
  cancelNoteVisit,
  clearRestoredCaret,
  closeTab,
  getTabHandles,
  getTabState,
  openNote,
  openTab,
  registerLoadedNote,
  registerTabHandles,
  registerTabRefresh,
  registerTabSnapshot,
  renameTab,
  restoredCaret,
} from "@/lib/tabs/store";
import type { Tab } from "@/lib/tabs/tab";
import { fileKind, tabButtonId, tabPanelId } from "@/lib/tabs/tab";
import { reasonOf } from "@/lib/ui/failure";
import { isFindBarShown, noteFind, useNoteFind } from "@/lib/ui/find";
import { noteBrowserHasFocus, useNoteBrowser } from "@/lib/ui/note-browser";
import {
  notePanelHasFocus,
  useNotePanel,
  useOutlineHost,
} from "@/lib/ui/note-panel";
import { focusGraph, hideGraph, useGraphMode } from "@/lib/ui/view";
import { decodeAttachmentPath } from "@/lib/utils/attachments";
import type { LinkTarget, OpenKind } from "@/server/adapters/bindings";

import { codeLanguage } from "./code-language";
import { ConflictReview } from "./conflict-review";
import { UnreadableFile } from "./unreadable-file";

function bodyPrefix(raw: string) {
  return raw.length - parseNote(raw).body.length;
}

interface SessionAlertsProps {
  missing: boolean;
  onRetry: () => void;
  onReview: () => void;
  reason: string | undefined;
  reviewButton: RefObject<HTMLButtonElement | null>;
  status: SaveStatus;
}

/** The pane's standing alerts, in the note's column and above its scroller. */
function SessionAlerts({
  missing,
  onRetry,
  onReview,
  reason,
  reviewButton,
  status,
}: SessionAlertsProps) {
  const failed = status === "failed";
  const conflict = status === "conflict";

  if (!(missing || failed || conflict)) {
    return null;
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl shrink-0 flex-col gap-4 px-6 pt-6">
      {missing ? (
        <Alert variant="destructive">
          <AlertTitle>this file is gone</AlertTitle>
          <AlertDescription>
            Nothing here is being saved, so copy what you need.
          </AlertDescription>
        </Alert>
      ) : null}
      {failed ? (
        <Alert variant="destructive">
          <AlertTitle>this note could not be saved</AlertTitle>
          <AlertDescription>{reason}</AlertDescription>
          <AlertAction>
            <Button onClick={onRetry} size="sm" variant="outline">
              retry
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {conflict ? (
        <Alert variant="destructive">
          <AlertTitle>this note changed on disk</AlertTitle>
          <AlertDescription>
            Your unsaved edits overlap the change, so nothing saves until you
            review them.
            {reason === undefined ? null : ` ${reason}`}
          </AlertDescription>
          <AlertAction>
            <Button
              onClick={onReview}
              ref={reviewButton}
              size="sm"
              variant="outline"
            >
              review
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
    </div>
  );
}

/** A fence longer than the highlighter's window is colored only near the viewport, so the print reveals it first. */
async function exportRevealed(
  editor: EditorHandle,
  name: string,
  title: string
) {
  const windowSyntax = editor.revealSyntax();

  try {
    return await exportPdf(editor.surface(), name, title);
  } finally {
    windowSyntax();
  }
}

interface SessionBufferProps {
  active: boolean;
  file: SessionFile;
  stash: ConflictStash | null;
  tab: Tab;
}

const WEB_SCHEME = /^https?:/iu;

// A drive letter reads as a one-letter scheme, so it is caught before the scheme check.
const ABSOLUTE_PATH = /^(?:\/|[a-z]:[\\/])/iu;

/** What redraws an embed: a new read, or a failed one. */
const EMBED_CHANGES: NotifyOnChangeProps = ["data", "error"];

function releaseNothing() {
  // An external file's embed watches nothing.
}

/** An external file sits outside the library its titles resolve against. */
const externalEmbed: WatchEmbed = (_title, show) => {
  show({ failure: "Embeds show in library notes only" });

  return releaseNothing;
};

/**
 * A relative image resolves against the file that holds it, the way a link
 * does. A web image is refused before it loads, since loading one tells its
 * host the note was opened. Another source with a scheme passes through for
 * the webview to judge. A note's image loads through the asset protocol under
 * the notes dir, and one that climbs out or names a part a library path
 * refuses never loads. Its URL carries a version once its file is reported
 * changed, since the webview serves a URL it has loaded from its cache and the
 * asset protocol reads only the path. An external file's image goes to the
 * `external-image` scheme with the document and the source, and Rust resolves
 * the pair on each request. Its version changes whenever the window comes back,
 * since nothing watches outside the library. A load that fails means no image
 * the webview can draw is there.
 */
function imageSrc(src: string, kind: OpenKind, from: string, notesDir: string) {
  const path = decodeAttachmentPath(src);
  const missing = `No image is at ${path}`;

  if (path === "") {
    return { failure: "This image has no path", src: null };
  }

  if (WEB_SCHEME.test(src)) {
    return { failure: "Images from the web do not load", src: null };
  }

  if (ABSOLUTE_PATH.test(src)) {
    return { failure: `${path} is an absolute path`, src: null };
  }

  if (!isRelativeDestination(src)) {
    return { failure: missing, src: hasScheme(src) ? src : null };
  }

  if (kind === "external") {
    const version = externalImageVersion();
    const query = new URLSearchParams({ doc: from, src: path });
    const image = `${convertFileSrc("", "external-image")}?${query}`;

    return {
      failure: missing,
      src: version === 0 ? image : `${image}&v=${version}`,
    };
  }

  const folded = foldPath(path, from);

  if ("path" in folded) {
    const version = imageVersion(folded.path);
    const asset = convertFileSrc(`${notesDir}/${folded.path}`);

    return {
      failure: missing,
      src: version === 0 ? asset : `${asset}?v=${version}`,
    };
  }

  return {
    failure:
      folded.refused === "climb"
        ? `${path} climbs out of the notes folder`
        : String.raw`Image path parts cannot contain \ or :, or start with a dot`,
    src: null,
  };
}

const EMPTY_DRAFT: SessionFile = {
  content: "",
  revision: "",
  updatedAt: new Date(0),
};

/** Whitespace alone is nothing typed, so it creates no file and counts as saved at no path. */
async function createDraftFile(content: string): Promise<SaveOutcome> {
  if (content.trim() === "") {
    return {
      kind: "committed",
      receipt: { path: "", revision: "", updatedAt: new Date(0) },
    };
  }

  return { kind: "committed", receipt: await createNote({ content }) };
}

/**
 * One tab's buffer, autosave, and reconciliation against disk.
 *
 * Several are alive at once, so nothing here may register a window listener or
 * a hotkey: those belong to the workspace.
 */
// oxlint-disable-next-line react-doctor/no-giant-component -- the split is tracked in #203
function SessionBuffer({ active, file, stash, tab }: SessionBufferProps) {
  // Fixed for the tab's life: a draft becomes a note in place.
  const openKind = fileKind(tab.kind);

  const { data: notes } = useQuery({
    ...noteQueries.list(),
    enabled: openKind === "note",
  });

  const queryClient = useQueryClient();
  const { data: notesDir } = useSuspenseQuery(notesDirQuery);
  const resolveLinks = notes === undefined ? undefined : linkResolver(notes);
  const { id } = tab;
  const notePanelOpen = useNotePanel().open;
  const outlineHost = useOutlineHost(active, tab.kind === "note");
  const graphMode = useGraphMode(id);
  const findState = useNoteFind();
  const browserOpen = useNoteBrowser();

  const focusOnMount =
    active && !isFindBarShown(findState) && !noteBrowserHasFocus();

  const [findHandle, setFindHandle] = useState<FindHandle | null>(null);

  useEffect(
    () =>
      active && !graphMode && findHandle?.alive() === true
        ? noteFind.bind(findHandle, id)
        : undefined,
    [active, findHandle, graphMode, id]
  );

  const editorRef = useRef<EditorHandle | null>(null);
  const sourceRef = useRef<null | SourceEditorHandle>(null);

  // oxlint-disable-next-line react/hook-use-state -- a once-built instance has no setter
  const [persistence] = useState(() =>
    createNotePersistence(
      { ...file, path: tab.path, stash: stash ?? undefined },
      {
        changePath: async (path, change) => {
          const receipt = await moveNote(path, change.folder);
          renameRecentNote(notesDir, path, receipt.path);

          return receipt;
        },
        clearStash: async (path) => {
          try {
            await clearConflictStash(openKind, path);
          } catch (error) {
            await logBestEffort(
              `could not remove the stored review: ${String(error)}`
            );
            throw error;
          }
        },
        onCleanFileMissing: () => {
          closeTab(id);
        },
        onPathChanged: (to) => {
          renameTab(id, to, notesDir);
        },
        read: async (path) => await readSessionFile(openKind, path),
        stash: async (path, review) => {
          await stashConflict(openKind, path, review);
        },
        write: async (path, content, name, expected) => {
          if (openKind === "external") {
            return await writeExternalNote(path, content, name, expected);
          }

          // A draft has no path until this write creates its file.
          if (path === "") {
            return await createDraftFile(content);
          }

          const outcome = await saveNote(path, content, name, expected);

          if (outcome.kind === "committed") {
            renameRecentNote(notesDir, path, outcome.receipt.path);
          }

          return outcome;
        },
      }
    )
  );

  const autosave = useAutosave(persistence);
  // A write landing while the watcher changed folders is reported by neither,
  // so a moved tab re-reads its file once the editor can take it. A rename
  // reports no move: its receipt already carried the file, and a read here
  // would race its undo.
  const ready = findHandle !== null;
  useLayoutEffect(() => {
    const follow = async () => {
      if ((await persistence.relocate(tab.path)) && ready) {
        await persistence.refresh();
      }
    };

    void follow();
  }, [persistence, ready, tab.path]);
  useLayoutEffect(() => {
    const replaceDocument = (
      content: string,
      selection: { anchor: number; head: number } | undefined,
      sourceMode: boolean,
      fromDisk: boolean
    ) => {
      if (sourceMode) {
        return;
      }

      const currentBody = parseNote(content).body;
      const prefix = bodyPrefix(content);
      editorRef.current?.replaceContent(
        currentBody,
        selection === undefined
          ? undefined
          : {
              anchor: Math.max(0, selection.anchor - prefix),
              head: Math.max(0, selection.head - prefix),
            },
        fromDisk
      );
    };

    return persistence.onDocumentChanged(replaceDocument);
  }, [persistence]);
  // A read replaces the document through the editor, so none may land before
  // one is attached. The first read on attach catches anything that changed
  // between the opening read and now.
  useLayoutEffect(() => {
    if (ready) {
      void persistence.refresh();
    }
  }, [persistence, ready]);
  useLayoutEffect(
    () => (ready ? registerTabRefresh(id, persistence.refresh) : undefined),
    [id, persistence, ready]
  );
  useLayoutEffect(
    () => registerTabSnapshot(id, persistence.snapshot),
    [id, persistence]
  );
  const { body } = parseNote(autosave.content);

  const {
    changedAgain,
    missing,
    reason,
    sourceMode,
    status,
    theirs,
    unreadable,
  } = autosave;

  const readable = !missing && unreadable === undefined;
  useLayoutEffect(
    () =>
      tab.kind === "note" && readable
        ? registerLoadedNote(id, notesDir)
        : undefined,
    [id, notesDir, readable, tab.kind]
  );
  // A failed read cannot turn a later automatic refresh into a visit.
  useLayoutEffect(() => {
    if (!readable) {
      cancelNoteVisit(id);
    }
  }, [id, readable]);
  useEffect(() => {
    if (unreadable !== undefined) {
      toast.add({
        description: unreadable,
        title: "could not read this note",
        type: "error",
      });
    }
  }, [unreadable]);
  const [reviewing, setReviewing] = useState(false);
  const showReview = reviewing && status === "conflict";
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewingRef = useRef(false);
  useLayoutEffect(() => {
    reviewingRef.current = showReview;
  }, [showReview]);

  if (reviewing && status !== "conflict") {
    setReviewing(false);
  }

  const openReview = () => {
    setReviewing(true);
  };

  const retrySave = async () => {
    try {
      if (!(await autosave.flush())) {
        toast.add({
          description: persistence.store.state.reason,
          title: "could not save this note",
          type: "error",
        });
      }
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not save this note",
        type: "error",
      });
    }
  };

  const backFromReview = () => {
    flushSync(() => {
      setReviewing(false);
    });
    reviewButton.current?.focus();
  };

  const resolveReview = (content: string) => {
    flushSync(() => {
      setReviewing(false);
    });
    void persistence.resolve(content);

    if (persistence.store.state.sourceMode) {
      sourceRef.current?.focus();
    } else {
      editorRef.current?.focus();
    }
  };

  // Anchors carried across mode toggles so the caret keeps its spot.
  const [sourceCursor, setSourceCursor] = useState(0);

  // The body the rich editor mounts with and the caret's offset in it, set
  // when leaving source mode and at mount for a tab restored from the last
  // session.
  const [placedCaret, setPlacedCaret] = useState<{
    body?: string;
    caret?: number;
  }>(() => {
    const caret = restoredCaret(id);

    return caret === undefined
      ? {}
      : { body: parseNote(file.content).body, caret };
  });

  useEffect(() => {
    clearRestoredCaret(id);
  }, [id]);

  // Stable across renders, unlike `autosave` itself (a fresh object every
  // render, since `status` changes on every keystroke).
  const { onChange, onHistory } = autosave;

  // The editor freezes its props at mount, so its callbacks read live values
  // through this rather than through closures over render state. Declared
  // ahead of every effect that reads it, since effects run in order.
  const live = useRef({
    notes,
    path: tab.path,
    resolveLinks,
  });

  useLayoutEffect(() => {
    live.current = {
      notes,
      path: tab.path,
      resolveLinks,
    };
  });
  // Live values behind stable getters, so the mount-frozen editor callbacks
  // never go stale.
  const getTitles = () => live.current.notes?.map((meta) => meta.title) ?? [];

  const resolveImageSrc = (src: string) =>
    imageSrc(src, openKind, live.current.path, notesDir);

  const documentPath = () => live.current.path;

  const navigation = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => navigation.current?.abort(), []);
  useLayoutEffect(() => {
    if (!active) {
      navigation.current?.abort();
    }
  }, [active]);

  const followNote = async (
    kind: "title" | "path",
    value: string,
    onMissing?: () => void
  ) => {
    navigation.current?.abort();
    const request = new AbortController();
    navigation.current = request;
    const origin = getTabState().activeId;

    const isCurrent = () =>
      !request.signal.aborted && getTabState().activeId === origin;

    try {
      const resolver =
        live.current.resolveLinks ??
        linkResolver(await queryClient.query(noteQueries.list()));

      if (!isCurrent()) {
        return;
      }

      const target = resolver[kind](value, live.current.path);

      if (target === undefined && onMissing !== undefined) {
        onMissing();

        return;
      }

      if (target === undefined) {
        toast.add({
          description:
            kind === "title"
              ? `No note is named "${value.trim().toLowerCase()}"`
              : `No note is at ${value}`,
          title: "could not follow link",
          type: "error",
        });

        return;
      }

      openNote(target.path, true);
    } catch (error) {
      if (isCurrent()) {
        toast.add({
          description: reasonOf(error),
          title: "could not open note",
          type: "error",
        });
      }
    }
  };

  const openWikilink = async (link: string, onMissing?: () => void) => {
    await followNote("title", link, onMissing);
  };

  const openNoteLink = async (href: string) => {
    await followNote("path", href);
  };

  const resolveWikilink = (link: string) =>
    live.current.resolveLinks?.title(link, live.current.path)?.path;

  // An embed resolves from the note's folder, so a move has every embed
  // resolve again.
  const embedFollowers = useRef(new Set<(path: string) => void>());
  useLayoutEffect(() => {
    for (const follow of embedFollowers.current) {
      follow(tab.path);
    }
  }, [tab.path]);

  // An embed inside an embedded note resolves from that note's folder, and
  // only an image draws there, so no chain of embeds can loop back on itself.
  const watchEmbedFrom =
    (embedded: string | null): WatchEmbed =>
    (title, show) => {
      const optionsFor = (from: string) => ({
        ...noteQueries.embed(title, embedded ?? from),
        notifyOnChangeProps: EMBED_CHANGES,
      });

      const observer = new QueryObserver(
        queryClient,
        optionsFor(live.current.path)
      );

      const shownFor = ({
        data,
        error,
      }: ReturnType<typeof observer.getCurrentResult>) => {
        const { link } = wikilinkParts(title);
        const name = link.trim();
        const image = isImageName(name);

        if (error !== null) {
          return {
            failure: error.message,
            image: image && resolveWikilink(link) === undefined,
          };
        }

        if (data === undefined) {
          return null;
        }

        if (data === null) {
          return {
            failure: `No ${image ? "image" : "note"} is named "${name.toLowerCase()}"`,
            image,
          };
        }

        return {
          body: data.body,
          image: data.image,
          resolveImageSrc: (src: string) =>
            imageSrc(src, "note", data.path, notesDir),
          watchInner: ((inner, showInner) =>
            watchEmbedFrom(data.path)(inner, (shown) => {
              showInner(shown?.image === true ? shown : null);
            })) satisfies WatchEmbed,
        };
      };

      const follow = (path: string) => {
        observer.setOptions(optionsFor(path));
      };

      embedFollowers.current.add(follow);
      show(shownFor(observer.getCurrentResult()));

      // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- the returned function releases it, and the node view calls that on destroy
      const unsubscribe = observer.subscribe((result) => {
        show(shownFor(result));
      });

      return () => {
        embedFollowers.current.delete(follow);
        unsubscribe();
      };
    };

  const watchEmbed = watchEmbedFrom(null);

  const followLink = async (
    resolve: () => Promise<LinkTarget>,
    failed: string
  ) => {
    navigation.current?.abort();
    const request = new AbortController();
    navigation.current = request;
    const origin = getTabState().activeId;

    const isCurrent = () =>
      !request.signal.aborted && getTabState().activeId === origin;

    try {
      const target = await resolve();

      if (!isCurrent()) {
        return;
      }

      if (target.to === "app") {
        await openCode(target.path);
      } else {
        openTab(target.open.kind, target.open.path, true);
      }
    } catch (error) {
      if (isCurrent()) {
        toast.add({
          description: reasonOf(error),
          title: failed,
          type: "error",
        });
      }
    }
  };

  const openExternalLink = async (href: string, failed: string) => {
    await followLink(
      async () => await resolveExternalLink(live.current.path, href),
      failed
    );
  };

  const openExternalNoteLink = async (href: string) => {
    await openExternalLink(href, "could not open note");
  };

  // A csv or a code file opens as its own tab rather than in the system app.
  // The fold is the one an image source takes, so the same climbs and segments
  // are refused. The host classifies the file the link resolves to, as Open
  // With does, and a binary that only borrows a code name goes to the system app.
  const openHostFileLink = async (href: string) => {
    const path = decodeAttachmentPath(bareDestination(href));
    const folded = foldPath(path, live.current.path);

    if ("path" in folded) {
      const host = `${notesDir}/${folded.path}`;

      await followLink(
        async () => await resolveLinkedFile(host),
        "could not open file"
      );

      return;
    }

    toast.add({
      description:
        folded.refused === "climb"
          ? `${path} climbs out of the notes folder`
          : String.raw`File path parts cannot contain \ or :, or start with a dot`,
      title: "could not open file",
      type: "error",
    });
  };

  const openFileLink = async (href: string) => {
    if (isCsvPath(href) || codeLanguage(href) !== undefined) {
      await openHostFileLink(href);

      return;
    }

    try {
      await openLinkedFile(live.current.path, href);
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not open file",
        type: "error",
      });
    }
  };

  const openExternalFileLink = async (href: string) => {
    if (isCsvPath(href) || codeLanguage(href) !== undefined) {
      await openExternalLink(href, "could not open file");

      return;
    }

    try {
      await openExternalFile(live.current.path, href);
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not open file",
        type: "error",
      });
    }
  };

  // What the tab kind decides: a note's links resolve through the library and
  // its attachments land in it; an external file's links resolve against the
  // file, and it takes no attachments.
  const linkHandling =
    openKind === "note"
      ? {
          documentPath,
          onFileLinkClick: openFileLink,
          onNoteLinkClick: openNoteLink,
          onWikilinkClick: openWikilink,
          resolveWikilink,
          watchEmbed,
        }
      : {
          documentPath: () => null,
          onFileLinkClick: openExternalFileLink,
          onNoteLinkClick: openExternalNoteLink,
          watchEmbed: externalEmbed,
        };

  const handleBodyChange = (content: string, edit: DocumentEdit) => {
    onChange({ content, mode: "body" }, edit);
  };

  // Read the prefix when asked: a metadata edit can change the frontmatter first.
  const deferBodySelection = (read: SelectionReader | undefined) => {
    persistence.deferSelection(
      read === undefined
        ? undefined
        : () => {
            const selection = read();
            const prefix = bodyPrefix(persistence.store.state.content);

            return selection === undefined
              ? undefined
              : {
                  anchor: selection.anchor + prefix,
                  head: selection.head + prefix,
                };
          }
    );
  };

  const attachSourceEditor = (handle: SourceEditorHandle) => {
    sourceRef.current = handle;
    setFindHandle(handle.find);
  };

  const attachEditor = (handle: EditorHandle) => {
    editorRef.current = handle;
    setFindHandle(handle.find);
  };

  const { changePath } = autosave;

  useEffect(() => {
    // Whichever surface is live owns the caret; the other one's handle is stale
    // (it was torn down by the mode toggle).
    // Body-relative, so source mode has to shed the frontmatter prefix the way
    // `setSource` does.
    const getCaret = () => {
      if (!persistence.store.state.sourceMode) {
        return editorRef.current?.getCaretSourceOffset() ?? -1;
      }

      const offset = sourceRef.current?.getCursorOffset() ?? -1;

      if (offset === -1) {
        return -1;
      }

      const raw = persistence.store.state.content;
      const currentBody = parseNote(raw).body;

      return Math.max(
        0,
        Math.min(offset - bodyPrefix(raw), currentBody.length)
      );
    };

    const insertText = (text: string) => {
      const target = persistence.store.state.sourceMode
        ? sourceRef.current
        : editorRef.current;

      if (target === null) {
        toast.add({
          description: "No editor is showing",
          title: "could not insert text",
          type: "error",
        });

        return;
      }

      target.insertText(text);
    };

    // An open find keeps the hand however the note changes surface. Otherwise
    // ⌘E decides which surface owns the caret; the other one's handle belongs
    // to an editor that has already been destroyed.
    const focus = () => {
      if (graphMode) {
        focusGraph();
      } else if (isFindBarShown(noteFind.store.state)) {
        noteFind.focus();
      } else if (persistence.store.state.sourceMode) {
        sourceRef.current?.focus();
      } else {
        editorRef.current?.focus();
      }
    };

    // The caret rides through the markdown converters as a sentinel, so the
    // mapping between the two surfaces is exact (see sentinel.ts). The mode
    // is read from the session because tab handles outlive individual renders.
    const setSource = (on: boolean) => {
      const wasSource = persistence.store.state.sourceMode;

      if (wasSource === on) {
        return;
      }

      const raw = persistence.store.state.content;
      const currentBody = parseNote(raw).body;
      const prefixLength = bodyPrefix(raw);

      if (wasSource) {
        const offset = sourceRef.current?.getCursorOffset() ?? 0;

        const bodyOffset = Math.max(
          0,
          Math.min(offset - prefixLength, currentBody.length)
        );

        setPlacedCaret({ body: currentBody, caret: bodyOffset });
      } else {
        const offset = editorRef.current?.getCaretSourceOffset() ?? -1;

        setSourceCursor(offset === -1 ? raw.length : prefixLength + offset);
      }

      persistence.setSourceMode(on);

      if (isFindBarShown(noteFind.store.state)) {
        noteFind.focusOnReturn();
      }
    };

    const setCaret = (offset: number) => {
      if (persistence.store.state.sourceMode) {
        sourceRef.current?.setCursorOffset(
          bodyPrefix(persistence.store.state.content) + offset
        );
      } else {
        editorRef.current?.setCaretSourceOffset(offset);
      }
    };

    const exportRichPdf = async () => {
      const surface = persistence.store.state.sourceMode
        ? null
        : editorRef.current;

      if (surface === null) {
        throw new Error("Leave Markdown source first");
      }

      return await exportRevealed(
        surface,
        noteTitle(live.current.path),
        persistence.snapshot.state.title
      );
    };

    registerTabHandles(id, {
      changePath: tab.kind === "note" ? changePath : undefined,
      editMetadata: tab.kind === "note" ? persistence.editMetadata : undefined,
      exportPdf: exportRichPdf,
      focus,
      getCaret,
      insertText,
      setCaret,
      setSource,
    });
  }, [changePath, graphMode, id, persistence, tab.kind]);

  // A tab mounted in the background never took focus, so it takes it on the
  // way in. Closing a side panel over the graph removes the element that
  // held focus, so the graph takes it back.
  useEffect(() => {
    if (
      !active ||
      reviewingRef.current ||
      noteFind.store.state.searchPending ||
      (browserOpen && noteBrowserHasFocus()) ||
      (notePanelOpen && notePanelHasFocus())
    ) {
      return;
    }

    if (graphMode) {
      focusGraph();
    } else {
      getTabHandles(id)?.focus();
    }
  }, [active, browserOpen, graphMode, id, notePanelOpen]);

  return (
    <div
      aria-labelledby={tabButtonId(id)}
      className={cn(
        "absolute inset-0 flex flex-col",
        // Opacity and `inert` keep the box and the scroll offset.
        // `content-visibility: hidden` collapses the scroll height;
        // `visibility: hidden` drops composited scrolling for every scroller
        // beneath, and WebKit faults on the commit that drops hundreds at
        // once (#250). The graph hides the editor the same way.
        (!active || graphMode) && "opacity-0"
      )}
      id={tabPanelId(id)}
      inert={!active || graphMode}
      role="tabpanel"
    >
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          showReview && "opacity-0"
        )}
        inert={showReview}
      >
        <SessionAlerts
          missing={missing}
          onRetry={() => {
            void retrySave();
          }}
          onReview={openReview}
          reason={reason}
          reviewButton={reviewButton}
          status={status}
        />
        {sourceMode ? (
          <SourceEditor
            editor={persistence.sourceEditor}
            focusOnMount={focusOnMount}
            initialCursor={sourceCursor}
            labelledBy={tabButtonId(id)}
            onOutlineJump={() => {
              hideGraph(id);
            }}
            onReady={attachSourceEditor}
            outlineHost={outlineHost}
          />
        ) : (
          <Editor
            focusOnMount={focusOnMount}
            initialCaret={placedCaret.caret}
            initialContent={placedCaret.body ?? body}
            initialFind={
              active && findState.searchPending ? findState.query : undefined
            }
            labelledBy={tabButtonId(id)}
            onChange={handleBodyChange}
            onHistory={onHistory}
            onReady={attachEditor}
            onOutlineJump={() => {
              hideGraph(id);
            }}
            onSelect={deferBodySelection}
            outlineHost={outlineHost}
            resolveImageSrc={resolveImageSrc}
            titles={getTitles}
            {...linkHandling}
          />
        )}
      </div>
      {status === "conflict" && theirs !== undefined ? (
        <ConflictReview
          base={autosave.base.content}
          changedAgain={changedAgain}
          key={theirs.revision}
          onBack={backFromReview}
          onResolve={resolveReview}
          open={showReview}
          ours={autosave.content}
          theirs={theirs.content}
        />
      ) : null}
    </div>
  );
}

interface NoteSessionProps {
  active: boolean;
  tab: Tab;
}

/**
 * One open tab, from its file on disk to a live editor. It reads the file once
 * to mount the editor; after that the buffer re-reads through its persistence.
 */
export function NoteSession({ active, tab }: NoteSessionProps) {
  // A draft opens on nothing. Its first save turns the tab into a note, and
  // the opening query already holds this under the tab's id, so it never reads.
  const queryClient = useQueryClient();

  const openingQuery = tabOpeningQuery(
    tab.id,
    fileKind(tab.kind),
    tab.path,
    tab.openingNotesDir
  );

  const {
    data: opened,
    error,
    refetch,
  } = useQuery({
    ...openingQuery,
    initialData:
      tab.kind === "draft" ? { file: EMPTY_DRAFT, stash: null } : undefined,
  });

  const opening = opened === undefined;
  const failed = error !== null;
  // Only a missing file is a deletion. A permission or IO failure leaves the
  // tab open to say why and try again.
  const gone = error instanceof FileError && error.kind === "not-found";
  // A string rather than the error instance, so a retry that fails the same
  // way leaves the effect alone and stacks no second toast.
  const reason = failed && !gone ? reasonOf(error) : undefined;

  useLayoutEffect(() => {
    if (failed) {
      cancelNoteVisit(tab.id);
    }
  }, [failed, tab.id]);

  useEffect(() => {
    if (reason !== undefined) {
      toast.add({
        description: reason,
        title: "could not read this note",
        type: "error",
      });
    }
  }, [reason]);

  useEffect(() => {
    if (gone) {
      closeTab(tab.id);
    }
  }, [gone, tab.id]);

  const openingTarget = useRef({
    directory: tab.openingNotesDir,
    path: tab.path,
  });

  useEffect(() => {
    const previous = openingTarget.current;
    openingTarget.current = { directory: tab.openingNotesDir, path: tab.path };

    if (
      opening &&
      (previous.path !== tab.path || previous.directory !== tab.openingNotesDir)
    ) {
      const restartOpeningRead = async () => {
        // A read without cached data would otherwise join the obsolete request.
        await queryClient.cancelQueries(
          { exact: true, queryKey: openingQuery.queryKey },
          { silent: true }
        );
        // oxlint-disable-next-line react-doctor/query-no-query-in-effect -- The tab keeps its query key across moves, so React Query cannot detect this target change.
        await refetch();
      };

      void restartOpeningRead();
    }
  }, [
    opening,
    openingQuery.queryKey,
    queryClient,
    refetch,
    tab.openingNotesDir,
    tab.path,
  ]);

  // Until the editor mounts, a change on disk retries the opening read.
  useEffect(
    () =>
      opening
        ? registerTabRefresh(tab.id, async () => {
            await refetch();
          })
        : undefined,
    [opening, refetch, tab.id]
  );

  if (opened === undefined) {
    return reason === undefined ? null : (
      <UnreadableFile
        active={active}
        id={tab.id}
        reason={reason}
        retry={() => {
          activateTab(tab.id);
          void refetch();
        }}
        title="could not read this note"
      />
    );
  }

  return (
    <SessionBuffer
      active={active}
      file={opened.file}
      stash={opened.stash}
      tab={tab}
    />
  );
}

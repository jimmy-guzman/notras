import { useDebouncer } from "@tanstack/react-pacer";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Editor as TiptapEditor } from "@tiptap/core";
import {
  Extension,
  getMarkRange,
  getTextBetween,
  getTextSerializersFromSchema,
} from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { NodeSelection, Selection, TextSelection } from "@tiptap/pm/state";
import { cellAround } from "@tiptap/pm/tables";
import { AddMarkStep, RemoveMarkStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor } from "@tiptap/react";
import { slug } from "github-slugger";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { toast } from "@/components/ui/toast";
import { ViewerDialog } from "@/components/ui/viewer-dialog";
import { ExpectedError } from "@/core/expected-error";
import { foldPath, isNotePath, isRelativeDestination } from "@/core/links";
import { wikilinkParts } from "@/core/notes";
import { attachImage } from "@/data/attach-file";
import { styleNonce } from "@/lib/style-nonce";
import { readClipboardSource } from "@/lib/ui/clipboard-source";
import { logIfUnexpected, reasonOf, reportFailure } from "@/lib/ui/failure";
import {
  attachmentDestination,
  decodeAttachmentPath,
} from "@/lib/utils/attachments";
import { commands } from "@/server/adapters/bindings";

import { converterOf, hasString } from "./attrs";
import { revealSyntax, windowSyntaxToScreen } from "./code-block-syntax";
import type { WatchEmbed } from "./embed";
import {
  caretKey,
  copiedMarkdown,
  createEditorExtensions,
  fileMarkdown,
  rememberSources,
  serializeMarkdown,
} from "./extensions";
import { createFindHandle, Find, FROM_DISK } from "./find";
import type { FindHandle } from "./find";
import { headingAnchors } from "./heading-anchors";
import { HeadingKeys } from "./heading-navigation";
import type { ImageSource } from "./image-resize";
import type { LinkEditorState } from "./link-editor";
import { LinkEditor } from "./link-editor";
import type { LinkHoverState } from "./link-hover";
import { LinkHover } from "./link-hover";
import { isBlankParagraph } from "./lists";
import { dragRange, isRowRange } from "./move-selection";
import type { DocumentEdit, SelectionReader } from "./note-document";
import { NoteOutline } from "./note-outline";
import {
  findSentinel,
  insertSentinel,
  SENTINEL,
  sentinelSpellings,
} from "./sentinel";
import { changedRange } from "./source-change";
import { cellLines } from "./table-cell";
import { isSafeUrl, normalizeUrl } from "./urls";

/** Long enough to cross the gap between a link and its panel. */
const HOVER_CLOSE_MS = 150;
const HOVER_OPEN_MS = 300;

const UNSAFE_LINK_REASON = "That link uses a scheme notras will not open";

function opensNote(node: ProseMirrorNode | null) {
  return node?.type.name === "wikilink" || node?.type.name === "embed";
}

/**
 * The title of the wikilink or embed the caret sits in or beside, or "" where
 * none is. The node after the caret is only the answer when it is the link:
 * with text following one, `nodeAt(head)` is that text and the link is behind
 * the caret.
 */
function noteTitleAt(state: EditorState, head: number) {
  const after = state.doc.nodeAt(head);
  const before = head > 0 ? state.doc.nodeAt(head - 1) : null;
  const node = opensNote(after) ? after : before;

  if (node === null || !opensNote(node)) {
    return "";
  }

  if (!hasString(node.attrs, "title")) {
    throw new Error(`A ${node.type.name} has no title`);
  }

  return node.attrs.title;
}

/**
 * The embed the caret sits in or beside when no note stands behind it, whether
 * its image drew or is missing, read the way `noteTitleAt` picks its node.
 */
function imageEmbedAt(view: EditorView, head: number) {
  const { doc } = view.state;
  const pos = opensNote(doc.nodeAt(head)) ? head : head - 1;
  const embed = pos < 0 ? null : doc.nodeAt(pos);
  const dom = embed?.type.name === "embed" ? view.nodeDOM(pos) : null;

  return dom instanceof HTMLElement && !Object.hasOwn(dom.dataset, "wikilink")
    ? dom
    : null;
}

/**
 * The words a link edit starts from: the link the caret is in, or whatever is
 * selected when there is no link yet.
 */
function wordsAt(state: EditorState) {
  const { from, to } = state.selection;
  const type = state.schema.marks.link;
  const range = type && getMarkRange(state.selection.$head, type);

  return range
    ? state.doc.textBetween(range.from, range.to)
    : state.doc.textBetween(from, to);
}

/**
 * The slice with every image's source rewritten by `rewrite`. An empty source
 * names no file, so it stays empty rather than resolving to a folder.
 */
function withImageSources(slice: Slice, rewrite: (src: string) => string) {
  const rewritten = (content: Fragment): Fragment =>
    Fragment.from(
      content.content.map((node) => {
        if (node.type.name === "image") {
          const src = hasString(node.attrs, "src") ? node.attrs.src : "";

          return node.type.create(
            { ...node.attrs, src: src === "" ? src : rewrite(src) },
            null,
            node.marks
          );
        }

        return node.isLeaf ? node : node.copy(rewritten(node.content));
      })
    );

  return new Slice(rewritten(slice.content), slice.openStart, slice.openEnd);
}

/**
 * An image's source from the notes folder rather than from the note at
 * `from`, or the source as written where it is not a file in the library.
 */
function librarySrc(src: string, from: string) {
  if (!isRelativeDestination(src)) {
    return src;
  }

  const folded = foldPath(decodeAttachmentPath(src), from);

  return "path" in folded ? attachmentDestination(folded.path, "") : src;
}

/**
 * Words copy as they read, and blocks copy as markdown.
 */
function clipboardText(
  slice: Slice,
  schema: Schema,
  manager: TiptapEditor["markdown"]
) {
  const doc = schema.topNodeType.create(null, slice.content);

  const text = getTextBetween(
    doc,
    { from: 0, to: doc.content.size },
    { textSerializers: getTextSerializersFromSchema(schema) }
  );

  if (slice.content.firstChild?.isInline !== false) {
    return text;
  }

  try {
    return manager ? copiedMarkdown(manager, doc) : text;
  } catch {
    return text;
  }
}

/** `readAsDataURL` settles with a string; the type also covers the other readers. */
function isDataUrl(result: FileReader["result"]): result is string {
  return typeof result === "string";
}

function imageReadReason(error: FileReader["error"]) {
  if (error?.name === "NotFoundError") {
    return "The image file no longer exists";
  }

  if (error?.name === "SecurityError") {
    return "Access to the image file is blocked";
  }

  return "The image file is not readable";
}

async function readDataUrl(file: File) {
  const reader = new FileReader();
  const read = Promise.withResolvers<FileReader["result"]>();

  reader.addEventListener("load", () => {
    read.resolve(reader.result);
  });
  reader.addEventListener("error", () => {
    read.reject(
      new ExpectedError(imageReadReason(reader.error), { cause: reader.error })
    );
  });
  reader.readAsDataURL(file);
  const result = await read.promise;

  if (!isDataUrl(result)) {
    throw new Error("The image data is not a valid data URL");
  }

  return result;
}

/**
 * What the panel says about the thing under the pointer. A markdown link
 * carries its destination; a wikilink resolves by title, so its own text says
 * nothing useful and the note it lands on does.
 */
function hoverStateFor(
  target: HTMLElement,
  markHref: string,
  resolveWikilink?: (link: string) => string | undefined
) {
  // An anchor is a link whatever its href says. `renderHTML` blanks the one it
  // renders for a scheme the app will not open, and the mark still carries the
  // real destination, which is the one worth showing.
  if (target.hasAttribute("href")) {
    return {
      editable: true,
      missing: false,
      title: null,
      url: markHref || (target.getAttribute("href") ?? ""),
    };
  }

  const title = target.dataset.wikilink ?? target.textContent;

  if (resolveWikilink === undefined || title === null || title === "") {
    return null;
  }

  const { heading, link, note } = wikilinkParts(title);
  const path = resolveWikilink(link);

  if (note === "" && path === undefined) {
    return { editable: true, missing: false, title, url: `#${heading}` };
  }

  return path === undefined
    ? { editable: true, missing: true, title, url: `no note named "${link}"` }
    : { editable: true, missing: false, title, url: path };
}

/** The href of the link mark at `pos`, or "" where there is no link. */
function hrefAt(state: EditorState, pos: number) {
  const link = state.doc
    .resolve(pos)
    .marks()
    .find((mark) => mark.type.name === "link");

  const attrs = link?.attrs;

  return hasString(attrs, "href") ? attrs.href : "";
}

/**
 * Hrefs arrive from the file on disk (parse, paste, input rule), never only
 * from the link editor, so the scheme is gated here too.
 */
function followLink(
  view: TiptapEditor["view"],
  href: string,
  onNoteLinkClick?: (href: string) => void,
  onFileLinkClick?: (href: string) => void
) {
  if (href.startsWith("#")) {
    try {
      const position = headingAnchors(view.state.doc.content).get(
        decodeURIComponent(href.slice(1))
      );

      if (position === undefined) {
        throw new ExpectedError(`No heading matches "${href}".`);
      }

      view.focus();
      view.dispatch(
        view.state.tr
          .setSelection(TextSelection.create(view.state.doc, position))
          .scrollIntoView()
      );
    } catch (error) {
      // The link's own text is what fails to decode, so that is no bug.
      if (!(error instanceof URIError)) {
        logIfUnexpected("could not open link", error);
      }

      toast.add({
        description:
          error instanceof URIError
            ? "The heading fragment has invalid percent encoding."
            : reasonOf(error),
        title: "could not open link",
        type: "error",
      });
    }

    return;
  }

  if (isNotePath(href) && onNoteLinkClick) {
    onNoteLinkClick(href);

    return;
  }

  if (isRelativeDestination(href)) {
    onFileLinkClick?.(href);

    return;
  }

  if (!isSafeUrl(href)) {
    toast.add({
      description: UNSAFE_LINK_REASON,
      title: "could not open link",
      type: "error",
    });

    return;
  }

  // oxlint-disable-next-line promise/prefer-await-to-callbacks, anti-slop/no-unknown-parameters -- ProseMirror's click handler is synchronous, so the failure toast rides the rejection, whose value is unknown by the language
  openUrl(href).catch((error: unknown) => {
    reportFailure("could not open link", error);
  });
}

/** The `[[#heading]]` pill an event landed on, with its title, or null. */
function headingPillAt(target: EventTarget | null) {
  const pill =
    target instanceof Element
      ? target.closest<HTMLElement>("span.wikilink[data-wikilink]")
      : null;

  const title = pill?.dataset.wikilink;

  return pill !== null &&
    title !== undefined &&
    wikilinkParts(title).note === ""
    ? { pill, title }
    : null;
}

/**
 * Opens the note a wikilink's link names. A `[[#heading]]` naming no note moves
 * to that heading in this note the way a `#heading` link does, decided by the
 * session once the note list has loaded.
 */
function followWikilink(
  view: TiptapEditor["view"],
  title: string,
  onWikilinkClick: (link: string, onMissing?: () => void) => void
) {
  const { heading, link, note } = wikilinkParts(title);

  if (note === "") {
    onWikilinkClick(link, () => {
      followLink(view, `#${encodeURIComponent(slug(heading))}`);
    });

    return;
  }

  onWikilinkClick(link);
}

/**
 * The rendered image behind a double-click or a node selection, when it has
 * something bigger to show. A selection's DOM is the resize wrapper around
 * the image. One that did not load answers null: its place in the note
 * already says why.
 */
function viewableImage(target: EventTarget | null) {
  if (!(target instanceof Element)) {
    return null;
  }

  const image =
    target instanceof HTMLImageElement ? target : target.querySelector("img");

  return image !== null && image.naturalWidth > 0 ? image : null;
}

/** The drawing in a fence's node view or in a drawing's host, if there is one. */
function drawingIn(element: Node | null | undefined) {
  const drawing =
    element instanceof Element
      ? element.querySelector(".code-block-diagram > svg, :scope > svg")
      : null;

  return drawing instanceof SVGSVGElement ? drawing : null;
}

type ViewerState =
  | {
      alt: string;
      dismissed: boolean;
      image: HTMLImageElement;
      kind: "image";
      src: string;
      width: number;
    }
  | { kind: "diagram"; svg: SVGSVGElement; width: number };

/** The image at its size on this screen, so a 2x screenshot shows at the size it was taken. */
function viewerStateFor(image: HTMLImageElement): ViewerState {
  return {
    alt: image.alt,
    dismissed: false,
    image,
    kind: "image",
    src: image.src,
    width: image.naturalWidth / window.devicePixelRatio,
  };
}

function viewerTitle(viewer: ViewerState) {
  if (viewer.kind === "diagram") {
    return "diagram";
  }

  return viewer.alt === "" ? "image" : viewer.alt;
}

/** The drawing at the size it was drawn. */
function viewerStateForDrawing(svg: SVGSVGElement): ViewerState {
  const width = Number(svg.getAttribute("width"));

  if (!(width > 0)) {
    throw new Error("The drawing carries no size");
  }

  return { kind: "diagram", svg, width };
}

function firstTitle(doc: ProseMirrorNode) {
  let result: { from: number; to: number } | undefined;
  doc.descendants((node, position) => {
    if (
      result !== undefined ||
      node.type.name === "codeBlock" ||
      node.type.name === "table"
    ) {
      return false;
    }

    if (node.type.name !== "paragraph" && node.type.name !== "heading") {
      return true;
    }

    let from = position + 1;
    let text = "";
    // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror node, not an array
    node.forEach((child, offset) => {
      if (result !== undefined) {
        return;
      }

      if (child.type.name === "hardBreak") {
        if (text.trim() !== "") {
          result = { from, to: position + 1 + offset };
        }

        from = position + 1 + offset + child.nodeSize;
        text = "";
      } else if (opensNote(child)) {
        text += String(child.attrs.title);
      } else if (child.isText) {
        text += child.textContent;
      }
    });

    if (result === undefined && text.trim() !== "") {
      result = { from, to: position + 1 + node.content.size };
    }

    return false;
  });

  return result;
}

function touchesTitle(transaction: Transaction) {
  const old = firstTitle(transaction.before);
  const next = firstTitle(transaction.doc);

  if (
    (old === undefined) !== (next === undefined) ||
    (old !== undefined &&
      next !== undefined &&
      !transaction.before
        .slice(old.from, old.to)
        .eq(transaction.doc.slice(next.from, next.to)))
  ) {
    return true;
  }

  return transaction.steps.some((step, index) => {
    const before = transaction.docs[index];
    const range = before === undefined ? undefined : firstTitle(before);

    if (range === undefined) {
      return false;
    }

    // Formatting steps have empty maps but still touch the title.
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      return step.from < range.to && step.to > range.from;
    }

    let touched = false;
    // oxlint-disable-next-line unicorn/no-array-for-each -- a ProseMirror step map, not an array
    step.getMap().forEach((from, to) => {
      touched ||= from < range.to && to > range.from;
    });

    return touched;
  });
}

function sourceOffset(
  editor: TiptapEditor,
  position: number,
  state = editor.state
) {
  try {
    const converter = converterOf(editor);

    const marked = fileMarkdown(
      converter,
      state.apply(
        state.tr.insertText(SENTINEL, position).setMeta(caretKey, true)
      ).doc
    );

    const offset = marked.indexOf(SENTINEL);
    const file = fileMarkdown(converter, state.doc);

    const $position = state.doc.resolve(position);

    // The sentinel breaks the run of blank lines its paragraph sits in, so the
    // run is rendered fresh at two lines per blank paragraph, where the file's
    // own text can hold more. That text holds at least as many lines, so the
    // caret keeps its line rather than its offset. The file leaves out the
    // editor's blank line after its last block, where the caret is at the
    // file's end.
    if ($position.depth === 1 && isBlankParagraph($position.parent)) {
      const line = marked.slice(0, offset).split("\n").length - 1;

      const start = file
        .split("\n")
        .slice(0, line)
        .reduce((total, text) => total + text.length + 1, 0);

      return Math.min(start, file.length);
    }

    // A block that cannot keep the file's text with the sentinel in it is
    // rendered instead, so an offset into that render says nothing about the
    // file. An empty list item keeps it after the space its text needs.
    const at = changedRange(file, marked).from;

    return sentinelSpellings(file, at).includes(marked) ? at : -1;
  } catch {
    return -1;
  }
}

function sourceSelectionReader(
  editor: TiptapEditor,
  state: EditorState
): SelectionReader {
  return () => {
    const { selection } = state;
    const anchor = sourceOffset(editor, selection.anchor, state);

    const head = selection.empty
      ? anchor
      : sourceOffset(editor, selection.head, state);

    return anchor >= 0 && head >= 0 ? { anchor, head } : undefined;
  };
}

/** Whether `marked` reads as `clean` once its sentinel is gone. */
function keepsBlocks(marked: ProseMirrorNode, clean: ProseMirrorNode) {
  const at = findSentinel(marked);

  return at !== null && marked.replace(at, at + 1, Slice.empty).eq(clean);
}

/**
 * Where a sentinel at `offset` in `content` lands in the parsed note, or null
 * when the parse drops it. After a bare list marker, the spelling that keeps
 * the note's blocks says which line holds the caret.
 */
function positionInDocument(
  editor: TiptapEditor,
  content: string,
  offset: number
) {
  const manager = converterOf(editor);

  const parse = (text: string) =>
    editor.schema.nodeFromJSON(manager.parse(text));

  const clean = parse(content);
  const spellings = sentinelSpellings(content, offset).map(parse);

  // A sentinel that splits a token, like `**`, keeps no spelling's blocks,
  // and the plain one still puts the caret near it.
  const marked =
    spellings.find((doc) => keepsBlocks(doc, clean)) ?? spellings.at(0);

  const position = marked === undefined ? null : findSentinel(marked);

  return position === null ? null : Math.min(position, clean.content.size);
}

/** The last cell of the table row `offset` follows, or the end of the note. */
function lostSelection(
  editor: TiptapEditor,
  doc: ProseMirrorNode,
  content: string,
  offset: number
) {
  const row = content.slice(0, offset).trimEnd();

  // A pipe in a link or a surplus cell loses the sentinel a second time.
  const cell = row.endsWith("|")
    ? findSentinel(
        editor.schema.nodeFromJSON(
          converterOf(editor).parse(
            insertSentinel(content, row.slice(0, -1).trimEnd().length)
          )
        )
      )
    : null;

  return cell === null
    ? Selection.atEnd(doc)
    : Selection.near(doc.resolve(Math.min(cell, doc.content.size)), -1);
}

/** The caret at `offset` in `content`, placed in `doc`, the note parsed from it. */
function caretSelection(
  editor: TiptapEditor,
  doc: ProseMirrorNode,
  content: string,
  offset: number
) {
  const position = positionInDocument(editor, content, offset);

  return position === null
    ? lostSelection(editor, doc, content, offset)
    : TextSelection.create(doc, position);
}

/** Moves a caret hidden past the side of a code block or table to the middle of it. */
function centerCaretInBlock(view: EditorView) {
  const { head } = view.state.selection;
  const { node } = view.domAtPos(head);
  const element = node instanceof Element ? node : node.parentElement;
  const block = element?.closest("pre, .table-viewport");

  if (block === null || block === undefined) {
    return;
  }

  const caret = view.coordsAtPos(head);
  const { left, right } = block.getBoundingClientRect();

  if (caret.left < left || caret.right > right) {
    block.scrollLeft += (caret.left + caret.right - left - right) / 2;
  }
}

/** Moves an off-screen caret to the middle of the view. ProseMirror's own scroll stops at the nearest edge, with the text around the caret still hidden. */
function centerCaret(view: EditorView) {
  const viewport = view.dom.closest('[data-slot="scroll-area-viewport"]');

  if (viewport === null) {
    return;
  }

  const caret = view.coordsAtPos(view.state.selection.head);
  const { bottom, top } = viewport.getBoundingClientRect();

  if (caret.top < top || caret.bottom > bottom) {
    viewport.scrollTop += (caret.top + caret.bottom - top - bottom) / 2;
  }

  centerCaretInBlock(view);
}

export interface EditorHandle {
  find: FindHandle;
  /** Takes the caret without moving the viewport. */
  focus: () => void;
  /**
   * The caret's exact offset in this buffer's markdown serialization,
   * found by serializing a throwaway clone with a sentinel at the caret.
   * -1 when it cannot be determined.
   */
  getCaretSourceOffset: () => number;
  getContent: () => string;
  insertText: (text: string) => void;
  /** `fromDisk` marks the file as read from disk, which nobody typed. */
  replaceContent: (
    content: string,
    selection?: { anchor: number; head: number },
    fromDisk?: boolean
  ) => void;
  /** Colors every code block for a print; the returned function windows them again. */
  revealSyntax: () => () => void;
  /** Move the caret to an offset in the current markdown. */
  setCaretSourceOffset: (offset: number) => void;
  /** The rendered note, read for a copy and never written. */
  surface: () => HTMLElement;
}

interface EditorProps {
  /**
   * Where a pasted image's destination is written from: the note's library
   * path, null for a file that takes no attachments, absent for the notes root.
   */
  documentPath?: () => null | string;
  focusOnMount?: boolean;
  /** Where the caret starts, as an offset into `initialContent`. */
  initialCaret?: number;
  /** Initial markdown BODY -- the editor owns the buffer after mount. */
  initialContent: string;
  /** Opens find on this word at mount. */
  initialFind?: string;
  /** The id of the element that names the editable surface. */
  labelledBy: string;
  onChange?: (content: string, edit: DocumentEdit) => void;
  /** Open a file the note links to, relative to the note. */
  onFileLinkClick?: (href: string) => void;
  onHistory?: (direction: "undo" | "redo", execute: boolean) => boolean;
  /** Navigate when a markdown link to a note is clicked. */
  onNoteLinkClick?: (href: string) => void;
  onReady?: (handle: EditorHandle) => void;
  /** Undefined once the editor is destroyed. */
  onSelect?: (read: SelectionReader | undefined) => void;
  /**
   * Opens the note a clicked wikilink's link names, its alias left off, or
   * calls `onMissing`, when given, where no note has that name.
   */
  onWikilinkClick?: (link: string, onMissing?: () => void) => void;
  placeholderText?: string;
  /** Resolve image sources (e.g. `attachments/x.png`) to loadable URLs, with what shows when one does not load. */
  resolveImageSrc?: (src: string) => ImageSource;
  /** The note a wikilink title lands on, or undefined when it names none. */
  resolveWikilink?: (link: string) => string | undefined;
  /** Stable getter for live note titles (wikilink completion). */
  titles?: () => string[];
  /** Where the outline draws while the note panel shows it. Read live, unlike the mount props. */
  outlineHost?: HTMLElement | null;
  /** Follows the note an embed names; without it an embed draws as a pill. */
  watchEmbed?: WatchEmbed;
}

/**
 * Rich Markdown view of a note body. Mount props are frozen; live callbacks
 * read through refs. The session applies document changes through the handle
 * and owns history when `onHistory` is supplied. Frontmatter stays in the session.
 */
// oxlint-disable-next-line react-doctor/no-giant-component -- the split is tracked in #203
export function Editor(mountProps: EditorProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);

  const attachScrollArea = (root: HTMLDivElement | null) => {
    scrollerRef.current =
      root?.querySelector<HTMLDivElement>(
        '[data-slot="scroll-area-viewport"]'
      ) ?? null;
  };

  const editorRef = useRef<null | TiptapEditor>(null);
  const suppressChangeRef = useRef(false);
  const placedRef = useRef<null | TiptapEditor>(null);
  const fragmentPressRef = useRef<Element | null>(null);

  // oxlint-disable-next-line react/hook-use-state -- a once-built instance has no setter
  const [config] = useState(() => mountProps);
  const { outlineHost } = mountProps;
  const [linkEditor, setLinkEditor] = useState<LinkEditorState | null>(null);
  const [linkHover, setLinkHover] = useState<LinkHoverState | null>(null);
  const [viewer, setViewer] = useState<ViewerState | null>(null);

  // An image reload can load a new file into the image while the viewer is
  // open, or find the file gone, where the note's image says why.
  useEffect(() => {
    const listening = new AbortController();

    if (viewer?.kind === "image") {
      const { image } = viewer;

      image.addEventListener(
        "load",
        () => {
          setViewer(viewerStateFor(image));
        },
        { signal: listening.signal }
      );
      image.addEventListener(
        "error",
        () => {
          setViewer((current) =>
            current?.kind === "image"
              ? { ...current, dismissed: true }
              : current
          );
        },
        { signal: listening.signal }
      );
    }

    return () => {
      listening.abort();
    };
  }, [viewer]);

  const closeHover = useDebouncer(
    () => {
      setLinkHover(null);
    },
    { wait: HOVER_CLOSE_MS }
  );

  const openHover = useDebouncer(
    (target: HTMLElement) => {
      const instance = editorRef.current;

      if (
        instance === null ||
        instance.isDestroyed ||
        linkEditor !== null ||
        !target.isConnected ||
        target.closest("[hidden], [inert]") !== null ||
        !instance.view.dom.contains(target)
      ) {
        return;
      }

      const pos = instance.view.posAtDOM(target, 0);

      const state = hoverStateFor(
        target,
        hrefAt(instance.state, pos + 1),
        config.resolveWikilink
      );

      if (state === null) {
        return;
      }

      const rect = target.getBoundingClientRect();

      setLinkHover({
        ...state,
        left: rect.left,
        pos,
        top: rect.bottom + 6,
      });
    },
    { wait: HOVER_OPEN_MS }
  );

  const dismissHover = () => {
    openHover.cancel();
    closeHover.cancel();
    setLinkHover(null);
  };

  // oxlint-disable-next-line react/hook-use-state -- a once-built instance has no setter
  const [linkShortcut] = useState(() =>
    // ⌘K belongs to the palette, so the link keys sit under ⌘⇧: K makes one, O
    // follows the one at the caret, which is the only way there without a mouse.
    Extension.create({
      addKeyboardShortcuts: () => ({
        "Mod-Shift-k": ({ editor: instance }) => {
          dismissHover();
          const { head } = instance.state.selection;
          const attrs = instance.getAttributes("link");
          const url = hasString(attrs, "href") ? attrs.href : "";
          const coords = instance.view.coordsAtPos(head);

          setLinkEditor((previous) => ({
            id: (previous?.id ?? 0) + 1,
            kind: "link",
            left: coords.left,
            text: wordsAt(instance.state),
            top: coords.bottom + 6,
            url,
          }));

          return true;
        },
        "Mod-Shift-o": ({ editor: instance }) => {
          dismissHover();
          const { selection } = instance.state;

          if (
            selection instanceof NodeSelection &&
            selection.node.type.name === "image"
          ) {
            const image = viewableImage(instance.view.nodeDOM(selection.from));

            if (image === null) {
              return false;
            }

            setViewer(viewerStateFor(image));

            return true;
          }

          const { $from } = selection;

          if ($from.parent.type.name === "codeBlock") {
            const drawing = drawingIn(instance.view.nodeDOM($from.before()));

            if (drawing === null) {
              return false;
            }

            setViewer(viewerStateForDrawing(drawing));

            return true;
          }

          // A selected node's head is its end, which reads as the node after it.
          const head =
            selection instanceof NodeSelection
              ? selection.from
              : selection.head;

          const attrs = instance.getAttributes("link");
          const href = hasString(attrs, "href") ? attrs.href : "";

          if (href !== "") {
            followLink(
              instance.view,
              href,
              config.onNoteLinkClick,
              config.onFileLinkClick
            );

            return true;
          }

          const embed = imageEmbedAt(instance.view, head);

          if (embed !== null) {
            // The inner editor's paragraph leads with a separator `img` of its own.
            const image = viewableImage(embed.querySelector("[data-image]"));

            if (image === null) {
              return false;
            }

            setViewer(viewerStateFor(image));

            return true;
          }

          const title = noteTitleAt(instance.state, head);

          if (title !== "" && config.onWikilinkClick) {
            followWikilink(instance.view, title, config.onWikilinkClick);

            return true;
          }

          return false;
        },
      }),
      name: "linkShortcut",
    })
  );

  const editor = useEditor({
    content: config.initialContent,
    contentType: "markdown",
    editorProps: {
      attributes: {
        "aria-labelledby": config.labelledBy,
        autocapitalize: "off",
        autocorrect: "off",
        class:
          "typeset typeset-note mx-auto w-full max-w-3xl px-6 py-6 focus:outline-none",
        spellcheck: "true",
      },
      clipboardTextSerializer: (slice, view) =>
        clipboardText(slice, view.state.schema, editorRef.current?.markdown),
      handleClickOn: (view, _pos, node, nodePos, event) => {
        // A drawn diagram folds its code away, so a click on it is a click
        // at the end of that code. One drawn inside an embed belongs to the
        // embed's own editor, and the click lands on the embed.
        if (
          node.type.name === "codeBlock" &&
          event.target instanceof Element &&
          event.target.closest(".code-block-diagram") !== null
        ) {
          view.dispatch(
            view.state.tr.setSelection(
              TextSelection.create(view.state.doc, nodePos + node.nodeSize - 1)
            )
          );
          view.focus();

          return true;
        }

        const target =
          event.target instanceof Element
            ? (event.target.closest<HTMLElement>(".embed[data-wikilink]") ??
              event.target.closest<HTMLElement>("a[href], [data-wikilink]"))
            : null;

        // A resolved text position can belong to a link even when the pointer
        // lands in the space beside it. ProseMirror calls this for every
        // button, and only a primary press follows a link.
        if (target === null || event.button !== 0) {
          return false;
        }

        // Unsafe destinations render with an empty href. Read inside this
        // anchor so the scheme gate can still explain why it will not open.
        const href = target.hasAttribute("href")
          ? hrefAt(view.state, view.posAtDOM(target, 0) + 1)
          : "";

        if (href !== "") {
          followLink(
            view,
            href,
            config.onNoteLinkClick,
            config.onFileLinkClick
          );

          return true;
        }

        if (
          Object.hasOwn(target.dataset, "wikilink") &&
          opensNote(node) &&
          config.onWikilinkClick
        ) {
          if (!hasString(node.attrs, "title")) {
            throw new Error(`A ${node.type.name} has no title`);
          }

          followWikilink(view, node.attrs.title, config.onWikilinkClick);

          return true;
        }

        return false;
      },
      handleDOMEvents: {
        click: (view, event) => {
          const target =
            event.target instanceof Element
              ? event.target.closest("a[href]")
              : null;

          const pressed = fragmentPressRef.current;
          fragmentPressRef.current = null;
          const heading = headingPillAt(event.target);

          if (
            heading !== null &&
            heading.pill === pressed &&
            config.onWikilinkClick
          ) {
            followWikilink(view, heading.title, config.onWikilinkClick);

            return true;
          }

          if (target === null) {
            return false;
          }

          // Links open through `handleClickOn`; prevent the browser from
          // opening them again outside the scheme gate. The one exception is
          // a fragment link whose mousedown was kept from ProseMirror, which
          // opens here. A press the selection drag claimed has no mousedown
          // and opened through `handleClickOn` already.
          event.preventDefault();
          const href = hrefAt(view.state, view.posAtDOM(target, 0) + 1);

          if (target === pressed && href.startsWith("#")) {
            followLink(view, href);

            return true;
          }

          return false;
        },
        // The DOM event rather than ProseMirror's double-click: the drag of a
        // selection prevents the second press's default, which drops the
        // `mousedown` ProseMirror counts clicks with. The image is selected
        // again so closing the viewer lands back on it.
        dblclick: (view, event) => {
          // The first click put the caret at the end of the drawing's code,
          // so closing the viewer lands in the fence.
          const drawing =
            event.target instanceof Element
              ? drawingIn(event.target.closest(".code-block-diagram"))
              : null;

          if (drawing !== null) {
            setViewer(viewerStateForDrawing(drawing));

            return true;
          }

          const image = viewableImage(event.target);

          if (image === null) {
            return false;
          }

          view.dispatch(
            view.state.tr.setSelection(
              NodeSelection.create(view.state.doc, view.posAtDOM(image, 0))
            )
          );
          setViewer(viewerStateFor(image));

          return true;
        },
        mousedown: (_view, event) => {
          dismissHover();

          const target =
            event.target instanceof Element
              ? (event.target.closest(".embed") ??
                event.target.closest("a[href]"))
              : null;

          if (
            event.button === 0 &&
            target?.getAttribute("href")?.startsWith("#") === true
          ) {
            // WebKit moves its native caret before ProseMirror's mouseup.
            // Fragment clicks must retain the selection when lookup fails.
            event.preventDefault();
            fragmentPressRef.current = target;

            return true;
          }

          const heading = headingPillAt(event.target);

          if (
            event.button === 0 &&
            heading !== null &&
            config.onWikilinkClick
          ) {
            // A `[[#heading]]` can be a heading lookup too, so it keeps the
            // selection the same way.
            event.preventDefault();
            fragmentPressRef.current = heading.pill;

            return true;
          }

          return false;
        },
        mouseout: (_view, event) => {
          const target =
            event.target instanceof Element
              ? (event.target.closest(".embed[data-wikilink]") ??
                event.target.closest("a[href], [data-wikilink]"))
              : null;

          if (
            target === null ||
            (event.relatedTarget instanceof Node &&
              target.contains(event.relatedTarget))
          ) {
            return false;
          }

          openHover.cancel();
          closeHover.maybeExecute();

          return false;
        },
        mouseover: (view, event) => {
          const target =
            event.target instanceof Element
              ? (event.target.closest<HTMLElement>(".embed[data-wikilink]") ??
                event.target.closest<HTMLElement>("a[href], [data-wikilink]"))
              : null;

          if (
            target === null ||
            event.buttons !== 0 ||
            (event.relatedTarget instanceof Node &&
              target.contains(event.relatedTarget))
          ) {
            return false;
          }

          closeHover.cancel();
          setLinkHover((previous) =>
            previous?.pos === view.posAtDOM(target, 0) ? previous : null
          );
          openHover.maybeExecute(target);

          return false;
        },
        // A press released outside the editor sends its click elsewhere, so
        // each press starts with no fragment press on record.
        pointerdown: () => {
          fragmentPressRef.current = null;

          return false;
        },
      },
      // Words selected inside one block copy without the blocks around them,
      // so words from a list item paste as words rather than as a new item.
      // Reaching both ends of the block copies the block, the way a drag moves
      // it, except in a cell, where a drag takes the row and the words are
      // what the highlight promised.
      transformCopied: (slice, view) => {
        const { doc, selection } = view.state;
        const { $from, $to } = selection;

        const from =
          config.documentPath === undefined ? "" : config.documentPath();

        const range = dragRange(doc, selection);

        const words =
          $from.sameParent($to) &&
          $from.parent.isTextblock &&
          (range === null || isRowRange(range));

        const copied = words
          ? new Slice(
              $from.parent.content.cut($from.parentOffset, $to.parentOffset),
              0,
              0
            )
          : slice;

        return from === null
          ? copied
          : withImageSources(copied, (src) => librarySrc(src, from));
      },
      // A copied image names its file from the notes folder, so the note it
      // lands in writes its own way there.
      transformPasted: (slice, _view, plain) => {
        const from =
          config.documentPath === undefined ? "" : config.documentPath();

        return from === null || plain
          ? slice
          : withImageSources(slice, (src) =>
              isRelativeDestination(src)
                ? attachmentDestination(decodeAttachmentPath(src), from)
                : src
            );
      },
    },
    // EditorContent mounts the view in place. A view built during render
    // sits in a detached element and is rebuilt whole on attach.
    element: null,
    // MarkdownPaste alone decides whether pasted text is markdown.
    enablePasteRules: ["link"],
    extensions: [
      ...createEditorExtensions({
        getTitles: config.titles,
        onHistory: config.onHistory,
        openDiagram: (svg) => {
          setViewer(viewerStateForDrawing(svg));
        },
        openImage: (image) => {
          setViewer(viewerStateFor(image));
        },
        placeholderText: config.placeholderText,
        readClipboardSource: isTauri() ? readClipboardSource : undefined,
        readClipboardText: isTauri()
          ? async () => await commands.readClipboardText()
          : undefined,
        resolveImageSrc: config.resolveImageSrc,
        saveImage: async (image) => {
          const from =
            config.documentPath === undefined ? "" : config.documentPath();

          if (from === null) {
            throw new ExpectedError("Attachments live in the notes folder");
          }

          const dataUrl = await readDataUrl(image);
          const base64 = dataUrl.split(",")[1] ?? "";

          if (base64 === "") {
            throw new ExpectedError("The pasted image was empty");
          }

          return attachmentDestination(await attachImage(base64), from);
        },
        watchEmbed: config.watchEmbed,
      }),
      Find,
      HeadingKeys,
      linkShortcut,
    ],
    immediatelyRender: true,
    injectNonce: styleNonce,
    onCreate: ({ editor: instance }) => {
      editorRef.current = instance;
      config.onReady?.({
        find: createFindHandle(instance),
        focus: () => {
          if (!instance.isDestroyed) {
            const scroller = scrollerRef.current;
            const top = scroller?.scrollTop;

            instance.view.focus();

            // WebKit reveals the selection when the editable it focuses already
            // holds it, and the focus event has put it there by then, so
            // `preventScroll` is ignored and the offset has to be put back.
            if (scroller !== null && top !== undefined) {
              scroller.scrollTop = top;
            }
          }
        },
        getCaretSourceOffset: () =>
          instance.isDestroyed
            ? -1
            : sourceOffset(instance, instance.state.selection.head),
        getContent: () => serializeMarkdown(instance),
        insertText: (text) => {
          if (instance.isDestroyed) {
            return;
          }

          const { schema, selection } = instance.state;
          const content = converterOf(instance).parse(text);

          instance.commands.insertContent(
            cellAround(selection.$from) === null
              ? content
              : cellLines(Fragment.from(schema.nodeFromJSON(content)), schema)
          );
          instance.commands.focus();
        },
        replaceContent: (content, selection, fromDisk = false) => {
          if (instance.isDestroyed || instance.markdown === undefined) {
            return;
          }

          const replacement = instance.schema.nodeFromJSON(
            instance.markdown.parse(content)
          );

          const transaction = instance.state.tr;

          const start = transaction.doc.content.findDiffStart(
            replacement.content
          );

          const end = transaction.doc.content.findDiffEnd(replacement.content);

          if (start !== null && end !== null) {
            const overlap = Math.max(0, start - Math.min(end.a, end.b));
            transaction.replace(
              start,
              end.a + overlap,
              replacement.slice(start, end.b + overlap)
            );
          }

          if (selection !== undefined) {
            try {
              transaction.setSelection(
                TextSelection.between(
                  caretSelection(
                    instance,
                    transaction.doc,
                    content,
                    selection.anchor
                  ).$head,
                  caretSelection(
                    instance,
                    transaction.doc,
                    content,
                    selection.head
                  ).$head
                )
              );
            } catch (error) {
              // The replacement still lands, only without the caret.
              reportFailure("could not restore the caret", error);
            }
          }

          suppressChangeRef.current = true;

          try {
            instance.view.dispatch(
              transaction
                .setMeta("addToHistory", false)
                .setMeta(FROM_DISK, fromDisk)
            );
          } catch (error) {
            suppressChangeRef.current = false;
            throw error;
          }

          suppressChangeRef.current = false;
          rememberSources(instance.markdown, instance.state.doc, content);
        },
        revealSyntax: () => revealSyntax(instance.view),
        setCaretSourceOffset: (offset) => {
          if (instance.isDestroyed) {
            return;
          }

          const selection = caretSelection(
            instance,
            instance.state.doc,
            serializeMarkdown(instance),
            offset
          );

          instance.view.dispatch(instance.state.tr.setSelection(selection));
          centerCaret(instance.view);
        },
        surface: () => instance.view.dom,
      });
    },
    onDestroy: () => {
      dismissHover();
      config.onSelect?.(undefined);
    },
    onTransaction: ({
      editor: instance,
      transaction,
      appendedTransactions,
    }) => {
      if (suppressChangeRef.current) {
        return;
      }

      // What a plugin appends to a transaction that changed nothing is no
      // edit: the trailing paragraph arrives with the caret placed at open.
      if (
        transaction.getMeta("preventUpdate") !== true &&
        transaction.docChanged
      ) {
        config.onChange?.(serializeMarkdown(instance), {
          titleEdited: [transaction, ...appendedTransactions].some(
            touchesTitle
          ),
        });
      }

      // After the edit reaches the document, which reads the previous reader
      // as the caret before it.
      config.onSelect?.(sourceSelectionReader(instance, instance.state));
    },
  });

  // Caret placement must run AFTER EditorContent attaches the view to the
  // DOM -- focus/scroll are no-ops before that, and TipTap's own autofocus
  // would race us, so this effect owns all mount-time caret behavior. A
  // passive effect would paint the note once at the top first.
  useLayoutEffect(() => {
    // Once per editor: a StrictMode replay would scroll and focus again.
    if (editor.isDestroyed || placedRef.current === editor) {
      return;
    }

    placedRef.current = editor;

    rememberSources(
      converterOf(editor),
      editor.state.doc,
      config.initialContent
    );

    const selection =
      config.initialCaret === undefined
        ? Selection.atStart(editor.state.doc)
        : caretSelection(
            editor,
            editor.state.doc,
            config.initialContent,
            config.initialCaret
          );

    const chain = editor.chain();

    // A tab mounted in the background places its caret without taking
    // focus: several editors mount at launch and only one is showing.
    if (config.focusOnMount === true) {
      chain.focus();
    }

    chain
      .command(({ tr }) => {
        tr.setSelection(selection);

        return true;
      })
      .run();
    centerCaret(editor.view);

    if (config.initialFind === undefined) {
      // React draws a table's scroller after the note mounts, before the next frame.
      requestAnimationFrame(() => {
        if (!editor.isDestroyed) {
          centerCaretInBlock(editor.view);
        }
      });
    } else {
      // Find binds after Tiptap's deferred create event, a paint too late.
      createFindHandle(editor).setQuery(config.initialFind);
    }

    windowSyntaxToScreen(editor.view);
  }, [config, editor]);

  const cancelLink = () => {
    setLinkEditor(null);
    editor.commands.focus();
  };

  const removeLink = () => {
    setLinkEditor(null);
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
  };

  // The panel opens the editor where it already sits, so the two are one
  // surface rather than two places a link is changed from.
  const editHoveredLink = () => {
    if (linkHover === null) {
      return;
    }

    // Put the caret in the hovered link first, so the editor's own commands
    // act on it rather than on wherever the caret happened to be.
    const { pos, title } = linkHover;

    if (title === null) {
      editor.commands.setTextSelection(pos);
    } else {
      editor.commands.setNodeSelection(pos);
    }

    dismissHover();
    setLinkEditor((previous) => ({
      id: (previous?.id ?? 0) + 1,
      kind: title === null ? "link" : "wikilink",
      left: linkHover.left,
      text: title ?? wordsAt(editor.state),
      top: linkHover.top,
      url: title === null ? linkHover.url : "",
    }));
  };

  const submitLink = (rawUrl: string, text?: string) => {
    // A wikilink has no url: its title, alias and heading included, is what
    // it is saved as, so submitting one rewrites the whole title.
    if (linkEditor?.kind === "wikilink") {
      setLinkEditor(null);

      if (text !== undefined && text.trim() !== "") {
        editor
          .chain()
          .focus()
          .updateAttributes("wikilink", { title: text.trim() })
          .updateAttributes("embed", { title: text.trim() })
          .run();
      } else {
        editor.commands.focus();
      }

      return;
    }

    const href = normalizeUrl(rawUrl);

    setLinkEditor(null);

    if (href === null) {
      if (rawUrl.trim() !== "") {
        toast.add({
          description: UNSAFE_LINK_REASON,
          title: "could not add link",
          type: "error",
        });
      }

      editor.commands.focus();

      return;
    }

    if (text === undefined || text.trim() === "") {
      editor.commands.focus();
    } else {
      editor
        .chain()
        .focus()
        // Covers the whole link so the words are replaced rather than added
        // to; on a selection with no link yet it changes nothing.
        .extendMarkRange("link")
        .insertContent({
          marks: [{ attrs: { href }, type: "link" }],
          text: text.trim(),
          type: "text",
        })
        .run();
    }
  };

  return (
    <>
      <ScrollArea className="min-h-0 flex-1 select-text" ref={attachScrollArea}>
        <EditorContent className="min-h-full" editor={editor} />
        {linkHover === null || linkEditor !== null ? null : (
          <LinkHover
            onEdit={editHoveredLink}
            onPointerLeave={() => {
              closeHover.maybeExecute();
            }}
            onPointerOver={() => {
              closeHover.cancel();
            }}
            state={linkHover}
          />
        )}
        {linkEditor === null ? null : (
          <LinkEditor
            key={linkEditor.id}
            onCancel={cancelLink}
            onRemove={removeLink}
            onSubmit={submitLink}
            state={linkEditor}
          />
        )}
        {viewer === null ? null : (
          <ViewerDialog
            dismissed={viewer.kind === "image" && viewer.dismissed}
            onClosed={() => {
              setViewer(null);
              const scroller = scrollerRef.current;
              const top = scroller?.scrollTop;

              editorRef.current?.view.focus();

              // WebKit reveals the selection on focus whatever `preventScroll`
              // says, as the ready handle's focus explains, so the offset goes
              // back the same way.
              if (scroller !== null && top !== undefined) {
                scroller.scrollTop = top;
              }
            }}
            surface={viewer.kind === "diagram" ? "card" : "none"}
            title={viewerTitle(viewer)}
            width={viewer.width}
          >
            {viewer.kind === "image" ? (
              <img
                alt={viewer.alt}
                className="h-auto w-full rounded-md"
                src={viewer.src}
              />
            ) : (
              <div
                className="viewer-diagram"
                ref={(host) => {
                  host?.replaceChildren(viewer.svg.cloneNode(true));
                }}
              />
            )}
          </ViewerDialog>
        )}
      </ScrollArea>
      {outlineHost === undefined || outlineHost === null ? null : (
        <NoteOutline editor={editor} host={outlineHost} />
      )}
    </>
  );
}

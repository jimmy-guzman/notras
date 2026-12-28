import { decode } from "mdurl";

import type { NoteMeta } from "./notes";
import { noteFolder, noteTitle } from "./notes";

export interface ConnectionLine {
  /** Where the link or mention starts in `context`, in UTF-16 code units. */
  at: number;
  context: string;
  /** Counted from 1 in the file, frontmatter included. */
  line: number;
}

/** A note connected to the one being read, and the lines that connect them. */
export interface ConnectedNote {
  lines: [ConnectionLine, ...ConnectionLine[]];
  note: NoteMeta;
}

/** A row clamps its line, so a link deep in a paragraph would sit past the ellipsis. */
const CONTEXT_LEAD = 32;

const graphemes = new Intl.Segmenter();

/** The mention's line from a word boundary a little before where it starts, with no character cut in two. */
export function contextFrom(line: Pick<ConnectionLine, "at" | "context">) {
  const lead = line.context.slice(0, line.at).trimEnd();
  const rough = Math.max(0, lead.length - CONTEXT_LEAD);

  if (rough === 0) {
    return line.context;
  }

  const boundary = lead.indexOf(" ", rough);
  const cut = boundary === -1 ? rough : boundary + 1;
  const segment = graphemes.segment(line.context).containing(cut);

  if (segment === undefined) {
    throw new RangeError(`No character at ${cut} in a mention's line`);
  }

  return segment.index === 0
    ? line.context
    : `…${line.context.slice(segment.index)}`;
}

export interface LinkResolver {
  path: (destination: string, from: string) => NoteMeta | undefined;
  title: (target: string, from: string) => NoteMeta | undefined;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

const NOTE_EXTENSION = /\.(?:md|markdown)$/iu;

const CSV_EXTENSION = /\.(?:csv|tsv)$/iu;

const FRAGMENT_OR_QUERY = /[#?]/u;

const IMAGE_EXTENSION = /\.(?:gif|jpe?g|png|svg|webp)$/u;

const HASH = /#/gu;

/** Lowered first: an `i` flag would fold a long s into `svg`, which Rust refuses. */
export function isImageName(name: string) {
  return IMAGE_EXTENSION.test(name.toLowerCase());
}

/** A destination without the fragment or query it carries. */
export function bareDestination(destination: string) {
  return destination.split(FRAGMENT_OR_QUERY, 1)[0] ?? "";
}

/** A destination the webview can fetch on its own: `https:`, `data:`, `asset:`. */
export function hasScheme(destination: string) {
  return SCHEME.test(destination);
}

/** A destination that names a file beside the note rather than a place with a scheme. */
export function isRelativeDestination(destination: string) {
  return !(
    destination.startsWith("#") ||
    destination.startsWith("/") ||
    hasScheme(destination)
  );
}

/** Kept in parity with `is_csv_file` in `crates/notras-core/src/index.rs`. */
export function isCsvPath(destination: string) {
  const name = bareDestination(destination).split("/").at(-1) ?? "";

  return isRelativeDestination(destination) && CSV_EXTENSION.test(name);
}

/**
 * A path the watcher reports, read as a note by its extension alone, as
 * `is_note_file` in `crates/notras-core/src/index.rs` reads a file. A path on
 * disk has no fragment or query to cut, unlike a link destination, and the
 * trailing slash the watcher keeps on a folder named like a note reads as not
 * a note.
 */
export function isNoteFile(path: string) {
  return NOTE_EXTENSION.test(path);
}

/** Kept in parity with `is_note_path` in `crates/notras-core/src/markdown.rs`. */
export function isNotePath(destination: string) {
  if (!isRelativeDestination(destination)) {
    return false;
  }

  const name = bareDestination(destination).split("/").at(-1) ?? "";

  return !name.startsWith(".") && NOTE_EXTENSION.test(name);
}

/**
 * A library path refuses a hidden segment and these characters, so a `..\\`
 * cannot read as a climb elsewhere and a dotfile stays out of reach.
 */
const REFUSED_SEGMENT = /^\.|[\\:\0]/u;

/**
 * Fold a decoded relative path onto the folder of `from`, `.` and `..`
 * included, or say why it cannot: it climbs above the notes root, or it
 * carries a segment a library path refuses.
 */
export function foldPath(
  path: string,
  from: string
): { path: string } | { refused: "climb" | "segment" } {
  const segments: string[] = [];

  for (const segment of [...noteFolder(from).split("/"), ...path.split("/")]) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (segments.pop() === undefined) {
        return { refused: "climb" };
      }

      continue;
    }

    if (REFUSED_SEGMENT.test(segment)) {
      return { refused: "segment" };
    }

    segments.push(segment);
  }

  return { path: segments.join("/") };
}

/** Resolve a destination's path segments without looking up an indexed note. */
function resolveNotePath(destination: string, from: string) {
  return foldPath(decode(bareDestination(destination)), from);
}

function comparePaths(left: string, right: string) {
  const leftPoints = Array.from(left, (char) => char.codePointAt(0));
  const rightPoints = Array.from(right, (char) => char.codePointAt(0));

  const at = leftPoints.findIndex(
    (point, index) => point !== rightPoints[index]
  );

  const a = leftPoints[at];
  const b = rightPoints[at];

  if (at === -1 || a === undefined) {
    return leftPoints.length - rightPoints.length;
  }

  return b === undefined ? 1 : a - b;
}

function namesOf(meta: NoteMeta) {
  return new Set([
    meta.title.toLowerCase(),
    noteTitle(meta.path).toLowerCase(),
  ]);
}

const SPACES = /\s+/gu;

/** A macOS screenshot name holds a narrow no-break space a person cannot type. */
function imageKey(path: string) {
  return path.toLowerCase().replaceAll(SPACES, " ");
}

/**
 * The library image a wikilink target names, by its filename or the end of its
 * path, since another app writes `img/photo.png` where two images share a name.
 * Case and the kind of space aside, the way a title matches, and the same
 * folder then path order settle a tie.
 */
export function resolveImage(images: string[], target: string, from: string) {
  const wanted = imageKey(target.trim());
  const fromFolder = noteFolder(from);

  return images
    .filter((path) => {
      const key = imageKey(path);

      return key === wanted || key.endsWith(`/${wanted}`);
    })
    .toSorted((left, right) => {
      const byFolder =
        Number(noteFolder(right) === fromFolder) -
        Number(noteFolder(left) === fromFolder);

      return byFolder || comparePaths(left, right);
    })
    .at(0);
}

/**
 * A title can come from a heading, so it is not unique, and a link written
 * against a filename has to keep working: hence both names, and the title
 * winning the tie. A path matches exactly first and then without regard to
 * case, since the disk under a Mac does the same.
 */
export function linkResolver(notes: NoteMeta[]): LinkResolver {
  const byName = Map.groupBy(
    notes.flatMap((meta) => [...namesOf(meta)].map((name) => ({ meta, name }))),
    ({ name }) => name
  );

  const byPath = new Map(notes.map((meta) => [meta.path, meta]));

  const byLowerPath = new Map(
    notes.map((meta) => [meta.path.toLowerCase(), meta])
  );

  const named = (name: string, from: string) => {
    const wanted = name.trim().toLowerCase();
    const fromFolder = noteFolder(from);

    return (byName.get(wanted) ?? [])
      .map(({ meta }) => meta)
      .toSorted((left, right) => {
        const byTitle =
          Number(right.title.toLowerCase() === wanted) -
          Number(left.title.toLowerCase() === wanted);

        const byFolder =
          Number(noteFolder(right.path) === fromFolder) -
          Number(noteFolder(left.path) === fromFolder);

        return byTitle || byFolder || comparePaths(left.path, right.path);
      })
      .at(0);
  };

  // The whole name first, so a title holding `#` keeps its links, then the
  // name before each `#` from the last, so `C# tips#Overview` finds
  // `C# tips`. An image's name is never cut: `shot #1.png` is the image,
  // not a heading in a note named `shot`.
  const title: LinkResolver["title"] = (target, from) =>
    named(target, from) ??
    (isImageName(target.trim())
      ? undefined
      : [...target.matchAll(HASH)]
          .toReversed()
          .map(({ index }) => named(target.slice(0, index), from))
          .find((meta) => meta !== undefined));

  const path: LinkResolver["path"] = (destination, from) => {
    const joined = resolveNotePath(destination, from);

    return "path" in joined
      ? (byPath.get(joined.path) ?? byLowerPath.get(joined.path.toLowerCase()))
      : undefined;
  };

  return {
    path,
    title,
  };
}

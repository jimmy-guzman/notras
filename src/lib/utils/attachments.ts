import { decode, encode } from "mdurl";

import { isImageName } from "@/core/links";
import { noteFolder } from "@/core/notes";

/** Undoes `attachmentDestination`'s encoding: `convertFileSrc` encodes again, so a `src` reaches it decoded. */
export function decodeAttachmentPath(src: string) {
  return decode(src, decode.componentChars);
}

/**
 * A label is read as inline Markdown, so what opens inline syntax in it is
 * escaped. An underscore inside a word opens nothing.
 */
export function escapeMarkdownLabel(text: string) {
  return text.replaceAll(
    /[\\`*[\]~<]|&(?=#?\w+;)|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu,
    "\\$&"
  );
}

/** A title ends at its quote. */
export function escapeMarkdownTitle(text: string) {
  return text.replaceAll(/["\\]/gu, "\\$&");
}

function parensBalance(path: string) {
  let depth = 0;

  for (const char of path) {
    depth += Number(char === "(") - Number(char === ")");

    if (depth < 0) {
      return false;
    }
  }

  return depth === 0;
}

/**
 * A library path as the note at `from` writes it: one `..` per folder the
 * note sits in, since a destination resolves against the note. Encoded with
 * only the separators and unreserved marks left bare, since a space ends a bare
 * destination, and with no escape kept, since the path is a name on disk and a
 * `%` in it is a percent sign. Parens stay readable unless they would not
 * balance, which is the one case that breaks a bare destination.
 */
export function attachmentDestination(relativePath: string, from: string) {
  const climb = noteFolder(from)
    .split("/")
    .filter((segment) => segment !== "")
    .map(() => "..");

  const path = [...climb, relativePath].join("/");

  return encode(path, parensBalance(path) ? "/-_.!~*'()" : "/-_.!~*'", false);
}

/** The markdown a dropped file inserts into the note at `from`: an embed for an image, a link otherwise. */
export function attachmentLink(relativePath: string, from: string) {
  const name = relativePath.split("/").at(-1) ?? relativePath;
  const label = escapeMarkdownLabel(name);
  const destination = attachmentDestination(relativePath, from);

  return isImageName(relativePath)
    ? `![${label}](${destination})`
    : `[${label}](${destination})`;
}

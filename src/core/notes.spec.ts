import fixtures from "@fixtures/note-mutations.json";
import titleCases from "@fixtures/note-titles.json";
import { describe, expect, it } from "vitest";

import { parseNote } from "./frontmatter";
import {
  bodyTitle,
  filenameFromTitle,
  noteTitle,
  resolveTitle,
  titleSource,
  wikilinkParts,
} from "./notes";

const VALID_FILENAME = /^(?!\.)[^/\\:]+$/u;
const CR_ENDING = /\r\n?/gu;

describe(wikilinkParts, () => {
  it.each([
    ["a", { alias: "", heading: "", label: "a", link: "a", note: "a" }],
    ["a|b", { alias: "b", heading: "", label: "b", link: "a", note: "a" }],
    ["a#h", { alias: "", heading: "h", label: "a#h", link: "a#h", note: "a" }],
    ["a#h|b", { alias: "b", heading: "h", label: "b", link: "a#h", note: "a" }],
    ["a|", { alias: "", heading: "", label: "a", link: "a", note: "a" }],
    [
      "a|b|c",
      { alias: "b|c", heading: "", label: "b|c", link: "a", note: "a" },
    ],
    ["#h", { alias: "", heading: "h", label: "#h", link: "#h", note: "" }],
    [
      "x.png|400",
      { alias: "400", heading: "", label: "400", link: "x.png", note: "x.png" },
    ],
  ])("should read %j as its note, heading and label", (title, expected) => {
    expect(wikilinkParts(title)).toStrictEqual(expected);
  });
});

describe(noteTitle, () => {
  it.each([
    [String.raw`C:\notes\draft.md`, "draft"],
    [String.raw`\\server\notes\draft.Markdown`, "draft"],
    ["/notes/draft.md", "draft"],
    ["notes/draft.markdown", "draft"],
    ["draft.txt", "draft.txt"],
  ])("should use the filename stem of %s", (path, expected) => {
    expect(noteTitle(path)).toBe(expected);
  });
});

describe(resolveTitle, () => {
  it.each(titleCases)(
    "should resolve $name consistently with Rust",
    ({ content: onDisk, path, expected, line }) => {
      // The native side hands a note over in line feeds alone.
      const content = onDisk.replaceAll(CR_ENDING, "\n");
      const parsed = parseNote(content);

      expect(resolveTitle(path, parsed.body, parsed.frontmatter.title)).toBe(
        expected
      );
      expect(bodyTitle(parsed.body)?.line ?? null).toBe(line);
    }
  );

  // Mirrors `should_strip_the_markdown_extension_case_insensitively` in
  // `crates/notras-core/src/markdown.rs`, case for case, so the two cannot drift.
  it("should strip the markdown extension case-insensitively", () => {
    expect(resolveTitle("NOTE.MD", "")).toBe("NOTE");
    expect(resolveTitle("note.md", "")).toBe("note");
    expect(resolveTitle("Note.Markdown", "")).toBe("Note");
    expect(resolveTitle("note.markdown", "")).toBe("note");
    expect(resolveTitle("notes.txt", "")).toBe("notes.txt");
  });

  it("should name a note with no filename stem untitled, as native creation does", () => {
    expect(resolveTitle("", "")).toBe("untitled");
    expect(resolveTitle(".md", "")).toBe("untitled");
  });
});

describe(titleSource, () => {
  it.each(
    titleCases.flatMap(({ line, ...titled }) =>
      line === null ? [] : [{ ...titled, line }]
    )
  )(
    "should span the line that titles $name",
    ({ content: onDisk, expected, line }) => {
      const content = onDisk.replaceAll(CR_ENDING, "\n");
      const source = titleSource(content);

      expect(source?.title).toBe(expected);
      expect(content.slice(source?.from, source?.to)).toBe(
        parseNote(content).body.split("\n")[line]
      );
    }
  );

  it.each(titleCases.filter(({ line }) => line === null))(
    "should read only the frontmatter title for $name",
    ({ content }) => {
      expect(titleSource(content)?.title).toBe(
        parseNote(content).frontmatter.title
      );
    }
  );
});

describe(filenameFromTitle, () => {
  it("should leave a whole Unicode character at the filename limit", () => {
    expect(filenameFromTitle(`${"a".repeat(59)}😀`)).toBe("a".repeat(59));
    expect(filenameFromTitle(`${"a".repeat(58)}😀`)).toBe(
      `${"a".repeat(58)}😀`
    );
  });

  it.each(fixtures.filenames)(
    "should preserve the shared filename for $title",
    ({ title, expected }) => {
      expect(filenameFromTitle(title)).toBe(expected);
    }
  );

  it.each([
    ["team sync", "team-sync"],
    ["Effect: A Primer", "effect-a-primer"],
    [String.raw`a/b\c:d`, "a-b-c-d"],
    ["  padded  ", "padded"],
    ["lots   of    space", "lots-of-space"],
    ["a -- b", "a-b"],
    [".hidden", "hidden"],
    ["trailing...", "trailing"],
    ["v1.2 notes", "v1.2-notes"],
    ["///", "untitled"],
    ["", "untitled"],
    ["...", "untitled"],
  ])("should turn %j into %j", (title, expected) => {
    expect(filenameFromTitle(title)).toBe(expected);
  });

  it("should cap the length and leave no trailing separator", () => {
    const filename = filenameFromTitle(`${"a".repeat(59)} tail`);

    expect(filename).toHaveLength(59);
    expect(filename.endsWith("-")).toBeFalsy();
  });

  it("should always produce a legal path segment", () => {
    const titles = [
      "Effect: A Primer",
      "a/b",
      ".hidden",
      "",
      "///",
      "café notes",
    ];

    for (const title of titles) {
      expect(filenameFromTitle(title)).toMatch(VALID_FILENAME);
    }
  });
});

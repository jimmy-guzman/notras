import { isWikilinkTitle, readMarkdown } from "@notras/markdown";
import { describe, expect, it } from "vitest";

describe(readMarkdown, () => {
  it("should return the blocks of a note", () => {
    expect(readMarkdown("a [[b]]")).toStrictEqual([
      {
        end: 7,
        inlines: [
          { end: 2, literal: "a ", start: 0, type: "text" },
          { embed: false, end: 7, start: 2, title: "b", type: "wikiLink" },
        ],
        start: 0,
        type: "paragraph",
      },
    ]);
  });

  it("should place a node by the offsets a string slices with", () => {
    const markdown = "😀 é *a*";
    const [paragraph] = readMarkdown(markdown);
    const emph = paragraph?.type === "paragraph" ? paragraph.inlines[1] : null;

    expect(emph?.type).toBe("emph");
    expect(markdown.slice(emph?.start, emph?.end)).toBe("*a*");
  });

  it("should read italic that opens on punctuation around bold", () => {
    expect(readMarkdown("*.**a**a.*")).toMatchObject([
      {
        inlines: [
          {
            inlines: [{ type: "text" }, { type: "strong" }, { type: "text" }],
            type: "emph",
          },
        ],
      },
    ]);
  });
});

describe(isWikilinkTitle, () => {
  it.each(["a", "a|b", "a#h|b", "a\\b", "a\\\\", "\u2028a", "a\u2029b"])(
    "should take %j",
    (title) => {
      expect(isWikilinkTitle(title)).toBeTruthy();
    }
  );

  it.each([
    ["nothing", ""],
    ["a bracket", "a]b"],
    ["a line ending", "a\nb"],
    ["a carriage return", "a\rb"],
    ["a second pipe", "a|b|c"],
    ["a closing backslash", "a\\"],
  ])("should refuse %s", (_name, title) => {
    expect(isWikilinkTitle(title)).toBeFalsy();
  });
});

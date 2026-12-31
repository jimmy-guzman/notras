import syntaxCases from "@fixtures/search-syntax.json";
import { describe, expect, it } from "vitest";

import type { NoteMeta } from "./notes";
import {
  hasSearchSyntax,
  insertSearchFilter,
  parseSearch,
  searchFolders,
  searchSuggestion,
} from "./search";

function note(path: string, tags: string[] = []): NoteMeta {
  return {
    createdAt: new Date(0),
    folder: path.split("/").slice(0, -1).join("/"),
    path,
    pinned: false,
    snippet: null,
    tags,
    title: path,
    updatedAt: new Date(0),
  };
}

describe("palette search", () => {
  it("should replace the filter at the caret while retaining later filters and text", () => {
    const query = "folder:wo budget #review folder:archive";

    expect(searchSuggestion(query, 9)).toStrictEqual({
      kind: "folder",
      value: "wo",
    });
    expect(
      insertSearchFilter(query, { kind: "folder", value: "work/2026" }, 9)
    ).toBe("folder:work/2026 budget #review folder:archive");
    expect(searchSuggestion(query, 14)).toBeUndefined();
  });

  it("should prefer the caret token over a later unfinished filter", () => {
    const query = "folder:wo budget folder:";

    expect(searchSuggestion(query, 9)).toStrictEqual({
      kind: "folder",
      value: "wo",
    });
    expect(
      insertSearchFilter(query, { kind: "folder", value: "work" }, 9)
    ).toBe("folder:work budget folder:");
  });

  it("should combine repeated filters anywhere with free text", () => {
    expect(
      parseSearch("budget #Work folder:work q3 #review folder:work/2026")
    ).toStrictEqual({
      filters: [
        { kind: "tag", value: "work" },
        { kind: "folder", value: "work" },
        { kind: "tag", value: "review" },
        { kind: "folder", value: "work/2026" },
      ],
      incomplete: false,
      query: "budget q3",
    });
  });

  it("should decode quoted spaces and escaped quotes and backslashes", () => {
    expect(
      parseSearch(String.raw`folder:"a \"quote\" \\ b" budget`).filters
    ).toStrictEqual([{ kind: "folder", value: 'a "quote" \\ b' }]);
  });

  it("should distinguish incomplete filters from free text", () => {
    for (const query of ["folder:", 'folder:"work', "#", 'folder:""']) {
      expect(parseSearch(query).incomplete).toBeTruthy();
    }

    expect(parseSearch("budget")).toStrictEqual({
      filters: [],
      incomplete: false,
      query: "budget",
    });
  });

  it("should replace the suggested token while preserving the rest", () => {
    expect(
      insertSearchFilter("budget #work folder:wo", {
        kind: "folder",
        value: "work/active",
      })
    ).toBe("budget #work folder:work/active ");
    expect(
      insertSearchFilter("folder:work budget #re", {
        kind: "tag",
        value: "review",
      })
    ).toBe("folder:work budget #review ");
    expect(
      insertSearchFilter("#work budget", { kind: "folder", value: 'a "quote"' })
    ).toBe(String.raw`#work budget folder:"a \"quote\"" `);
    expect(searchSuggestion("#work ")).toBeUndefined();
    expect(searchSuggestion("budget folder:wo")).toStrictEqual({
      kind: "folder",
      value: "wo",
    });
  });

  it("should quote a filter value that holds a next-line character", () => {
    expect(insertSearchFilter("", { kind: "folder", value: "a\u{85}b" })).toBe(
      'folder:"a\u{85}b" '
    );
  });

  it("should list every folder and count the notes in its entire subtree", () => {
    expect(
      searchFolders(
        ["work/2026", "empty", "work"],
        [
          note("a.md"),
          note("work/2026/b.md"),
          note("work/2026/c.md"),
          note("work/d.md"),
          note("workbench/e.md"),
        ]
      )
    ).toStrictEqual([
      { count: 0, folder: "empty" },
      { count: 3, folder: "work" },
      { count: 2, folder: "work/2026" },
      { count: 1, folder: "workbench" },
    ]);
  });

  it("should list the folders of notes the folder list is missing", () => {
    expect(searchFolders([], [note("work/2026/b.md")])).toStrictEqual([
      { count: 1, folder: "work" },
      { count: 1, folder: "work/2026" },
    ]);
  });

  it("should complete an empty filter before existing text and filters", () => {
    expect(searchSuggestion("folder: budget #work ")).toStrictEqual({
      kind: "folder",
      value: "",
    });
    expect(
      insertSearchFilter("folder: budget #work ", {
        kind: "folder",
        value: "work/active",
      })
    ).toBe("folder:work/active budget #work ");
  });
});

describe("search text", () => {
  it.each([
    "coffee OR tea",
    '"command line" -draft',
    '-"command line"',
    '-"fix #12"',
    'coffee -"see link:x"',
    '"command li',
  ])("should pass %s through as typed", (text) => {
    expect(parseSearch(text)).toStrictEqual({
      filters: [],
      incomplete: false,
      query: text,
    });
  });

  it("should end a word at a next-line character", () => {
    expect(parseSearch("zzz\u{85}-coffee").query).toBe("zzz -coffee");
  });
});

describe("search syntax", () => {
  it.each(syntaxCases)(
    "should read $text as syntax: $syntax",
    ({ syntax, text }) => {
      expect(hasSearchSyntax(text)).toBe(syntax);
    }
  );

  it("should read a quote as a phrase before it holds a word", () => {
    expect(hasSearchSyntax('zzz "')).toBeTruthy();
  });
});

describe("phrases beside filters", () => {
  it.each(['"C:\\"', '-"C:\\"'])(
    "should end %s at its quote and read the filter after it",
    (phrase) => {
      expect(parseSearch(`${phrase} #work`)).toStrictEqual({
        filters: [{ kind: "tag", value: "work" }],
        incomplete: false,
        query: phrase,
      });
    }
  );
});

describe("relationship and destination filters", () => {
  it("should preserve quoted phrases and canonical note paths", () => {
    expect(
      parseSearch(
        'budget mention:"Ada Lovelace" to:projects/atlas.md from:inbox/a.md link:github.com'
      ).filters
    ).toStrictEqual([
      { kind: "mention", value: "Ada Lovelace" },
      { kind: "to", value: "projects/atlas.md" },
      { kind: "from", value: "inbox/a.md" },
      { kind: "link", value: "github.com" },
    ]);
    expect(
      insertSearchFilter("folder:work #review from:Atl", {
        kind: "from",
        value: "projects/atlas.md",
      })
    ).toBe("folder:work #review from:projects/atlas.md ");
  });
});

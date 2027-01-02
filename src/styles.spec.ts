import { Buffer } from "node:buffer";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Read from disk rather than importing. The Tailwind plugin owns `.css`
 * resolution, so a `?raw` import of `styles.css` resolves to an empty string.
 */
const projectFile = (...segments: string[]) =>
  readFileSync(path.join(process.cwd(), ...segments), "utf-8");

const source = projectFile("src", "styles.css");

const LIGHT_MARKER = "@media (prefers-color-scheme: light)";

const TOKEN = /--(?<name>[\w-]+):\s*(?<value>#[\da-f]{6})\b/gu;

const readTokens = (css: string) => {
  const tokens = new Map<string, string>();

  for (const { groups } of css.matchAll(TOKEN)) {
    const name = groups?.name;
    const value = groups?.value;

    if (name !== undefined && value !== undefined) {
      tokens.set(name, value);
    }
  }

  return tokens;
};

/** The selector a theme's dark rule opens on: bare `:root` for the default. */
const THEME_SELECTOR = /^(?<value>:root[^,{]*)/mu;

/**
 * Every theme in `src/themes/`, split at its light scheme. A theme added there
 * is held to every palette test below without being listed.
 */
const themes = readdirSync(path.join(process.cwd(), "src", "themes")).map(
  (file) => {
    const css = projectFile("src", "themes", file);
    const markerAt = css.indexOf(LIGHT_MARKER);
    const selector = THEME_SELECTOR.exec(css)?.groups?.value?.trim();

    if (markerAt === -1 || selector === undefined) {
      throw new Error(`could not read the schemes of src/themes/${file}`);
    }

    return {
      css,
      dark: readTokens(css.slice(0, markerAt)),
      light: readTokens(css.slice(markerAt)),
      name: path.basename(file, ".css"),
      selector,
    };
  }
);

const palettes = themes.flatMap(({ dark, light, name }) => [
  { other: light, scheme: `${name} dark`, tokens: dark },
  { other: dark, scheme: `${name} light`, tokens: light },
]);

const defaultTheme = themes.find(({ selector }) => selector === ":root");

if (defaultTheme === undefined) {
  throw new Error("no theme in src/themes/ is on bare :root");
}

const toChannel = (byte: number) => {
  const ratio = byte / 255;

  return ratio <= 0.03928 ? ratio / 12.92 : ((ratio + 0.055) / 1.055) ** 2.4;
};

const luminance = (hex: string) => {
  const [red, green, blue] = [1, 3, 5].map((offset) =>
    toChannel(Number.parseInt(hex.slice(offset, offset + 2), 16))
  );

  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`${hex} is not a six-digit hex colour`);
  }

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

const contrast = (foreground: string, background: string) => {
  const lower = Math.min(luminance(foreground), luminance(background));
  const upper = Math.max(luminance(foreground), luminance(background));

  return (upper + 0.05) / (lower + 0.05);
};

const tokenValue = (
  scheme: string,
  tokens: Map<string, string>,
  name: string
) => {
  const value = tokens.get(name);

  if (value === undefined) {
    throw new Error(`--${name} is missing from the ${scheme} palette`);
  }

  return value;
};

const firstMatch = (pattern: RegExp, text: string, what: string) => {
  const found = pattern.exec(text);
  const value = found?.groups?.value;

  if (value === undefined) {
    throw new Error(`could not read ${what}`);
  }

  return value;
};

const SYNTAX = [
  "syntax-comment",
  "syntax-function",
  "syntax-keyword",
  "syntax-keyword-control",
  "syntax-keyword-import",
  "syntax-member",
  "syntax-number",
  "syntax-operator",
  "syntax-punctuation",
  "syntax-string",
  "syntax-tag",
  "syntax-type",
];

/**
 * Every pair a reader actually sees, as `[text, surface]`. A code block sits on
 * `--card` while source mode is transparent onto `--background`, so the syntax
 * ramp and the diff inks are painted on both and have to clear the floor on both. `--muted` carries
 * the inline-code chip Typeset paints, which body text and a muted
 * heading both sit inside, and the `Kbd` chip, whose own text is
 * `--muted-foreground`.
 */
const PAIRS: [text: string, surface: string][] = [
  ["foreground", "background"],
  ["foreground", "shell"],
  ["muted-foreground", "shell"],
  ["primary", "shell"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["foreground", "muted"],
  ["muted-foreground", "muted"],
  ["muted-foreground", "background"],
  ["muted-foreground", "card"],
  ["muted-foreground", "popover"],
  ["accent-foreground", "accent"],
  ["secondary-foreground", "secondary"],
  ["primary-foreground", "primary"],
  ["primary", "background"],
  ["destructive", "background"],
  ["destructive", "popover"],
  ["destructive", "card"],
  ["success", "background"],
  ["success", "card"],
  ["warning", "background"],
  ["warning", "card"],
  ["foreground", "selection"],
  ...SYNTAX.flatMap((role): [string, string][] => [
    [role, "background"],
    [role, "card"],
  ]),
];

const AA = 4.5;

const toLinear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

const toGamma = (channel: number) =>
  channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;

const toOklab = (hex: string) => {
  const [red, green, blue] = [1, 3, 5].map((offset) =>
    toLinear(Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
  );

  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`${hex} is not a six-digit hex colour`);
  }

  const long = Math.cbrt(
    0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue
  );

  const medium = Math.cbrt(
    0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue
  );

  const short = Math.cbrt(
    0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue
  );

  return [
    0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short,
    1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short,
    0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short,
  ] as const;
};

const fromOklab = ([lightness, a, b]: readonly [number, number, number]) => {
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;

  const channels = [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ].map((channel) =>
    Math.round(Math.min(1, Math.max(0, toGamma(channel))) * 255)
  );

  return `#${Buffer.from(channels).toString("hex")}`;
};

/** `src/components/ui/toast.tsx` paints a toast 7% of its ink over `--popover`. */
const toastSurface = (ink: string, popover: string) => {
  const [inkL, inkA, inkB] = toOklab(ink);
  const [popoverL, popoverA, popoverB] = toOklab(popover);

  return fromOklab([
    popoverL * 0.93 + inkL * 0.07,
    popoverA * 0.93 + inkA * 0.07,
    popoverB * 0.93 + inkB * 0.07,
  ]);
};

const PLACEHOLDER_FLOOR = 2;

/** Oklab distance under which a selection fill no longer reads apart from the surface beneath it. */
const SELECTION_FLOOR = 0.03;

const oklabDistance = (first: string, second: string) => {
  const [firstL, firstA, firstB] = toOklab(first);
  const [secondL, secondA, secondB] = toOklab(second);

  return Math.hypot(firstL - secondL, firstA - secondA, firstB - secondB);
};

describe.each(palettes)("$scheme palette", ({ other, scheme, tokens }) => {
  it.each(PAIRS)("should clear WCAG AA for %s on %s", (text, surface) => {
    const ratio = contrast(
      tokenValue(scheme, tokens, text),
      tokenValue(scheme, tokens, surface)
    );

    expect(ratio).toBeGreaterThanOrEqual(AA);
  });

  it.each(["destructive", "info", "success", "warning"])(
    "should clear WCAG AA for a %s toast title on its tinted surface",
    (ink) => {
      const color = tokenValue(scheme, tokens, ink);

      expect(
        contrast(
          color,
          toastSurface(color, tokenValue(scheme, tokens, "popover"))
        )
      ).toBeGreaterThanOrEqual(AA);
    }
  );

  it("should keep the placeholder readable without competing with the caret", () => {
    const ratio = contrast(
      tokenValue(scheme, tokens, "faint"),
      tokenValue(scheme, tokens, "background")
    );

    expect(ratio).toBeGreaterThanOrEqual(PLACEHOLDER_FLOOR);
  });

  it("should define the same token names as the other scheme", () => {
    expect([...tokens.keys()].toSorted()).toStrictEqual(
      [...other.keys()].toSorted()
    );
  });

  it("should define the same token names as the default theme", () => {
    expect([...tokens.keys()].toSorted()).toStrictEqual(
      [...defaultTheme.dark.keys()].toSorted()
    );
  });
});

const COMMENT = /\/\*[\s\S]*?\*\//gu;
const URL_VALUE = /url\([^)]*\)/gu;

/**
 * Every rule as its prelude and the declarations it holds, whitespace collapsed
 * so a selector the formatter wrapped across lines reads as one string. Tracks
 * brace depth rather than splitting on braces, so a rule nested in an at-rule is
 * still seen, and drops comments and `url()` values first because either can
 * carry a brace. A rule holding a nested one keeps only the declarations after
 * that nested block, which no caller here reads.
 */
const rulesOf = (css: string) => {
  const rules: { body: string; prelude: string }[] = [];
  const open: string[] = [];

  let buffer = "";

  for (const character of css
    .replaceAll(COMMENT, "")
    .replaceAll(URL_VALUE, "")) {
    if (character === "{") {
      open.push(
        (buffer.split(";").at(-1) ?? "").trim().replaceAll(/\s+/gu, " ")
      );
      buffer = "";
    } else if (character === "}") {
      rules.push({ body: buffer, prelude: open.pop() ?? "" });
      buffer = "";
    } else {
      buffer += character;
    }
  }

  return rules.filter(({ prelude }) => prelude !== "");
};

const preludesOf = (css: string) => rulesOf(css).map(({ prelude }) => prelude);

const TASK_LIST = 'ul[data-type="taskList"]';

const LIST_ITEM = /\bli\b/u;

const taskRowSelectors = preludesOf(source).filter(
  (prelude) => prelude.includes(TASK_LIST) && LIST_ITEM.test(prelude)
);

/**
 * A prelude is a whole selector list, so one comma-separated rule can hold a
 * child-combinator selector and a descendant one at once. Requiring `> li`
 * somewhere in the prelude would pass on the safe half alone, which is why the
 * descendant form is rejected outright rather than left to the positive check.
 */
const DESCENDANT_ROW = /ul\[data-type="taskList"\]\s+li\b/u;

/**
 * A task item holds `paragraph block*`, so a list nested inside one renders as
 * an ordinary `ul` of plain `li`. The row recipe sets `display: flex`, which is
 * not `list-item` and generates no marker box, so reaching a row through a
 * descendant `li` deletes the markers of every list a task carries.
 */
describe("task list styling", () => {
  it("should reach a task row as a child of its own list", () => {
    expect(taskRowSelectors).not.toStrictEqual([]);
    expect(
      taskRowSelectors.filter((prelude) =>
        prelude.includes(`${TASK_LIST} > li`)
      )
    ).toStrictEqual(taskRowSelectors);
    expect(
      taskRowSelectors.filter((prelude) => DESCENDANT_ROW.test(prelude))
    ).toStrictEqual([]);
  });
});

const typeset = projectFile("src", "typeset.css");

const TEXT_TONES = ["destructive", "faint", "foreground", "muted-foreground"];

/**
 * Typeset takes no colour of its own. It derives two paint roles from theme
 * tokens, and every colour it draws comes from one of those two or from
 * `--color-foreground`. Reading them out of the vendored file is what
 * catches an upgrade that repoints one, since nothing else would.
 */
const typesetRole = (role: string) => {
  const found = new RegExp(
    String.raw`--typeset-${role}:\s*var\(\s*--color-(?<token>[\w-]+)`,
    "u"
  ).exec(typeset);

  const token = found?.groups?.token;

  if (token === undefined) {
    throw new Error(`--typeset-${role} does not read a --color-* token`);
  }

  return token;
};

const MARKER_COLOUR =
  /::marker\s*\{\s*color:\s*var\(--typeset-(?<role>[\w-]+)\)/gu;

const INLINE_CODE_COLOUR =
  /\.typeset-note :not\(pre\) > code \{[^}]*?\bcolor: var\(--(?<value>[\w-]+)\)/u;

const markerRoles = [...typeset.matchAll(MARKER_COLOUR)].map(
  ({ groups }) => groups?.role
);

/**
 * Markers need text contrast even when upstream changes their token mapping.
 * A border token can leave a visible bullet unreadable on the note surface.
 */
describe("note surface colours", () => {
  it("should paint every muted glyph in a text tone", () => {
    expect(TEXT_TONES).toContain(typesetRole("muted"));
  });

  it("should paint every rule in the border tone", () => {
    expect(typesetRole("rule")).toBe("border");
  });

  it("should paint every marker in the muted role", () => {
    expect(markerRoles).not.toStrictEqual([]);
    expect([...new Set(markerRoles)]).toStrictEqual(["muted"]);
  });

  it("should pin the inline-code chip rather than let it inherit a muted tone", () => {
    expect(
      firstMatch(INLINE_CODE_COLOUR, source, "the inline-code colour")
    ).toBe("foreground");
  });
});

const blockOf = (css: string, selector: string) => {
  const at = css.indexOf(`${selector} {`);

  if (at === -1) {
    throw new Error(`${selector} is missing from src/styles.css`);
  }

  return css.slice(at, css.indexOf("}", at));
};

const notePreset = blockOf(source, ".typeset-note");

describe("shared surface colors", () => {
  it("should set code at regular weight and upright unless a token shapes it", () => {
    const code = blockOf(source, ".ProseMirror pre");

    expect(code).toContain("font-weight: 400;");
    expect(code).toContain("font-style: normal;");
    expect(source).not.toContain(".hljs-");
  });

  it("should keep native scrollbar colors and width", () => {
    const html = blockOf(source, "html");

    expect(html).toContain("scrollbar-color: auto;");
    expect(html).not.toContain("scrollbar-width:");
  });

  it("should use one readable selection treatment inside and outside the editor", () => {
    const selection = blockOf(
      source,
      "::selection,\n  .ProseMirror .selected-text"
    );

    expect(selection).toContain("color: var(--foreground);");
    expect(selection).toContain("background: var(--selection);");
  });

  it("should let forced colors supply the scrollbar and selection colors", () => {
    const forced = source.slice(
      source.indexOf("@media (forced-colors: active)")
    );

    expect(blockOf(forced, "html")).toContain("scrollbar-color: auto;");

    const selection = blockOf(
      forced,
      "::selection,\n    .ProseMirror .selected-text"
    );

    expect(selection).toContain("color: HighlightText;");
    expect(selection).toContain("background: Highlight;");
  });

  it("should keep completed task content at the secondary ink contrast", () => {
    const completed = blockOf(
      source,
      '.ProseMirror ul[data-type="taskList"] > li[data-checked="true"] > div'
    );

    expect(completed).toContain("color: var(--muted-foreground);");
    expect(completed).toContain("text-decoration: line-through;");
    expect(completed).not.toContain("opacity:");
  });

  it("should paint link editor fields with a pair the contrast spec checks", () => {
    const field = blockOf(source, ".link-editor-input");

    expect(field).toContain("color: var(--foreground);");
    expect(field).toContain("background: var(--muted);");
  });

  it("should give a selected slash-menu hint the selected row's ink", () => {
    expect(
      blockOf(source, ".suggestion-item-selected .suggestion-hint")
    ).toContain("color: var(--accent-foreground);");
  });

  it.each([".code-block-button:hover", ".code-block-language:hover"])(
    "should paint %s with the accent's own ink",
    (selector) => {
      expect(blockOf(source, selector)).toContain(
        "color: var(--accent-foreground);"
      );
    }
  );
});

/**
 * The three controls plus the three faces are the whole tuning surface, so a
 * dropped line falls back to a Typeset default in silence: `--typeset-size`
 * would follow the container instead of the base size, and
 * `--typeset-font-heading` would resolve `var(--font-heading)`, which this app
 * does not define, making the `font-family` declaration invalid.
 */
const TYPESET_CONTROLS = [
  "flow",
  "font-body",
  "font-heading",
  "font-mono",
  "leading",
  "size",
];

describe("the note preset", () => {
  it.each(TYPESET_CONTROLS)("should set --typeset-%s", (control) => {
    expect(notePreset).toContain(`--typeset-${control}:`);
  });

  it("should use system sans for prose and headings while retaining mono for code", () => {
    expect(notePreset).toContain("--typeset-font-body: var(--font-sans)");
    expect(notePreset).toContain("--typeset-font-heading: var(--font-sans)");
    expect(notePreset).toContain("--typeset-font-mono: var(--font-mono)");
  });

  it("should scale h2 and h3 from rules no less specific than the generic one", () => {
    expect(blockOf(source, ".typeset-note h2")).toContain(
      "--heading-scale: 1.56;"
    );
    expect(blockOf(source, ".typeset-note h3")).toContain(
      "--heading-scale: 1.33;"
    );
    expect(source.match(/\[data-heading/gu)).toHaveLength(
      source.match(/:where\(\[data-heading/gu)?.length ?? 0
    );
  });
});

describe.each(palettes)("$scheme reading contrast", ({ scheme, tokens }) => {
  it.each(["background", "card", "muted"])(
    "should keep placeholder text above AA on %s",
    (surface) => {
      expect(
        contrast(
          tokenValue(scheme, tokens, "faint"),
          tokenValue(scheme, tokens, surface)
        )
      ).toBeGreaterThanOrEqual(AA);
    }
  );

  it.each(["background", "card"])(
    "should keep body text above AAA on %s",
    (surface) => {
      expect(
        contrast(
          tokenValue(scheme, tokens, "foreground"),
          tokenValue(scheme, tokens, surface)
        )
      ).toBeGreaterThanOrEqual(7);
    }
  );

  it.each(["background", "card", "muted", "popover", "shell"])(
    "should keep the selection apart from the %s it highlights text on",
    (surface) => {
      expect(
        oklabDistance(
          tokenValue(scheme, tokens, "selection"),
          tokenValue(scheme, tokens, surface)
        )
      ).toBeGreaterThanOrEqual(SELECTION_FLOOR);
    }
  );

  it("should fill a code fence apart from the background it sits on", () => {
    expect(tokenValue(scheme, tokens, "card")).not.toBe(
      tokenValue(scheme, tokens, "background")
    );
  });

  it("should keep the muted fill apart from the popover it marks a pressed control on", () => {
    expect(tokenValue(scheme, tokens, "muted")).not.toBe(
      tokenValue(scheme, tokens, "popover")
    );
  });
});

describe("paper palette", () => {
  it.each(themes)(
    "should print a $name fence on the dark card with the dark syntax inks",
    ({ css, selector }) => {
      const scope = selector === ":root" ? "" : `${selector} `;

      expect(css).toContain(
        `${selector},\n${scope}.print-sheet .code-block-wrapper {`
      );
    }
  );

  it("should keep the fence's ink on the dark card", () => {
    expect(source).toContain(
      ".print-sheet .code-block-wrapper {\n    color: var(--foreground);"
    );
  });

  it("should print inline code on the paper's muted surface", () => {
    expect(
      blockOf(source, ".print-sheet .ProseMirror :not(pre) > code")
    ).toContain("background: var(--muted);");
  });

  it("should print a note link without its underline", () => {
    expect(
      blockOf(source, ".print-sheet :is(a[data-note], .wikilink)")
    ).toContain("text-decoration-line: none;");
  });

  it("should zoom the sheet by 1.25 over 4/3 so 16px prints at 12pt", () => {
    const print = source.slice(source.indexOf("@media print"));

    expect(blockOf(print, ".print-sheet")).toContain("zoom: 0.9375;");
  });

  it("should break a shown embed across pages as a block, where the screen keeps it inline", () => {
    const print = source.slice(source.indexOf("@media print"));

    expect(blockOf(source, ".ProseMirror .embed[data-shown]")).toContain(
      "display: inline-block;"
    );
    expect(
      blockOf(print, ".print-sheet .ProseMirror .embed[data-shown]")
    ).toContain("display: block;");
  });

  it("should hide what ProseMirror keeps beside a shown embed only on paper", () => {
    const print = source.slice(source.indexOf("@media print"));

    expect(print).toContain(
      ".print-sheet .ProseMirror-separator:has(+ .embed[data-shown]),"
    );
    expect(
      blockOf(
        print,
        "~ :is(.ProseMirror-separator, .ProseMirror-trailingBreak)"
      )
    ).toContain("display: none !important;");
  });
});

describe("shown embeds", () => {
  it("should fill the line and hold a list marker at the embed's head", () => {
    const embed = blockOf(source, ".ProseMirror .embed[data-shown]");

    expect(embed).toContain("width: 100%;");
    expect(embed).toContain("vertical-align: top;");
  });

  it("should hide the native caret where the margin caret stands in for it", () => {
    expect(source).toContain(".embed[data-shown][data-caret],");
    expect(
      blockOf(
        source,
        ".ProseMirror:focus:has(\n    .embed[data-shown][data-caret],\n    .ProseMirror-separator:first-child\n      + [data-image][data-caret]\n      + .ProseMirror-separator\n      + .ProseMirror-trailingBreak\n  )"
      )
    ).toContain("caret-color: transparent;");
  });

  it("should space only a note embed, and only after text", () => {
    expect(blockOf(source, ".ProseMirror .embed[data-shown]")).not.toContain(
      "margin-block-start"
    );
    expect(
      blockOf(source, ".ProseMirror .embed[data-shown][data-wikilink]")
    ).toContain("margin-block-start: var(--typeset-flow);");
    expect(
      blockOf(
        source,
        ".ProseMirror .ProseMirror-separator:first-child + .embed[data-shown]"
      )
    ).toContain("margin-block-start: 0;");
  });

  it("should strike a shown embed in a checked task", () => {
    expect(
      blockOf(
        source,
        '.ProseMirror\n  ul[data-type="taskList"]\n  > li[data-checked="true"]\n  > div\n  .embed[data-shown]'
      )
    ).toContain("text-decoration: line-through;");
  });

  it("should lift only an image alone in its paragraph in a list", () => {
    expect(
      blockOf(
        source,
        ".ProseMirror\n  li\n  .ProseMirror-separator:first-child\n  + [data-image]:has(+ .ProseMirror-separator + .ProseMirror-trailingBreak)"
      )
    ).toContain("vertical-align: top;");
  });
});

describe("reading typography", () => {
  it("should use 18px prose with the existing reading line-height", () => {
    expect(notePreset).toContain("--typeset-size: 1.125rem;");
    expect(notePreset).toContain("font-size: var(--typeset-size);");
    expect(notePreset).toContain("--typeset-leading: 1.65;");
  });

  it("should keep the same prose size across window widths", () => {
    expect(source.match(/--typeset-size:\s*[^;]+;/gu)).toStrictEqual([
      "--typeset-size: 1.125rem;",
      "--typeset-size: 1rem;",
    ]);
  });

  it("should measure and print paper at 16px", () => {
    const screen = source.slice(0, source.indexOf("@media print"));

    expect(blockOf(screen, ".print-sheet .typeset-note")).toContain(
      "--typeset-size: 1rem;"
    );
  });

  it("should use the same 14px code size in fences and source mode", () => {
    const code = blockOf(source, ".ProseMirror pre");
    const raw = blockOf(source, '[data-source-editor="true"] .ProseMirror pre');

    expect(code).toContain("font-size: 0.875rem;");
    expect(code).toContain("line-height: 1.5;");
    expect(raw).not.toContain("font-size:");
    expect(raw).not.toContain("line-height:");
  });

  it("should size inline code with the sentence around it", () => {
    expect(blockOf(source, ".typeset-note :not(pre) > code")).toContain(
      "font-size: 0.9em;"
    );
  });
});

/**
 * The row's pull-back must cancel the checkbox width and flex gap so the
 * marker column stays aligned as the note's font size changes.
 */
const CHECKBOX_WIDTH = /> label > input \{[^}]*?width:\s*(?<value>[\d.]+)em/u;

const TASK_ROW_GAP = /taskList"\] > li \{[^}]*?gap:\s*(?<value>[\d.]+)em/u;

const TASK_LIST_PADDING =
  /taskList"\] \{[^}]*?padding-inline-start:\s*(?<value>[\d.]+)em/u;

describe("task list ladder", () => {
  it("should cancel exactly the checkbox and the gap beside it", () => {
    const box = firstMatch(CHECKBOX_WIDTH, source, "the checkbox width");
    const gap = firstMatch(TASK_ROW_GAP, source, "the task row gap");

    expect(source).toContain(
      `margin-inline-start: calc(-${box}em - ${gap}em);`
    );
  });

  it("should pad a task list like the lists it shares a ladder with", () => {
    expect(typeset).toContain("padding-inline-start: 1.5em;");
    expect(firstMatch(TASK_LIST_PADDING, source, "the task list padding")).toBe(
      "1.5"
    );
  });
});

/**
 * Two node views put a wrapper between a list item and its content: a task
 * item's own content div, and `.code-block-wrapper` around a fence. Either one
 * hides Typeset's `li > ul` and `li > pre` steps, so a block that should sit on
 * the list's tighter rhythm takes the gap that separates top-level blocks
 * instead. `src/styles.css` restates both values. A re-fetch through
 * `scripts/update-typeset.sh` that moves either step would leave the
 * restatement behind at the old number, with nothing else reading both files.
 *
 * A list nested under a task row is the exception and is held against the
 * nested task list beside it instead. Typeset calibrated its step against a
 * line of text and a task row is taller than one, so the two lists have to move
 * together or a nested bullet drifts away from the rows around it.
 */
const TYPESET_NESTED_STEP =
  /li > ol\) \{[^}]*?margin-block-start:\s*(?<value>[\d.]+em)/u;

const TASK_NESTED_QUOTE =
  /> div > blockquote \{\s*margin-block-start:\s*(?<value>[\d.]+em)/u;

const TASK_NESTED_LIST =
  /> :where\(ol, ul:not\(\[data-type="taskList"\]\)\) \{\s*margin-block-start:\s*(?<value>[\d.]+em)/u;

const NESTED_TASK_LIST =
  /taskList"\] ul\[data-type="taskList"\] \{\s*margin-block:\s*(?<value>[\d.]+em)/u;

const TYPESET_ITEM_STEP =
  /:where\(li\) \{[^}]*?margin-block-start:\s*(?<value>[\d.]+em)/u;

const LIST_AFTER_LIST =
  /\+ :is\(ul, ol\) \{\s*margin-block-start:\s*(?<value>[\d.]+em)/u;

const TYPESET_NESTED_FENCE =
  /li > pre\) \{[^}]*?margin-block-start:\s*(?<value>calc\([^)]*\))/u;

describe("nested block rhythm", () => {
  it("should restate typeset's nested step for a quote under a task row", () => {
    expect(
      firstMatch(TASK_NESTED_QUOTE, source, "the task row's nested quote step")
    ).toBe(firstMatch(TYPESET_NESTED_STEP, typeset, "typeset's nested step"));
  });

  it("should step a list under a task row like the nested task list beside it", () => {
    expect(
      firstMatch(TASK_NESTED_LIST, source, "the task row's nested list step")
    ).toBe(firstMatch(NESTED_TASK_LIST, source, "the nested task list step"));
  });

  it("should step a list after a list like an item in it", () => {
    expect(
      firstMatch(LIST_AFTER_LIST, source, "the list after a list step")
    ).toBe(firstMatch(TYPESET_ITEM_STEP, typeset, "typeset's item step"));
  });

  it("should restate typeset's nested step for a fence in a list item", () => {
    expect(source).toContain(
      `margin-block-start: ${firstMatch(TYPESET_NESTED_FENCE, typeset, "typeset's nested fence step")};`
    );
  });
});

const TABLE_LAYOUT = /\.tableWrapper table \{\s*width:\s*(?<value>[\w-]+);/u;

const CELL_CAP = /:is\(th, td\) > p \{\s*max-width:\s*(?<value>\d+ch)/u;

describe("wide tables", () => {
  it("should lay a table out at its content width", () => {
    expect(firstMatch(TABLE_LAYOUT, source, "the table's layout width")).toBe(
      "max-content"
    );
  });

  it("should wrap a cell's text past about 40 characters", () => {
    expect(firstMatch(CELL_CAP, source, "the cell paragraph cap")).toBe("40ch");
  });
});

const rustBackground = (rustSource: string, name: string) => {
  const pattern = new RegExp(
    String.raw`${name}: Color = Color\(\s*0x(?<red>[\da-f]{2}),\s*0x(?<green>[\da-f]{2}),\s*0x(?<blue>[\da-f]{2})`,
    "u"
  );

  const found = pattern.exec(rustSource);

  if (found === null) {
    throw new Error(`could not read ${name} from src-tauri/src/lib.rs`);
  }

  return `#${found.groups?.red}${found.groups?.green}${found.groups?.blue}`;
};

const BACKGROUND = /background-color:\s*(?<value>#[\da-f]{6})\b/u;

const TAURI_BACKGROUND = /"backgroundColor":\s*"(?<value>#[\da-f]{6})"/u;

/** Attribute order is the formatter's business, so the tag is found by name. */
const COLOR_SCHEME_META =
  /<meta(?=[^>]*name="color-scheme")[^>]*content="(?<value>[^"]+)"/u;

const html = projectFile("index.html");

const launchStyle = html.slice(
  html.indexOf("<style>") + "<style>".length,
  html.indexOf("</style>")
);

const launchMarkerAt = launchStyle.indexOf(LIGHT_MARKER);
const rust = projectFile("src-tauri", "src", "lib.rs");
const tauriConfig = projectFile("src-tauri", "tauri.conf.json");

const htmlBackground = (css: string, selector: string, what: string) => {
  const rule = rulesOf(css).find(({ prelude }) => prelude === selector);

  return firstMatch(BACKGROUND, rule?.body ?? "", what);
};

/**
 * The launch background is restated outside the stylesheet, because the window
 * and the webview both paint before it loads. Nothing makes those copies follow
 * `--background`, so they are asserted against it instead.
 */
describe("launch background", () => {
  it.each(themes)(
    "should paint the $name dark canvas from index.html before styles.css loads",
    ({ dark, name, selector }) => {
      expect(
        htmlBackground(
          launchStyle.slice(0, launchMarkerAt),
          selector,
          `the ${name} dark background in index.html`
        )
      ).toBe(tokenValue(`${name} dark`, dark, "background"));
    }
  );

  it.each(themes)(
    "should paint the $name light canvas from index.html before styles.css loads",
    ({ light, name, selector }) => {
      expect(
        htmlBackground(
          launchStyle.slice(launchMarkerAt),
          selector,
          `the ${name} light background in index.html`
        )
      ).toBe(tokenValue(`${name} light`, light, "background"));
    }
  );

  it("should declare a color-scheme so the canvas is never painted white", () => {
    expect(
      firstMatch(COLOR_SCHEME_META, html, "the color-scheme meta in index.html")
    ).toBe("dark light");
    expect(source).toContain("color-scheme: dark light;");
  });

  it("should give the tauri window the default theme's dark background at creation", () => {
    expect(
      firstMatch(
        TAURI_BACKGROUND,
        tauriConfig,
        "backgroundColor in tauri.conf.json"
      )
    ).toBe(
      tokenValue(`${defaultTheme.name} dark`, defaultTheme.dark, "background")
    );
  });

  it.each(themes)(
    "should carry both $name scheme backgrounds into the rust window layer",
    ({ dark, light, name }) => {
      const constant = name.toUpperCase().replaceAll("-", "_");

      expect(rustBackground(rust, `${constant}_DARK`)).toBe(
        tokenValue(`${name} dark`, dark, "background")
      );
      expect(rustBackground(rust, `${constant}_LIGHT`)).toBe(
        tokenValue(`${name} light`, light, "background")
      );
    }
  );
});

/**
 * The base layer draws the focus mark on every element, and any rule outside a
 * layer that zeroes the outline's style or width outranks it, leaving keyboard
 * focus on a control with nothing on screen. The task checkbox is why this is
 * a gate rather than a review note: TipTap cancels its `mousedown`, so Tab is
 * the only way to reach it and the outline is the only state it has.
 */
const STRIPS_THE_MARK = /outline(?:-style|-width)?:\s*(?:none|0)(?=[\s;!]|$)/u;

/**
 * A ring in the focus color. The base mark sets an offset on every element, so
 * a rule that draws one without its own offset inherits 2px it never asked for.
 */
const DRAWS_THE_MARK = /outline:\s*\d+px\s+solid\s+var\(--ring\)/u;

const noteRules = rulesOf(source);

describe("focus affordance", () => {
  it("should strip the outline in no rule, since that hides the base focus mark", () => {
    expect(
      noteRules
        .filter(({ body }) => STRIPS_THE_MARK.test(body))
        .map(({ prelude }) => prelude)
    ).toStrictEqual([]);
  });

  it("should draw the mark on every element that takes keyboard focus", () => {
    expect(
      noteRules.some(
        ({ body, prelude }) =>
          prelude === "*" &&
          /outline:\s*1px\s+none\s+var\(--ring\)/u.test(body) &&
          /outline-offset:\s*2px/u.test(body)
      )
    ).toBeTruthy();
    expect(
      noteRules.some(
        ({ body, prelude }) =>
          prelude === "*:focus-visible" && /outline-style:\s*solid/u.test(body)
      )
    ).toBeTruthy();
  });

  it("should state the offset on every other ring, since the base mark sets one on every element", () => {
    expect(
      noteRules
        .filter(
          ({ body }) =>
            DRAWS_THE_MARK.test(body) && !/outline-offset:/u.test(body)
        )
        .map(({ prelude }) => prelude)
    ).toStrictEqual([]);
  });
});

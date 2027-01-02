import { execFile } from "node:child_process";
import {
  appendFile,
  cp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { cleanupWdioSession, startWdioSession } from "@wdio/tauri-service";
import { describe, expect, inject, it } from "vitest";

// oxlint-disable-next-line typescript/strict-void-return -- Node supplies a custom promisify implementation for execFile's ChildProcess return.
const exec = promisify(execFile);

type Browser = Awaited<ReturnType<typeof startWdioSession>>;

interface Modifiers {
  alt?: boolean;
  meta?: boolean;
  shift?: boolean;
}

/** Focuses the session's native window and waits for its WebView to become visible. */
async function focusWindow(browser: Browser) {
  await browser.tauri.execute(
    async ({ core }) => await core.invoke("plugin:window|set_focus")
  );

  // A hidden WebView can suspend its entrance animations at opacity zero.
  await browser.waitUntil(
    async () =>
      await browser.execute(
        () => document.visibilityState === "visible" && document.hasFocus()
      ),
    {
      timeout: 10_000,
      timeoutMsg: "The WebView stayed hidden or unfocused after native focus.",
    }
  );
}

/** Fires a shortcut at the document, past any focused input, the way the hotkey manager sees a real one. */
async function press(
  browser: Browser,
  key: string,
  code: string,
  modifiers: Modifiers
) {
  await focusWindow(browser);
  await browser.execute(
    (eventKey, eventCode, held) => {
      for (const type of ["keydown", "keyup"]) {
        document.dispatchEvent(
          new KeyboardEvent(type, {
            altKey: held.alt === true,
            bubbles: true,
            cancelable: true,
            code: eventCode,
            key: eventKey,
            metaKey: held.meta === true,
            shiftKey: held.shift === true,
          })
        );
      }
    },
    key,
    code,
    modifiers
  );
}

/** Clicks the browser row with this text: a folder, which folds open, or a note; ⌘ opens a note in a new tab. */
async function clickRow(browser: Browser, title: string, inNewTab: boolean) {
  await focusWindow(browser);
  await browser
    // An open folder holds a first row of its own, so the match is not strict.
    .$("[data-note-browser] li:first-child button", { strict: false })
    .waitForDisplayed({ timeout: 30_000 });

  await browser.execute(
    (text, meta) => {
      const button = [
        ...document.querySelectorAll("[data-note-browser] li > button"),
      ].find((candidate) => candidate.textContent?.startsWith(text));

      if (button === undefined) {
        throw new Error(`No row titled ${text} in the browser.`);
      }

      button.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          metaKey: meta,
        })
      );
    },
    title,
    inNewTab
  );
}

/** Dates the notes a minute apart, first path newest, since a copy lands them within a millisecond and the app lists notes newest first. */
async function spaceEditTimes(library: string) {
  const entries = await readdir(library, { recursive: true });
  const notes = entries.filter((entry) => entry.endsWith(".md")).toSorted();
  const now = Date.now();

  await Promise.all(
    notes.map(async (note, index) => {
      const edited = new Date(now - index * 60_000);
      await utimes(path.join(library, note), edited, edited);
    })
  );
}

/** Posts ⌘⌥P to the system, since a global shortcut never hears an event the page dispatches. */
async function pressSearchShortcut() {
  await exec("osascript", [
    "-l",
    "JavaScript",
    "-e",
    'ObjC.import("CoreGraphics"); for (const down of [true, false]) { const event = $.CGEventCreateKeyboardEvent(null, 35, down); $.CGEventSetFlags(event, $.kCGEventFlagMaskCommand | $.kCGEventFlagMaskAlternate); $.CGEventPost($.kCGHIDEventTap, event); }',
  ]);
}

/** Paints the app in a theme and scheme, as the settings window does. */
async function setLook(
  browser: Browser,
  theme: string,
  appearance: "dark" | "light"
) {
  await browser.tauri.execute(
    async ({ core }, look) => {
      await core.invoke("set_theme", { theme: look.theme });
      await core.invoke("set_appearance", { appearance: look.appearance });
    },
    { appearance, theme }
  );
  await browser.waitUntil(
    async () =>
      await browser.execute(
        (name, scheme) =>
          document.documentElement.dataset.theme === name &&
          matchMedia(`(prefers-color-scheme: ${scheme})`).matches,
        theme,
        appearance
      ),
    { timeout: 10_000, timeoutMsg: `The app never painted ${theme}.` }
  );
}

/** The pid of the app the session launched, found by its per-run binary path. */
async function processId(binary: string) {
  const { stdout } = await exec("pgrep", ["-f", binary]);

  return Number(stdout.trim().split("\n")[0]);
}

/** Clicks the palette action with this name, which reaches what the harness has no shortcut for. */
async function runAction(browser: Browser, name: string) {
  await press(browser, "P", "KeyP", { meta: true, shift: true });
  await browser
    .$('[placeholder="run an action…"]')
    .waitForDisplayed({ timeout: 10_000 });

  await browser.execute((text) => {
    const option = [...document.querySelectorAll('[role="option"]')].find(
      (candidate) => candidate.textContent?.startsWith(text)
    );

    if (option === undefined) {
      throw new Error(`No action named ${text} in the palette.`);
    }

    option.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
  }, name);
}

/** The window server's number for the app's window with this title, read without Accessibility. */
async function windowNumber(pid: number, title: string) {
  const script = `
    ObjC.import("CoreGraphics");
    const ref = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject(ref));
    const own = windows.find((w) => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowName === ${JSON.stringify(title)});
    own === undefined ? "" : String(own.kCGWindowNumber);
  `;

  const { stdout } = await exec("osascript", [
    "-l",
    "JavaScript",
    "-e",
    script,
  ]);

  const number = Number(stdout.trim());

  if (stdout.trim() === "" || !Number.isInteger(number)) {
    throw new Error(
      `No window titled ${title} on screen for pid ${pid}. Titles come back empty until the terminal has Screen Recording.`
    );
  }

  return number;
}

/** Captures the native window, corners transparent and no shadow, into assets/. */
async function capture(browser: Browser, window: number, name: string) {
  await focusWindow(browser);
  // Lets the surface it just opened finish its transition.
  await browser.pause(500);
  await exec("screencapture", [
    "-o",
    "-x",
    "-l",
    String(window),
    path.resolve("assets", `${name}.png`),
  ]);
}

describe("README screenshots", () => {
  it("should capture home, the editor, four themes, search, the browser, the note panel, the palette, the review and quick capture", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const library = path.dirname(note);

    await rm(note);
    await cp(path.resolve("smoke/library"), library, { recursive: true });
    await spaceEditTimes(library);

    const browser = await startWdioSession({
      browserName: "tauri",
      "tauri:options": { application: binary },
      "wdio:tauriServiceOptions": {
        captureBackendLogs: true,
        captureFrontendLogs: true,
        driverProvider: "embedded",
        logDir: artifacts,
        startTimeout: 30_000,
      },
    });

    try {
      await focusWindow(browser);
      const pid = await processId(binary);
      await browser
        .$('[aria-label="recent notes"] li:first-child button')
        .waitForDisplayed({ timeout: 30_000 });
      const window = await windowNumber(pid, "notras");

      // A first launch opens with the browser showing.
      await clickRow(browser, "coffee", false);
      await clickRow(browser, "Pour-over", false);
      await clickRow(browser, "Saturday ride", true);
      await clickRow(browser, "Watch list", true);
      await press(browser, "1", "Digit1", { meta: true });
      await press(browser, "\\", "Backslash", { meta: true });
      await browser
        .$('[aria-label="diagram"]')
        .waitForDisplayed({ timeout: 30_000 });
      await browser
        .$(".syntax-token", { strict: false })
        .waitForDisplayed({ timeout: 30_000 });
      // Takes the caret off the heading, since a blink lands in the frame.
      await browser.execute(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
      await capture(browser, window, "editor");

      await setLook(browser, "tokyo-night", "dark");
      await capture(browser, window, "theme-tokyo-night");
      await setLook(browser, "gruvbox", "dark");
      await capture(browser, window, "theme-gruvbox");
      await setLook(browser, "rose-pine", "light");
      await capture(browser, window, "theme-rose-pine");
      await setLook(browser, "catppuccin", "light");
      await capture(browser, window, "theme-catppuccin");
      await setLook(browser, "default", "dark");

      await press(browser, "\\", "Backslash", { meta: true });
      await browser
        .$('[data-note-browser] [aria-current="page"]')
        .waitForDisplayed({ timeout: 10_000 });
      // The browser focuses the showing note's row as it opens, and the focus ring would land in the frame.
      await browser.execute(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
      await capture(browser, window, "browser");
      await press(browser, "\\", "Backslash", { meta: true });

      await press(browser, "L", "KeyL", { meta: true, shift: true });
      await browser
        .$(
          '[aria-label="note panel: links"] [aria-label="links and mentions"] li:first-child button'
        )
        .waitForDisplayed({ timeout: 10_000 });
      await browser.execute(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
      await capture(browser, window, "panel");
      await press(browser, "\\", "Backslash", { meta: true, shift: true });

      await press(browser, "P", "KeyP", { meta: true, shift: true });
      await browser
        .$('[placeholder="run an action…"]')
        .waitForDisplayed({ timeout: 10_000 });
      await capture(browser, window, "palette");
      await press(browser, "P", "KeyP", { meta: true, shift: true });

      // Three closes land on home, where the visits just made lead the recent list.
      await press(browser, "w", "KeyW", { meta: true });
      await press(browser, "w", "KeyW", { meta: true });
      await press(browser, "w", "KeyW", { meta: true });
      await browser
        .$('[aria-label="recent notes"] li:first-child button')
        .waitForDisplayed({ timeout: 10_000 });
      await capture(browser, window, "home");

      await pressSearchShortcut();

      await expect
        .poll(async () => await windowNumber(pid, "search notes"), {
          timeout: 10_000,
        })
        .toBeGreaterThan(0);

      await browser.tauri.switchWindow("search");
      const search = browser.$('[placeholder="search notes…"]');
      await search.waitForDisplayed({ timeout: 10_000 });
      await search.addValue("ethiopian");
      await browser
        .$('[role="option"]', { strict: false })
        .waitForDisplayed({ timeout: 10_000 });
      await capture(browser, await windowNumber(pid, "search notes"), "search");
      // Search closes once another window takes focus.
      await browser.tauri.switchWindow("main");

      await press(browser, "1", "Digit1", { meta: true });
      const editor = browser.$('[contenteditable="true"]');
      await editor.waitForDisplayed({ timeout: 10_000 });

      await expect
        .poll(async () => await editor.getText(), { timeout: 10_000 })
        .toContain("A 15g dose");

      // The embedded driver's action keys do not edit contenteditable elements.
      await browser.execute(() => {
        const paragraph = document.querySelector('[contenteditable="true"] p');
        const selection = document.getSelection();

        if (!(paragraph instanceof HTMLElement) || !selection) {
          throw new Error("The note editor has no paragraph to edit.");
        }

        const range = document.createRange();
        range.selectNodeContents(paragraph);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      });

      const seed = await readFile(
        path.resolve("smoke/library/coffee/pour-over.md"),
        "utf-8"
      );

      await editor.addValue(" Grind at 22 clicks.");
      // Lands inside the 800 ms autosave window, so the edit is still unsaved when the file changes under it.
      await writeFile(
        path.join(library, "coffee/pour-over.md"),
        seed.replace("A 15g dose", "A 16g dose")
      );
      await browser.$("button=review").waitForDisplayed({ timeout: 10_000 });
      await browser.$("button=review").click();
      await browser
        .$('[aria-label="review overlapping edits"]')
        .waitForDisplayed({ timeout: 10_000 });
      await browser.execute(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }

        // The review runs past the window, and its resolve button is last.
        document
          .querySelector('[aria-label="review overlapping edits"]')
          ?.scrollTo({ behavior: "instant", top: Number.MAX_SAFE_INTEGER });
      });
      await capture(browser, window, "review");

      await runAction(browser, "quick capture");

      await expect
        .poll(async () => await windowNumber(pid, "quick capture"), {
          timeout: 10_000,
        })
        .toBeGreaterThan(0);

      await browser.tauri.switchWindow("capture");
      // WebKit reports no focused element until the switched window is key again.
      await focusWindow(browser);
      await browser
        .$('[contenteditable="true"]')
        .addValue("Ask the roaster when the next Ethiopian lands.");
      await browser.execute(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });
      await capture(
        browser,
        await windowNumber(pid, "quick capture"),
        "capture"
      );
      await browser.tauri.switchWindow("main");
    } catch (error) {
      await writeFile(path.join(artifacts, "failure.txt"), String(error));

      try {
        const state = await browser.execute(() => ({
          animations: document.getAnimations().map((animation) => {
            const target =
              animation.effect instanceof KeyframeEffect
                ? animation.effect.target
                : null;

            return {
              currentTime: animation.currentTime,
              opacity:
                target instanceof Element
                  ? getComputedStyle(target).opacity
                  : null,
              pending: animation.pending,
              playState: animation.playState,
              startTime: animation.startTime,
              target:
                target instanceof Element ? target.getAttribute("class") : null,
            };
          }),
          hasFocus: document.hasFocus(),
          visibilityState: document.visibilityState,
        }));

        await writeFile(
          path.join(artifacts, "visibility.json"),
          JSON.stringify(state, null, 2)
        );
      } catch (diagnosticError) {
        await appendFile(
          path.join(artifacts, "failure.txt"),
          `\nFailure diagnostics failed: ${String(diagnosticError)}`
        );
      }

      try {
        await browser.saveScreenshot(path.join(artifacts, "failure.png"));
      } catch (screenshotError) {
        await appendFile(
          path.join(artifacts, "failure.txt"),
          `\nScreenshot failed: ${String(screenshotError)}`
        );
      }

      throw error;
    } finally {
      await cleanupWdioSession(browser);
    }

    const files = await Promise.all(
      [
        "home",
        "editor",
        "browser",
        "panel",
        "palette",
        "review",
        "capture",
        "search",
        "theme-tokyo-night",
        "theme-gruvbox",
        "theme-rose-pine",
        "theme-catppuccin",
      ].map(async (name) => await stat(path.resolve("assets", `${name}.png`)))
    );

    for (const file of files) {
      expect(file.size).toBeGreaterThan(0);
    }
  });
});

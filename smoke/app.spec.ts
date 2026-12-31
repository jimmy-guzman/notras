import { execFile, spawn } from "node:child_process";
import {
  appendFile,
  chmod,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { cleanupWdioSession, startWdioSession } from "@wdio/tauri-service";
import { describe, expect, inject, it } from "vitest";

// oxlint-disable-next-line typescript/strict-void-return -- Node supplies a custom promisify implementation
const exec = promisify(execFile);

async function processIdOf(binary: string) {
  const { stdout } = await exec("pgrep", ["-f", binary]);

  return Number(stdout.trim().split("\n")[0]);
}

function isRunning(processId: number) {
  try {
    process.kill(processId, 0);

    return true;
  } catch {
    return false;
  }
}

/** Sends the quit AppKit delivers from the Dock and at logout, as `terminate:`. */
async function askMacOSToQuit(processId: number) {
  await exec("osascript", [
    "-l",
    "JavaScript",
    "-e",
    'ObjC.import("AppKit"); function run(argv) { return $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0])).terminate; }',
    String(processId),
  ]);
}

/** Posts ⌘Q, which reaches `terminate:` through the focused webview and the menu. */
async function pressCommandQ(processId: number) {
  await exec("osascript", [
    "-l",
    "JavaScript",
    "-e",
    'ObjC.import("CoreGraphics"); function run(argv) { for (const down of [true, false]) { const event = $.CGEventCreateKeyboardEvent(null, 12, down); $.CGEventSetFlags(event, $.kCGEventFlagMaskCommand); $.CGEventPostToPid(Number(argv[0]), event); } }',
    String(processId),
  ]);
}

async function launchApp(binary: string, artifacts: string) {
  return await startWdioSession({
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
}

/** Dispatch a key press with ⌘ held, the way the app's own listeners hear one. */
async function pressWithCommand(
  session: WebdriverIO.Browser,
  key: string,
  code: string,
  shift: boolean
) {
  await session.execute(
    (eventKey, eventCode, held) => {
      for (const type of ["keydown", "keyup"]) {
        document.dispatchEvent(
          new KeyboardEvent(type, {
            bubbles: true,
            cancelable: true,
            code: eventCode,
            key: eventKey,
            metaKey: true,
            shiftKey: held,
          })
        );
      }
    },
    key,
    code,
    shift
  );
}

/** Opens quick capture and switches the session to its window. */
async function openCapture(session: WebdriverIO.Browser) {
  const main = await session.getWindowHandle();
  await session.tauri.execute(
    async ({ core }) => await core.invoke("show_capture")
  );

  await expect
    .poll(
      async () => {
        const handles = await session.getWindowHandles();

        return handles.length;
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThan(1);

  const handles = await session.getWindowHandles();
  const capture = handles.find((handle) => handle !== main);

  if (capture === undefined) {
    throw new Error("The capture window has no handle.");
  }

  await session.switchToWindow(capture);
}

describe("native smoke", () => {
  it("should save an edit to disk and display it after restarting the app", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const marker = `saved-${Date.now()}`;

    await writeFile(
      path.join(artifacts, "stage.txt"),
      "Launching the first process"
    );
    const first = await launchApp(binary, artifacts);

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Opening the seeded note from home"
      );
      // Launch lands on home; the seeded note is its one recent row.
      const row = first.$('[aria-label="recent notes"] button');
      await row.waitForDisplayed({ timeout: 30_000 });
      await row.click();
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Editing and waiting for persistence"
      );
      const editor = first.$('[contenteditable="true"]');
      await editor.waitForDisplayed({ timeout: 30_000 });

      await expect
        .poll(async () => await editor.getText(), { timeout: 15_000 })
        .toContain("Original body.");

      // The driver moves the caret to the end of an element that is not
      // focused and types in the same script. A caret moved in a script of
      // its own loses to ProseMirror's next render, which puts it back at
      // the title's start.
      await first
        .$('[contenteditable="true"] > p:last-child')
        .addValue(` ${marker}`);

      await expect
        .poll(async () => await readFile(note, "utf-8"), { timeout: 15_000 })
        .toContain(`Original body. ${marker}`);
      expect(await readFile(note, "utf-8")).toContain("# Smoke note");
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `First launch or persistence: ${String(error)}`
      );

      try {
        await first.saveScreenshot(path.join(artifacts, "failure.png"));
      } catch (screenshotError) {
        await appendFile(
          path.join(artifacts, "failure.txt"),
          `\nScreenshot failed: ${String(screenshotError)}`
        );
      }

      throw error;
    } finally {
      await cleanupWdioSession(first);
    }

    await writeFile(
      path.join(artifacts, "stage.txt"),
      "Launching a new process after stopping the first"
    );
    const second = await launchApp(binary, artifacts);

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Reading the saved note after restart"
      );
      const editor = second.$('[contenteditable="true"]');
      await editor.waitForDisplayed({ timeout: 30_000 });

      await expect
        .poll(async () => await editor.getText(), { timeout: 15_000 })
        .toContain(`Original body. ${marker}`);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `After restart: ${String(error)}`
      );

      try {
        await second.saveScreenshot(path.join(artifacts, "failure.png"));
      } catch (screenshotError) {
        await appendFile(
          path.join(artifacts, "failure.txt"),
          `\nScreenshot failed: ${String(screenshotError)}`
        );
      }

      throw error;
    } finally {
      await cleanupWdioSession(second);
    }
  });

  it("should save an edit and a jot when macOS asks the app to quit", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const marker = `quit-${Date.now()}`;
    const jot = `jot-${Date.now()}`;

    const session = await launchApp(binary, artifacts);

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Writing a jot, then an edit the autosave has not reached"
      );
      // The first test left the seeded note open, and this launch restores it.
      const editor = session.$('[contenteditable="true"]');
      await editor.waitForDisplayed({ timeout: 30_000 });
      const main = await session.getWindowHandle();
      await openCapture(session);

      const capture = session.$('[contenteditable="true"]');

      await capture.waitForDisplayed({ timeout: 15_000 });
      await capture.addValue(jot);
      await session.switchToWindow(main);
      await session
        .$('[contenteditable="true"] > p:last-child')
        .addValue(` ${marker}`);

      const processId = await processIdOf(binary);
      await askMacOSToQuit(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);

      const saved = await readFile(note, "utf-8");

      expect(saved).toContain(marker);

      const library = path.dirname(note);
      const notes = await readdir(library);

      const bodies = await Promise.all(
        notes
          .filter((name) => name.endsWith(".md"))
          .map(
            async (name) => await readFile(path.join(library, name), "utf-8")
          )
      );

      expect(bodies.join("\n")).toContain(jot);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Quit through macOS: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should save a jot when ⌘Q ends the app", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const jot = `command-q-${Date.now()}`;
    const library = path.dirname(note);

    const session = await launchApp(binary, artifacts);

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Pressing ⌘Q on a jot"
      );
      // The first test left the seeded note open, and this launch restores it.
      await session
        .$('[contenteditable="true"]')
        .waitForDisplayed({ timeout: 30_000 });
      await openCapture(session);

      const capture = session.$('[contenteditable="true"]');

      await capture.waitForDisplayed({ timeout: 15_000 });
      await capture.addValue(jot);

      const processId = await processIdOf(binary);
      await pressCommandQ(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);

      const notes = await readdir(library);

      const bodies = await Promise.all(
        notes
          .filter((name) => name.endsWith(".md"))
          .map(
            async (name) => await readFile(path.join(library, name), "utf-8")
          )
      );

      expect(bodies.join("\n")).toContain(jot);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `⌘Q: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should stay open when a quit cannot save, and quit once it can", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const jot = `refused-${Date.now()}`;
    const library = path.dirname(note);

    const session = await launchApp(binary, artifacts);

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Quitting with a jot the library refuses"
      );
      // The first test left the seeded note open, and this launch restores it.
      await session
        .$('[contenteditable="true"]')
        .waitForDisplayed({ timeout: 30_000 });
      await openCapture(session);

      const capture = session.$('[contenteditable="true"]');

      await capture.waitForDisplayed({ timeout: 15_000 });
      await capture.addValue(jot);

      const processId = await processIdOf(binary);
      await chmod(library, 0o555);
      await askMacOSToQuit(processId);

      // Past the five second backstop, which a refused quit must not reach.
      await sleep(7000);

      expect(isRunning(processId)).toBeTruthy();
      expect(await capture.getText()).toContain(jot);

      await chmod(library, 0o755);
      await askMacOSToQuit(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);

      const notes = await readdir(library);

      const bodies = await Promise.all(
        notes
          .filter((name) => name.endsWith(".md"))
          .map(
            async (name) => await readFile(path.join(library, name), "utf-8")
          )
      );

      expect(bodies.join("\n")).toContain(jot);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Refused quit: ${String(error)}`
      );

      throw error;
    } finally {
      await chmod(library, 0o755);
      await cleanupWdioSession(session);
    }
  });

  it("should show a hidden window whose edit a quit cannot save", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const marker = `hidden-${Date.now()}`;
    const library = path.dirname(note);

    const session = await launchApp(binary, artifacts);

    const mainIsVisible = async () =>
      await session.execute(
        async () =>
          await window.__TAURI__?.core?.invoke?.("plugin:window|is_visible", {
            label: "main",
          })
      );

    try {
      await writeFile(
        path.join(artifacts, "stage.txt"),
        "Quitting with an unsaved edit in a hidden window"
      );
      // The first test left the seeded note open, and this launch restores it.
      const editor = session.$('[contenteditable="true"]');
      await editor.waitForDisplayed({ timeout: 30_000 });
      await chmod(library, 0o555);
      await session
        .$('[contenteditable="true"] > p:last-child')
        .addValue(` ${marker}`);
      await session.execute(async () => {
        await window.__TAURI__?.core?.invoke?.("plugin:window|hide", {
          label: "main",
        });
      });

      await expect.poll(mainIsVisible, { timeout: 5000 }).toBe(false);

      const processId = await processIdOf(binary);
      await askMacOSToQuit(processId);

      await expect.poll(mainIsVisible, { timeout: 10_000 }).toBe(true);
      expect(isRunning(processId)).toBeTruthy();

      await chmod(library, 0o755);
      await askMacOSToQuit(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);

      const saved = await readFile(note, "utf-8");

      expect(saved).toContain(marker);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Hidden window: ${String(error)}`
      );

      throw error;
    } finally {
      await chmod(library, 0o755);
      await cleanupWdioSession(session);
    }
  });

  it("should let a quit macOS holds end a waiting restart", async () => {
    const { artifacts, binary } = inject("smoke");

    const session = await launchApp(binary, artifacts);

    try {
      // The first test left the seeded note open, and this launch restores it.
      await session
        .$('[contenteditable="true"]')
        .waitForDisplayed({ timeout: 30_000 });
      const main = await session.getWindowHandle();
      await openCapture(session);
      await session.$('[contenteditable="true"]').waitForDisplayed({
        timeout: 15_000,
      });
      // A window that never answers keeps the restart waiting on the backstop.
      await session.execute(() => {
        // Late enough that the driver hears back before the page stops.
        setTimeout(() => {
          for (;;) {
            // Never yields, so the window cannot answer the restart.
          }
        }, 500);
      });
      await sleep(1500);
      await session.switchToWindow(main);
      await session.execute(() => {
        void window.__TAURI__?.core?.invoke?.("restart_app");
      });

      const processId = await processIdOf(binary);
      await askMacOSToQuit(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);

      await sleep(3000);

      await expect(processIdOf(binary)).rejects.toThrow("Command failed");
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Held restart: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should end a quit a frozen window never answers", async () => {
    const { artifacts, binary } = inject("smoke");

    const session = await launchApp(binary, artifacts);

    try {
      // The first test left the seeded note open, and this launch restores it.
      await session
        .$('[contenteditable="true"]')
        .waitForDisplayed({ timeout: 30_000 });
      const processId = await processIdOf(binary);
      await session.execute(() => {
        // Late enough that the driver hears back before the page stops.
        setTimeout(() => {
          for (;;) {
            // Never yields, so the window cannot answer the quit.
          }
        }, 500);
      });
      await sleep(1500);
      await askMacOSToQuit(processId);

      await expect
        .poll(() => isRunning(processId), { timeout: 15_000 })
        .toBe(false);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Frozen window: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should paint a chosen theme at once and after restarting the app", async () => {
    const { artifacts, binary } = inject("smoke");

    const first = await launchApp(binary, artifacts);

    try {
      await first
        .$('html[data-theme="default"]')
        .waitForExist({ timeout: 30_000 });

      const main = await first.getWindowHandle();
      await openCapture(first);
      const capture = await first.getWindowHandle();
      await first
        .$('html[data-theme="default"]')
        .waitForExist({ timeout: 15_000 });
      await first.switchToWindow(main);
      await first.tauri.execute(
        async ({ core }) =>
          await core.invoke("set_theme", { theme: "catppuccin" })
      );

      // A script sent to a page that is still loading never answers, so the
      // reload is read through element lookups.
      const reloadWindow = async (handle: string) => {
        await first.switchToWindow(handle);
        await first
          .$('html[data-theme="catppuccin"]')
          .waitForExist({ timeout: 10_000 });
        await first.execute(() => {
          document.documentElement.dataset.beforeReload = "true";
        });
        await first
          .$("html[data-before-reload]")
          .waitForExist({ timeout: 10_000 });
        await first.execute(() => {
          // Late enough that the driver hears back before the page goes.
          setTimeout(() => {
            location.reload();
          }, 500);
        });
        await first
          .$("html[data-before-reload]")
          .waitForExist({ reverse: true, timeout: 10_000 });
      };

      await reloadWindow(main);
      await first
        .$('html[data-theme="catppuccin"]')
        .waitForExist({ timeout: 10_000 });
      await reloadWindow(capture);
      await first
        .$('html[data-theme="catppuccin"]')
        .waitForExist({ timeout: 10_000 });
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Choosing a theme: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(first);
    }

    const second = await launchApp(binary, artifacts);

    try {
      await second
        .$('html[data-theme="catppuccin"]')
        .waitForExist({ timeout: 30_000 });

      await openCapture(second);

      expect(
        await second
          .$('html[data-theme="catppuccin"]')
          .waitForExist({ timeout: 15_000 })
      ).toBeTruthy();
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Theme after restart: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(second);
    }
  });

  it("should hold a chord recorded for quick capture in place of the default, before and after restarting", async () => {
    const { artifacts, binary } = inject("smoke");

    const first = await launchApp(binary, artifacts);

    try {
      await first.$("html[data-theme]").waitForExist({ timeout: 30_000 });
      const main = await first.getWindowHandle();

      // The theme is set before the page renders, so a press can land before
      // the main window listens. Another press only focuses an open window.
      await expect
        .poll(
          async () => {
            const open = await first.getWindowHandles();

            if (open.length === 1) {
              await pressWithCommand(first, ",", "Comma", false);
            }

            return open.length;
          },
          { interval: 500, timeout: 15_000 }
        )
        .toBeGreaterThan(1);

      const handles = await first.getWindowHandles();
      const settings = handles.find((handle) => handle !== main);

      if (settings === undefined) {
        throw new Error("The settings window has no handle.");
      }

      await first.switchToWindow(settings);
      await first
        .$('[role="tab"][aria-selected="true"]')
        .waitForExist({ timeout: 15_000 });
      // Only the settings window may save shortcuts, and `tauri.execute`
      // always runs in the main window.
      await first.execute(async () => {
        await window.__TAURI__?.core?.invoke?.("set_shortcuts", {
          shortcuts: {},
        });
      });
      await first.execute(() => {
        const tab = [...document.querySelectorAll('[role="tab"]')].find(
          (candidate) => candidate.textContent === "shortcuts"
        );

        if (tab === undefined) {
          throw new Error("The settings window has no shortcuts tab.");
        }

        tab.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true })
        );
      });
      const change = first.$('[aria-label="change quick capture"]');
      await change.waitForEnabled({ timeout: 10_000 });
      await first.execute(() => {
        document
          .querySelector('[aria-label="change quick capture"]')
          ?.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true })
          );
      });

      await expect
        .poll(async () => await change.getText(), { timeout: 10_000 })
        .toBe("press a chord…");

      // The system takes the chord from any app, which a synthetic key event
      // cannot reach, so the plugin reports what it holds.
      await pressWithCommand(first, "U", "KeyU", true);

      await expect
        .poll(
          async () =>
            await first.execute(async () => [
              await window.__TAURI__?.core?.invoke?.(
                "plugin:global-shortcut|is_registered",
                { shortcut: "CmdOrCtrl+Shift+U" }
              ),
              await window.__TAURI__?.core?.invoke?.(
                "plugin:global-shortcut|is_registered",
                { shortcut: "CmdOrCtrl+Shift+N" }
              ),
            ]),
          { timeout: 10_000 }
        )
        .toStrictEqual([true, false]);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Recording a chord: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(first);
    }

    const second = await launchApp(binary, artifacts);

    try {
      await second.$("html[data-theme]").waitForExist({ timeout: 30_000 });

      await expect(
        second.execute(async () => [
          await window.__TAURI__?.core?.invoke?.(
            "plugin:global-shortcut|is_registered",
            { shortcut: "CmdOrCtrl+Shift+U" }
          ),
          await window.__TAURI__?.core?.invoke?.(
            "plugin:global-shortcut|is_registered",
            { shortcut: "CmdOrCtrl+Shift+N" }
          ),
        ])
      ).resolves.toStrictEqual([true, false]);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Chord after restart: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(second);
    }
  });

  it("should open a note in the running window when a second launch names it", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const library = path.dirname(note);

    await writeFile(
      path.join(library, "handed-over.md"),
      "# Handed over\n\nFrom a second launch.\n"
    );
    const session = await launchApp(binary, artifacts);

    try {
      await session.$("html[data-theme]").waitForExist({ timeout: 30_000 });
      const processId = await processIdOf(binary);

      // Named from the notes folder, as a terminal there would name it.
      await exec(binary, ["handed-over.md"], { cwd: library });

      await expect
        .poll(
          async () =>
            await session.$('[role="tab"][aria-selected="true"]').getText(),
          { timeout: 15_000 }
        )
        .toContain("Handed over");

      const { stdout } = await exec("pgrep", ["-f", binary]);

      expect(stdout.trim()).toBe(String(processId));
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Second launch: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should show the hidden window when a second launch names no file", async () => {
    const { artifacts, binary } = inject("smoke");
    const session = await launchApp(binary, artifacts);

    const mainIsVisible = async () =>
      await session.execute(
        async () =>
          await window.__TAURI__?.core?.invoke?.("plugin:window|is_visible", {
            label: "main",
          })
      );

    try {
      await session.$("html[data-theme]").waitForExist({ timeout: 30_000 });
      await session.execute(async () => {
        await window.__TAURI__?.core?.invoke?.("plugin:window|hide", {
          label: "main",
        });
      });

      await expect.poll(mainIsVisible, { timeout: 5000 }).toBe(false);

      await exec(binary);

      await expect.poll(mainIsVisible, { timeout: 10_000 }).toBe(true);
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Second launch with no file: ${String(error)}`
      );

      throw error;
    } finally {
      await cleanupWdioSession(session);
    }
  });

  it("should refuse a second launch that names a file whose name is not Unicode", async () => {
    const { artifacts, binary, note } = inject("smoke");
    const session = await launchApp(binary, artifacts);
    const output: string[] = [];
    let refused: ReturnType<typeof spawn> | undefined;

    try {
      await session.$("html[data-theme]").waitForExist({ timeout: 30_000 });

      // Node passes arguments as text, so a shell writes the byte.
      refused = spawn(
        "sh",
        ["-c", String.raw`exec "$0" "$(printf 'bad\377.md')"`, binary],
        { cwd: path.dirname(note) }
      );
      refused.stdout?.on("data", (chunk) => {
        output.push(String(chunk));
      });

      // A launch handed to the running app ends before it logs anything.
      await expect
        .poll(() => output.join(""), { timeout: 15_000 })
        .toContain("The path is not valid Unicode");
    } catch (error) {
      await writeFile(
        path.join(artifacts, "failure.txt"),
        `Second launch with a name that is not Unicode: ${String(error)}\n${output.join("")}`
      );

      throw error;
    } finally {
      refused?.kill();
      await cleanupWdioSession(session);
    }
  });
});

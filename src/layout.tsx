import { Dialog } from "@base-ui/react/dialog";
import { useHotkey } from "@tanstack/react-hotkeys";
import {
  QueryErrorResetBoundary,
  useQueryClient,
  useSuspenseQueries,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Suspense, useEffect, useRef, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";

import { CommandPalette } from "@/components/command-palette";
import type { PaletteMode } from "@/components/command-palette";
import { SavedShortcuts } from "@/components/saved-shortcuts";
import { toast } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspaceError } from "@/components/workspace-error";
import { Workspace } from "@/components/workspace/workspace";
import { isNoteFile } from "@/core/links";
import { applyIndexStatus } from "@/data/index-status";
import { nativeCommand } from "@/data/native-command";
import { classifyOpenPaths, getNotesDir, setNotesDir } from "@/data/notes-dir";
import { invalidateImages, noteQueries, notesDirQuery } from "@/data/queries";
import { startupQuery } from "@/data/restore-session";
import { shortcuts } from "@/data/shortcuts";
import { logBestEffort } from "@/lib/best-effort-log";
import { disposeLater } from "@/lib/dispose-later";
import { reloadExternalImages, reloadImages } from "@/lib/image-reloads";
import { runLibraryTabOperation } from "@/lib/library-tab-operation";
import { flushPendingWrites } from "@/lib/pending-flush";
import { useSettingChanges } from "@/lib/setting-changes";
import {
  openDraft,
  openNoteAtCaret,
  openTab,
  persistTabs,
  reclassifyTabs,
  refreshTabs,
  switchTabLibrary,
} from "@/lib/tabs/store";
import { libraryPath } from "@/lib/tabs/tab";
import { reasonOf } from "@/lib/ui/failure";
import { noteFind, openSearchResult } from "@/lib/ui/find";
import { findUpdate, offerUpdate, updatesSupported } from "@/lib/updater";
import { commands, events } from "@/server/adapters/bindings";
import type {
  Ending,
  JotContinued,
  NotesDirChosen,
  NotesDirSwitch_Deserialize,
  SearchSelection_Serialize,
} from "@/server/adapters/bindings";

async function openJot(hostPath: string, caret: number) {
  const [file] = await classifyOpenPaths([hostPath]);

  if (file?.kind !== "note" && file?.kind !== "external") {
    toast.add({
      description: "The saved file is no longer a Markdown note",
      title: "could not open the saved capture",
      type: "error",
    });

    return;
  }

  const directory = file.kind === "note" ? await getNotesDir() : undefined;

  // Focus may still be in the find bar or browser when the caret is restored.
  noteFind.dismiss();

  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }

  openNoteAtCaret(file.kind, file.path, caret, directory);
}

/**
 * Marks `<html data-fullscreen>` while the window is fullscreen. macOS hides
 * the traffic lights there, and the bars stop clearing them. Entering or
 * leaving fullscreen resizes the window.
 */
function useFullscreenMark() {
  useEffect(() => {
    const appWindow = getCurrentWindow();

    const markFullscreen = async () => {
      try {
        document.documentElement.toggleAttribute(
          "data-fullscreen",
          await appWindow.isFullscreen()
        );
      } catch (error) {
        await logBestEffort(`could not read fullscreen: ${String(error)}`);
      }
    };

    void markFullscreen();

    return disposeLater(
      appWindow.onResized(() => {
        void markFullscreen();
      })
    );
  }, []);
}

const JOT_DELIVERY_TOAST_ID = "jot-delivery";

function usePendingJots() {
  const pending = useRef<JotContinued[]>([]);

  useEffect(() => {
    let listening: Promise<() => void> | undefined;
    let disposed = false;

    async function drainPendingJots() {
      if (disposed) {
        return;
      }

      let registered = false;

      try {
        listening ??= nativeCommand(
          async () =>
            await events.jotQueued(getCurrentWindow()).listen(() => {
              void drainPendingJots();
            })
        );

        // An initial drain after registration catches jots saved before startup.
        await listening;
        registered = true;

        await runLibraryTabOperation(async () => {
          if (disposed) {
            return;
          }

          pending.current.push(
            ...(await nativeCommand(
              async () => await commands.takePendingJots()
            ))
          );

          for (;;) {
            const [jot] = pending.current;

            if (jot === undefined) {
              break;
            }

            // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- Finish the earlier handoff before activating the next.
            await openJot(jot.hostPath, jot.caret);
            pending.current.shift();
          }
        });

        if (!disposed) {
          toast.close(JOT_DELIVERY_TOAST_ID);
        }
      } catch (error) {
        if (disposed) {
          return;
        }

        if (!registered) {
          listening = undefined;
        }

        toast.add({
          actionProps: {
            children: "retry",
            onClick: () => {
              toast.close(JOT_DELIVERY_TOAST_ID);
              void drainPendingJots();
            },
          },
          description: reasonOf(error),
          id: JOT_DELIVERY_TOAST_ID,
          timeout: 0,
          title: "could not receive saved captures",
          type: "error",
        });
      }
    }

    void drainPendingJots();

    return () => {
      disposed = true;

      if (listening !== undefined) {
        disposeLater(listening)();
      }
    };
  }, []);
}

const SEARCH_DELIVERY_TOAST_ID = "search-delivery";

function usePendingSearchResults(setPaletteOpen: (open: boolean) => void) {
  const queryClient = useQueryClient();
  const pending = useRef<SearchSelection_Serialize[]>([]);
  useEffect(() => {
    let listening: Promise<() => void> | undefined;
    let disposed = false;

    async function drainSearchResults() {
      if (disposed) {
        return;
      }

      let registered = false;

      try {
        listening ??= nativeCommand(
          async () =>
            await events.searchResultQueued(getCurrentWindow()).listen(() => {
              void drainSearchResults();
            })
        );
        await listening;
        registered = true;

        await runLibraryTabOperation(async () => {
          if (disposed) {
            return;
          }

          pending.current.push(...(await commands.pendingSearchResults()));

          if (pending.current.length === 0) {
            return;
          }

          const directory = await getNotesDir();
          const previous = queryClient.getQueryData(notesDirQuery.queryKey);

          if (previous !== undefined && previous !== directory) {
            await reclassifyTabs(classifyOpenPaths, previous, directory);
            queryClient.setQueryData(notesDirQuery.queryKey, directory);
          }

          for (const result of pending.current) {
            if (directory !== result.notes_dir) {
              toast.add({
                description: "The notes folder changed.",
                title: "could not open search result",
                type: "error",
              });
              continue;
            }

            setPaletteOpen(false);
            openSearchResult(result, true, result.notes_dir);
          }

          pending.current = [];
        });

        if (!disposed) {
          toast.close(SEARCH_DELIVERY_TOAST_ID);
        }
      } catch (error) {
        if (disposed) {
          return;
        }

        if (!registered) {
          listening = undefined;
        }

        toast.add({
          actionProps: {
            children: "retry",
            onClick: () => {
              toast.close(SEARCH_DELIVERY_TOAST_ID);
              void drainSearchResults();
            },
          },
          description: reasonOf(error),
          id: SEARCH_DELIVERY_TOAST_ID,
          timeout: 0,
          title: registered
            ? "could not open search result"
            : "could not receive search results",
          type: "error",
        });
      }
    }

    void drainSearchResults();

    return () => {
      disposed = true;

      if (listening !== undefined) {
        disposeLater(listening)();
      }
    };
  }, [queryClient, setPaletteOpen]);
}

const WATCH_FAILURE_TOAST_ID = "watch-failure";

const WATCH_CHECK_TOAST_ID = "watch-check";

/** Says why changes in the notes folder can go unseen, including a failure from before this window loaded. */
function useWatchFailures() {
  useEffect(() => {
    let listening: Promise<() => void> | undefined;
    let disposed = false;

    async function takeFailure() {
      if (disposed) {
        return;
      }

      let registered = false;

      try {
        listening ??= nativeCommand(
          async () =>
            await events.watchFailed.listen(() => {
              void takeFailure();
            })
        );
        // A failure before the listener is ready is held for the take below.
        await listening;
        registered = true;

        const reason = await nativeCommand(
          async () => await commands.takeWatchFailure()
        );

        toast.close(WATCH_CHECK_TOAST_ID);

        if (reason !== null) {
          toast.add({
            description: reason,
            id: WATCH_FAILURE_TOAST_ID,
            timeout: 0,
            title: "could not watch the notes folder",
            type: "error",
          });
        }
      } catch (error) {
        if (disposed) {
          return;
        }

        if (!registered) {
          listening = undefined;
        }

        toast.add({
          actionProps: {
            children: "retry",
            onClick: () => {
              toast.close(WATCH_CHECK_TOAST_ID);
              void takeFailure();
            },
          },
          description: reasonOf(error),
          id: WATCH_CHECK_TOAST_ID,
          timeout: 0,
          title: "could not check the notes folder watcher",
          type: "error",
        });
      }
    }

    void takeFailure();

    return () => {
      disposed = true;

      if (listening !== undefined) {
        disposeLater(listening)();
      }
    };
  }, []);
}

/**
 * Send the settings window an answer. One that cannot be sent offers to send
 * it again, since settings waits on it and the switch it reports is over.
 */
async function answerSettings(answer: NotesDirSwitch_Deserialize) {
  const title = "could not tell settings about the notes folder";

  try {
    await events.notesDirSwitch.emit(answer);
  } catch (error) {
    toast.add({
      actionProps: {
        children: "retry",
        onClick: () => {
          toast.close(title);
          void answerSettings(answer);
        },
      },
      description: reasonOf(error),
      id: title,
      timeout: 0,
      title,
      type: "error",
    });
  }
}

/**
 * Switch to the folder the settings window chose. This window holds the open
 * notes, so every buffer lands before the folder moves, and the tabs follow it.
 * Throws when a note cannot be saved or the folder is refused.
 */
async function switchNotesDir(
  queryClient: QueryClient,
  notesDir: string,
  path: string
) {
  await runLibraryTabOperation(async () => {
    const previous =
      queryClient.getQueryData(notesDirQuery.queryKey) ?? notesDir;

    if (!(await flushPendingWrites())) {
      throw new Error("An open note could not be saved");
    }

    const current = await switchTabLibrary(
      previous,
      async (paths) => await setNotesDir(path, paths)
    );

    // A switch starts a new watcher, even for the folder already open.
    toast.close(WATCH_FAILURE_TOAST_ID);
    queryClient.setQueryData(notesDirQuery.queryKey, current);

    // A different folder invalidates every read the old one answered.
    await queryClient.invalidateQueries();
  });
}

/**
 * Switch to the chosen folder and answer the settings window, which waits only
 * briefly for `started`. The window takes no input while the switch runs, so
 * no edit lands after the flush. A failure is also reported here, since
 * settings may have closed before the answer.
 */
async function answerNotesDirRequest(
  queryClient: QueryClient,
  notesDir: string,
  { path, request }: NotesDirChosen,
  countSwitch: (change: 1 | -1) => void
) {
  // Counted before the answer is sent, so the window is inert by the time
  // the switch flushes. A settings window reopened mid-switch can send a
  // second request, so the window stays inert until every switch ends.
  countSwitch(1);
  await answerSettings({ outcome: "started", request });

  try {
    await switchNotesDir(queryClient, notesDir, path);
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not update notes folder",
      type: "error",
    });
    await answerSettings({
      outcome: "failed",
      reason: reasonOf(error),
      request,
    });

    return;
  } finally {
    countSwitch(-1);
  }

  await answerSettings({ outcome: "done", request });
}

function listenForNotesDirRequests(
  queryClient: QueryClient,
  notesDir: string,
  countSwitch: (change: 1 | -1) => void
) {
  const unlisten = events.notesDirChosen.listen(({ payload }) => {
    void answerNotesDirRequest(queryClient, notesDir, payload, countSwitch);
  });

  return disposeLater(unlisten);
}

/**
 * Answer the settings window's folder requests, and say whether a switch is
 * running. A note the palette lists names a path in the folder being
 * replaced, so `onSwitchStart` closes it.
 */
function useNotesDirRequests(notesDir: string, onSwitchStart: () => void) {
  const queryClient = useQueryClient();
  const [switches, setSwitches] = useState(0);

  useEffect(
    () =>
      listenForNotesDirRequests(queryClient, notesDir, (change) => {
        setSwitches((count) => count + change);

        if (change === 1) {
          onSwitchStart();
        }
      }),
    [notesDir, onSwitchStart, queryClient]
  );

  return switches > 0;
}

async function showSettings() {
  try {
    await commands.showSettings();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not open settings",
      type: "error",
    });
  }
}

/** One palette per window, so the bar's search button and the palette share one handle. */
const paletteTrigger = Dialog.createHandle();

function MainWindow() {
  const [{ data: notesDir }] = useSuspenseQueries({
    queries: [notesDirQuery, startupQuery],
  });

  const queryClient = useQueryClient();
  const [paletteSession, setPaletteSession] = useState(0);
  // Closing keeps the mode: it is part of the palette's key, and a new key
  // would unmount the palette before its exit animation runs.
  const [paletteView, setPaletteView] = useState<PaletteMode>("find");
  const [paletteOpen, setPaletteOpen] = useState(false);

  const closePalette = () => {
    setPaletteOpen(false);
  };

  usePendingJots();
  usePendingSearchResults(setPaletteOpen);
  useSettingChanges();
  useWatchFailures();
  const switching = useNotesDirRequests(notesDir, closePalette);

  const handlePaletteOpenChange = (next: boolean) => {
    if (next && switching) {
      return;
    }

    if (next) {
      setPaletteSession((session) => session + 1);
      setPaletteView("find");
      setPaletteOpen(true);

      return;
    }

    closePalette();
  };

  const togglePaletteMode = (next: PaletteMode) => {
    if (switching) {
      return;
    }

    if (paletteOpen && paletteView === next) {
      closePalette();

      return;
    }

    setPaletteSession((session) => session + 1);
    setPaletteView(next);
    setPaletteOpen(true);
  };

  // One check per launch. Silent when there is nothing to install and silent
  // when the check itself fails: a launch is the wrong moment to interrupt
  // someone over a network blip, and the palette offers a check that reports.
  useEffect(() => {
    const checkOnLaunch = async () => {
      if (!updatesSupported()) {
        return;
      }

      try {
        const update = await findUpdate();

        if (update !== null) {
          offerUpdate(update);
        }
      } catch {
        // Deliberately quiet; see above.
      }
    };

    void checkOnLaunch();
  }, []);

  // External writers (AI agents, other editors, the watcher) drive refreshes.
  // No paths means the whole vault.
  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- disposeLater stops both listeners once their promises settle
  useEffect(() => {
    const unlisten = events.notesChanged.listen((event) => {
      const { paths } = event.payload;

      reloadImages(paths);

      // First, so an embed the refresh below reads again finds the new list.
      if (paths.length === 0 || !paths.every((path) => isNoteFile(path))) {
        invalidateImages(queryClient);
      }

      void runLibraryTabOperation(async () => {
        if (paths.length === 0) {
          await queryClient.invalidateQueries({ queryKey: noteQueries.all });
          refreshTabs(() => true);

          return;
        }

        await queryClient.invalidateQueries({ queryKey: noteQueries.index });

        const directory =
          queryClient.getQueryData(notesDirQuery.queryKey) ?? notesDir;

        const changed = new Set(paths);

        refreshTabs((tab) => {
          if (tab.kind === "note") {
            return changed.has(tab.path);
          }

          const inside =
            tab.kind === "csv" || tab.kind === "code"
              ? libraryPath(tab.path, directory)
              : undefined;

          return inside !== undefined && changed.has(inside);
        });
      });
    });

    const unlistenStatus = events.indexStatus.listen((event) => {
      void applyIndexStatus(queryClient, event.payload);
    });

    return disposeLater(unlisten, unlistenStatus);
  }, [notesDir, queryClient]);

  // The watcher covers only the notes folder, so an external file and its
  // images are read again whenever the window comes back, in case another app
  // changed them meanwhile. A csv or a code file is edited in another app by
  // design, so it re-reads the same way.
  useEffect(() => {
    const refreshExternal = () => {
      reloadExternalImages();
      refreshTabs((tab) => tab.kind !== "note" && tab.kind !== "draft");
    };

    window.addEventListener("focus", refreshExternal);

    return () => {
      window.removeEventListener("focus", refreshExternal);
    };
  }, []);

  // A session may not hold a window listener, so blur flushes them all here.
  useEffect(() => {
    const flushAll = () => {
      void flushPendingWrites();
    };

    window.addEventListener("blur", flushAll);

    return () => {
      window.removeEventListener("blur", flushAll);
    };
  }, []);

  useFullscreenMark();

  useEffect(() => {
    // Rust queues every "Open With" path and only signals that the queue has
    // something in it, so draining is the single delivery mechanism. Each one
    // lands in its own tab rather than replacing what is open.
    const drainPendingOpens = async () => {
      try {
        await runLibraryTabOperation(async () => {
          const opens = await commands.pendingOpenFiles();

          for (const { kind, path } of opens) {
            openTab(kind, path, true);
          }
        });
      } catch (error) {
        toast.add({
          description: reasonOf(error),
          title: "could not open file",
          type: "error",
        });
      }
    };

    const unlistenNew = listen("menu-new-note", openDraft);

    const unlistenOpen = listen("open-file", () => {
      void drainPendingOpens();
    });

    void drainPendingOpens();

    return disposeLater(unlistenNew, unlistenOpen);
  }, []);

  // Quit, and the restart into an update, are held open by Rust until the
  // buffers are on disk -- and called off entirely if one could not be written.
  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- disposeLater stops the listener once its promise settles
  useEffect(() => {
    const persistBeforeQuit = async (ending: Ending) => {
      // Carets are read off the live sessions, so the set has to be written
      // here rather than only when it last changed. One that could not be
      // written is no reason to hold the quit.
      try {
        persistTabs();
      } catch (error) {
        await logBestEffort(`could not persist the tabs: ${String(error)}`);
      }

      if (await flushPendingWrites()) {
        // Every buffer landed and Rust's backstop ends the app either way, so an
        // answer it cannot hear is still safe, and a log line would travel the channel
        // that just failed.
        try {
          await commands.quitApp();
        } catch {
          // See above.
        }

        return;
      }

      toast.add(
        ending === "restart"
          ? {
              description:
                "Some changes could not be saved, so the update applies on next launch",
              title: "could not restart into the update",
              type: "error",
            }
          : {
              description: "Some changes could not be saved",
              title: "could not quit",
              type: "error",
            }
      );

      // A cancel Rust cannot hear ends in its backstop ending the app with the buffer
      // unsaved, so this one failure is said out loud.
      try {
        await commands.cancelQuit();
      } catch (error) {
        toast.add({
          description: reasonOf(error),
          title: "could not cancel the quit",
          type: "error",
        });
      }
    };

    const unlisten = events.appQuit.listen((event) => {
      void persistBeforeQuit(event.payload.ending);
    });

    return disposeLater(unlisten);
  }, []);

  useHotkey(shortcuts["find a note"], () => {
    togglePaletteMode("find");
  });
  // Pressing one while the other shows switches mode rather than closing.
  useHotkey(shortcuts["run an action"], () => {
    togglePaletteMode("actions");
  });
  useHotkey(shortcuts["new note"], openDraft);
  useHotkey(shortcuts.settings, () => {
    void showSettings();
  });

  return (
    <TooltipProvider>
      <div
        className="bg-background text-foreground flex h-svh flex-col"
        inert={switching}
      >
        <Workspace
          onOpenSearch={() => {
            handlePaletteOpenChange(true);
          }}
          searchTrigger={paletteTrigger}
        />
      </div>
      <CommandPalette
        handle={paletteTrigger}
        key={`${paletteView}:${paletteSession}`}
        mode={paletteView}
        notesDir={notesDir}
        onOpenChange={handlePaletteOpenChange}
        onOpenSettings={() => {
          void showSettings();
        }}
        open={paletteOpen}
      />
    </TooltipProvider>
  );
}

function renderWorkspaceError({ error, resetErrorBoundary }: FallbackProps) {
  return <WorkspaceError reason={reasonOf(error)} retry={resetErrorBoundary} />;
}

export function Layout() {
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary fallbackRender={renderWorkspaceError} onReset={reset}>
          <Suspense fallback={null}>
            <SavedShortcuts>
              <MainWindow />
            </SavedShortcuts>
          </Suspense>
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}

import { useHotkey, useHotkeys } from "@tanstack/react-hotkeys";
import { useSelector } from "@tanstack/react-store";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import type { EditorHandle } from "@/components/editor/editor";
import { Editor } from "@/components/editor/editor";
import type { FindHandle } from "@/components/editor/find";
import { Toaster, toast } from "@/components/ui/toast";
import { createNote } from "@/data/create-note";
import { disposeLater } from "@/lib/dispose-later";
import { reasonOf } from "@/lib/ui/failure";
import { createFindController } from "@/lib/ui/find";
import { commands, events } from "@/server/adapters/bindings";
import type { Ending, JotContinued } from "@/server/adapters/bindings";

import { Chord } from "./chord";
import { FindBar } from "./find-bar";
import { Titlebar } from "./titlebar";

async function hideCapture() {
  try {
    await getCurrentWindow().hide();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not hide the capture",
      type: "error",
    });
  }
}

async function revealCapture() {
  try {
    const window = getCurrentWindow();
    await window.show();
    await window.setFocus();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not show the capture",
      type: "error",
    });
  }
}

async function runReported(task: () => Promise<void>) {
  try {
    await task();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not save the capture",
      type: "error",
    });
  }
}

const JOT_CHANGED = "The jot changed before it could close";

function reportNewEdits(type: "info" | "warning" = "warning") {
  toast.add({
    description: `${JOT_CHANGED}. Save again to capture the updated jot as a new note.`,
    title: "jot still open",
    type,
  });
}

/**
 * The quick-capture window: a bare editor. Esc, ⌘⏎, the close button and quit
 * save the jot as a new note; empty captures are dropped. ⌘O saves it too and
 * carries on in the main window. ⌘⇧⌫ throws the jot away. Escape and ⌘⇧⌫ leave
 * find to its bar while it is open.
 */
export function CaptureWindow() {
  const editorRef = useRef<EditorHandle | null>(null);
  const labelId = useId();
  const busyRef = useRef<Promise<void> | null>(null);
  const [session, setSession] = useState(0);
  // oxlint-disable-next-line react/hook-use-state -- a once-built instance has no setter
  const [find] = useState(createFindController);
  const findState = useSelector(find.store);
  const [findHandle, setFindHandle] = useState<FindHandle | null>(null);
  useEffect(
    () => (findHandle === null ? undefined : find.bind(findHandle)),
    [find, findHandle]
  );
  // Capture keeps its keys fixed, so this stays ⌘F whatever the main window uses.
  useHotkey("Mod+F", find.open, { meta: { name: "find in note" } });

  // Esc, ⌘⏎, ⌘O, close and quit all write the jot, and two overlapping runs would
  // write it twice, with the second copy taking a collision suffix. A quit waits
  // on this promise, so a rejection would stop it answering Rust.
  const runAlone = async (task: () => Promise<void>) => {
    if (busyRef.current !== null) {
      return;
    }

    busyRef.current = runReported(task);
    await busyRef.current;
    busyRef.current = null;
  };

  const resetCapture = () => {
    editorRef.current = null;
    find.close();
    setSession((current) => current + 1);
  };

  const discardAndHide = async () => {
    resetCapture();
    await hideCapture();
  };

  const readJot = () => editorRef.current?.getContent() ?? "";

  const requireUnchangedJot = (content: string) => {
    if (readJot() !== content) {
      throw new Error(JOT_CHANGED);
    }
  };

  const closeSavedJot = async (content: string, type: "info" | "warning") => {
    if (readJot() !== content) {
      reportNewEdits(type);

      return;
    }

    await hideCapture();

    if (readJot() !== content) {
      reportNewEdits(type);
      await revealCapture();

      return;
    }

    resetCapture();
  };

  const saveAndHide = async () => {
    const content = readJot();

    if (content.trim() !== "") {
      await createNote({ content });
    }

    await closeSavedJot(content, content.trim() === "" ? "info" : "warning");
  };

  const handOff = async (jot: JotContinued | null, content: string) => {
    try {
      await commands.continueJot(jot);
    } catch (error) {
      if (readJot() === content) {
        resetCapture();
      }

      toast.add({
        description: reasonOf(error),
        title: "could not open notras",
        type: jot === null ? "error" : "warning",
      });

      return;
    }

    await closeSavedJot(content, jot === null ? "info" : "warning");
  };

  const saveAndContinue = async () => {
    const handle = editorRef.current;
    const content = readJot();

    if (handle === null || content.trim() === "") {
      await handOff(null, content);

      return;
    }

    const offset = handle.getCaretSourceOffset();
    const caret = offset === -1 ? content.length : offset;
    const note = await createNote({ content });

    if (readJot() !== content) {
      reportNewEdits();

      return;
    }

    if (note.hostPath === null) {
      resetCapture();
      toast.add({
        description:
          "The jot was saved at a path that cannot be represented as text",
        title: "could not open the saved capture",
        type: "warning",
      });

      return;
    }

    await handOff({ caret, hostPath: note.hostPath }, content);
  };

  const saveAndQuit = async (ending: Ending) => {
    let hideStarted = false;

    try {
      const content = readJot();

      if (content.trim() !== "") {
        await createNote({ content });
      }

      requireUnchangedJot(content);
      hideStarted = true;
      await hideCapture();
      requireUnchangedJot(content);
    } catch (error) {
      const reason = reasonOf(error);

      toast.add(
        ending === "restart"
          ? {
              description:
                reason === undefined
                  ? "The update applies on next launch"
                  : `${reason}, so the update applies on next launch`,
              title: "could not restart into the update",
              type: "error",
            }
          : {
              description: reason,
              title: "could not save the capture",
              type: "error",
            }
      );

      // A cancel Rust cannot hear ends in its backstop ending the app with
      // the jot unsaved, so this one failure is said out loud.
      try {
        await commands.cancelQuit();
      } catch (cancelError) {
        toast.add({
          description: reasonOf(cancelError),
          title: "could not cancel the quit",
          type: "error",
        });
      }

      if (hideStarted) {
        await revealCapture();
      }

      return;
    }

    // Another window can still cancel quit. Clear the saved jot so it cannot
    // be written twice.
    resetCapture();

    // The jot landed and Rust's backstop ends the app either way, so an answer
    // it cannot hear is still safe.
    try {
      await commands.quitApp();
    } catch {
      // See above.
    }
  };

  const onClose = useEffectEvent(() => {
    void runAlone(saveAndHide);
  });

  const onQuit = useEffectEvent(async (ending: Ending) => {
    // A save already running owns the jot; the quit writes what it left.
    await busyRef.current;
    await runAlone(async () => {
      await saveAndQuit(ending);
    });
  });

  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- disposeLater stops both listeners once their promises settle
  useEffect(() => {
    const unlistenClose = getCurrentWindow().onCloseRequested((event) => {
      event.preventDefault();
      onClose();
    });

    const unlistenQuit = events.appQuit.listen((event) => {
      void onQuit(event.payload.ending);
    });

    return disposeLater(unlistenClose, unlistenQuit);
  }, []);

  const attachEditor = (handle: EditorHandle) => {
    editorRef.current = handle;
    setFindHandle(handle.find);
  };

  useHotkeys([
    {
      callback: () => {
        void runAlone(saveAndHide);
      },
      hotkey: "Escape",
      options: { enabled: !findState.open },
    },
    {
      callback: () => {
        void runAlone(saveAndHide);
      },
      hotkey: "Mod+Enter",
      // Tiptap uses the same chord for a hard break in the note editor.
      options: { capture: true },
    },
    {
      callback: () => {
        void runAlone(saveAndContinue);
      },
      hotkey: "Mod+O",
    },
    {
      callback: () => {
        void runAlone(discardAndHide);
      },
      hotkey: "Mod+Shift+Backspace",
      options: { enabled: !findState.open },
    },
  ]);

  return (
    <div className="bg-shell text-foreground flex h-svh flex-col">
      <Titlebar />
      <div className="bg-background relative flex min-h-0 flex-1 flex-col overflow-clip">
        <h1 className="sr-only" id={labelId}>
          jot
        </h1>
        <Editor
          focusOnMount
          initialContent=""
          key={session}
          labelledBy={labelId}
          onReady={attachEditor}
          placeholderText="jot it down…"
        />
        <FindBar controller={find} />
      </div>
      <footer className="text-muted-foreground flex h-8 shrink-0 items-center justify-end gap-3 px-4 py-1 text-xs">
        <span className="flex items-center gap-1">
          <Chord hotkey="Escape" /> saves note
        </span>
        <span className="flex items-center gap-1">
          <Chord hotkey="Mod+O" /> opens notras
        </span>
      </footer>
      {/* This window bypasses the router, so it needs its own Toaster. */}
      <Toaster />
    </div>
  );
}

import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";

import { Toaster, toast } from "@/components/ui/toast";
import { createQueryClient } from "@/lib/query-client";
import { reasonOf } from "@/lib/ui/failure";
import { followKeyboardLayout } from "@/lib/ui/keyboard-layout";
import { reportNoteWarnings } from "@/lib/ui/note-warnings";
import { events } from "@/server/adapters/bindings";

const queryClient = createQueryClient();

const windowKind = new URLSearchParams(globalThis.location.search).get(
  "window"
);

/**
 * Each window loads only its own code, so a small window does not parse the
 * editor before its first paint. It loads before the first render because
 * React holds a suspended boundary's reveal for up to 300ms.
 */
async function importWindow() {
  if (windowKind === "capture") {
    const { CaptureWindow } = await import("@/components/capture-window");

    return CaptureWindow;
  }

  if (windowKind === "search") {
    const { SearchWindow } = await import("@/components/search-window");

    return SearchWindow;
  }

  if (windowKind === "settings") {
    const { SettingsWindow } = await import("@/components/settings-window");

    return SettingsWindow;
  }

  if (windowKind !== null) {
    throw new Error(`No window is called ${windowKind}.`);
  }

  const { Layout } = await import("./layout");

  return Layout;
}

const Window = await importWindow();

function listenForWarnings() {
  let disposed = false;
  let unlisten: (() => void) | undefined;

  const subscribe = async () => {
    try {
      const stop = await events.mutationWarnings.listen(({ payload }) => {
        reportNoteWarnings(payload.warnings);
      });

      if (disposed) {
        stop();
      } else {
        unlisten = stop;
      }
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not receive file warnings",
        type: "error",
      });
    }
  };

  void subscribe();

  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function App() {
  useEffect(() => (windowKind === null ? listenForWarnings() : undefined), []);
  useEffect(followKeyboardLayout, []);

  if (windowKind === "capture") {
    return <Window />;
  }

  return (
    <QueryClientProvider client={queryClient}>
      <Window />
      <Toaster />
    </QueryClientProvider>
  );
}

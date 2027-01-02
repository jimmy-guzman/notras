import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";

import { Toaster, toast } from "@/components/ui/toast";
import { createQueryClient } from "@/lib/query-client";
import { reportFailure } from "@/lib/ui/failure";
import { reportNoteWarnings } from "@/lib/ui/note-warnings";
import { tellOfUncaughtErrors } from "@/lib/uncaught-errors";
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

function showUncaughtError() {
  // One id, so a second error updates the toast in place.
  toast.add({
    description: "The log has the details",
    id: "uncaught error",
    title: "something went wrong",
    type: "error",
  });
}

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
      reportFailure("could not receive file warnings", error);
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

  // In an effect, because a toast added before the toaster mounts is lost.
  useEffect(() => {
    tellOfUncaughtErrors(showUncaughtError);
  }, []);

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

import { detectPlatform } from "@tanstack/react-hotkeys";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { setAppearance } from "@/data/appearance";
import { appearanceQuery, notesDirQuery, themeQuery } from "@/data/queries";
import { setTheme, themes } from "@/data/theme";
import { disposeLater } from "@/lib/dispose-later";
import { useSettingChanges } from "@/lib/setting-changes";
import { reasonOf } from "@/lib/ui/failure";
import { useHotkeys } from "@/lib/ui/shortcuts";
import { events } from "@/server/adapters/bindings";
import type {
  Appearance,
  NotesDirSwitch_Serialize,
  Theme,
} from "@/server/adapters/bindings";

import { Chord } from "./chord";

// Autostart belongs to the OS and must not be invalidated by index changes.
const autostartQuery = queryOptions({
  meta: { what: "could not read the launch at login setting" },
  queryFn: isEnabled,
  queryKey: ["autostart"] as const,
});

async function closeSettings() {
  try {
    await getCurrentWindow().close();
  } catch (error) {
    toast.add({
      description: reasonOf(error),
      title: "could not close settings",
      type: "error",
    });
  }
}

/** A section's rows. The selected tab names the section, so the rows carry no heading. */
function Section({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col divide-y px-6 pb-6 *:py-3">{children}</div>
  );
}

/**
 * Report a setting that could not be read when the window opened, with a way
 * to read it again, until a read succeeds. The query cache reports a failed
 * refetch over a value already shown.
 */
function useFirstReadFailure(
  { error, isLoadingError, refetch }: UseQueryResult,
  title: string
) {
  useEffect(() => {
    if (isLoadingError) {
      toast.add({
        actionProps: {
          children: "retry",
          onClick: () => {
            toast.close(title);
            void refetch();
          },
        },
        description: reasonOf(error),
        id: title,
        timeout: 0,
        title,
        type: "error",
      });
    }

    // The cache's refetch toast can share this title, so only the toast this
    // run added is closed.
    return () => {
      if (isLoadingError) {
        toast.close(title);
      }
    };
  }, [error, isLoadingError, refetch, title]);
}

function listenForNotesDirSwitch(
  onAnswer: (answer: NotesDirSwitch_Serialize) => void
) {
  const unlisten = events.notesDirSwitch.listen(({ payload }) => {
    onAnswer(payload);
  });

  return disposeLater(unlisten);
}

function NotesFolderRow() {
  const queryClient = useQueryClient();
  const notesDirRead = useQuery(notesDirQuery);
  const notesDir = notesDirRead.data;
  const [changing, setChanging] = useState(false);

  useFirstReadFailure(notesDirRead, "could not read the notes folder");

  useEffect(
    () =>
      listenForNotesDirSwitch((answer) => {
        setChanging(false);

        if (answer.outcome === "failed") {
          toast.add({
            description: answer.reason ?? undefined,
            title: "could not update notes folder",
            type: "error",
          });

          return;
        }

        void queryClient.invalidateQueries({
          queryKey: notesDirQuery.queryKey,
        });
        toast.add({ title: "notes folder updated", type: "success" });
      }),
    [queryClient]
  );

  // The main window holds the open notes, so it does the switch and answers
  // with `notesDirSwitch`.
  const changeNotesDir = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        title: "choose your notes folder",
      });

      if (selected !== null) {
        setChanging(true);
        await events.notesDirChosen.emit({ path: selected });
      }
    } catch (error) {
      setChanging(false);
      toast.add({
        description: reasonOf(error),
        title: "could not update notes folder",
        type: "error",
      });
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm leading-none font-medium">notes folder</span>
      <p className="text-muted-foreground text-xs">
        Your notes are plain Markdown files. Point any editor or AI agent at the
        folder.
      </p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate text-xs">{notesDir}</code>
        <Button
          disabled={changing}
          onClick={() => {
            void changeNotesDir();
          }}
          size="sm"
          variant="outline"
        >
          {changing ? "changing…" : "change…"}
        </Button>
      </div>
    </div>
  );
}

function LaunchAtLoginRow() {
  const queryClient = useQueryClient();
  const autostartRead = useQuery(autostartQuery);
  const { data: autostart, error: autostartError } = autostartRead;

  useFirstReadFailure(
    autostartRead,
    "could not read the launch at login setting"
  );

  const { isPending, mutate: writeAutostart } = useMutation({
    mutationFn: async (value: boolean) => {
      await (value ? enable() : disable());
    },
    onError: async (error) => {
      toast.add({
        description: reasonOf(error),
        title: "could not update launch at login",
        type: "error",
      });
      // The OS holds the truth, so a failure reverts by re-reading it, and the
      // mutation stays pending until the read lands.
      await queryClient.invalidateQueries({
        queryKey: autostartQuery.queryKey,
      });
    },
    onMutate: (value: boolean) => {
      queryClient.setQueryData(autostartQuery.queryKey, value);
    },
    // Two quick toggles must not reach the OS out of order.
    scope: { id: "autostart" },
  });

  return (
    <div className="flex items-center justify-between">
      <Label htmlFor="autostart">launch at login</Label>
      <Switch
        checked={autostart ?? false}
        disabled={
          isPending || autostartError !== null || autostart === undefined
        }
        id="autostart"
        // Base UI hands the change handler a second argument, where `mutate`
        // expects its own options.
        onCheckedChange={(value) => {
          writeAutostart(value);
        }}
      />
    </div>
  );
}

function AppearanceRow() {
  const queryClient = useQueryClient();
  const appearanceRead = useQuery(appearanceQuery);
  const appearance = appearanceRead.data;

  useFirstReadFailure(appearanceRead, "could not read the appearance");

  const { mutate: writeAppearance } = useMutation({
    mutationFn: setAppearance,
    mutationKey: appearanceQuery.queryKey,
    onError: (failure) => {
      toast.add({
        description: reasonOf(failure),
        title: "could not change appearance",
        type: "error",
      });
    },
    onMutate: async (value: Appearance) => {
      await queryClient.cancelQueries({ queryKey: appearanceQuery.queryKey });
      queryClient.setQueryData(appearanceQuery.queryKey, value);
    },
    // A later pick is already on screen while an earlier one settles, so only
    // the last pick re-reads what was saved.
    onSettled: async () => {
      if (
        queryClient.isMutating({ mutationKey: appearanceQuery.queryKey }) > 1
      ) {
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: appearanceQuery.queryKey,
      });
    },
    // Two quick picks must reach Rust in the order they were made.
    scope: { id: "appearance" },
  });

  return (
    <div className="flex items-center justify-between">
      <span className="text-sm leading-none font-medium" id="appearance-label">
        appearance
      </span>
      <ToggleGroup
        aria-labelledby="appearance-label"
        disabled={appearance === undefined}
        onValueChange={([value]) => {
          // Pressing the chosen item again empties the group.
          if (value !== undefined) {
            writeAppearance(value);
          }
        }}
        size="sm"
        spacing={0}
        value={appearance === undefined ? [] : [appearance]}
        variant="outline"
      >
        <ToggleGroupItem value="auto">auto</ToggleGroupItem>
        <ToggleGroupItem value="light">light</ToggleGroupItem>
        <ToggleGroupItem value="dark">dark</ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}

function ThemeRow() {
  const queryClient = useQueryClient();
  const themeRead = useQuery(themeQuery);
  const theme = themeRead.data;

  useFirstReadFailure(themeRead, "could not read the theme");

  const { mutate: writeTheme } = useMutation({
    mutationFn: setTheme,
    mutationKey: themeQuery.queryKey,
    onError: (failure) => {
      toast.add({
        description: reasonOf(failure),
        title: "could not change theme",
        type: "error",
      });
    },
    onMutate: async (value: Theme) => {
      await queryClient.cancelQueries({ queryKey: themeQuery.queryKey });
      queryClient.setQueryData(themeQuery.queryKey, value);
    },
    // A later pick is already on screen while an earlier one settles, so only
    // the last pick re-reads what was saved.
    onSettled: async () => {
      if (queryClient.isMutating({ mutationKey: themeQuery.queryKey }) > 1) {
        return;
      }

      await queryClient.invalidateQueries({ queryKey: themeQuery.queryKey });
    },
    // Two quick picks must reach Rust in the order they were made.
    scope: { id: "theme" },
  });

  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm leading-none font-medium" id="theme-label">
        theme
      </span>
      <RadioGroup<Theme | null>
        aria-labelledby="theme-label"
        className="-mx-2"
        disabled={theme === undefined}
        onValueChange={(value) => {
          if (value !== null) {
            writeTheme(value);
          }
        }}
        // `undefined` would leave the group uncontrolled.
        value={theme ?? null}
      >
        {themes.map((choice) => (
          <RadioGroupItem key={choice} value={choice}>
            {choice}
          </RadioGroupItem>
        ))}
      </RadioGroup>
    </div>
  );
}

/**
 * The settings window: sections on the left, their rows on the right. Each
 * pick saves at once. Esc and ⌘W close it.
 */
export function SettingsWindow() {
  useSettingChanges();
  useHotkeys([
    {
      callback: () => {
        void closeSettings();
      },
      hotkey: "Escape",
    },
    {
      callback: () => {
        void closeSettings();
      },
      hotkey: "Mod+W",
    },
  ]);

  return (
    <div className="bg-shell text-foreground">
      <Tabs className="h-svh" defaultValue="general" orientation="vertical">
        <nav className="flex w-44 shrink-0 flex-col" aria-label="settings">
          {/* Room for the window buttons, and a handle to move the window by. */}
          <div className="h-8 shrink-0" data-tauri-drag-region />
          <TabsList activateOnFocus className="my-1">
            <TabsTrigger autoFocus value="general">
              general
            </TabsTrigger>
            <TabsTrigger value="appearance">appearance</TabsTrigger>
          </TabsList>
        </nav>
        <div className="bg-background flex min-w-0 flex-1 flex-col border-s">
          <div className="h-8 shrink-0" data-tauri-drag-region />
          {/* The folder row listens for the main window's answer, so it stays
              mounted while another section is shown. */}
          <TabsContent className="overflow-y-auto" keepMounted value="general">
            <Section>
              <NotesFolderRow />
              <LaunchAtLoginRow />
              <p className="text-muted-foreground text-xs">
                Quick capture from anywhere with <Chord hotkey="Mod+Shift+N" />
              </p>
            </Section>
          </TabsContent>
          <TabsContent className="overflow-y-auto" value="appearance">
            <Section>
              {/* The setting exists on macOS alone. */}
              {detectPlatform() === "mac" && <AppearanceRow />}
              <ThemeRow />
            </Section>
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

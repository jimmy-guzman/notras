import {
  detectPlatform,
  isHotkeySequence,
  normalizeHotkey,
  resolvePlatformHotkey,
  useAppHotkeyList,
  useCustomHotkeys,
  useHotkeyRecorder,
  useHotkeys,
} from "@tanstack/react-hotkeys";
import type {
  HotkeyChord,
  HotkeyChordRecorderValidationContext,
} from "@tanstack/react-hotkeys";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { cn } from "cn";
import {
  KeyboardIcon,
  PaletteIcon,
  SearchIcon,
  SettingsIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  FieldTitle,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { setAppearance } from "@/data/appearance";
import {
  appearanceQuery,
  notesDirQuery,
  shortcutsQuery,
  themeQuery,
} from "@/data/queries";
import { setShortcuts, SHORTCUT_GROUPS } from "@/data/shortcuts";
import type { CustomShortcuts } from "@/data/shortcuts";
import { setTheme, themes } from "@/data/theme";
import { logBestEffort } from "@/lib/best-effort-log";
import { disposeLater } from "@/lib/dispose-later";
import { useSettingChanges } from "@/lib/setting-changes";
import { logIfUnexpected, reasonOf, reportFailure } from "@/lib/ui/failure";
import { useFirstReadFailure } from "@/lib/ui/first-read-failure";
import { TAB_CYCLES, TAB_JUMPS } from "@/lib/ui/shortcuts";
import { events, SHORTCUTS_ANYWHERE } from "@/server/adapters/bindings";
import type {
  Appearance,
  NotesDirSwitch_Serialize,
  Theme,
} from "@/server/adapters/bindings";

import { Chord } from "./chord";
import { FailureNotice } from "./failure-notice";
import { SavedShortcuts } from "./saved-shortcuts";
import { WindowErrorBoundary } from "./window-error";

// Autostart belongs to the OS and must not be invalidated by index changes.
const autostartQuery = queryOptions({
  meta: { what: "could not read the launch at login setting" },
  queryFn: isEnabled,
  queryKey: ["autostart"] as const,
});

async function showSettings() {
  try {
    const window = getCurrentWindow();
    await window.show();
    await window.setFocus();
  } catch (error) {
    // The window is still hidden, so a toast would go unseen. Pressing ⌘,
    // again shows it from Rust.
    await logBestEffort("could not show settings", error);
  }
}

async function closeSettings() {
  try {
    await getCurrentWindow().close();
  } catch (error) {
    reportFailure("could not close settings", error);
  }
}

function listenForNotesDirSwitch(
  onAnswer: (answer: NotesDirSwitch_Serialize) => void
) {
  const unlisten = events.notesDirSwitch.listen(({ payload }) => {
    onAnswer(payload);
  });

  return disposeLater(unlisten);
}

/** How long the main window has to take a folder request before settings stops waiting. */
const NOTES_DIR_REQUEST_TIMEOUT_MS = 5000;

/** Call `onTimeout` unless the main window takes the request first. */
function waitForTakenRequest(onTimeout: () => void) {
  const timeout = setTimeout(onTimeout, NOTES_DIR_REQUEST_TIMEOUT_MS);

  return () => {
    clearTimeout(timeout);
  };
}

function NotesFolderRow() {
  const queryClient = useQueryClient();
  const notesDirRead = useQuery(notesDirQuery);
  const notesDir = notesDirRead.data;
  const [request, setRequest] = useState<{ id: string; taken: boolean }>();
  // The latest request stays here after settings stops waiting on it, so a
  // late `started` still marks its switch as running. An answer that names
  // any other request is stale.
  const latest = useRef<string | undefined>(undefined);
  const changing = request !== undefined;

  useFirstReadFailure(notesDirRead, "could not read the notes folder");

  // A main window that shows its error, or has closed, never takes the request.
  useEffect(
    () =>
      request !== undefined && !request.taken
        ? waitForTakenRequest(() => {
            setRequest(undefined);
            toast.add({
              description: "The main window did not answer",
              title: "could not update notes folder",
              type: "error",
            });
          })
        : undefined,
    [request]
  );

  useEffect(
    () =>
      listenForNotesDirSwitch((answer) => {
        if (answer.request !== latest.current) {
          // An earlier request that settings gave up on can still switch.
          if (answer.outcome === "done") {
            void queryClient.invalidateQueries({
              queryKey: notesDirQuery.queryKey,
            });
          }

          return;
        }

        if (answer.outcome === "started") {
          setRequest({ id: answer.request, taken: true });

          return;
        }

        latest.current = undefined;
        setRequest(undefined);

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
        const id = crypto.randomUUID();

        latest.current = id;
        setRequest({ id, taken: false });
        await events.notesDirChosen.emit({ path: selected, request: id });
      }
    } catch (error) {
      latest.current = undefined;
      setRequest(undefined);
      reportFailure("could not update notes folder", error);
    }
  };

  return (
    <Field>
      <FieldTitle>notes folder</FieldTitle>
      <FieldDescription>
        Your notes are plain Markdown files. Point any editor or AI agent at the
        folder.
      </FieldDescription>
      <div className="flex items-center gap-2">
        {/* Right to left, so a long path loses its start and keeps the
            folder's own name. */}
        <code
          className="min-w-0 flex-1 truncate text-left text-xs"
          dir="rtl"
          title={notesDir}
        >
          <bdi dir="ltr">{notesDir}</bdi>
        </code>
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
    </Field>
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
      reportFailure("could not update launch at login", error);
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
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="autostart">launch at login</FieldLabel>
        <FieldDescription id="autostart-description">
          Start notras when you log in.
        </FieldDescription>
      </FieldContent>
      <Switch
        aria-describedby="autostart-description"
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
    </Field>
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
      reportFailure("could not change appearance", failure);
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
    <Field orientation="horizontal">
      <FieldContent>
        <FieldTitle id="appearance-label">appearance</FieldTitle>
        <FieldDescription id="appearance-description">
          Follow the system, or always use light or dark.
        </FieldDescription>
      </FieldContent>
      <ToggleGroup
        aria-describedby="appearance-description"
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
    </Field>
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
      reportFailure("could not change theme", failure);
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
    <Field>
      <FieldTitle id="theme-label">theme</FieldTitle>
      <FieldDescription id="theme-description">
        The colors notras uses, in light and dark.
      </FieldDescription>
      {/* Field sets its children's width, which would turn the group's
          negative margin into a shift instead of a wider row. */}
      <div>
        <RadioGroup<Theme | null>
          aria-describedby="theme-description"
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
          {themes.map(({ label, name }) => (
            <RadioGroupItem key={name} value={name}>
              {label}
            </RadioGroupItem>
          ))}
        </RadioGroup>
      </div>
    </Field>
  );
}

// The main window runs these keys in a note whatever is held, as the hotkey
// library does, and none of them types a character. The library also runs
// Escape, which the recorder takes as cancel.
const NON_TYPING_KEY =
  /^(?:F(?:[1-9]|1\d|2[0-4])$|Audio|Browser|Launch|Media)/u;

/** Why a recorded chord cannot run `id`, or nothing when it can. */
function refusalOf(
  id: string,
  hotkey: HotkeyChord,
  context: HotkeyChordRecorderValidationContext,
  findConflicts: ReturnType<typeof useCustomHotkeys>["findConflicts"]
) {
  const { alt, ctrl, key, meta } = context.parsedChord;
  const anywhere = Object.hasOwn(SHORTCUTS_ANYWHERE, id);

  // A key recorded by position has no name, and only keys that type are.
  const inNote =
    !anywhere && alt && key !== undefined && NON_TYPING_KEY.test(key);

  if (context.platform === "mac") {
    if (!(ctrl || meta || inNote)) {
      // Option alone types a character: in a note, and in every app for a
      // chord the system takes from any app.
      return "Hold ⌘ or Control";
    }
  } else if (anywhere) {
    if (!(alt || ctrl || meta)) {
      return "Hold a modifier other than Shift";
    }
  } else if (!(ctrl || meta || inNote)) {
    // Without one of these the main window ignores the chord while the caret
    // is in a note.
    return "Hold Ctrl";
  }

  const [holder] = findConflicts(id, hotkey, context);

  if (holder !== undefined) {
    return `Used by ${holder.id}`;
  }

  const recorded = normalizeHotkey(hotkey, context.platform);

  // The editor, the find bar, the palette and conflict review bind these by
  // chord, and a press runs their handler instead of the app hotkey, or as well
  // as it.
  const fixed = [
    ...TAB_JUMPS.map(([chord]) => [chord, "jump to a tab"] as const),
    ...TAB_CYCLES.map(([chord, , name]) => [chord, name] as const),
    ["Mod+A", "select all"],
    ["Mod+C", "copy"],
    ["Mod+V", "paste"],
    ["Mod+X", "cut"],
    ["Mod+Z", "undo"],
    ["Mod+Shift+Z", "redo"],
    ["Mod+Y", "redo"],
    ["Mod+B", "bold"],
    ["Mod+I", "italic"],
    ["Mod+U", "underline"],
    ["Mod+Shift+S", "strikethrough"],
    ["Mod+Shift+B", "quote"],
    ["Mod+Shift+7", "numbered list"],
    ["Mod+Shift+8", "bullet list"],
    ["Mod+Shift+9", "task list"],
    ["Mod+Alt+0", "paragraph"],
    ["Mod+Alt+5", "heading 5"],
    ["Mod+Alt+6", "heading 6"],
    ["Mod+Alt+C", "code block"],
    ["Mod+Backspace", "delete back"],
    ["Mod+Delete", "delete forward"],
    ...(context.platform === "mac"
      ? [
          ["Control+A", "go to line start"],
          ["Control+E", "go to line end"],
          ["Control+H", "delete back"],
          ["Control+D", "delete forward"],
          ["Control+Alt+Backspace", "delete forward"],
        ]
      : []),
    ["Mod+Shift+K", "add or edit link"],
    ["Mod+Shift+O", "open the link"],
    ["Mod+Alt+Shift+V", "paste as plain text"],
    ["Control+Mod+ArrowUp", "previous heading"],
    ["Control+Mod+ArrowDown", "next heading"],
    ["Mod+G", "next match"],
    ["Mod+Shift+G", "previous match"],
    ["Control+G", "next match"],
    ["Control+Shift+G", "previous match"],
    ["Mod+Enter", "open in a new tab"],
  ].find(([chord]) => normalizeHotkey(chord, context.platform) === recorded);

  return fixed === undefined ? undefined : `Used by ${fixed[1]}`;
}

/**
 * One row per action. A change goes to `onSave`, which shows it before Rust
 * answers. A save that fails reads the saved chords back, which puts the old
 * chord on the row, and shows its reason on the row that changed.
 */
function ShortcutRows({
  failure,
  onSave,
  ready,
}: {
  failure: string | undefined;
  onSave: (changed: CustomShortcuts) => void;
  ready: boolean;
}) {
  const items = useAppHotkeyList();
  const { customHotkeys, findConflicts } = useCustomHotkeys();

  const [search, setSearch] = useState("");
  const [recording, setRecording] = useState<string | null>(null);
  const [changed, setChanged] = useState<string | null>(null);

  const [refusal, setRefusal] = useState<
    { id: string; reason: string } | undefined
  >();

  const stop = () => {
    setRecording(null);
    setRefusal(undefined);
  };

  /** Save `hotkey` for `id`, or its default when there is none. */
  const save = (id: string, hotkey?: HotkeyChord) => {
    const others = Object.fromEntries(
      Object.entries(customHotkeys).filter(([other]) => other !== id)
    );

    setChanged(id);
    onSave(hotkey === undefined ? others : { ...others, [id]: hotkey });
  };

  const recorder = useHotkeyRecorder({
    onCancel: stop,
    onRecord: (hotkey, context) => {
      const recorded = items.find(
        ({ appHotkey }) => appHotkey.id === recording
      )?.appHotkey;

      if (recorded !== undefined) {
        const defaultHotkey = resolvePlatformHotkey(
          recorded.defaultHotkey,
          context.platform
        );

        const isDefault =
          defaultHotkey !== null &&
          !isHotkeySequence(defaultHotkey) &&
          normalizeHotkey(defaultHotkey, context.platform) ===
            normalizeHotkey(hotkey, context.platform);

        save(recorded.id, isDefault ? undefined : hotkey);
      }

      stop();
    },
    onReject: ({ message }) => {
      setRefusal(
        recording === null || message === undefined
          ? undefined
          : { id: recording, reason: message }
      );
    },
    validate: (hotkey, context) =>
      recording === null ||
      (refusalOf(recording, hotkey, context, findConflicts) ?? true),
  });

  const needle = search.trim().toLowerCase();
  const shown = items.filter(({ appHotkey }) => appHotkey.id.includes(needle));

  return (
    <div className="flex flex-col gap-4 px-6 pt-3 pb-6">
      <InputGroup>
        <InputGroupInput
          aria-label="find a shortcut"
          onChange={(event) => {
            setSearch(event.target.value);
          }}
          placeholder="find a shortcut…"
          type="search"
          value={search}
        />
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
      </InputGroup>
      {shown.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>no matching shortcuts</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        SHORTCUT_GROUPS.map((group) => {
          const rows = shown.filter(
            ({ appHotkey }) => appHotkey.meta?.group === group
          );

          return rows.length === 0 ? null : (
            <FieldSet key={group}>
              <FieldLegend>{group}</FieldLegend>
              <ul className="flex flex-col divide-y">
                {rows.map(({ appHotkey, isCustom }) => {
                  const { id } = appHotkey;

                  const defaultHotkey = resolvePlatformHotkey(
                    appHotkey.defaultHotkey
                  );

                  const hotkey = resolvePlatformHotkey(appHotkey.hotkey);

                  const listening = recording === id && recorder.isRecording;
                  const failed = changed === id ? failure : undefined;
                  const reason = refusal?.id === id ? refusal.reason : failed;
                  const chordId = `chord-${id.replaceAll(" ", "-")}`;

                  return (
                    <li className="flex flex-col gap-1 py-1.5" key={id}>
                      <Field orientation="horizontal">
                        <FieldTitle>{id}</FieldTitle>
                        {isCustom && (
                          <Button
                            aria-label={`reset ${id}`}
                            disabled={!ready}
                            onClick={() => {
                              const [holder] =
                                defaultHotkey === null
                                  ? []
                                  : findConflicts(id, defaultHotkey);

                              if (holder === undefined) {
                                setRefusal(undefined);
                                save(id);
                              } else {
                                setChanged(null);
                                setRefusal({
                                  id,
                                  reason: `Used by ${holder.id}`,
                                });
                              }
                            }}
                            size="xs"
                            variant="link"
                          >
                            reset
                          </Button>
                        )}
                        {/* The name says what the button does, and the chord it
                      shows is read after it. */}
                        <Button
                          aria-describedby={chordId}
                          aria-label={
                            listening
                              ? `press a chord for ${id}`
                              : `change ${id}`
                          }
                          // At rest the chord lines up with the row's end, not the button's padding.
                          className={cn({ "-me-2.5": !listening })}
                          disabled={!ready}
                          onClick={() => {
                            setRefusal(undefined);
                            setChanged(null);
                            setRecording(id);
                            recorder.startRecording();
                          }}
                          size="sm"
                          // The chord's own box shows at rest; a recording shows as a field.
                          variant={listening ? "outline" : "ghost"}
                        >
                          <span id={chordId}>
                            {listening && "press a chord…"}
                            {/* Until the saved chords are read, the default would
                          claim to be the chord that runs. */}
                            {!listening &&
                              ready &&
                              hotkey !== null &&
                              !isHotkeySequence(hotkey) && (
                                <Chord hotkey={hotkey} />
                              )}
                          </span>
                        </Button>
                      </Field>
                      {reason !== undefined && (
                        <FieldError>{reason}</FieldError>
                      )}
                    </li>
                  );
                })}
              </ul>
            </FieldSet>
          );
        })
      )}
    </div>
  );
}

function ShortcutsSection() {
  const queryClient = useQueryClient();
  const shortcutsRead = useQuery(shortcutsQuery);

  const { error, mutate: writeShortcuts } = useMutation({
    mutationFn: setShortcuts,
    mutationKey: shortcutsQuery.queryKey,
    // The rows draw the failure, and code that renders cannot log.
    onError: (failure) => {
      logIfUnexpected("could not save the shortcuts", failure);
    },
    onMutate: async (value: CustomShortcuts) => {
      await queryClient.cancelQueries({ queryKey: shortcutsQuery.queryKey });
      queryClient.setQueryData(shortcutsQuery.queryKey, value);
    },
    // A later change is already on screen while an earlier one settles, so
    // only the last change re-reads what was saved.
    onSettled: async () => {
      if (
        queryClient.isMutating({ mutationKey: shortcutsQuery.queryKey }) > 1
      ) {
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: shortcutsQuery.queryKey,
      });
    },
    // Two quick changes must reach Rust in the order they were made.
    scope: { id: "shortcuts" },
  });

  // Without the saved chords the rows would show defaults that may not run.
  if (shortcutsRead.isLoadingError) {
    return (
      <FailureNotice
        reason={reasonOf(shortcutsRead.error)}
        retry={() => {
          void shortcutsRead.refetch();
        }}
        title="could not read the shortcuts"
      />
    );
  }

  // A change before the saved chords are read would save over them.
  return (
    <SavedShortcuts>
      <ShortcutRows
        failure={error === null ? undefined : reasonOf(error)}
        onSave={(changed) => {
          writeShortcuts(changed);
        }}
        ready={shortcutsRead.data !== undefined}
      />
    </SavedShortcuts>
  );
}

/**
 * The settings window: sections on the left, their rows on the right. Each
 * pick saves at once. Esc and ⌘W close it.
 */
function Settings() {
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

  const [section, setSection] = useState("general");

  // General opens first, and these are the reads its rows paint from.
  const settled = [useQuery(notesDirQuery), useQuery(autostartQuery)].every(
    ({ isPending }) => !isPending
  );

  useEffect(() => {
    if (settled) {
      void showSettings();
    }
  }, [settled]);

  return (
    <div className="bg-shell text-foreground">
      <Tabs
        className="h-svh"
        onValueChange={(value: string) => {
          setSection(value);
        }}
        orientation="vertical"
        value={section}
      >
        <nav className="flex w-44 shrink-0 flex-col" aria-label="settings">
          {/* Room for the window buttons, and a handle to move the window by. */}
          <div className="h-8 shrink-0" data-tauri-drag-region />
          <TabsList activateOnFocus className="my-1">
            <TabsTrigger autoFocus value="general">
              <SettingsIcon />
              general
            </TabsTrigger>
            <TabsTrigger value="appearance">
              <PaletteIcon />
              appearance
            </TabsTrigger>
            <TabsTrigger value="shortcuts">
              <KeyboardIcon />
              shortcuts
            </TabsTrigger>
          </TabsList>
        </nav>
        <div className="bg-background flex min-w-0 flex-1 flex-col border-s">
          <div className="h-8 shrink-0" data-tauri-drag-region />
          <h1 className="px-6 pt-1 text-base leading-none font-medium">
            {section}
          </h1>
          {/* Every section holds its own controls, so no panel takes a tab
              stop of its own. The folder row listens for the main window's
              answer, so it stays mounted while another section is shown. */}
          <TabsContent
            className="overflow-y-auto"
            keepMounted
            tabIndex={-1}
            value="general"
          >
            <div className="px-6 pt-3 pb-6">
              <FieldGroup>
                <NotesFolderRow />
                <FieldSeparator />
                <LaunchAtLoginRow />
              </FieldGroup>
            </div>
          </TabsContent>
          <TabsContent
            className="overflow-y-auto"
            tabIndex={-1}
            value="appearance"
          >
            <div className="px-6 pt-3 pb-6">
              <FieldGroup>
                {/* The setting exists on macOS alone. */}
                {detectPlatform() === "mac" && (
                  <>
                    <AppearanceRow />
                    <FieldSeparator />
                  </>
                )}
                <ThemeRow />
              </FieldGroup>
            </div>
          </TabsContent>
          <TabsContent
            className="overflow-y-auto"
            tabIndex={-1}
            value="shortcuts"
          >
            <ShortcutsSection />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

export function SettingsWindow() {
  return (
    <WindowErrorBoundary
      onError={() => {
        // The window opens hidden, and the effect that shows it is gone.
        void showSettings();
      }}
      title="could not load settings"
    >
      <Settings />
    </WindowErrorBoundary>
  );
}

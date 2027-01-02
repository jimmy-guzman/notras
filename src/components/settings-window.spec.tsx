import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { emit, listen } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { object, parse, record, string } from "valibot";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { createQueryClient } from "@/lib/query-client";
import type { NotesDirChosen } from "@/server/adapters/bindings";

import { SettingsWindow } from "./settings-window";

describe(SettingsWindow, () => {
  it("should hand the chosen folder to the main window and show it once switched", async () => {
    let notesDir = "/notes";
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return notesDir;
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();

    expect(await screen.findByText("/notes")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "change…" }));

    expect(
      await screen.findByRole("button", { name: "changing…" })
    ).toBeDisabled();
    expect(requests.map(({ path }) => path)).toStrictEqual(["/new"]);

    notesDir = "/new";
    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });

    expect(await screen.findByText("/new")).toBeInTheDocument();
    expect(screen.getByText("notes folder updated")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "change…" })).toBeEnabled();
  });

  it("should stop waiting and say so when the main window does not take the folder", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      vi.useRealTimers();
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(
      await screen.findByText("could not update notes folder")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The main window did not answer")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "change…" })).toBeEnabled();
  });

  it("should wait again when the main window takes the folder after settings stopped waiting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      vi.useRealTimers();
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    await screen.findByRole("button", { name: "change…" });

    await act(async () => {
      await emit("notes-dir-switch", {
        outcome: "started",
        request: requests[0]?.request,
      });
    });

    expect(screen.getByRole("button", { name: "changing…" })).toBeDisabled();

    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });

    expect(await screen.findByText("notes folder updated")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "change…" })).toBeEnabled();
  });

  it("should ignore a late answer to a request it gave up on once a new one is waiting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      vi.useRealTimers();
      client.clear();
      clearMocks();
    });
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });

    await act(async () => {
      await emit("notes-dir-switch", {
        outcome: "failed",
        reason: "An open note could not be saved",
        request: requests[0]?.request,
      });
    });

    expect(screen.getByRole("button", { name: "changing…" })).toBeDisabled();
    expect(
      screen.queryByText("An open note could not be saved")
    ).not.toBeInTheDocument();
  });

  it("should keep waiting once the main window takes the folder", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      vi.useRealTimers();
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    await act(async () => {
      await emit("notes-dir-switch", {
        outcome: "started",
        request: requests[0]?.request,
      });
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.getByRole("button", { name: "changing…" })).toBeDisabled();
    expect(
      screen.queryByText("could not update notes folder")
    ).not.toBeInTheDocument();

    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });

    expect(await screen.findByText("notes folder updated")).toBeInTheDocument();
  });

  it("should say why the main window could not switch the folder", async () => {
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    await emit("notes-dir-switch", {
      outcome: "failed",
      reason: "An open note could not be saved",
      request: requests[0]?.request,
    });

    expect(
      await screen.findByText("could not update notes folder")
    ).toBeInTheDocument();
    expect(
      screen.getByText("An open note could not be saved")
    ).toBeInTheDocument();
    expect(screen.getByText("/notes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "change…" })).toBeEnabled();
  });

  it.each(["{Escape}", "{Control>}w{/Control}"])(
    "should close the window on %s",
    async (keys) => {
      mockWindows("settings");
      const calls: string[] = [];
      mockIPC((command) => {
        calls.push(command);

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      onTestFinished(() => {
        client.clear();
        clearMocks();
      });
      render(
        <QueryClientProvider client={client}>
          <SettingsWindow />
        </QueryClientProvider>
      );
      const user = userEvent.setup();

      await screen.findByText("/notes");
      await user.keyboard(keys);

      await waitFor(() => {
        expect(calls).toContain("plugin:window|close");
      });
    }
  );

  it("should show its window only once the general section has its values", async () => {
    mockWindows("settings");
    const folder = Promise.withResolvers<string>();
    const autostart = Promise.withResolvers<boolean>();
    const calls: string[] = [];
    mockIPC(async (command) => {
      calls.push(command);

      if (command === "get_notes_dir") {
        return await folder.promise;
      }

      if (command === "plugin:autostart|is_enabled") {
        return await autostart.promise;
      }

      if (command.startsWith("plugin:")) {
        return 0;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(calls).toContain("plugin:autostart|is_enabled");
    });
    folder.resolve("/notes");

    expect(await screen.findByText("/notes")).toBeInTheDocument();
    expect(calls).not.toContain("plugin:window|show");

    autostart.resolve(false);

    await waitFor(() => {
      expect(
        calls.filter((command) => command.startsWith("plugin:window|"))
      ).toStrictEqual(["plugin:window|show", "plugin:window|set_focus"]);
    });
  });

  it("should show its window when its content cannot render", async () => {
    mockWindows("settings");
    const autostart = Promise.withResolvers<boolean>();
    const calls: string[] = [];
    mockIPC(async (command) => {
      calls.push(command);

      // React cannot draw an object, so the folder row throws as it renders.
      if (command === "get_notes_dir") {
        return { path: "/notes" };
      }

      if (command === "plugin:autostart|is_enabled") {
        return await autostart.promise;
      }

      if (command.startsWith("plugin:")) {
        return 0;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );

    expect(
      await screen.findByText("could not load settings")
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(
        calls.filter((command) => command.startsWith("plugin:window|"))
      ).toStrictEqual(["plugin:window|show", "plugin:window|set_focus"]);
    });
  });

  it("should save the appearance the user picks", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const saved: unknown[] = [];
    let stored = "auto";
    mockIPC((command, payload) => {
      if (command === "get_appearance") {
        return stored;
      }

      if (command === "set_appearance") {
        saved.push(payload);
        stored = "dark";

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("button", { name: "dark" }));

    expect(saved).toStrictEqual([{ appearance: "dark" }]);
    expect(screen.getByRole("button", { name: "dark" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  it("should keep the saved appearance when a change cannot be saved", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    mockIPC((command) => {
      if (command === "get_appearance") {
        return "light";
      }

      if (command === "set_appearance") {
        throw Object.assign(new Error("The appearance could not be saved"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("button", { name: "dark" }));

    expect(
      await screen.findByText("could not change appearance")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The appearance could not be saved")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "light" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  it("should show the last saved pick when an earlier one fails", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const darkSave = Promise.withResolvers<null>();
    let saved = "auto";
    mockIPC(async (command, payload) => {
      if (command === "get_appearance") {
        return saved;
      }

      if (command === "set_appearance") {
        if (
          JSON.stringify(payload) === JSON.stringify({ appearance: "dark" })
        ) {
          return await darkSave.promise;
        }

        saved = "light";

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("button", { name: "dark" }));
    await user.click(screen.getByRole("button", { name: "light" }));
    darkSave.reject(
      Object.assign(new Error("The appearance could not be saved"), {
        kind: "failed",
      })
    );

    expect(
      await screen.findByText("could not change appearance")
    ).toBeInTheDocument();

    await waitFor(() => {
      expect(saved).toBe("light");
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "light" })).toHaveAttribute(
        "aria-pressed",
        "true"
      );
    });
  });

  it("should keep a later pick on screen while an earlier one fails", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const darkSave = Promise.withResolvers<null>();
    const lightSave = Promise.withResolvers<null>();
    const calls: unknown[] = [];
    mockIPC(async (command, payload) => {
      if (command === "get_appearance") {
        return "auto";
      }

      if (command === "set_appearance") {
        calls.push(payload);

        if (
          JSON.stringify(payload) === JSON.stringify({ appearance: "dark" })
        ) {
          return await darkSave.promise;
        }

        return await lightSave.promise;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("button", { name: "dark" }));
    await user.click(screen.getByRole("button", { name: "light" }));
    darkSave.reject(
      Object.assign(new Error("The appearance could not be saved"), {
        kind: "failed",
      })
    );

    await waitFor(() => {
      expect(calls).toStrictEqual([
        { appearance: "dark" },
        { appearance: "light" },
      ]);
    });

    expect(screen.getByRole("button", { name: "light" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    lightSave.resolve(null);
  });

  it("should offer no appearance away from macOS", async () => {
    mockIPC((command) => {
      if (command === "get_theme") {
        return "default";
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    expect(
      screen.getByRole("radiogroup", { name: "theme" })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "appearance" })
    ).not.toBeInTheDocument();
  });

  it("should save the theme the user picks", async () => {
    const saved: unknown[] = [];
    let stored = "default";
    mockIPC((command, payload) => {
      if (command === "get_theme") {
        return stored;
      }

      if (command === "set_theme") {
        saved.push(payload);
        stored = "catppuccin";

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("radio", { name: "catppuccin" }));

    expect(saved).toStrictEqual([{ theme: "catppuccin" }]);
    expect(screen.getByRole("radio", { name: "catppuccin" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("should save the theme the arrow keys move to", async () => {
    const saved: unknown[] = [];
    let stored = "default";
    mockIPC((command, payload) => {
      if (command === "get_theme") {
        return stored;
      }

      if (command === "set_theme") {
        saved.push(payload);
        stored = "catppuccin";

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));
    const defaultRadio = await screen.findByRole("radio", { name: "default" });
    await waitFor(() => {
      expect(defaultRadio).toHaveAttribute("aria-checked", "true");
    });

    await user.click(defaultRadio);
    await user.keyboard("{ArrowUp}");

    expect(saved).toStrictEqual([{ theme: "catppuccin" }]);

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "catppuccin" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });
  });

  it("should keep the saved theme when a change cannot be saved", async () => {
    mockIPC((command) => {
      if (command === "get_theme") {
        return "default";
      }

      if (command === "set_theme") {
        throw Object.assign(new Error("The theme could not be saved"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("radio", { name: "catppuccin" }));

    expect(
      await screen.findByText("could not change theme")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The theme could not be saved")
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("should report a theme that cannot be read", async () => {
    mockIPC((command) => {
      if (command === "get_theme") {
        throw Object.assign(new Error("The settings file is unreadable"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    expect(
      await screen.findByText("could not read the theme")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The settings file is unreadable")
    ).toBeInTheDocument();
  });

  it("should keep a later theme pick on screen while an earlier one fails", async () => {
    const firstSave = Promise.withResolvers<null>();
    const laterSave = Promise.withResolvers<null>();
    const calls: unknown[] = [];

    mockIPC(async (command, payload) => {
      if (command === "get_theme") {
        return "catppuccin";
      }

      if (command === "set_theme") {
        calls.push(payload);

        return await (calls.length === 1 ? firstSave : laterSave).promise;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await user.click(await screen.findByRole("radio", { name: "default" }));
    await user.click(screen.getByRole("radio", { name: "catppuccin" }));
    await user.click(screen.getByRole("radio", { name: "default" }));
    firstSave.reject(
      Object.assign(new Error("The theme could not be saved"), {
        kind: "failed",
      })
    );

    await waitFor(() => {
      expect(calls).toStrictEqual([
        { theme: "default" },
        { theme: "catppuccin" },
      ]);
    });

    expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
      "aria-checked",
      "true"
    );

    await act(async () => {
      laterSave.resolve(null);
    });

    expect(calls).toHaveLength(3);
  });

  it("should show a theme another window saved", async () => {
    let stored = "default";
    mockIPC(
      (command) => {
        if (command === "get_theme") {
          return stored;
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });

    stored = "catppuccin";
    await emit("setting-changed", { key: "theme" });

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "catppuccin" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });
  });

  it("should show the switched folder after another section was open during the switch", async () => {
    let notesDir = "/notes";
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          return notesDir;
        }

        if (command === "get_theme") {
          return "default";
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    notesDir = "/new";
    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });
    await user.click(screen.getByRole("tab", { name: "general" }));

    expect(await screen.findByText("/new")).toBeInTheDocument();
    expect(screen.getByText("notes folder updated")).toBeInTheDocument();
  });

  it("should put focus on the first section when the window opens", async () => {
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();

    expect(screen.getByRole("tab", { name: "general" })).toHaveFocus();
    expect(
      screen.getByRole("heading", { level: 1, name: "general" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "launch at login" })
    ).toHaveAccessibleDescription("Start notras when you log in.");

    await user.keyboard("{ArrowDown}");

    expect(screen.getByRole("tab", { name: "appearance" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(
      screen.getByRole("heading", { level: 1, name: "appearance" })
    ).toBeInTheDocument();
  });

  it("should tab from the sections straight to the section's first control", async () => {
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();

    expect(screen.getByRole("tab", { name: "general" })).toHaveFocus();

    await user.tab();

    expect(screen.getByRole("button", { name: "change…" })).toHaveFocus();
  });

  it("should report a notes folder that cannot be read", async () => {
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        throw Object.assign(new Error("The settings file is unreadable"), {
          kind: "failed",
        });
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );

    expect(
      await screen.findByText("could not read the notes folder")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The settings file is unreadable")
    ).toBeInTheDocument();
  });

  it("should report a theme another window saved but this one cannot read once", async () => {
    let readable = true;
    mockIPC(
      (command) => {
        if (command === "get_theme") {
          if (readable) {
            return "default";
          }

          throw Object.assign(new Error("The settings file is unreadable"), {
            kind: "failed",
          });
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });

    readable = false;
    await emit("setting-changed", { key: "theme" });

    expect(
      await screen.findByText("could not read the theme")
    ).toBeInTheDocument();
    expect(screen.getAllByText("could not read the theme")).toHaveLength(1);
  });

  it("should keep a pick still saving when another window's change arrives", async () => {
    const save = Promise.withResolvers<null>();
    const stored = "default";
    mockIPC(
      async (command) => {
        if (command === "get_theme") {
          return stored;
        }

        if (command === "set_theme") {
          await save.promise;

          return null;
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));
    const catppuccin = await screen.findByRole("radio", { name: "catppuccin" });
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });

    await user.click(catppuccin);
    await emit("setting-changed", { key: "theme" });
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
    });

    expect(catppuccin).toHaveAttribute("aria-checked", "true");

    // Another window's save landed after this one, so the read after this
    // save settles shows it.
    save.resolve(null);

    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });
  });

  it("should show a theme another window saves while this one reads its own pick back", async () => {
    let stored = "default";
    let reads = 0;
    const readBack = Promise.withResolvers<null>();
    mockIPC(
      async (command, payload) => {
        if (command === "get_theme") {
          reads += 1;
          const seen = stored;

          if (reads === 2) {
            await readBack.promise;
          }

          return seen;
        }

        if (command === "set_theme") {
          stored = parse(object({ theme: string() }), payload).theme;

          return null;
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));
    const defaultRadio = await screen.findByRole("radio", { name: "default" });
    await waitFor(() => {
      expect(defaultRadio).toHaveAttribute("aria-checked", "true");
    });

    await user.click(screen.getByRole("radio", { name: "catppuccin" }));
    await waitFor(() => {
      expect(reads).toBe(2);
    });
    stored = "default";
    await emit("setting-changed", { key: "theme" });
    readBack.resolve(null);

    await waitFor(() => {
      expect(defaultRadio).toHaveAttribute("aria-checked", "true");
    });
  });

  it("should read the notes folder again when the user retries", async () => {
    let readable = false;
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        if (readable) {
          return "/notes";
        }

        throw Object.assign(new Error("The settings file is unreadable"), {
          kind: "failed",
        });
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await screen.findByText("could not read the notes folder");

    readable = true;
    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(await screen.findByText("/notes")).toBeInTheDocument();
  });

  it("should report a notes folder that cannot be read again once", async () => {
    let readable = true;
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          if (readable) {
            return "/notes";
          }

          throw Object.assign(new Error("The settings file is unreadable"), {
            kind: "failed",
          });
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    readable = false;
    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });

    expect(
      await screen.findByText("could not refresh the notes folder")
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("could not refresh the notes folder")
    ).toHaveLength(1);
    expect(
      screen.queryByText("could not read the notes folder")
    ).not.toBeInTheDocument();
  });

  it("should report an appearance that cannot be read", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    mockIPC((command) => {
      if (command === "get_appearance") {
        throw Object.assign(new Error("The settings file is unreadable"), {
          kind: "failed",
        });
      }

      if (command === "get_theme") {
        return "default";
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    expect(
      await screen.findByText("could not read the appearance")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The settings file is unreadable")
    ).toBeInTheDocument();
  });

  it("should report an appearance another window saved but this one cannot read once", async () => {
    // happy-dom does not report macOS, and the setting exists only there.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    let readable = true;
    mockIPC(
      (command) => {
        if (command === "get_appearance") {
          if (readable) {
            return "auto";
          }

          throw Object.assign(new Error("The settings file is unreadable"), {
            kind: "failed",
          });
        }

        if (command === "get_theme") {
          return "default";
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "appearance" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "auto" })).toHaveAttribute(
        "aria-pressed",
        "true"
      );
    });

    readable = false;
    await emit("setting-changed", { key: "appearance" });

    expect(
      await screen.findByText("could not read the appearance")
    ).toBeInTheDocument();
    expect(screen.getAllByText("could not read the appearance")).toHaveLength(
      1
    );
  });

  it("should keep a failed first read on screen until the user acts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        throw Object.assign(new Error("The settings file is unreadable"), {
          kind: "failed",
        });
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    await screen.findByText("could not read the notes folder");

    // Base UI closes a toast after 5000 ms unless told otherwise.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(
      screen.getByText("could not read the notes folder")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "retry" })).toBeInTheDocument();
  });

  it("should drop a failed first read once the folder is read", async () => {
    let readable = false;
    mockIPC(
      (command) => {
        if (command === "plugin:dialog|open") {
          return "/new";
        }

        if (command === "get_notes_dir") {
          if (readable) {
            return "/new";
          }

          throw Object.assign(new Error("The settings file is unreadable"), {
            kind: "failed",
          });
        }

        if (command.startsWith("plugin:")) {
          return 0;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const requests: NotesDirChosen[] = [];
    await listen<NotesDirChosen>("notes-dir-chosen", ({ payload }) => {
      requests.push(payload);
    });
    const user = userEvent.setup();
    await screen.findByText("could not read the notes folder");

    await user.click(screen.getByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    readable = true;
    await emit("notes-dir-switch", {
      outcome: "done",
      request: requests[0]?.request,
    });

    expect(await screen.findByText("/new")).toBeInTheDocument();

    await waitFor(() => {
      expect(
        screen.queryByText("could not read the notes folder")
      ).not.toBeInTheDocument();
    });
  });

  it("should report a retry that fails again", async () => {
    const reasons = [
      "The settings file is unreadable",
      "The settings file is locked",
    ];

    let reads = 0;
    mockIPC((command) => {
      if (command === "get_notes_dir") {
        const reason = reasons[reads];
        reads += 1;

        if (reason === undefined) {
          return "/notes";
        }

        throw Object.assign(new Error(reason), { kind: "failed" });
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await screen.findByText("The settings file is unreadable");

    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByText("The settings file is locked")
    ).toBeInTheDocument();
    expect(screen.getAllByText("could not read the notes folder")).toHaveLength(
      1
    );

    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(await screen.findByText("/notes")).toBeInTheDocument();
  });

  it("should report a launch at login setting that cannot be read", async () => {
    let readable = false;
    mockIPC((command) => {
      if (command === "plugin:autostart|is_enabled") {
        if (readable) {
          return true;
        }

        throw Object.assign(new Error("The login items could not be read"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();

    expect(
      await screen.findByText("could not read the launch at login setting")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The login items could not be read")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "launch at login" })
    ).toHaveAttribute("aria-disabled", "true");

    readable = true;
    await user.click(screen.getByRole("button", { name: "retry" }));

    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: "launch at login" })
      ).toBeChecked();
    });
  });

  it("should report a launch at login setting that cannot be read after a failed change once", async () => {
    let readable = true;
    mockIPC((command) => {
      if (command === "plugin:autostart|is_enabled") {
        if (readable) {
          return false;
        }

        throw Object.assign(new Error("The login items could not be read"), {
          kind: "failed",
        });
      }

      if (command === "plugin:autostart|enable") {
        readable = false;
        throw Object.assign(new Error("The login item was refused"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();

    const launch = await screen.findByRole("switch", {
      name: "launch at login",
    });

    await waitFor(() => {
      expect(launch).not.toHaveAttribute("aria-disabled", "true");
    });

    await user.click(launch);

    expect(
      await screen.findByText("could not update launch at login")
    ).toBeInTheDocument();
    expect(
      await screen.findByText("could not read the launch at login setting")
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("could not read the launch at login setting")
    ).toHaveLength(1);
  });

  it("should keep a failed re-read on screen until a later read succeeds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let readable = true;
    mockIPC(
      (command) => {
        if (command === "get_theme") {
          if (readable) {
            return "default";
          }

          throw Object.assign(new Error("The settings file is unreadable"), {
            kind: "failed",
          });
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = createQueryClient();

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <Toaster />
        <SettingsWindow />
      </QueryClientProvider>
    );

    const user = userEvent.setup({
      advanceTimers: vi.advanceTimersByTime.bind(vi),
    });

    await user.click(screen.getByRole("tab", { name: "appearance" }));
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: "default" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
    });

    readable = false;
    await emit("setting-changed", { key: "theme" });
    await screen.findByText("could not read the theme");

    // Base UI closes a toast after 5000 ms unless told otherwise.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(screen.getByText("could not read the theme")).toBeInTheDocument();

    readable = true;
    await emit("setting-changed", { key: "theme" });

    await waitFor(() => {
      expect(
        screen.queryByText("could not read the theme")
      ).not.toBeInTheDocument();
    });
  });

  it("should say the shortcuts could not be read in place of the list, and show them once a retry reads them", async () => {
    let reads = 0;
    mockIPC((command) => {
      if (command === "get_shortcuts") {
        reads += 1;

        if (reads === 1) {
          throw Object.assign(new Error("The saved shortcuts are invalid"), {
            kind: "failed",
          });
        }

        return {};
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    expect(
      await screen.findByText("could not read the shortcuts")
    ).toBeInTheDocument();
    expect(
      screen.getByText("The saved shortcuts are invalid")
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "general" })
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(
      await screen.findByRole("group", { name: "general" })
    ).toBeInTheDocument();
    expect(
      screen.queryByText("could not read the shortcuts")
    ).not.toBeInTheDocument();
  });

  it("should keep no change for an action given its default chord again", async () => {
    const saved: unknown[] = [];
    mockIPC((command, payload) => {
      if (command === "get_shortcuts") {
        return { "close tab": "Mod+Shift+K", "new note": "Mod+Alt+N" };
      }

      if (command === "set_shortcuts") {
        saved.push(payload);

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    const change = await screen.findByRole("button", {
      name: "change new note",
    });

    await waitFor(() => {
      expect(change).toBeEnabled();
    });

    await user.click(change);
    await user.keyboard("{Control>}n{/Control}");

    await waitFor(() => {
      expect(saved).toStrictEqual([
        { shortcuts: { "close tab": "Mod+Shift+K" } },
      ]);
    });
  });

  it("should save a recorded chord as the only change, and reset it to the default", async () => {
    const saved: unknown[] = [];
    let stored = {};
    mockIPC((command, payload) => {
      if (command === "get_shortcuts") {
        return stored;
      }

      if (command === "set_shortcuts") {
        saved.push(payload);
        stored = parse(
          object({ shortcuts: record(string(), string()) }),
          payload
        ).shortcuts;

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    const change = await screen.findByRole("button", {
      name: "change close tab",
    });

    await waitFor(() => {
      expect(change).toBeEnabled();
    });

    expect(change).toHaveAccessibleDescription("Ctrl+W");

    await user.click(change);

    expect(change).toHaveAccessibleName("press a chord for close tab");
    expect(change).toHaveTextContent("press a chord…");

    await user.keyboard("{Control>}{Shift>}j{/Shift}{/Control}");

    await waitFor(() => {
      expect(saved).toStrictEqual([
        { shortcuts: { "close tab": "Mod+Shift+J" } },
      ]);
    });

    expect(change).not.toHaveTextContent("press a chord…");

    await user.click(
      await screen.findByRole("button", { name: "reset close tab" })
    );

    await waitFor(() => {
      expect(saved).toStrictEqual([
        { shortcuts: { "close tab": "Mod+Shift+J" } },
        { shortcuts: {} },
      ]);
    });

    expect(
      screen.queryByRole("button", { name: "reset close tab" })
    ).not.toBeInTheDocument();
  });

  it("should say on the row why a chord could not be saved, and keep the old one", async () => {
    mockIPC((command) => {
      if (command === "get_shortcuts") {
        return {};
      }

      if (command === "set_shortcuts") {
        throw Object.assign(new Error("The system refused this shortcut"), {
          kind: "failed",
        });
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    const change = await screen.findByRole("button", {
      name: "change quick capture",
    });

    await waitFor(() => {
      expect(change).toBeEnabled();
    });

    await user.click(change);
    await user.keyboard("{Control>}{Shift>}u{/Shift}{/Control}");

    const row = change.closest("li");

    if (row === null) {
      throw new Error("The change button sits outside a row.");
    }

    expect(await within(row).findByRole("alert")).toHaveTextContent(
      "The system refused this shortcut"
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "reset quick capture" })
      ).not.toBeInTheDocument();
    });
  });

  it("should refuse to reset an action whose default chord another action now holds", async () => {
    const saved: unknown[] = [];
    let stored = {};
    mockIPC((command, payload) => {
      if (command === "get_shortcuts") {
        return stored;
      }

      if (command === "set_shortcuts") {
        saved.push(payload);
        stored = parse(
          object({ shortcuts: record(string(), string()) }),
          payload
        ).shortcuts;

        return null;
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    const newNote = await screen.findByRole("button", {
      name: "change new note",
    });

    await waitFor(() => {
      expect(newNote).toBeEnabled();
    });
    await user.click(newNote);
    await user.keyboard("{Control>}{Alt>}n{/Alt}{/Control}");

    expect(saved).toHaveLength(1);

    const closeTab = screen.getByRole("button", { name: "change close tab" });

    await waitFor(() => {
      expect(closeTab).toBeEnabled();
    });
    await user.click(closeTab);
    await user.keyboard("{Control>}n{/Control}");

    expect(saved).toHaveLength(2);

    const reset = await screen.findByRole("button", { name: "reset new note" });

    await waitFor(() => {
      expect(reset).toBeEnabled();
    });
    await user.click(reset);

    const row = reset.closest("li");

    if (row === null) {
      throw new Error("The reset button sits outside a row.");
    }

    expect(await within(row).findByRole("alert")).toHaveTextContent(
      "Used by close tab"
    );
    expect(saved).toStrictEqual([
      { shortcuts: { "new note": "Mod+Alt+N" } },
      { shortcuts: { "close tab": "Mod+N", "new note": "Mod+Alt+N" } },
    ]);

    await user.click(screen.getByRole("button", { name: "reset close tab" }));

    expect(saved).toHaveLength(3);

    await waitFor(() => {
      expect(reset).toBeEnabled();
    });
    await user.click(reset);

    expect(saved).toHaveLength(4);

    expect(within(row).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("should clear a refusal when the next press cannot be recorded", async () => {
    mockIPC((command) => {
      if (command === "get_shortcuts") {
        return {};
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    const change = await screen.findByRole("button", {
      name: "change close tab",
    });

    await waitFor(() => {
      expect(change).toBeEnabled();
    });
    await user.click(change);
    await user.keyboard("{Shift>}k{/Shift}");

    expect(await screen.findByRole("alert")).toHaveTextContent("Hold Ctrl");

    fireEvent.keyDown(change, { ctrlKey: true, key: "Dead" });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(change).toHaveTextContent("press a chord…");
  });

  it.each([
    ["quick capture", "{Alt>}k{/Alt}", "Alt+K", "Win32"],
    ["close tab", "{Control>}d{/Control}", "Mod+D", "Win32"],
    ["close tab", "{Alt>}{F5}{/Alt}", "Alt+F5", "Win32"],
    ["close tab", "{Alt>}{F24}{/Alt}", "Alt+F24", "Win32"],
    ["close tab", "{Alt>}{AudioVolumeUp}{/Alt}", "Alt+AudioVolumeUp", "Win32"],
    ["close tab", "{Alt>}{BrowserBack}{/Alt}", "Alt+BrowserBack", "Win32"],
    ["close tab", "{Alt>}{LaunchMail}{/Alt}", "Alt+LaunchMail", "Win32"],
    [
      "close tab",
      "{Alt>}{MediaPlayPause}{/Alt}",
      "Alt+MediaPlayPause",
      "Win32",
    ],
    ["close tab", "{Alt>}{F5}{/Alt}", "Alt+F5", "MacIntel"],
  ])(
    "should save %s on %s as %s on %s",
    async (action, keys, chord, platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const saved: unknown[] = [];
      mockIPC((command, payload) => {
        if (command === "get_shortcuts") {
          return {};
        }

        if (command === "set_shortcuts") {
          saved.push(payload);

          return null;
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      onTestFinished(() => {
        client.clear();
        clearMocks();
        vi.restoreAllMocks();
      });
      render(
        <QueryClientProvider client={client}>
          <SettingsWindow />
        </QueryClientProvider>
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("tab", { name: "shortcuts" }));

      const change = await screen.findByRole("button", {
        name: `change ${action}`,
      });

      await waitFor(() => {
        expect(change).toBeEnabled();
      });
      await user.click(change);
      await user.keyboard(keys);
      await waitFor(() => {
        expect(saved).toStrictEqual([{ shortcuts: { [action]: chord } }]);
      });
    }
  );

  it.each([
    ["close tab", "{Control>}n{/Control}", "Used by new note", "Win32"],
    [
      "close tab",
      "{Control>}{Shift>}n{/Shift}{/Control}",
      "Used by quick capture",
      "Win32",
    ],
    ["close tab", "{Control>}1{/Control}", "Used by jump to a tab", "Win32"],
    [
      "close tab",
      "{Control>}{Shift>}k{/Shift}{/Control}",
      "Used by add or edit link",
      "Win32",
    ],
    ["close tab", "{Control>}b{/Control}", "Used by bold", "Win32"],
    ["close tab", "{Control>}g{/Control}", "Used by next match", "MacIntel"],
    [
      "close tab",
      "{Control>}a{/Control}",
      "Used by go to line start",
      "MacIntel",
    ],
    [
      "close tab",
      "{Control>}{Delete}{/Control}",
      "Used by delete forward",
      "Win32",
    ],
    ["close tab", "{Alt>}k{/Alt}", "Hold Ctrl", "Win32"],
    ["close tab", "{Alt>}k{/Alt}", "Hold ⌘ or Control", "MacIntel"],
    ["quick capture", "{Alt>}k{/Alt}", "Hold ⌘ or Control", "MacIntel"],
    [
      "quick capture",
      "{Alt>}{Backspace}{/Alt}",
      "Hold ⌘ or Control",
      "MacIntel",
    ],
    ["quick capture", "{Alt>}{F5}{/Alt}", "Hold ⌘ or Control", "MacIntel"],
    ["close tab", "{Shift>}k{/Shift}", "Hold Ctrl", "Win32"],
    [
      "quick capture",
      "{Shift>}k{/Shift}",
      "Hold a modifier other than Shift",
      "Win32",
    ],
  ])(
    "should refuse %s on %s and say why, then cancel on esc without closing the window",
    async (action, keys, reason, platform) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      mockWindows("settings");
      const calls: string[] = [];
      mockIPC((command) => {
        calls.push(command);

        if (command === "get_shortcuts") {
          return {};
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      });

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      onTestFinished(() => {
        client.clear();
        clearMocks();
        vi.restoreAllMocks();
      });
      render(
        <QueryClientProvider client={client}>
          <SettingsWindow />
        </QueryClientProvider>
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("tab", { name: "shortcuts" }));

      const change = await screen.findByRole("button", {
        name: `change ${action}`,
      });

      await waitFor(() => {
        expect(change).toBeEnabled();
      });

      await user.click(change);
      await user.keyboard(keys);

      expect(await screen.findByRole("alert")).toHaveTextContent(reason);
      expect(change).toHaveTextContent("press a chord…");

      await user.keyboard("{Escape}");

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(change).not.toHaveTextContent("press a chord…");
      expect(calls).not.toContain("set_shortcuts");
      expect(calls).not.toContain("plugin:window|close");
    }
  );

  it("should find shortcuts by name and say when none match", async () => {
    mockIPC((command) => {
      if (command === "get_shortcuts") {
        return {};
      }

      if (command === "get_notes_dir") {
        return "/notes";
      }

      if (command.startsWith("plugin:")) {
        return false;
      }

      throw new Error(`unexpected command: ${command}`);
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));

    await user.type(
      screen.getByRole("searchbox", { name: "find a shortcut" }),
      "tab"
    );

    expect(
      screen
        .getAllByRole("button", { name: /^change /u })
        .map((button) => button.getAttribute("aria-label"))
    ).toStrictEqual([
      "change close other tabs",
      "change close tab",
      "change move tab left",
      "change move tab right",
      "change next tab",
      "change previous tab",
      "change reopen last closed tab",
      "change show tabs",
    ]);
    expect(screen.getByRole("group", { name: "tabs" })).toBeInTheDocument();
    expect(
      screen.queryByRole("group", { name: "general" })
    ).not.toBeInTheDocument();

    await user.type(
      screen.getByRole("searchbox", { name: "find a shortcut" }),
      "zzz"
    );

    expect(screen.getByText("no matching shortcuts")).toBeInTheDocument();
  });

  it("should show a chord another window saved", async () => {
    let stored = {};
    mockIPC(
      (command) => {
        if (command === "get_shortcuts") {
          return stored;
        }

        if (command === "get_notes_dir") {
          return "/notes";
        }

        if (command.startsWith("plugin:")) {
          return false;
        }

        throw new Error(`unexpected command: ${command}`);
      },
      { shouldMockEvents: true }
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    onTestFinished(() => {
      client.clear();
      clearMocks();
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsWindow />
      </QueryClientProvider>
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "shortcuts" }));
    await screen.findByRole("button", { name: "change close tab" });

    stored = { "close tab": "Mod+Shift+K" };
    await emit("setting-changed", { key: "shortcuts" });

    expect(
      await screen.findByRole("button", { name: "reset close tab" })
    ).toBeInTheDocument();
  });
});

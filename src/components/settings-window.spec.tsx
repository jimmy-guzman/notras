import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { emit, listen } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { createQueryClient } from "@/lib/query-client";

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
    const requests: unknown[] = [];
    await listen("notes-dir-chosen", ({ payload }) => {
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
    expect(requests).toStrictEqual([{ path: "/new" }]);

    notesDir = "/new";
    await emit("notes-dir-switch", { outcome: "done" });

    expect(await screen.findByText("/new")).toBeInTheDocument();
    expect(screen.getByText("notes folder updated")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "change…" })).toBeEnabled();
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
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    await emit("notes-dir-switch", {
      outcome: "failed",
      reason: "An open note could not be saved",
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
        return "inki";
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
    let stored = "inki";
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
    let stored = "inki";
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
    const inki = await screen.findByRole("radio", { name: "inki" });
    await waitFor(() => {
      expect(inki).toHaveAttribute("aria-checked", "true");
    });

    await user.click(inki);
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
        return "inki";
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
    expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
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

    await user.click(await screen.findByRole("radio", { name: "inki" }));
    await user.click(screen.getByRole("radio", { name: "catppuccin" }));
    await user.click(screen.getByRole("radio", { name: "inki" }));
    firstSave.reject(
      Object.assign(new Error("The theme could not be saved"), {
        kind: "failed",
      })
    );

    await waitFor(() => {
      expect(calls).toStrictEqual([{ theme: "inki" }, { theme: "catppuccin" }]);
    });
    expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    laterSave.resolve(null);
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
  });

  it("should show a theme another window saved", async () => {
    let stored = "inki";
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
      expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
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
          return "inki";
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
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    await user.click(screen.getByRole("tab", { name: "appearance" }));

    notesDir = "/new";
    await emit("notes-dir-switch", { outcome: "done" });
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
    await user.keyboard("{ArrowDown}");

    expect(screen.getByRole("tab", { name: "appearance" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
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
            return "inki";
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
      expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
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
    const stored = "inki";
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
      expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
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
      expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
        "aria-checked",
        "true"
      );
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
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    readable = false;
    await emit("notes-dir-switch", { outcome: "done" });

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
        return "inki";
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
          return "inki";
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
    const user = userEvent.setup();
    await screen.findByText("could not read the notes folder");

    await user.click(screen.getByRole("button", { name: "change…" }));
    await screen.findByRole("button", { name: "changing…" });
    readable = true;
    await emit("notes-dir-switch", { outcome: "done" });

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
            return "inki";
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
      expect(screen.getByRole("radio", { name: "inki" })).toHaveAttribute(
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
});

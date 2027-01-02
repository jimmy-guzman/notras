import { getKeyboardLayoutStore } from "@tanstack/react-hotkeys";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, renderHook, screen } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";

import { followKeyboardLayout } from "@/lib/ui/keyboard-layout";

import { Chord } from "./chord";

describe("chord", () => {
  it("should print macOS symbols without separators", ({ onTestFinished }) => {
    const platform = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");

    onTestFinished(() => {
      platform.mockRestore();
    });

    render(<Chord hotkey="Mod+Shift+K" />);

    expect(screen.getByText("⇧⌘K")).toBeInTheDocument();
  });

  it("should separate shortcut labels with plus signs on Windows", ({
    onTestFinished,
  }) => {
    const platform = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("Win32");

    onTestFinished(() => {
      platform.mockRestore();
    });

    render(<Chord hotkey="Mod+Shift+K" />);

    expect(screen.getByText("Ctrl+Shift+K")).toBeInTheDocument();
  });

  it("should separate shortcut labels with plus signs on Linux", ({
    onTestFinished,
  }) => {
    const platform = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("Linux x86_64");

    onTestFinished(() => {
      platform.mockRestore();
    });

    render(<Chord hotkey="Mod+Shift+K" />);

    expect(screen.getByText("Ctrl+Shift+K")).toBeInTheDocument();
  });

  it("should print a single key without a separator", () => {
    render(<Chord hotkey="Escape" />);

    expect(screen.getByText("Esc")).toBeInTheDocument();
  });

  it("should name a position key by what it types on the system layout", async ({
    onTestFinished,
  }) => {
    const platform = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");

    let typed = "#";
    mockIPC(
      (command) =>
        command === "keyboard_layout" ? { Backslash: typed } : null,
      { shouldMockEvents: true }
    );

    onTestFinished(() => {
      clearMocks();
      getKeyboardLayoutStore().setState(() => null);
      platform.mockRestore();
    });

    renderHook(() => {
      useEffect(followKeyboardLayout, []);
    });
    render(<Chord hotkey="Mod+Shift+[Backslash]" />);

    expect(await screen.findByText("⇧⌘#")).toBeInTheDocument();

    typed = "\\";
    globalThis.dispatchEvent(new Event("focus"));

    expect(await screen.findByText("⇧⌘\\")).toBeInTheDocument();
  });
});

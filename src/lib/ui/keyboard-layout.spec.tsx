import { getKeyboardLayoutStore } from "@tanstack/react-hotkeys";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { events } from "@/server/adapters/bindings";

import { followKeyboardLayout } from "./keyboard-layout";

describe("keyboard layout", () => {
  it("should read the layout again when Rust reports a switch", async ({
    onTestFinished,
  }) => {
    let typed = "\\";
    mockIPC(
      (command) =>
        command === "keyboard_layout" ? { Backslash: typed } : null,
      { shouldMockEvents: true }
    );

    onTestFinished(() => {
      clearMocks();
      getKeyboardLayoutStore().setState(() => null);
    });
    renderHook(() => {
      useEffect(followKeyboardLayout, []);
    });

    await waitFor(() => {
      expect(getKeyboardLayoutStore().state?.get("Backslash")).toBe("\\");
    });

    typed = "#";
    await events.keyboardLayoutChanged.emit();

    await waitFor(() => {
      expect(getKeyboardLayoutStore().state?.get("Backslash")).toBe("#");
    });
  });

  it("should name the layout active once switches can be heard", async ({
    onTestFinished,
  }) => {
    let typed = "\\";
    mockIPC((command) => {
      if (command === "plugin:event|listen") {
        typed = "#";

        return 1;
      }

      return command === "keyboard_layout" ? { Backslash: typed } : null;
    });

    onTestFinished(() => {
      clearMocks();
      getKeyboardLayoutStore().setState(() => null);
    });
    renderHook(() => {
      useEffect(followKeyboardLayout, []);
    });

    await waitFor(() => {
      expect(getKeyboardLayoutStore().state?.get("Backslash")).toBe("#");
    });
  });

  it("should say why the layout could not be read", async ({
    onTestFinished,
  }) => {
    mockIPC(
      (command) => {
        if (command === "keyboard_layout") {
          throw Object.assign(new Error("GTK reports no keyboard layout"), {
            kind: "failed",
          });
        }

        return null;
      },
      { shouldMockEvents: true }
    );

    onTestFinished(clearMocks);
    render(<Toaster />);
    renderHook(() => {
      useEffect(followKeyboardLayout, []);
    });

    expect(
      await screen.findByText("could not read the keyboard layout")
    ).toBeInTheDocument();
    expect(
      screen.getByText("GTK reports no keyboard layout")
    ).toBeInTheDocument();
  });

  it("should say why layout changes cannot be received", async ({
    onTestFinished,
  }) => {
    mockIPC((command) => {
      if (command === "plugin:event|listen") {
        throw new Error("event.listen not allowed");
      }

      return command === "keyboard_layout" ? {} : null;
    });

    onTestFinished(() => {
      clearMocks();
      getKeyboardLayoutStore().setState(() => null);
    });
    render(<Toaster />);
    renderHook(() => {
      useEffect(followKeyboardLayout, []);
    });

    expect(
      await screen.findByText("could not receive keyboard layout changes")
    ).toBeInTheDocument();
    expect(screen.getByText("event.listen not allowed")).toBeInTheDocument();
  });
});

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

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
});

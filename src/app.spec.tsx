import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { App } from "./app";

// The module reads which window it is as it loads.
vi.hoisted(() => {
  globalThis.history.replaceState(null, "", "/?window=search");
});

describe(App, () => {
  it("should tell the user of an error that nothing caught before the window could show it", async () => {
    mockWindows("search");
    mockIPC(
      (command) => {
        if (command === "get_notes_dir") {
          return "/notes";
        }

        return command.startsWith("plugin:") ? null : [];
      },
      { shouldMockEvents: true }
    );
    onTestFinished(clearMocks);

    globalThis.dispatchEvent(
      new ErrorEvent("error", { error: new Error("no such block") })
    );
    render(<App />);

    expect(await screen.findByText("something went wrong")).toBeVisible();
    expect(screen.getByText("The log has the details")).toBeVisible();
  });
});

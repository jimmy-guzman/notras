import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { App } from "./app";

// The module reads which window it is as it loads.
vi.hoisted(() => {
  globalThis.history.replaceState(null, "", "/?window=capture");
});

describe("app in the capture window", () => {
  it("should tell the user of an uncaught error while the error screen is up", async () => {
    // No window is mocked, so the capture throws as it reads its own.
    mockIPC(() => null, { shouldMockEvents: true });
    onTestFinished(clearMocks);
    render(<App />);

    expect(
      await screen.findByText("could not load the capture")
    ).toBeInTheDocument();

    globalThis.dispatchEvent(
      new ErrorEvent("error", { error: new Error("no such block") })
    );

    expect(await screen.findByText("something went wrong")).toBeVisible();
  });
});

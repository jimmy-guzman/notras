import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExpectedError } from "@/core/expected-error";

import { WindowErrorBoundary } from "./window-error";

function logMessages() {
  const messages: unknown[] = [];

  mockIPC((command, args) => {
    if (command === "plugin:log|log" && args !== undefined) {
      messages.push("message" in args ? args.message : undefined);
    }
  });

  return messages;
}

interface Failing {
  current: Error | undefined;
}

function Content({ failure }: { failure: Failing }) {
  if (failure.current !== undefined) {
    throw failure.current;
  }

  return <p>the workspace</p>;
}

describe(WindowErrorBoundary, () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearMocks();
  });

  it("should say what failed and why, and render again when asked", async () => {
    const messages = logMessages();
    const user = userEvent.setup();

    const failure: Failing = {
      current: new ExpectedError("Permission denied"),
    };

    render(
      <WindowErrorBoundary title="could not load the workspace">
        <Content failure={failure} />
      </WindowErrorBoundary>
    );

    expect(
      screen.getByText("could not load the workspace")
    ).toBeInTheDocument();
    expect(screen.getByText("Permission denied")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "copy details" })
    ).not.toBeInTheDocument();

    failure.current = undefined;
    await user.click(screen.getByRole("button", { name: "retry" }));

    expect(screen.getByText("the workspace")).toBeInTheDocument();
    expect(messages).toStrictEqual([]);
  });

  it("should log a bug and show generic text in place of its message", async () => {
    const messages = logMessages();

    const failure = {
      current: Object.assign(new TypeError("no such block"), {
        stack: "read@app.js:1:37",
      }),
    };

    render(
      <WindowErrorBoundary title="could not load settings">
        <Content failure={failure} />
      </WindowErrorBoundary>
    );

    expect(screen.getByText("could not load settings")).toBeInTheDocument();
    expect(screen.getByText("An unexpected error")).toBeInTheDocument();
    expect(screen.queryByText(/no such block/u)).not.toBeInTheDocument();

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "could not load settings: TypeError: no such block\nread@app.js:1:37",
      ]);
    });
  });

  it("should copy a bug's details when asked", async () => {
    logMessages();
    const user = userEvent.setup();

    const failure = {
      current: Object.assign(new TypeError("no such block"), {
        stack: "read@app.js:1:37",
      }),
    };

    render(
      <WindowErrorBoundary title="could not load settings">
        <Content failure={failure} />
      </WindowErrorBoundary>
    );
    await user.click(screen.getByRole("button", { name: "copy details" }));

    await expect(navigator.clipboard.readText()).resolves.toBe(
      "could not load settings: TypeError: no such block\nread@app.js:1:37"
    );
    expect(screen.getByRole("button", { name: "copied" })).toBeInTheDocument();
  });

  it("should reload the window after a bug when asked", async () => {
    logMessages();
    const user = userEvent.setup();

    const reload = vi
      .spyOn(globalThis.location, "reload")
      .mockImplementation(() => {});

    render(
      <WindowErrorBoundary title="could not load settings">
        <Content failure={{ current: new TypeError("no such block") }} />
      </WindowErrorBoundary>
    );
    await user.click(screen.getByRole("button", { name: "reload" }));

    expect(reload).toHaveBeenCalledOnce();
  });
});

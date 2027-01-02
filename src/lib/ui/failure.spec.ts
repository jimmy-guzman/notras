import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Toaster } from "@/components/ui/toast";
import { FileError } from "@/core/errors";
import { ExpectedError } from "@/core/expected-error";

import { logIfUnexpected, reasonOf, reportFailure } from "./failure";

function logMessages() {
  const messages: unknown[] = [];

  mockIPC((command, args) => {
    if (command === "plugin:log|log" && args !== undefined) {
      messages.push("message" in args ? args.message : undefined);
    }
  });

  return messages;
}

function bug(message: string) {
  return Object.assign(new Error(message), { stack: "read@app.js:1:37" });
}

describe(reasonOf, () => {
  it("should return the trimmed reason from a serialized native failure", () => {
    expect(reasonOf({ kind: "failed", message: "  Permission denied  " })).toBe(
      "Permission denied"
    );
  });

  it("should return the reason from a serialized missing-file failure", () => {
    expect(reasonOf({ kind: "not-found", message: "No such file" })).toBe(
      "No such file"
    );
  });

  it("should return nothing when a serialized native reason is blank", () => {
    expect(reasonOf({ kind: "failed", message: "   " })).toBeUndefined();
  });

  it("should return the reason an expected error carries", () => {
    expect(reasonOf(new ExpectedError("The note is still opening"))).toBe(
      "The note is still opening"
    );
  });

  it("should return the reason a file error carries", () => {
    expect(
      reasonOf(new FileError({ kind: "failed", message: "Permission denied" }))
    ).toBe("Permission denied");
  });

  it("should return nothing when an expected error's message is blank", () => {
    expect(reasonOf(new ExpectedError("   "))).toBeUndefined();
  });

  // Tauri rejects with a bare string when a command fails before it runs,
  // because its arguments did not parse.
  it("should return the trimmed reason from a bare string rejection", () => {
    expect(reasonOf("  write failed  ")).toBe("write failed");
  });

  it("should return nothing when a bare string rejection is blank", () => {
    expect(reasonOf("   ")).toBeUndefined();
  });

  it("should return the reason the browser gives for an operation it refuses", () => {
    expect(
      reasonOf(new DOMException("Storage is full", "QuotaExceededError"))
    ).toBe("Storage is full");
    expect(
      reasonOf(new DOMException("Write permission denied", "NotAllowedError"))
    ).toBe("Write permission denied");
  });

  it("should return generic text for a browser error that is no refusal", () => {
    expect(
      reasonOf(new DOMException("The node is not a child", "NotFoundError"))
    ).toBe("An unexpected error");
  });

  it("should return generic text for an error nobody marked as expected", () => {
    expect(reasonOf(new Error("no such block"))).toBe("An unexpected error");
    expect(reasonOf(new TypeError("x is not a function"))).toBe(
      "An unexpected error"
    );
  });

  it("should return generic text for a value that is no failure", () => {
    expect(reasonOf(null)).toBe("An unexpected error");
    expect(reasonOf(undefined)).toBe("An unexpected error");
    expect(reasonOf({ message: "unclassified" })).toBe("An unexpected error");
    expect(reasonOf({ kind: "failed", message: 42 })).toBe(
      "An unexpected error"
    );
  });
});

describe(logIfUnexpected, () => {
  afterEach(clearMocks);

  it("should log an error nobody marked as expected, under what failed", async () => {
    const messages = logMessages();

    logIfUnexpected("could not update tags", bug("no such block"));

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "could not update tags: Error: no such block\nread@app.js:1:37",
      ]);
    });
  });

  it("should log the same error once, however many places report it", async () => {
    const messages = logMessages();
    const error = bug("no such block");

    logIfUnexpected("could not read the notes", error);
    logIfUnexpected("could not update tags", error);
    logIfUnexpected("could not show the log", bug("later"));

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "could not read the notes: Error: no such block\nread@app.js:1:37",
        "could not show the log: Error: later\nread@app.js:1:37",
      ]);
    });
  });

  it.each([
    ["an expected error", new ExpectedError("The note is still opening")],
    [
      "a file error",
      new FileError({ kind: "failed", message: "Permission denied" }),
    ],
    ["a native failure", { kind: "failed", message: "Permission denied" }],
    ["a native message", "invalid args for command read_note"],
  ])("should not log %s", async (_, error) => {
    const messages = logMessages();

    logIfUnexpected("could not update tags", error);
    logIfUnexpected("could not show the log", bug("later"));

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "could not show the log: Error: later\nread@app.js:1:37",
      ]);
    });
  });
});

describe(reportFailure, () => {
  afterEach(clearMocks);

  it("should show what failed and the reason an expected failure carries, and log nothing", async () => {
    const messages = logMessages();
    render(createElement(Toaster));

    reportFailure(
      "could not update tags",
      new ExpectedError("The note is still opening")
    );

    expect(await screen.findByText("could not update tags")).toBeVisible();
    expect(screen.getByText("The note is still opening")).toBeVisible();
    expect(messages).toStrictEqual([]);
  });

  it("should show generic text for a bug and log it under what failed", async () => {
    const messages = logMessages();
    render(createElement(Toaster));

    reportFailure("could not update tags", bug("no such block"));

    expect(await screen.findByText("could not update tags")).toBeVisible();
    expect(screen.getByText("An unexpected error")).toBeVisible();
    expect(screen.queryByText(/no such block/u)).not.toBeInTheDocument();

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "could not update tags: Error: no such block\nread@app.js:1:37",
      ]);
    });
  });
});

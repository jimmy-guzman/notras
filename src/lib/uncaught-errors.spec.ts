import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";

import { tellOfUncaughtErrors } from "./uncaught-errors";

function logMessages() {
  const messages: unknown[] = [];

  mockIPC((command, args) => {
    if (command === "plugin:log|log" && args !== undefined) {
      messages.push("message" in args ? args.message : undefined);
    }
  });

  return messages;
}

function reject(
  reason: string | { kind?: string; message: string } | undefined
) {
  globalThis.dispatchEvent(
    Object.assign(new Event("unhandledrejection"), { reason })
  );
}

describe("uncaught errors", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearMocks();
  });

  it("should log an error that nothing caught", async () => {
    const messages = logMessages();

    const error = Object.assign(new TypeError("no such block"), {
      stack: "read@app.js:1:37",
    });

    globalThis.dispatchEvent(new ErrorEvent("error", { error }));

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "uncaught error: TypeError: no such block\nread@app.js:1:37",
      ]);
    });
  });

  it("should log a rejection that nothing awaited", async () => {
    const messages = logMessages();

    reject(
      Object.assign(new Error("the save was dropped"), {
        stack: "save@app.js:4:2",
      })
    );

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "unhandled rejection: Error: the save was dropped\nsave@app.js:4:2",
      ]);
    });
  });

  it("should log a rejection that carries no reason", async () => {
    const messages = logMessages();

    reject(undefined);

    await vi.waitFor(() => {
      expect(messages).toStrictEqual(["unhandled rejection: undefined"]);
    });
  });

  it("should skip an error event that carries no error", async () => {
    const messages = logMessages();

    globalThis.dispatchEvent(
      new ErrorEvent("error", {
        message:
          "ResizeObserver loop completed with undelivered notifications.",
      })
    );
    reject("after the notice");

    await vi.waitFor(() => {
      expect(messages).toStrictEqual(["unhandled rejection: after the notice"]);
    });
  });

  it("should log a thrown value that is no error with its place", async () => {
    const messages = logMessages();

    globalThis.dispatchEvent(
      new ErrorEvent("error", {
        colno: 37,
        error: null,
        filename: "app.js",
        lineno: 1,
        message: "null",
      })
    );

    await vi.waitFor(() => {
      expect(messages).toStrictEqual(["uncaught error: null at app.js:1:37"]);
    });
  });

  it("should log two native failures that arrive together", async () => {
    const messages = logMessages();

    reject({ kind: "failed", message: "Permission denied" });
    reject({ kind: "failed", message: "The disk is full" });

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "unhandled rejection: Permission denied",
        "unhandled rejection: The disk is full",
      ]);
    });
  });

  it("should log a failure that cannot turn into a string", async () => {
    const messages = logMessages();

    const failure = { message: "read failed" };
    Object.setPrototypeOf(failure, null);
    reject(failure);

    await vi.waitFor(() => {
      expect(messages).toStrictEqual(["unhandled rejection: read failed"]);
    });
  });

  it("should log a repeated error once until a second passes without it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000);
    const messages = logMessages();

    reject("a loop");
    vi.setSystemTime(10_900);
    reject("a loop");
    vi.setSystemTime(11_800);
    reject("a loop");
    vi.setSystemTime(12_800);
    reject("a loop");

    await vi.waitFor(() => {
      expect(messages).toStrictEqual([
        "unhandled rejection: a loop",
        "unhandled rejection: a loop",
      ]);
    });
  });

  it("should tell the user of each error it logs, and of no other", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(20_000);
    logMessages();
    const told = vi.fn<() => void>();
    tellOfUncaughtErrors(told);
    // The tests above leave an error that nobody was told of.
    told.mockClear();

    globalThis.dispatchEvent(
      new ErrorEvent("error", {
        message:
          "ResizeObserver loop completed with undelivered notifications.",
      })
    );

    expect(told).not.toHaveBeenCalled();

    reject("a crash");
    reject("a crash");

    expect(told).toHaveBeenCalledOnce();
  });
});

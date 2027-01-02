import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";

import { logBestEffort } from "./best-effort-log";

function logMessages() {
  const messages: unknown[] = [];

  mockIPC((command, args) => {
    if (command === "plugin:log|log" && args !== undefined) {
      messages.push("message" in args ? args.message : undefined);
    }
  });

  return messages;
}

describe(logBestEffort, () => {
  afterEach(clearMocks);

  it("should put the message above a WebKit stack, which holds only frames", async () => {
    const messages = logMessages();

    const error = Object.assign(new TypeError("no such block"), {
      stack: "read@app.js:1:37\nglobal code@app.js:2:11",
    });

    await logBestEffort("could not read the note", error);

    expect(messages).toStrictEqual([
      "could not read the note: TypeError: no such block\nread@app.js:1:37\nglobal code@app.js:2:11",
    ]);
  });

  it("should not repeat the message a V8 stack opens on", async () => {
    const messages = logMessages();
    const stack = "TypeError: no such block\n    at read (app.js:1:37)";
    const error = Object.assign(new TypeError("no such block"), { stack });

    await logBestEffort("could not read the note", error);

    expect(messages).toStrictEqual([`could not read the note: ${stack}`]);
  });

  it("should write the message of an error that has no stack", async () => {
    const messages = logMessages();

    const error = Object.assign(new TypeError("no such block"), {
      stack: undefined,
    });

    await logBestEffort("could not read the note", error);

    expect(messages).toStrictEqual([
      "could not read the note: TypeError: no such block",
    ]);
  });

  it("should write the cause under the error it led to", async () => {
    const messages = logMessages();

    const cause = Object.assign(new TypeError("no such block"), {
      stack: "read@app.js:1:37",
    });

    const error = Object.assign(new Error("An unexpected error", { cause }), {
      stack: "nativeCommand@app.js:9:12",
    });

    await logBestEffort("could not read the note", error);

    expect(messages).toStrictEqual([
      "could not read the note: Error: An unexpected error\nnativeCommand@app.js:9:12\nCaused by: TypeError: no such block\nread@app.js:1:37",
    ]);
  });

  it("should write the message of a native failure that caused an error", async () => {
    const messages = logMessages();

    const error = Object.assign(
      new Error("Permission denied", {
        cause: { kind: "failed", message: "Permission denied" },
      }),
      { stack: "nativeCommand@app.js:9:12" }
    );

    await logBestEffort("could not read the note", error);

    expect(messages).toStrictEqual([
      "could not read the note: Error: Permission denied\nnativeCommand@app.js:9:12\nCaused by: Permission denied",
    ]);
  });

  it("should write the message of a native failure", async () => {
    const messages = logMessages();

    await logBestEffort("could not read the note", {
      kind: "failed",
      message: "Permission denied",
    });

    expect(messages).toStrictEqual([
      "could not read the note: Permission denied",
    ]);
  });

  it.each([
    ["invalid args", "invalid args"],
    [undefined, "undefined"],
  ])("should write a thrown %s as text", async (thrown, text) => {
    const messages = logMessages();

    await logBestEffort("could not read the note", thrown);

    expect(messages).toStrictEqual([`could not read the note: ${text}`]);
  });

  it("should ignore a log that cannot be written", async () => {
    mockIPC(() => {
      throw new Error("log sink down");
    });

    await expect(
      logBestEffort("could not read the note", new Error("no such block"))
    ).resolves.toBeUndefined();
  });
});

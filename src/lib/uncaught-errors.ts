import { hasMessage } from "@/core/errors";

import { logBestEffort } from "./best-effort-log";

let last = { at: 0, text: "" };
let untold = false;

let tell = () => {
  untold = true;
};

/**
 * Logs an error that nothing caught, and tells the user. One that repeats
 * within a second of the last is dropped, so a loop cannot fill the log.
 */
function reportUncaught(event: ErrorEvent | PromiseRejectionEvent) {
  const rejected = "reason" in event;

  // The browser sends "ResizeObserver loop completed with undelivered
  // notifications" as an error event. It is no crash.
  if (!rejected && event.message.startsWith("ResizeObserver loop")) {
    return;
  }

  const caught: unknown = rejected
    ? event.reason
    : (event.error ??
      `${event.message} at ${event.filename}:${event.lineno}:${event.colno}`);

  // A native failure is a plain object, and those all read "[object Object]".
  const text =
    hasMessage(caught) && !(caught instanceof Error)
      ? caught.message
      : String(caught);

  const at = Date.now();
  const repeated = text === last.text && at - last.at < 1000;

  last = { at, text };

  if (!repeated) {
    void logBestEffort(
      rejected ? "unhandled rejection" : "uncaught error",
      caught
    );
    tell();
  }
}

globalThis.addEventListener("error", reportUncaught);

globalThis.addEventListener("unhandledrejection", reportUncaught);

/**
 * Sets how the user hears of an error nothing caught. This module loads before
 * the window's code, so the window passes the way in once it can show one, and
 * hears at once of an error that came before.
 */
export function tellOfUncaughtErrors(how: () => void): void {
  tell = how;

  if (untold) {
    untold = false;
    how();
  }
}

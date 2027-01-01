import { logBestEffort } from "./best-effort-log";

let last = { at: 0, text: "" };
let tell: (() => void) | undefined;

/**
 * Logs an error that nothing caught, and tells the user. One that repeats
 * within a second of the last is dropped, so a loop cannot fill the log.
 */
function reportUncaught(event: ErrorEvent | PromiseRejectionEvent) {
  const rejected = "reason" in event;
  const caught: unknown = rejected ? event.reason : event.error;

  // The browser sends "ResizeObserver loop completed with undelivered
  // notifications" as an error event that carries no error. It is no crash.
  if (!rejected && (caught === null || caught === undefined)) {
    return;
  }

  const text = String(caught);
  const at = Date.now();
  const repeated = text === last.text && at - last.at < 1000;

  last = { at, text };

  if (!repeated) {
    void logBestEffort(
      rejected ? "unhandled rejection" : "uncaught error",
      caught
    );
    tell?.();
  }
}

globalThis.addEventListener("error", reportUncaught);

globalThis.addEventListener("unhandledrejection", reportUncaught);

/**
 * Sets how the user hears of an error nothing caught. This module loads before
 * the window's code, so the window passes the way in once it can show one.
 */
export function tellOfUncaughtErrors(how: () => void): void {
  tell = how;
}

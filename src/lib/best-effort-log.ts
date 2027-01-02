import { error as logError } from "@tauri-apps/plugin-log";

import { hasMessage } from "@/core/errors";

/** An error as log text: its message, its stack, then what caused it. */
export function errorText(error: Error): string {
  const summary = String(error);
  const stack = error.stack ?? "";

  // V8 opens a stack on the message; WebKit's holds only the frames.
  const own = stack.startsWith(summary)
    ? stack
    : `${summary}\n${stack}`.trimEnd();

  if (!("cause" in error)) {
    return own;
  }

  const plain = hasMessage(error.cause)
    ? error.cause.message
    : String(error.cause);

  return `${own}\nCaused by: ${error.cause instanceof Error ? errorText(error.cause) : plain}`;
}

/**
 * Writes what failed and the error behind it to the app's log, and ignores a
 * failure to write it.
 */
export async function logBestEffort(
  what: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caught value is unknown by the language
  error: unknown
): Promise<void> {
  try {
    const plain = hasMessage(error) ? error.message : String(error);

    await logError(
      `${what}: ${error instanceof Error ? errorText(error) : plain}`
    );
  } catch {
    // The log is where a failure would be reported, so nothing is left to tell.
  }
}

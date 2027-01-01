import { toast } from "@/components/ui/toast";
import { isExpected, isNativeMessage } from "@/core/errors";
import { logBestEffort } from "@/lib/best-effort-log";

// Two layers can report one error: the query cache and the code that awaited
// the query, or the cache and an error boundary.
const logged = new WeakSet<Error>();

/**
 * The reason to show for a caught failure. An expected failure carries its
 * own, and a blank one is no reason. Anything else is a bug, whose message was
 * written for nobody, so it reads as generic text.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caught value is unknown by the language
export function reasonOf(error: unknown) {
  if (!isExpected(error)) {
    return "An unexpected error";
  }

  const reason = (isNativeMessage(error) ? error : error.message).trim();

  return reason === "" ? undefined : reason;
}

/**
 * Logs a caught error under what failed, unless the app expects that failure.
 * One error is logged once.
 */
export function logIfUnexpected(
  what: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caught value is unknown by the language
  error: unknown
): void {
  if (isExpected(error)) {
    return;
  }

  if (error instanceof Error) {
    if (logged.has(error)) {
      return;
    }

    logged.add(error);
  }

  void logBestEffort(what, error);
}

/**
 * Tells the user an action failed, in a toast titled with the action. An
 * expected failure supplies the reason. A bug is logged and reads as generic
 * text.
 */
export function reportFailure(
  what: string,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- a caught value is unknown by the language
  error: unknown
): void {
  logIfUnexpected(what, error);
  toast.add({ description: reasonOf(error), title: what, type: "error" });
}

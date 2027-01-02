import { ExpectedError } from "./expected-error";

/** A rejection that carries a message, with or without a failure kind. */
export function hasMessage(error: unknown): error is { message: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  );
}

/** The failure a Tauri command rejects with when Rust returns one. */
export function isNativeFailure(
  error: unknown
): error is { kind: string; message: string } {
  return hasMessage(error) && "kind" in error && typeof error.kind === "string";
}

/** Tauri rejects with a bare string when a command's arguments fail to parse. */
export function isNativeMessage(error: unknown): error is string {
  return typeof error === "string";
}

/** A file failure that distinguishes deletion from an unavailable file. */
export class FileError extends Error {
  readonly kind: "failed" | "not-found";

  constructor(
    failure: { kind: "failed" | "not-found"; message: string },
    options?: ErrorOptions
  ) {
    super(failure.message, options);
    this.name = "FileError";
    this.kind = failure.kind;
  }
}

// The names the browser gives an operation it refuses: a clipboard it may not
// touch, storage that is full, storage that is blocked.
const REFUSALS = new Set([
  "NotAllowedError",
  "QuotaExceededError",
  "SecurityError",
]);

function isBrowserRefusal(error: unknown): error is DOMException {
  return error instanceof DOMException && REFUSALS.has(error.name);
}

/**
 * Whether a caught value is a failure the app expects, whose message is the
 * reason the user reads. Rust rejects with one as an object or a bare string,
 * and the browser throws one when it refuses an operation.
 */
export function isExpected(
  error: unknown
): error is ExpectedError | FileError | string | { message: string } {
  return (
    error instanceof ExpectedError ||
    error instanceof FileError ||
    isNativeFailure(error) ||
    isNativeMessage(error) ||
    isBrowserRefusal(error)
  );
}

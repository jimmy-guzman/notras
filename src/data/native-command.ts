import { FileError, isNativeFailure, isNativeMessage } from "@/core/errors";

/**
 * Turns the failure Rust rejects with into a `FileError` that keeps its reason.
 * Anything else is a bug and passes through for the code that catches it.
 */
export async function nativeCommand<T>(
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (
      isNativeFailure(error) &&
      (error.kind === "failed" || error.kind === "not-found")
    ) {
      throw new FileError(
        { kind: error.kind, message: error.message },
        { cause: error }
      );
    }

    if (isNativeMessage(error)) {
      throw new FileError({ kind: "failed", message: error }, { cause: error });
    }

    throw error;
  }
}

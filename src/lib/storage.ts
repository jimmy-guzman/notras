import { parseJson, pipe, safeParse, string } from "valibot";
import type { GenericSchema } from "valibot";

import { reportFailure } from "@/lib/ui/failure";

import { logBestEffort } from "./best-effort-log";

/** The saved value, or `undefined` if missing, invalid or unreadable; an unreadable one logs `message`. */
export function readStored<T>(
  key: string,
  schema: GenericSchema<unknown, T>,
  message: string
): T | undefined {
  try {
    const parsed = safeParse(
      pipe(string(), parseJson(), schema),
      localStorage.getItem(key)
    );

    return parsed.success ? parsed.output : undefined;
  } catch (error) {
    void logBestEffort(message, error);

    return undefined;
  }
}

/** Save the value as JSON, or report a failed write in a toast titled `title`. Never throws. */
export function writeStored(
  key: string,
  value: boolean | number | Record<string, number> | string | string[],
  title: string
): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    reportFailure(title, error);
  }
}

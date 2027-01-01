import { reportFailure } from "@/lib/ui/failure";

/**
 * A tab's full path onto the clipboard, which the caller resolves. It reports
 * its own failure so the strip's context menu and the palette cannot drift
 * into two messages for one action.
 */
export async function copyTabPath(path: string) {
  try {
    await navigator.clipboard.writeText(path);
  } catch (error) {
    reportFailure("could not copy the path", error);
  }
}

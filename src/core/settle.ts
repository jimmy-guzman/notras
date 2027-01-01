/**
 * How long a file another program is saving gets to settle, in milliseconds.
 * The watcher reports a change within its own short wait, so a read can find
 * the file half written, or moved away and not yet back.
 */
export const FILE_SETTLE_MS = 250;

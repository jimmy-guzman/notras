let previous = Promise.resolve(null);

/** Keep queued search opens and folder changes from interleaving their tab updates. */
export async function runLibraryTabOperation(
  operation: () => Promise<void>
): Promise<void> {
  const ready = previous;
  const finished = Promise.withResolvers<null>();
  previous = finished.promise;

  await ready;

  try {
    await operation();
  } finally {
    finished.resolve(null);
  }
}

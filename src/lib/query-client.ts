import { QueryCache, QueryClient } from "@tanstack/react-query";
import type { Query } from "@tanstack/react-query";

import { toast } from "@/components/ui/toast";
import { logIfUnexpected, reasonOf } from "@/lib/ui/failure";

async function retryFailedQueries(client: QueryClient, what: string) {
  // Explicit retry includes queries disabled since the failure.
  // The cache reports a new failure on screen through the same toast.
  await Promise.allSettled(
    client
      .getQueryCache()
      .findAll({
        predicate: (failed) =>
          failed.meta?.what === what && failed.state.status === "error",
      })
      .map(
        async (failed) => await failed.fetch(undefined, { cancelRefetch: true })
      )
  );
}

function isShownFailure<TError>(query: Query<unknown, TError>) {
  return (
    query.state.status === "error" &&
    query.state.data !== undefined &&
    query.getObserversCount() > 0
  );
}

function closeUnlessShownFailing(client: QueryClient, what: string) {
  const failing = client
    .getQueryCache()
    .getAll()
    .some((query) => query.meta?.what === what && isShownFailure(query));

  if (!failing) {
    toast.close(what);
  }
}

/**
 * The watcher decides staleness; a failed read surfaces at once, unless its
 * query gives the file time to settle. The cache
 * speaks only for a refetch of data already on screen, which would otherwise
 * keep rendering in silence; a first read has a surface of its own. Each
 * query's `meta.what` says whether it speaks, and in what words, and the toast
 * offers to read again. It stays until no read on screen under its title is
 * failing, or the user retries.
 */
export function createQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    // Every read and write is local, and by default both wait for the network to return.
    defaultOptions: {
      mutations: { networkMode: "always" },
      queries: {
        networkMode: "always",
        refetchOnWindowFocus: false,
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
    queryCache: new QueryCache({
      onError: (error, query) => {
        const what = query.meta?.what;

        // A failed first read is drawn where it belongs, by code that renders
        // and so cannot log, which leaves the cache to do it.
        logIfUnexpected(what ?? `could not read ${query.queryHash}`, error);

        // Several queries share a title, the note list's for one, so the title
        // is the id: Base UI updates a toast by its id, and the latest reason
        // replaces an earlier one.
        if (what !== undefined && isShownFailure(query)) {
          toast.add({
            actionProps: {
              children: "retry",
              onClick: () => {
                toast.close(what);
                void retryFailedQueries(client, what);
              },
            },
            description: reasonOf(error),
            id: what,
            timeout: 0,
            title: what,
            type: "error",
          });
        }
      },
    }),
  });

  client.getQueryCache().subscribe((event) => {
    const what = event.query.meta?.what;

    // A success counts whether a fetch or `setQueryData` wrote it, and the
    // cache's `onSuccess` hears only the first.
    if (
      what !== undefined &&
      (event.type === "observerRemoved" ||
        (event.type === "updated" && event.action.type === "success"))
    ) {
      closeUnlessShownFailing(client, what);
    }
  });

  return client;
}

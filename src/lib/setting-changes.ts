import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useEffect } from "react";

import { toast } from "@/components/ui/toast";
import { appearanceQuery, shortcutsQuery, themeQuery } from "@/data/queries";
import { reasonOf } from "@/lib/ui/failure";
import { events } from "@/server/adapters/bindings";
import type { SettingKey } from "@/server/adapters/bindings";

const settingQueries = {
  appearance: appearanceQuery.queryKey,
  shortcuts: shortcutsQuery.queryKey,
  theme: themeQuery.queryKey,
} satisfies Record<SettingKey, QueryKey>;

/**
 * Read a setting again once this window has no save of it in flight. A pick
 * still saving is already on screen, and a read it started could have run
 * before the other window's save.
 */
function readAgainWhenSettled(queryClient: QueryClient, queryKey: QueryKey) {
  const settled = () => queryClient.isMutating({ mutationKey: queryKey }) === 0;

  if (settled()) {
    void queryClient.invalidateQueries({ queryKey });

    return;
  }

  const stop = queryClient.getMutationCache().subscribe(() => {
    if (settled()) {
      stop();
      void queryClient.invalidateQueries({ queryKey });
    }
  });
}

function listenForSettingChanges(queryClient: QueryClient) {
  let disposed = false;
  let unlisten: (() => void) | undefined;

  const subscribe = async () => {
    try {
      const stop = await events.settingChanged.listen(({ payload }) => {
        readAgainWhenSettled(queryClient, settingQueries[payload.key]);
      });

      if (disposed) {
        stop();
      } else {
        unlisten = stop;
      }
    } catch (error) {
      toast.add({
        description: reasonOf(error),
        title: "could not receive setting changes",
        type: "error",
      });
    }
  };

  void subscribe();

  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Read a setting again when any window saves it. */
export function useSettingChanges(): void {
  const queryClient = useQueryClient();

  useEffect(() => listenForSettingChanges(queryClient), [queryClient]);
}

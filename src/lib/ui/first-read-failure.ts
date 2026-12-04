import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect } from "react";

import { toast } from "@/components/ui/toast";

import { reasonOf } from "./failure";

/**
 * Report a setting that could not be read when the window opened, with a way
 * to read it again, until a read succeeds. The query cache reports a failed
 * refetch over a value already shown.
 */
export function useFirstReadFailure(
  { error, isLoadingError, refetch }: UseQueryResult,
  title: string
): void {
  useEffect(() => {
    if (isLoadingError) {
      toast.add({
        actionProps: {
          children: "retry",
          onClick: () => {
            toast.close(title);
            void refetch();
          },
        },
        description: reasonOf(error),
        id: title,
        timeout: 0,
        title,
        type: "error",
      });
    }

    // The cache's refetch toast can share this title, so only the toast this
    // run added is closed.
    return () => {
      if (isLoadingError) {
        toast.close(title);
      }
    };
  }, [error, isLoadingError, refetch, title]);
}

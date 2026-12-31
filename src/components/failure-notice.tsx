import type { MouseEventHandler } from "react";

import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";

interface FailureNoticeProps {
  reason: string | undefined;
  retry: MouseEventHandler<HTMLButtonElement>;
  title: string;
  /** A `page` notice centers in the space the content would fill; an `inline` one starts where the rows would and is announced. */
  variant?: "inline" | "page";
}

/** What failed, why when there is a reason, and the way to try again. */
export function FailureNotice({
  reason,
  retry,
  title,
  variant = "page",
}: FailureNoticeProps) {
  if (variant === "inline") {
    return (
      <div className="text-sm" role="alert">
        <p>{title}</p>
        {reason === undefined ? null : (
          <p className="text-muted-foreground">{reason}</p>
        )}
        <Button className="mt-2" onClick={retry} size="sm" variant="outline">
          retry
        </Button>
      </div>
    );
  }

  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {reason === undefined ? null : (
          <EmptyDescription>{reason}</EmptyDescription>
        )}
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={retry} size="sm" variant="outline">
          retry
        </Button>
      </EmptyContent>
    </Empty>
  );
}

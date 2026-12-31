import type { MouseEventHandler } from "react";

import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

import { Mark } from "./mark";

interface FailureNoticeProps {
  reason: string | undefined;
  retry: MouseEventHandler<HTMLButtonElement>;
  title: string;
  /** A `page` notice fills the view with the crossed face; an `inline` one is a few lines beside content that still works. */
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
    <Empty role="alert">
      <EmptyHeader>
        <EmptyMedia>
          <Mark expression="crossed" size={32} />
        </EmptyMedia>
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

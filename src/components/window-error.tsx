import { QueryErrorResetBoundary } from "@tanstack/react-query";
import { useState } from "react";
import type { ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";

import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { isExpected } from "@/core/errors";
import { errorText, logBestEffort } from "@/lib/best-effort-log";
import { logIfUnexpected, reasonOf } from "@/lib/ui/failure";

import { FailureNotice } from "./failure-notice";
import { Mark } from "./mark";
import { Titlebar } from "./titlebar";

/**
 * What failed, in generic words, with the way out of a bug: rendering again
 * would hit it again, so the window reloads, and the details can be copied
 * into a report.
 */
function BugNotice({
  details,
  reason,
  title,
}: {
  details: string;
  reason: string | undefined;
  title: string;
}) {
  const [copied, setCopied] = useState(false);

  const copyDetails = async () => {
    try {
      await navigator.clipboard.writeText(details);
      setCopied(true);
    } catch (error) {
      await logBestEffort("could not copy the details", error);
    }
  };

  return (
    <Empty role="alert">
      <EmptyHeader>
        <EmptyMedia>
          <Mark expression="crossed" size={32} />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{reason}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          onClick={() => {
            globalThis.location.reload();
          }}
          size="sm"
          variant="outline"
        >
          reload
        </Button>
        <Button
          onClick={() => {
            void copyDetails();
          }}
          size="sm"
          variant="ghost"
        >
          {copied ? "copied" : "copy details"}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function WindowError({
  error,
  resetErrorBoundary,
  title,
}: FallbackProps & { title: string }) {
  return (
    <div className="bg-background text-foreground flex h-svh flex-col">
      <Titlebar />
      {isExpected(error) ? (
        <FailureNotice
          reason={reasonOf(error)}
          retry={resetErrorBoundary}
          title={title}
        />
      ) : (
        <BugNotice
          details={`${title}: ${error instanceof Error ? errorText(error) : String(error)}`}
          reason={reasonOf(error)}
          title={title}
        />
      )}
    </div>
  );
}

function windowErrorTitled(title: string) {
  return function renderWindowError(failure: FallbackProps) {
    return <WindowError {...failure} title={title} />;
  };
}

/**
 * Shows a screen in place of a window whose content could not render, titled
 * with what failed. An expected failure gives its reason and renders again on
 * request. Anything else is a bug, which is logged. `onError` runs once the
 * screen is up.
 */
export function WindowErrorBoundary({
  children,
  onError,
  title,
}: {
  children: ReactNode;
  onError?: () => void;
  title: string;
}) {
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary
          fallbackRender={windowErrorTitled(title)}
          onError={(error) => {
            logIfUnexpected(title, error);
            onError?.();
          }}
          onReset={reset}
        >
          {children}
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  );
}

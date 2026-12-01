import { FailureNotice } from "./failure-notice";
import { Titlebar } from "./titlebar";

interface WorkspaceErrorProps {
  reason: string | undefined;
  retry: () => void;
}

/** The screen for a failure that stopped the workspace from rendering. */
export function WorkspaceError({ reason, retry }: WorkspaceErrorProps) {
  return (
    <div className="bg-background text-foreground flex h-svh flex-col">
      <Titlebar />
      <FailureNotice
        reason={reason}
        retry={retry}
        title="could not load the workspace"
      />
    </div>
  );
}

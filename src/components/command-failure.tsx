import { FailureNotice } from "./failure-notice";

interface CommandFailureProps {
  reason: string | undefined;
  retry: () => void;
  title: string;
}

/** A failed read where a command list's rows would start. Retrying gives the focus back to the list. */
export function CommandFailure({ reason, retry, title }: CommandFailureProps) {
  return (
    <div
      // The list takes Enter for its highlighted row and cancels the press.
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.stopPropagation();
        }
      }}
      className="px-3 py-4"
      role="presentation"
    >
      <FailureNotice
        retry={(event) => {
          const list = event.currentTarget.closest<HTMLElement>(
            "[data-slot=command]"
          );

          const input = list?.querySelector<HTMLElement>(
            "[data-slot=command-input-wrapper] input"
          );

          // The button leaves with the notice. The search window has no input until its folder loads.
          (input ?? list)?.focus();

          retry();
        }}
        reason={reason}
        title={title}
        variant="inline"
      />
    </div>
  );
}

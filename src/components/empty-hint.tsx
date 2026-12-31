import type { ReactNode } from "react";

interface EmptyHintProps {
  /** One sentence on how to fill the list. */
  children: ReactNode;
  title: string;
}

/** What an empty panel list would hold, and how to fill it. */
export function EmptyHint({ children, title }: EmptyHintProps) {
  return (
    <div className="text-muted-foreground flex flex-col gap-1 px-2 py-1">
      <p className="text-sm">{title}</p>
      <p className="text-xs">{children}</p>
    </div>
  );
}

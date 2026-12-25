import type { ReactNode } from "react";

/** Puts the borrowed computers' sentence on its own line in front of a delete question, when there is one. */
export function borrowedLead(warning: string | null | undefined, message: ReactNode): ReactNode {
  if (!warning) return message;
  return (
    <>
      <span className="block font-medium text-fg">{warning}</span>
      {message}
    </>
  );
}

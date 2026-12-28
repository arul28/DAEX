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

/** What the delete of a borrowed computer alone says. */
export const BORROWED_COMPUTER_GOES = borrowedLead("Anything saved only on it is gone.", "The chat that borrowed it stays.");
export const SHARED_COMPUTER_GOES = borrowedLead(
  "This stops work for everyone using the computer. Anything saved only on it is gone.",
  "The lane and its chats stay.",
);
/** The same for more than one. */
export const BORROWED_COMPUTERS_GO = borrowedLead("Anything saved only on them is gone.", "The chats that borrowed them stay.");

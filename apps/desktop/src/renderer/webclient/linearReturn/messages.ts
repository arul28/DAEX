/**
 * What `linear-return.html` and the DAEX Web tab that started a Linear sign-in
 * say to each other. Types only: the page ships with no shared code, so both
 * sides write the channel's name and the type keeps the two the same.
 */
export type LinearReturnChannelName = "daex-linear-sign-in";

export type LinearReturnMessage =
  /** The page: what Linear answered for the sign-in with this `state`. */
  | { type: "answer"; state: string; code: string | null; error: string | null }
  /** The tab that started that sign-in: it has the answer. */
  | { type: "taken"; state: string };

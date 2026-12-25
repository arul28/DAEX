import { createContext, useContext } from "react";

/**
 * The first start of a DAEX Cloud scout's computer, while the message that
 * started it waits. The scout's page provides it and its chat shows it where
 * any cloud chat shows a wake or a failed turn. Once the scout has a chat on
 * that computer, the chat's own queue and wake lines take over.
 */
export type ScoutStart = {
  /** What it waits for now, in a cloud chat's words, and since when (epoch ms). Null: nothing starts. */
  waiting: {
    label: string;
    sinceMs: number;
    /** A text woke it: a turn that runs says the rest itself. */
    yieldsToTurn?: boolean;
  } | null;
  /** The start that failed. `retry` answers why it could not start again, or null. */
  failure: { reason: string; retry: () => Promise<string | null> } | null;
};

export const ScoutStartContext = createContext<ScoutStart | null>(null);

/** The start this chat waits for, or null (every chat that is not a scout's page). */
export function useScoutStart(): ScoutStart | null {
  return useContext(ScoutStartContext);
}

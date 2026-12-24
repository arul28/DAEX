import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentChatEvent } from "../../../shared/types";

/**
 * What the transcript already says about the turn a dispatch opened. A send's
 * failure path reads it: an error thrown while a failed turn's end was written
 * must finish that end, not add a second failed turn.
 *
 * Fed after each event is written, so it never counts an event that was lost.
 */
export type TracedTurn = {
  turnId: string | null;
  /** The turn's failure is in the transcript: its last word was an error, or its status says failed. */
  failureShown: boolean;
  statusEnded: boolean;
  /** The turn's end was started: its side effects ran, or are owed. */
  doneBegun: boolean;
  done: "completed" | "interrupted" | "failed" | null;
};

/** One dispatch. `turn` is the last turn it opened, so a queued message sent at a turn's end is its own turn. */
export type DispatchTrace = { sessionId: string; turn: TracedTurn | null };

const KEPT_TURNS = 8;

export function createChatTurnEndTrace() {
  const turns = new Map<string, TracedTurn[]>();
  const dispatches = new AsyncLocalStorage<DispatchTrace>();
  const failedDispatches = new WeakMap<object, DispatchTrace>();

  const find = (sessionId: string, turnId: string | null): TracedTurn | null => {
    const known = turns.get(sessionId) ?? [];
    if (turnId === null) {
      const last = known.at(-1);
      return last && !last.done ? last : null;
    }
    const exact = known.find((turn) => turn.turnId === turnId);
    if (exact) return exact;
    // Codex shows a turn before its server names it: the first id is its.
    const unnamed = known.at(-1);
    if (!unnamed || unnamed.turnId !== null || unnamed.done) return null;
    unnamed.turnId = turnId;
    return unnamed;
  };

  const open = (sessionId: string, turnId: string | null): TracedTurn => {
    const turn: TracedTurn = { turnId, failureShown: false, statusEnded: false, doneBegun: false, done: null };
    const known = turns.get(sessionId) ?? [];
    known.push(turn);
    turns.set(sessionId, known.slice(-KEPT_TURNS));
    return turn;
  };

  return {
    /** Runs one dispatch, and remembers it with the error it fails with, whoever reports that error. */
    async run<T>(trace: DispatchTrace, work: () => Promise<T>): Promise<T> {
      try {
        return await dispatches.run(trace, work);
      } catch (error) {
        // The innermost dispatch failed: a queued message sent at a turn's end, not that turn.
        if (typeof error === "object" && error !== null && !failedDispatches.has(error)) failedDispatches.set(error, trace);
        throw error;
      }
    },
    /** The turn that the dispatch behind this error opened last, or null when it opened none. */
    turnOfFailure(error: unknown, sessionId: string): TracedTurn | null {
      const trace = typeof error === "object" && error !== null ? failedDispatches.get(error) : undefined;
      return trace?.sessionId === sessionId ? trace.turn : null;
    },
    /** The turn still open in the chat with this id (or the last one without), for a turn shown before its dispatch. */
    openTurn(sessionId: string, turnId: string | null): TracedTurn | null {
      const turn = find(sessionId, turnId);
      return turn && !turn.done ? turn : null;
    },
    /** Whether the transcript already has this turn's end. */
    hasEnded(sessionId: string, turnId: string): boolean {
      return Boolean((turns.get(sessionId) ?? []).find((turn) => turn.turnId === turnId)?.done);
    },
    /** A turn's end starts: from here its side effects belong to this one attempt. */
    beginDone(sessionId: string, turnId: string | null | undefined): void {
      const turn = find(sessionId, turnId?.trim() || null);
      if (turn) turn.doneBegun = true;
    },
    noteWritten(sessionId: string, event: AgentChatEvent): void {
      const raw = "turnId" in event && typeof event.turnId === "string" ? event.turnId.trim() : "";
      const turnId = raw || null;
      const starts = event.type === "status" && event.turnStatus === "started";
      const opens = starts || event.type === "error" || event.type === "done"
        || (event.type === "status" && event.turnStatus === "failed");
      const turn = find(sessionId, turnId) ?? (opens ? open(sessionId, turnId) : null);
      if (!turn) return;
      if (opens) {
        const dispatch = dispatches.getStore();
        if (dispatch?.sessionId === sessionId) dispatch.turn = turn;
      }
      if (event.type === "done") turn.done = event.status;
      else if (event.type === "error") turn.failureShown = true;
      else if (event.type === "status" && !starts) {
        turn.statusEnded = true;
        turn.failureShown ||= event.turnStatus === "failed";
      } else if (!turn.statusEnded && (event.type === "text" || event.type === "tool_call" || event.type === "command")) {
        // The turn went on after an error: a later failure is news.
        turn.failureShown = false;
      }
    },
    forget(sessionId: string): void {
      turns.delete(sessionId);
    },
  };
}

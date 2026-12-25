import { useEffect, useMemo, useState } from "react";
import {
  nextScheduledWakeDeadlineMs,
  nextSessionStaleDeadlineMs,
  nextTurnStallDeadlineMs,
  type SessionStaleInput,
  type TurnStallInput,
} from "../../shared/sessionStatusPresentation";
import { nextSnoozeDeadlineMs } from "./sessionSnooze";

const MAX_CLOCK_DELAY_MS = 24 * 60 * 60 * 1000;

/**
 * "Now" for time-driven session status rules. A silent turn stalls five
 * minutes after its last output, a scheduled wake turns overdue past its grace
 * window, a snooze runs out, and any active run (or resting non-`pr_watch` background work) turns
 * stale after `SESSION_STALE_AFTER_MS` (3h) with no new data at all — so the
 * caller re-renders right at the next such deadline instead of polling. The
 * value also moves whenever `sessions` changes identity.
 */
export function useTurnStallClock(
  sessions: readonly (TurnStallInput & SessionStaleInput & { nextWakeAt?: string | null; snoozedUntil?: string | null })[],
): number {
  const [epoch, setEpoch] = useState(0);
  const nowMs = useMemo(() => {
    void epoch;
    void sessions;
    return Date.now();
  }, [epoch, sessions]);
  useEffect(() => {
    const deadlines = [
      nextTurnStallDeadlineMs(sessions, nowMs),
      nextScheduledWakeDeadlineMs(sessions, nowMs),
      nextSessionStaleDeadlineMs(sessions, nowMs),
      nextSnoozeDeadlineMs(sessions, nowMs),
    ].filter((value): value is number => value != null);
    if (deadlines.length === 0) return undefined;
    const deadline = Math.min(...deadlines);
    // A wake can be weeks away, past setTimeout's 32-bit limit, which would fire
    // at once and re-render in a loop. Wait at most a day and re-arm from there.
    const timer = window.setTimeout(() => setEpoch((value) => value + 1), Math.min(MAX_CLOCK_DELAY_MS, Math.max(250, deadline - Date.now() + 50)));
    return () => window.clearTimeout(timer);
  }, [sessions, nowMs]);
  return nowMs;
}

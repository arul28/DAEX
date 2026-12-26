import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * What time it is on the computer a chat runs on, as well as this window can
 * tell. Another device's clock can be minutes off, so a card's time limit is
 * read against the host's clock, not ours.
 *
 * Every stamp the host sends (with a live card, or a history read) is already in the
 * past when it arrives, so the smallest difference ever seen is the nearest to
 * the truth: a stamp from long ago, or a slow line, only makes it larger. But
 * either clock can be set while the window is open, so an estimate that nothing
 * confirmed for a while gives way to the next stamp.
 */
const offsetBySession = new Map<string, { ms: number; seenAt: number }>();
const listeners = new Set<() => void>();
/** A smaller gain is not worth drawing a card again. */
const MIN_GAIN_MS = 250;
const GOOD_FOR_MS = 5 * 60_000;

export function noteHostTime(sessionId: string, hostTime: string | null | undefined, nowMs = Date.now()): void {
  const hostMs = hostTime ? Date.parse(hostTime) : Number.NaN;
  if (!Number.isFinite(hostMs)) return;
  const ms = nowMs - hostMs;
  // Not `Date`: this must go on evenly when the clock is set.
  const seenAt = performance.now();
  const known = offsetBySession.get(sessionId);
  if (known && Math.abs(known.ms - ms) < MIN_GAIN_MS) {
    known.seenAt = seenAt;
    return;
  }
  if (known && ms > known.ms && seenAt - known.seenAt < GOOD_FOR_MS) return;
  offsetBySession.set(sessionId, { ms, seenAt });
  for (const listener of listeners) listener();
}

/** How far this window's clock is ahead of the host's. 0 until the host said its time. */
export function hostClockOffsetMs(sessionId: string | null | undefined): number {
  return (sessionId ? offsetBySession.get(sessionId)?.ms : undefined) ?? 0;
}

export function subscribeHostClock(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

registerAccountOwnedCache("hostClock", () => offsetBySession.clear());

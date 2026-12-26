/**
 * What time it is on the computer a chat runs on, as well as this window can
 * tell. Another device's clock can be minutes off, so a card's time limit is
 * read against the host's clock, not ours.
 *
 * Every stamp the host sends (a live event, a history read) is already in the
 * past when it arrives, so the smallest difference ever seen is the nearest to
 * the truth: a stamp from long ago, or a slow line, only makes it larger.
 */
const offsetMsBySession = new Map<string, number>();
const listeners = new Set<() => void>();
/** A smaller gain is not worth drawing a card again. */
const MIN_GAIN_MS = 250;

export function noteHostTime(sessionId: string, hostTime: string | null | undefined, nowMs = Date.now()): void {
  const hostMs = hostTime ? Date.parse(hostTime) : Number.NaN;
  if (!Number.isFinite(hostMs)) return;
  const known = offsetMsBySession.get(sessionId);
  if (known !== undefined && known - (nowMs - hostMs) < MIN_GAIN_MS) return;
  offsetMsBySession.set(sessionId, nowMs - hostMs);
  for (const listener of listeners) listener();
}

/** How far this window's clock is ahead of the host's. 0 until the host said its time. */
export function hostClockOffsetMs(sessionId: string | null | undefined): number {
  return (sessionId ? offsetMsBySession.get(sessionId) : undefined) ?? 0;
}

export function subscribeHostClock(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

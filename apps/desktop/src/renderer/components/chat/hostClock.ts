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

export function noteHostTime(sessionId: string, hostTime: string | null | undefined, nowMs = Date.now()): void {
  const hostMs = hostTime ? Date.parse(hostTime) : Number.NaN;
  if (!Number.isFinite(hostMs)) return;
  const known = offsetMsBySession.get(sessionId);
  if (known === undefined || nowMs - hostMs < known) offsetMsBySession.set(sessionId, nowMs - hostMs);
}

export function hostNowMs(sessionId: string | null | undefined, nowMs = Date.now()): number {
  return nowMs - ((sessionId ? offsetMsBySession.get(sessionId) : undefined) ?? 0);
}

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

/**
 * How far this window's clock is ahead of the host's, at least. The host stamps
 * its answer to a history read after the read was sent, so measuring from the
 * send can only make the difference smaller. A live or replayed event has no
 * such bound: its stamp can be of any age.
 */
const floorBySession = new Map<string, { mark: string; asked: ClockReading; ms: number; slackMs: number }>();
/** `base`: this window's clock against one that nobody sets. It moves when the clock is set, or the computer slept. */
export type ClockReading = { atMs: number; base: number };
export const clockReading = (): ClockReading => {
  const atMs = Date.now();
  return { atMs, base: atMs - performance.now() };
};
const MAX_SLACK_MS = 5_000;
const sameClock = (reading: ClockReading) => Math.abs(reading.base - clockReading().base) < 2_000;

/** `mark` names the connection the read went over: another computer, or this one after a sleep, is asked again. */
export function noteHostAnswer(sessionId: string, mark: string, asked: ClockReading, hostTime: string | null | undefined): void {
  const hostMs = hostTime ? Date.parse(hostTime) : Number.NaN;
  // The clock was set while the read was out: the two times do not compare.
  if (!Number.isFinite(hostMs) || !sameClock(asked)) return;
  // The newest read counts: either clock can be set while the window is open.
  const known = floorBySession.get(sessionId);
  if (known?.mark === mark && sameClock(known.asked) && known.asked.atMs > asked.atMs) return;
  floorBySession.set(sessionId, { mark, asked, ms: asked.atMs - hostMs, slackMs: Date.now() - asked.atMs });
  for (const listener of listeners) listener();
}

/**
 * The host's time at this window's `localMs`. The read it comes from took
 * `slackMs`, and the host stamped its answer somewhere in it: this takes the
 * end, so what started just after `localMs` counts as after, and a slow read
 * can only add a few seconds before it. Null until the host
 * answered a read of this chat over the connection `mark` names, and again
 * after this window's clock was set.
 */
export function hostTimeAt(sessionId: string | null | undefined, mark: string, localMs: number): number | null {
  const floor = sessionId ? floorBySession.get(sessionId) : undefined;
  return floor?.mark === mark && sameClock(floor.asked)
    ? localMs - floor.ms - Math.min(floor.slackMs, MAX_SLACK_MS)
    : null;
}

export function subscribeHostClock(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

registerAccountOwnedCache("hostClock", () => {
  offsetBySession.clear();
  floorBySession.clear();
});

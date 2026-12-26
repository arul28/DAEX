/**
 * Holds frames back so that a stream keeps to its bit rate.
 *
 * Asked for less, an encoder makes each frame smaller, but only to a point: a
 * moving 1280x800 page at 60 fps stays near 1,800 kbps when 600 are asked for.
 * Fewer frames do the rest. The newest picture always goes out in the end, so
 * what is lost is steps of a movement, never where it stopped.
 */

/** A keyframe can cost seconds of a slow link. The picture after it waits no longer than this. */
const MAX_HOLD_MS = 500;

export type FrameBudget = {
  /** Null for no limit. */
  limit(kbps: number | null): void;
  /** A frame of this size went out. */
  spent(bytes: number): void;
  /** How long the next frame has to wait. */
  waitMs(): number;
};

export function createFrameBudget(now: () => number): FrameBudget {
  /** Bits a millisecond, which is what kbps is. */
  let rate: number | null = null;
  let freeAt = 0;
  return {
    limit(kbps) {
      // What the last frame still owes was counted at the old rate.
      if (rate && kbps) freeAt = now() + Math.min(MAX_HOLD_MS, Math.max(0, freeAt - now()) * (rate / kbps));
      rate = kbps;
    },
    spent(bytes) {
      if (!rate) return;
      const at = now();
      freeAt = Math.min(at + MAX_HOLD_MS, Math.max(at, freeAt) + (bytes * 8) / rate);
    },
    waitMs() {
      return rate ? Math.max(0, freeAt - now()) : 0;
    },
  };
}

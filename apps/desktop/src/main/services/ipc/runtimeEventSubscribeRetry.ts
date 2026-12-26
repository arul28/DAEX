/**
 * When a window's runtime event stream failed to open, or ended right after
 * it opened, the window is told a little later, so its pump subscribes again.
 * Without it such a pump believed the stream was fine and waited for its own
 * keep-alive (45 s). Each failure in a row doubles the wait, so a runtime that
 * keeps closing streams is not asked in a loop.
 */

/** A stream that lived this long was a good one; one that ended sooner counts as a failed open. */
export const RUNTIME_EVENT_STREAM_MIN_AGE_MS = 2_000;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 45_000;

/** Kept only for a stream that failed; a healthy one has no entry. */
type StreamHistory = {
  /** Failed opens in a row. */
  failures: number;
  openedAtMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
};

export function createRuntimeEventSubscribeRetry() {
  const streams = new Map<string, StreamHistory>();
  const keyOf = (senderId: number, requestKey: string): string => `${senderId}\0${requestKey}`;
  const streamOf = (key: string): StreamHistory => {
    const known = streams.get(key);
    if (known) return known;
    const stream: StreamHistory = { failures: 0, openedAtMs: null, timer: null };
    streams.set(key, stream);
    return stream;
  };

  return {
    /** The stream is open again: a notice still waiting for it has nothing to say. */
    noteOpened(senderId: number, requestKey: string): void {
      const stream = streams.get(keyOf(senderId, requestKey));
      if (!stream) return;
      stream.openedAtMs = Date.now();
      if (stream.timer) clearTimeout(stream.timer);
      stream.timer = null;
    },

    /** Counts a failed open (or an end right after one). Returns how many came in a row. */
    noteFailed(senderId: number, requestKey: string): number {
      const stream = streamOf(keyOf(senderId, requestKey));
      if (stream.openedAtMs != null && Date.now() - stream.openedAtMs >= RUNTIME_EVENT_STREAM_MIN_AGE_MS) {
        stream.failures = 0;
      }
      stream.openedAtMs = null;
      stream.failures += 1;
      return stream.failures;
    },

    /**
     * The window released every stream whose request key starts with
     * `requestKeyPrefix` (one that failed has no subscription left to release),
     * or the window is gone (no prefix): nothing waits for them.
     */
    forget(senderId: number, requestKeyPrefix = ""): void {
      const prefix = keyOf(senderId, requestKeyPrefix);
      for (const [key, stream] of [...streams]) {
        if (!key.startsWith(prefix)) continue;
        if (stream.timer) clearTimeout(stream.timer);
        streams.delete(key);
      }
    },

    /** Drops one exact `(senderId, requestKey)` entry without prefix matching across paths. */
    forgetExact(senderId: number, requestKey: string): void {
      const key = keyOf(senderId, requestKey);
      const stream = streams.get(key);
      if (!stream) return;
      if (stream.timer) clearTimeout(stream.timer);
      streams.delete(key);
    },

    /** Runs `retry` once, after the wait the failures in a row call for. */
    schedule(senderId: number, requestKey: string, retry: () => void): void {
      const stream = streamOf(keyOf(senderId, requestKey));
      if (stream.timer) return;
      const waitMs = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, stream.failures - 1), RETRY_MAX_MS);
      stream.timer = setTimeout(() => {
        stream.timer = null;
        retry();
      }, waitMs);
      stream.timer.unref?.();
    },
  };
}

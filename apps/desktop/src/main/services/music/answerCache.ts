/** How long a web answer is kept when its reader does not say. */
const KEEP_MS = 60_000;
const MAX_ANSWERS = 200;

/**
 * Web answers of a music service, kept for a moment so that going back to a
 * page does not ask again. Old answers leave by themselves: a long playlist is
 * megabytes of JSON.
 */
export function createAnswerCache() {
  const kept = new Map<string, { until: number; value: unknown }>();
  let sweeper: NodeJS.Timeout | null = null;
  const sweepLater = () => {
    sweeper = setTimeout(() => {
      sweeper = null;
      const now = Date.now();
      for (const [key, answer] of kept) if (now >= answer.until) kept.delete(key);
      if (kept.size) sweepLater();
    }, KEEP_MS);
    sweeper.unref?.();
  };
  return {
    get: (key: string): { value: unknown } | null => {
      const hit = kept.get(key);
      return hit && Date.now() < hit.until ? hit : null;
    },
    set: (key: string, value: unknown, keepMs = KEEP_MS): void => {
      if (kept.size >= MAX_ANSWERS) kept.delete(kept.keys().next().value as string);
      kept.set(key, { until: Date.now() + keepMs, value });
      if (!sweeper) sweepLater();
    },
    /** Forget every answer whose key has `part` in it. */
    drop: (part: string): void => {
      for (const key of kept.keys()) if (key.includes(part)) kept.delete(key);
    },
    clear: () => kept.clear(),
  };
}

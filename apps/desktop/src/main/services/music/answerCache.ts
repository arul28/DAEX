/** How long a web answer is kept when its reader does not say. */
const KEEP_MS = 60_000;
const MAX_ANSWERS = 200;

/**
 * Web answers of a music service, kept for a moment so that going back to a
 * page does not ask again. An answer that is too old leaves when the next one
 * comes in: a long playlist is megabytes of JSON.
 */
export function createAnswerCache() {
  const kept = new Map<string, { until: number; value: unknown }>();
  return {
    get: (key: string): { value: unknown } | null => {
      const hit = kept.get(key);
      return hit && Date.now() < hit.until ? hit : null;
    },
    set: (key: string, value: unknown, keepMs = KEEP_MS): void => {
      const now = Date.now();
      for (const [other, answer] of kept) if (now >= answer.until) kept.delete(other);
      if (kept.size >= MAX_ANSWERS) kept.delete(kept.keys().next().value as string);
      kept.set(key, { until: now + keepMs, value });
    },
    /** Forget every answer whose key has `part` in it. */
    drop: (part: string): void => {
      for (const key of kept.keys()) if (key.includes(part)) kept.delete(key);
    },
    clear: () => kept.clear(),
  };
}

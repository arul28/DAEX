const MAX_PARSED_ISO_CACHE_ENTRIES = 4_096;
const parsedIsoTimestampCache = new Map<string, number>();

/**
 * Bounded cache around `Date.parse` for ISO timestamps on session and lane
 * summaries. Across 30 lanes × 20 sessions × rapid tick re-renders, the same
 * ISO strings are otherwise parsed thousands of times per second.
 */
export function parseIsoTimestampCached(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const cached = parsedIsoTimestampCache.get(iso);
  if (cached !== undefined) return cached;
  const parsed = Date.parse(iso);
  if (parsedIsoTimestampCache.size >= MAX_PARSED_ISO_CACHE_ENTRIES) {
    parsedIsoTimestampCache.clear();
  }
  parsedIsoTimestampCache.set(iso, parsed);
  return parsed;
}

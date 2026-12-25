/** A `Retry-After` header (seconds or an HTTP date) as ms from `nowMs`. Null when absent or unreadable. */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number): number | null {
  const value = header?.trim() ?? "";
  let ms = Number.NaN;
  if (/^\d+(\.\d+)?$/.test(value)) ms = Number(value) * 1_000;
  // An HTTP date starts with its weekday. `Date.parse` makes a past date out of `-5`.
  else if (/^[a-z]/i.test(value)) ms = Date.parse(value) - nowMs;
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}

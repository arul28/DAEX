/** Pages of a long list read at once. */
const PAGES_AT_ONCE = 4;
/** The most one request answers. */
const PAGE_SONGS = 100;

/**
 * A long list, page by page and in its order. The first page comes alone. When
 * it says how long the list is, the next ones are read a few at a time.
 *
 * A page can hold less than was asked for: Apple sometimes sends a short one.
 * What is missing is read before the page after it, so no song is left out and
 * none comes twice.
 */
export async function* readPages<P extends { nextOffset: number | null; total: number | null }>(
  read: (offset: number, limit: number) => Promise<P>,
  from: number,
): AsyncGenerator<{ page: P; from: number; next: number | null }> {
  const ahead: Array<{ at: number; page: Promise<P> }> = [];
  let size = PAGE_SONGS;
  let at: number | null = from;
  let planned = from;
  while (at !== null) {
    const start: number = at;
    while (ahead.length && ahead[0]!.at < start) ahead.shift();
    const page: P = ahead[0]?.at === start
      ? await ahead.shift()!.page
      : await read(start, ahead.length ? ahead[0]!.at - start : size);
    const next: number | null = page.nextOffset !== null && page.nextOffset > start ? page.nextOffset : null;
    yield { page, from: start, next };
    if (next !== null && page.total !== null) {
      if (planned === from) {
        size = next - from;
        planned = next;
      }
      for (; ahead.length < PAGES_AT_ONCE && planned < page.total; planned += size) {
        const early = read(planned, size);
        // It is waited for in its turn, or not at all when the reader left.
        early.catch(() => {});
        ahead.push({ at: planned, page: early });
      }
    }
    at = next;
  }
}

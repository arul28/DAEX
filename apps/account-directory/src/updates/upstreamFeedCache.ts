/**
 * Public upstream release-feed reads (GitHub release downloads), kept so a
 * burst of update checks never turns into a burst of GitHub reads.
 *
 * What is kept is ONLY the public upstream answer for a URL: its status, body
 * and content type. No account, ring, halt or revocation state goes in, so
 * every caller still checks `revoked_releases`, halts and the account's ring
 * on each read, against the kept body.
 *
 * Two layers, both plain settled data (never a Promise, so no Worker request
 * ever waits on I/O another request started):
 *   - this isolate's memory, for `FRESH_MS`;
 *   - this colo's Cache API (a named cache under a host nobody can request),
 *     kept up to `STALE_MS`, so other isolates share one read.
 *
 * Past `FRESH_MS` a read goes upstream again. When upstream fails (429, 5xx,
 * a timeout), the last good copy younger than `STALE_MS` answers instead, and
 * the URL rests for a jittered backoff (longer when upstream sends
 * `Retry-After`) so the isolate does not keep asking a feed that refused it.
 * With no copy at all, the failure goes back to the caller with `retryAfterS`.
 */

export type UpstreamFetchResult = {
  status: number;
  body: string;
  contentType?: string;
  /** Upstream's `Retry-After`, in seconds, when it sent one. */
  retryAfterS?: number;
};

/** Where a read came from: `stale` and `backoff` mean upstream was not usable just now. */
export type UpstreamFeedRead = UpstreamFetchResult & {
  served: "upstream" | "cache" | "stale" | "backoff";
};

export type UpstreamFeedCache = {
  read(
    url: string,
    fetchUpstream: (url: string) => Promise<UpstreamFetchResult | null>,
  ): Promise<UpstreamFeedRead | null>;
};

/** A copy this young answers without asking upstream. */
export const UPSTREAM_FRESH_MS = 2 * 60_000;
/** A copy this young still answers while upstream refuses or fails. */
export const UPSTREAM_STALE_MS = 6 * 60 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_MEMORY_ENTRIES = 64;
const UPSTREAM_TIMEOUT_MS = 8_000;

const CACHE_NAME = "daex-updates-upstream";
const cacheKeyFor = (url: string): string =>
  `https://daex-updates-upstream.invalid/v1/${encodeURIComponent(url)}`;

type KeptCopy = { status: number; body: string; contentType?: string; fetchedAtMs: number };

/** Only a definite answer is kept: the file, or "no such file". */
const keepable = (status: number): boolean => (status >= 200 && status < 300) || status === 404;

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

async function openDefaultCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  return caches.open(CACHE_NAME).catch((error: unknown) => {
    console.warn("updates.upstream_cache_open_failed", JSON.stringify({ code: errorName(error) }));
    return null;
  });
}

async function readEdgeCopy(cache: Cache, url: string): Promise<KeptCopy | null> {
  try {
    const hit = await cache.match(cacheKeyFor(url));
    if (!hit) return null;
    const status = Number(hit.headers.get("x-daex-upstream-status"));
    const fetchedAtMs = Number(hit.headers.get("x-daex-fetched-at"));
    if (!Number.isFinite(status) || !keepable(status) || !Number.isFinite(fetchedAtMs)) {
      await hit.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = hit.headers.get("x-daex-upstream-content-type") ?? undefined;
    return { status, body: await hit.text(), contentType, fetchedAtMs };
  } catch (error) {
    console.warn("updates.upstream_cache_read_failed", JSON.stringify({ code: errorName(error) }));
    return null;
  }
}

async function writeEdgeCopy(cache: Cache, url: string, copy: KeptCopy): Promise<void> {
  const headers: Record<string, string> = {
    "cache-control": `public, max-age=${Math.floor(UPSTREAM_STALE_MS / 1000)}`,
    "x-daex-upstream-status": String(copy.status),
    "x-daex-fetched-at": String(copy.fetchedAtMs),
  };
  if (copy.contentType) headers["x-daex-upstream-content-type"] = copy.contentType;
  // Stored as 200 so the Cache API keeps a 404 answer too; the real status rides in a header.
  await cache.put(cacheKeyFor(url), new Response(copy.body, { status: 200, headers })).catch((error: unknown) => {
    console.warn("updates.upstream_cache_put_failed", JSON.stringify({ code: errorName(error) }));
  });
}

const toRead = (copy: KeptCopy, served: UpstreamFeedRead["served"]): UpstreamFeedRead => ({
  status: copy.status,
  body: copy.body,
  ...(copy.contentType ? { contentType: copy.contentType } : {}),
  served,
});

export function createUpstreamFeedCache(deps: {
  now?: () => number;
  random?: () => number;
  /** The colo cache; `null` for none (tests, local runs). Defaults to the Workers Cache API when present. */
  openCache?: () => Promise<Cache | null>;
} = {}): UpstreamFeedCache {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const openCache = deps.openCache ?? openDefaultCache;
  const memory = new Map<string, KeptCopy>();
  const restUntil = new Map<string, number>();

  const remember = (url: string, copy: KeptCopy) => {
    memory.delete(url);
    memory.set(url, copy);
    while (memory.size > MAX_MEMORY_ENTRIES) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
    }
  };

  const backoffMs = (retryAfterS: number | undefined): number => {
    const base = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_BASE_MS, (retryAfterS ?? 0) * 1000));
    return Math.round(base * (0.75 + random() * 0.5));
  };

  return {
    async read(url, fetchUpstream) {
      const startedAt = now();
      const inMemory = memory.get(url) ?? null;
      if (inMemory && startedAt - inMemory.fetchedAtMs < UPSTREAM_FRESH_MS) return toRead(inMemory, "cache");

      const cache = await openCache();
      const atEdge = cache ? await readEdgeCopy(cache, url) : null;
      if (atEdge && startedAt - atEdge.fetchedAtMs < UPSTREAM_FRESH_MS) {
        remember(url, atEdge);
        return toRead(atEdge, "cache");
      }
      const newest = [inMemory, atEdge]
        .filter((copy): copy is KeptCopy => copy != null && startedAt - copy.fetchedAtMs < UPSTREAM_STALE_MS)
        .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs)[0] ?? null;

      const restingUntil = restUntil.get(url) ?? 0;
      if (restingUntil > startedAt) {
        if (newest) return toRead(newest, "stale");
        return { status: 429, body: "", retryAfterS: Math.ceil((restingUntil - startedAt) / 1000), served: "backoff" };
      }

      const answer = await fetchUpstream(url);
      if (answer && keepable(answer.status)) {
        restUntil.delete(url);
        const copy: KeptCopy = {
          status: answer.status,
          body: answer.body,
          ...(answer.contentType ? { contentType: answer.contentType } : {}),
          fetchedAtMs: now(),
        };
        remember(url, copy);
        if (cache) await writeEdgeCopy(cache, url, copy);
        return { ...answer, served: "upstream" };
      }

      const restMs = backoffMs(answer?.retryAfterS);
      restUntil.set(url, now() + restMs);
      if (newest) return toRead(newest, "stale");
      if (!answer) return null;
      return { ...answer, retryAfterS: Math.ceil(restMs / 1000), served: "upstream" };
    },
  };
}

/** `Retry-After` as seconds: a number, or an HTTP date. */
export function parseRetryAfterSeconds(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/** One upstream read with a timeout; `null` when it never answered (the failure is reported). */
export async function fetchUpstreamOnce(
  url: string,
  onFailure?: (event: string, meta: Record<string, unknown>) => void,
): Promise<UpstreamFetchResult | null> {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const body = await response.text();
    const retryAfterS = parseRetryAfterSeconds(response.headers.get("retry-after"));
    return {
      status: response.status,
      body,
      contentType: response.headers.get("content-type") ?? undefined,
      ...(retryAfterS !== undefined ? { retryAfterS } : {}),
    };
  } catch (error) {
    const payload = {
      code: error instanceof Error ? error.name : "fetch_failed",
      message: error instanceof Error ? error.message : String(error),
    };
    if (onFailure) onFailure("updates.upstream_fetch_failed", payload);
    else console.warn("updates.upstream_fetch_failed", JSON.stringify(payload));
    return null;
  }
}

/** This isolate's shared cache: public upstream files only (see the invariant above). */
export const sharedUpstreamFeedCache = createUpstreamFeedCache();

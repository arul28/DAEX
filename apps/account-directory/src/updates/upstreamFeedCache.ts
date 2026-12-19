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
 *   - this isolate's memory, for `UPSTREAM_FRESH_MS`;
 *   - this colo's Cache API (a named cache under a host nobody can request),
 *     kept up to `UPSTREAM_STALE_MS`, so other isolates share one read.
 *
 * Past `UPSTREAM_FRESH_MS` a read goes upstream again. When upstream fails
 * (429, 5xx, a timeout), the last good copy younger than `UPSTREAM_STALE_MS`
 * answers instead, and the URL rests for a jittered backoff (never shorter
 * than upstream's `Retry-After`) so the isolate does not keep asking a feed
 * that refused it. Only a 2xx copy answers for a failure (see `Slot`).
 * With no copy at all, the failure goes back to the caller, and a read during
 * the rest is `resting`, with when to come back.
 *
 * A 429's rest is kept in the colo cache too: isolates come and go, and each
 * new one would otherwise ask a feed that just refused this colo, and report
 * the same refusal again. Any other failure rests only the isolate that saw
 * it, so one timeout never closes the feed for a whole colo.
 */

export type UpstreamFetchResult = {
  status: number;
  body: string;
  contentType?: string;
  /** Upstream's `Retry-After`, in seconds, when it sent one. */
  retryAfterS?: number;
  /** True when upstream signaled rate limiting via headers (e.g. GitHub 403 with `x-ratelimit-remaining: 0`). */
  rateLimited?: boolean;
};

/**
 * An `answer` is upstream's own (or a kept copy of it); `resting` means the
 * URL failed a moment ago, no copy exists, and upstream was not asked.
 */
export type UpstreamFeedRead =
  | ({
    kind: "answer";
    /** A 429 for this URL was already reported from this colo in the last hour: log it, do not report it again. */
    rateLimitReported?: boolean;
  } & UpstreamFetchResult)
  | { kind: "resting"; retryAfterS: number; /** The failure that started the rest was a 429. */ rateLimited: boolean };

export const upstreamAnswer = (result: UpstreamFetchResult): UpstreamFeedRead => ({ kind: "answer", ...result });

/** `onFailure` when the host gave one, else the Worker log. */
export function reportUpdatesFailure(
  onFailure: ((event: string, meta: Record<string, unknown>) => void) | undefined,
  event: string,
  payload: Record<string, unknown>,
): void {
  if (onFailure) onFailure(event, payload);
  else console.warn(event, JSON.stringify(payload));
}

export type UpstreamFeedCache = {
  read(
    url: string,
    /** One upstream read. A throw is a feed that never answered, as `null` is. */
    fetchUpstream: (url: string) => Promise<UpstreamFetchResult | null>,
    /** Told of a throw only when no kept copy covers it: callers see that one. */
    onFailure?: (event: string, meta: Record<string, unknown>) => void,
  ): Promise<UpstreamFeedRead | null>;
};

/** A copy this young answers without asking upstream. */
export const UPSTREAM_FRESH_MS = 2 * 60_000;
/** A copy this young still answers while upstream refuses or fails. */
const UPSTREAM_STALE_MS = 6 * 60 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** The longest `Retry-After` honored. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
const MAX_MEMORY_ENTRIES = 64;
const UPSTREAM_TIMEOUT_MS = 8_000;

const CACHE_NAME = "daex-updates-upstream";

/**
 * Two slots per URL: `latest` is upstream's last definite answer (a file or a
 * 404) and answers while fresh; `good` is its last 2xx file and answers for a
 * failure. A 404 replaces `latest` only, so a briefly missing file is reused
 * like any answer but never outlives a GitHub outage that follows it.
 */
type Slot = "latest" | "good";
const cacheKeyFor = (url: string, slot: Slot): string =>
  `https://daex-updates-upstream.invalid/v2/${slot}/${encodeURIComponent(url)}`;

/** `order`: this isolate's read order, to break a same-millisecond tie (0 for a colo copy). */
type KeptCopy = { status: number; body: string; contentType?: string; fetchedAtMs: number; order?: number };

/** Only a definite answer is kept: the file, or "no such file". */
const keepable = (status: number): boolean => (status >= 200 && status < 300) || status === 404;
const isGood = (status: number): boolean => status >= 200 && status < 300;

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

async function openDefaultCache(): Promise<Cache | null> {
  if (typeof caches === "undefined") return null;
  return caches.open(CACHE_NAME).catch((error: unknown) => {
    console.warn("updates.upstream_cache_open_failed", JSON.stringify({ code: errorName(error) }));
    return null;
  });
}

async function readEdgeCopy(cache: Cache, url: string, slot: Slot): Promise<KeptCopy | null> {
  try {
    const hit = await cache.match(cacheKeyFor(url, slot));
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

async function writeEdgeCopy(cache: Cache, url: string, slot: Slot, copy: KeptCopy): Promise<void> {
  const headers: Record<string, string> = {
    "cache-control": `public, max-age=${Math.floor(UPSTREAM_STALE_MS / 1000)}`,
    "x-daex-upstream-status": String(copy.status),
    "x-daex-fetched-at": String(copy.fetchedAtMs),
  };
  if (copy.contentType) headers["x-daex-upstream-content-type"] = copy.contentType;
  // Stored as 200 so the Cache API keeps a 404 answer too; the real status rides in a header.
  await cache.put(cacheKeyFor(url, slot), new Response(copy.body, { status: 200, headers })).catch((error: unknown) => {
    console.warn("updates.upstream_cache_put_failed", JSON.stringify({ code: errorName(error) }));
  });
}

/** When a URL may be asked again. */
type Rest = { untilMs: number; rateLimited: boolean };
/** A 429's rest as the colo keeps it. `reportedAtMs`: when it last went to a caller that reports it. */
type ColoRateLimit = { untilMs: number; reportedAtMs?: number };
/** One report of a URL's 429 covers this long. Also how long the colo keeps the entry: no rest is longer. */
const RATE_LIMIT_REPORT_MS = RETRY_AFTER_MAX_MS;
const rateLimitKeyFor = (url: string): string => `https://daex-updates-upstream.invalid/v2/rate-limit/${encodeURIComponent(url)}`;

async function readColoRateLimit(cache: Cache, url: string): Promise<ColoRateLimit | null> {
  try {
    const hit = await cache.match(rateLimitKeyFor(url));
    return hit ? await hit.json() as ColoRateLimit : null;
  } catch (error) {
    console.warn("updates.upstream_cache_read_failed", JSON.stringify({ code: errorName(error) }));
    return null;
  }
}

async function writeColoRateLimit(cache: Cache, url: string, entry: ColoRateLimit): Promise<void> {
  const headers = { "cache-control": `public, max-age=${RATE_LIMIT_REPORT_MS / 1000}` };
  await cache.put(rateLimitKeyFor(url), new Response(JSON.stringify(entry), { headers })).catch((error: unknown) => {
    console.warn("updates.upstream_cache_put_failed", JSON.stringify({ code: errorName(error) }));
  });
}

const toRead = (copy: KeptCopy): UpstreamFeedRead => upstreamAnswer({
  status: copy.status,
  body: copy.body,
  ...(copy.contentType ? { contentType: copy.contentType } : {}),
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
  const memory: Record<Slot, Map<string, KeptCopy>> = { latest: new Map(), good: new Map() };
  const restUntil = new Map<string, Rest>();
  let reads = 0;

  /** Keeps `copy` in `slot` unless it already holds one from a later read. Returns whether it was kept. */
  const remember = (slot: Slot, url: string, copy: KeptCopy): boolean => {
    const map = memory[slot];
    const held = map.get(url);
    if (held && (held.fetchedAtMs > copy.fetchedAtMs
      || (held.fetchedAtMs === copy.fetchedAtMs && (held.order ?? 0) > (copy.order ?? 0)))) return false;
    map.delete(url);
    map.set(url, copy);
    while (map.size > MAX_MEMORY_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return true;
  };

  /**
   * Into both memory slots first (so an overlapping read sees them at once),
   * then the colo cache for each slot memory took.
   */
  const keep = async (cache: Cache | null, url: string, copy: KeptCopy): Promise<void> => {
    const slots: Slot[] = isGood(copy.status) ? ["latest", "good"] : ["latest"];
    const taken = slots.filter((slot) => remember(slot, url, copy));
    if (!cache) return;
    const { order: _order, ...stored } = copy;
    for (const slot of taken) {
      // Checked again before each write: a newer read may have taken the slot during the last await.
      if (memory[slot].get(url) !== copy) continue;
      await writeEdgeCopy(cache, url, slot, stored);
    }
  };

  /** An active 429 rest outlives any overlapping read; otherwise the latest failure sets it. */
  const activeRateLimit = (url: string, at: number) => {
    const rest = restUntil.get(url);
    return rest && rest.rateLimited && rest.untilMs > at ? rest : null;
  };

  /** A jittered 30 s–5 min, never shorter than upstream's `Retry-After` (up to an hour). */
  const backoffMs = (retryAfterS: number | undefined): number => {
    const retryAfterMs = Math.min(RETRY_AFTER_MAX_MS, (retryAfterS ?? 0) * 1000);
    const base = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_BASE_MS, retryAfterMs));
    return Math.max(retryAfterMs, Math.round(base * (0.75 + random() * 0.5)));
  };

  /** The newest 2xx copy young enough to answer for a failure (memory read at call time). */
  const goodCopy = async (cache: Cache | null, url: string, at: number): Promise<KeptCopy | null> => {
    const atEdge = cache ? await readEdgeCopy(cache, url, "good") : null;
    return [memory.good.get(url), atEdge]
      .filter((copy): copy is KeptCopy => copy != null && isGood(copy.status) && at - copy.fetchedAtMs < UPSTREAM_STALE_MS)
      .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs)[0] ?? null;
  };

  return {
    async read(url, fetchUpstream, onFailure) {
      const startedAt = now();
      const order = ++reads;
      const inMemory = memory.latest.get(url);
      if (inMemory && startedAt - inMemory.fetchedAtMs < UPSTREAM_FRESH_MS) return toRead(inMemory);

      const cache = await openCache();
      const atEdge = cache ? await readEdgeCopy(cache, url, "latest") : null;
      if (atEdge && startedAt - atEdge.fetchedAtMs < UPSTREAM_FRESH_MS) {
        remember("latest", url, atEdge);
        return toRead(atEdge);
      }
      let rest = restUntil.get(url);
      if (cache && !(rest && rest.untilMs > startedAt)) {
        const colo = await readColoRateLimit(cache, url);
        if (colo) rest = { untilMs: colo.untilMs, rateLimited: true };
      }
      if (rest && rest.untilMs > startedAt) {
        const kept = await goodCopy(cache, url, startedAt);
        if (kept) return toRead(kept);
        return { kind: "resting", retryAfterS: Math.ceil((rest.untilMs - startedAt) / 1000), rateLimited: rest.rateLimited };
      }

      let answer: UpstreamFetchResult | null = null;
      let unreachable: { code: string; message: string } | null = null;
      try {
        answer = await fetchUpstream(url);
      } catch (error) {
        unreachable = { code: errorName(error), message: error instanceof Error ? error.message : String(error) };
      }
      if (answer && keepable(answer.status)) {
        // A read that started before a 429 does not lift that 429's rest.
        if (!activeRateLimit(url, now())) restUntil.delete(url);
        // Dated from when the read started, so a slower, older read never replaces a newer one.
        const copy: KeptCopy = {
          status: answer.status,
          body: answer.body,
          ...(answer.contentType ? { contentType: answer.contentType } : {}),
          fetchedAtMs: startedAt,
          order,
        };
        await keep(cache, url, copy);
        return upstreamAnswer(answer);
      }

      const failedAt = now();
      const rateLimit = activeRateLimit(url, failedAt);
      const refused = answer != null && (
        answer.status === 429
        || (answer.status === 403 && (answer.rateLimited === true || answer.retryAfterS !== undefined))
      );
      const nextRest: Rest = {
        untilMs: Math.max(failedAt + backoffMs(answer?.retryAfterS), rateLimit?.untilMs ?? 0),
        rateLimited: refused || rateLimit != null,
      };
      restUntil.set(url, nextRest);
      // Read at failure time: an overlapping request may have kept a good copy while this one waited.
      const newest = await goodCopy(cache, url, failedAt);
      let rateLimitReported = false;
      if (refused && cache) {
        const colo = await readColoRateLimit(cache, url);
        nextRest.untilMs = Math.max(nextRest.untilMs, colo?.untilMs ?? 0);
        rateLimitReported = colo?.reportedAtMs !== undefined && failedAt - colo.reportedAtMs < RATE_LIMIT_REPORT_MS;
        // `/releases/latest` reads the same files and reports nothing, so it must not use up the hour.
        const reportsNow = !rateLimitReported && !newest && onFailure != null;
        await writeColoRateLimit(cache, url, {
          untilMs: nextRest.untilMs,
          reportedAtMs: reportsNow ? failedAt : colo?.reportedAtMs,
        });
      }
      const restMs = nextRest.untilMs - failedAt;
      if (newest) {
        // Logged once per rest: the kept copy hides the failure from callers.
        console.warn("updates.upstream_stale_served", JSON.stringify({
          code: answer ? `http_${answer.status}` : "unreachable",
          ...(unreachable ? { error: unreachable } : {}),
          ageS: Math.round((failedAt - newest.fetchedAtMs) / 1000),
          restS: Math.ceil(restMs / 1000),
        }));
        return toRead(newest);
      }
      if (!answer) {
        if (unreachable) reportUpdatesFailure(onFailure, "updates.upstream_fetch_failed", unreachable);
        return null;
      }
      return {
        ...upstreamAnswer({
          ...answer,
          ...(refused ? { status: 429 } : {}),
          retryAfterS: Math.ceil(restMs / 1000),
        }),
        ...(rateLimitReported ? { rateLimitReported } : {}),
      };
    },
  };
}

/** `Retry-After` as seconds: a number, or an HTTP date. */
function parseRetryAfterSeconds(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/** `x-ratelimit-reset` (Unix epoch seconds) converted to seconds from `nowMs`. */
function parseRateLimitResetSeconds(value: string | null, nowMs = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const resetMs = Number(trimmed) * 1000;
  if (!Number.isFinite(resetMs)) return undefined;
  return Math.max(0, Math.ceil((resetMs - nowMs) / 1000));
}

/**
 * One upstream read with a timeout. Throws when upstream never answered: the
 * cache's `read` decides whether a kept copy covers that, and reports it if not.
 */
export async function fetchUpstreamOnce(url: string, headers?: Record<string, string>): Promise<UpstreamFetchResult> {
  const response = await fetch(url, {
    ...(headers ? { headers } : {}),
    redirect: "follow",
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const body = await response.text();
  const retryAfterS = parseRetryAfterSeconds(response.headers.get("retry-after"));
  const rateLimitRemaining = response.headers.get("x-ratelimit-remaining")?.trim();
  const rateLimited = response.status === 429
    || (response.status === 403 && (rateLimitRemaining === "0" || retryAfterS !== undefined));
  const effectiveRetryAfterS = retryAfterS ?? (
    rateLimited ? parseRateLimitResetSeconds(response.headers.get("x-ratelimit-reset")) : undefined
  );
  return {
    status: response.status,
    body,
    contentType: response.headers.get("content-type") ?? undefined,
    ...(effectiveRetryAfterS !== undefined ? { retryAfterS: effectiveRetryAfterS } : {}),
    ...(rateLimited ? { rateLimited: true } : {}),
  };
}

/** This isolate's shared cache: public upstream files only (see the invariant above). */
export const sharedUpstreamFeedCache = createUpstreamFeedCache();

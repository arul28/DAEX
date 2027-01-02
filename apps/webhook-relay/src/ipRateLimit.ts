import { quotaAddress } from "./shared";

const WINDOW_MS = 60_000;
const KNOWN_TARGET_TTL_MS = 15 * 60_000;
const MAX_TRACKED_KEYS = 4_096;
const MAX_DISTINCT_PER_ENTRY = 64;

const hitBuckets = new Map<string, { windowStart: number; count: number }>();
const distinctFailBuckets = new Map<string, { windowStart: number; targets: Set<string> }>();
const knownTargets = new Map<string, number>();
const resetHooks = new Set<() => void>();

/** Register an auxiliary in-isolate test reset hook (e.g. body-hash dedup caches). */
export function registerWebhookRateLimitReset(fn: () => void): void {
  resetHooks.add(fn);
}

/** Test hook: clear in-isolate webhook IP rate-limit buckets and registered dedup caches. */
export function resetWebhookIpRateLimitsForTests(): void {
  hitBuckets.clear();
  distinctFailBuckets.clear();
  knownTargets.clear();
  for (const fn of resetHooks) fn();
}

/** Records a verified valid target (org/secret/hook) so shared-IP enumeration guards never starve it. */
export function markWebhookKnownTarget(bucket: string, target: string, now = Date.now()): void {
  const key = `${bucket}:${target}`;
  if (knownTargets.has(key)) knownTargets.delete(key);
  if (knownTargets.size >= MAX_TRACKED_KEYS) {
    for (const [k, exp] of knownTargets) {
      if (now >= exp) knownTargets.delete(k);
    }
    if (knownTargets.size >= MAX_TRACKED_KEYS) {
      const oldest = knownTargets.keys().next();
      if (!oldest.done) knownTargets.delete(oldest.value);
    }
  }
  knownTargets.set(key, now + KNOWN_TARGET_TTL_MS);
}

/** Returns true when `target` was recently verified as a legitimate destination in this isolate. */
export function isWebhookKnownTarget(bucket: string, target: string, now = Date.now()): boolean {
  const key = `${bucket}:${target}`;
  const exp = knownTargets.get(key);
  if (exp == null) return false;
  if (now >= exp) {
    knownTargets.delete(key);
    return false;
  }
  return true;
}

function normalizedClientIp(request: Request): string | null {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip ? quotaAddress(ip) : null;
}

function sweepExpired<T extends { windowStart: number }>(map: Map<string, T>, now: number): void {
  for (const [key, entry] of map) {
    if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
      map.delete(key);
    }
  }
}

function readHitWindow(key: string, now: number): { windowStart: number; count: number } | null {
  const entry = hitBuckets.get(key);
  if (!entry) return null;
  if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    hitBuckets.delete(key);
    return null;
  }
  return entry;
}

function bumpHitWindow(key: string, now: number): number {
  let entry = readHitWindow(key, now);
  if (!entry) {
    if (hitBuckets.size >= MAX_TRACKED_KEYS) {
      sweepExpired(hitBuckets, now);
      if (hitBuckets.size >= MAX_TRACKED_KEYS) {
        const oldest = hitBuckets.keys().next();
        if (!oldest.done) hitBuckets.delete(oldest.value);
      }
    }
    entry = { windowStart: now, count: 0 };
    hitBuckets.set(key, entry);
  }
  entry.count += 1;
  return entry.count;
}

/**
 * In-isolate per-(IP, target) admission gate for public webhook routes.
 * Scoping by target (orgId, secretId, hookId) ensures one noisy tenant on a
 * shared provider egress IP (Linear, Cursor, Stripe, etc.) never starves
 * another customer sharing that egress IP. Keys strictly on Cloudflare's
 * `cf-connecting-ip` normalized to IPv6 /64; admits when absent.
 */
export function admitWebhookByKey(
  request: Request,
  bucket: string,
  target: string,
  limitPerMin: number,
  now = Date.now(),
): boolean {
  const ip = normalizedClientIp(request);
  if (!ip) return true;
  const key = `${bucket}:${ip}:${target}`;
  const entry = readHitWindow(key, now);
  if (entry && entry.count >= limitPerMin) return false;
  bumpHitWindow(key, now);
  return true;
}

/** Returns true when `(ip, target)` reached the rejected-request ceiling for `bucket`. */
export function isWebhookTargetThrottled(
  request: Request,
  bucket: string,
  target: string,
  limitPerMin: number,
  now = Date.now(),
): boolean {
  const ip = normalizedClientIp(request);
  if (!ip) return false;
  const entry = readHitWindow(`${bucket}:${ip}:${target}`, now);
  return entry != null && entry.count >= limitPerMin;
}

/** Records one rejected attempt for `(ip, target)` (e.g. bad signature or unknown hook). */
export function noteWebhookTargetFailure(
  request: Request,
  bucket: string,
  target: string,
  now = Date.now(),
): void {
  const ip = normalizedClientIp(request);
  if (!ip) return;
  bumpHitWindow(`${bucket}:${ip}:${target}`, now);
}

/**
 * Returns true when this IP has failed against too many *distinct* targets
 * within the current minute (blocks random org/hook/sid enumeration floods
 * while allowing a legitimate provider retrying one broken workspace/hook
 * without ever affecting other customers on the same shared egress IP).
 */
export function isWebhookDistinctTargetsThrottled(
  request: Request,
  bucket: string,
  maxDistinctPerMin: number,
  now = Date.now(),
): boolean {
  const ip = normalizedClientIp(request);
  if (!ip) return false;
  const key = `${bucket}:${ip}`;
  const entry = distinctFailBuckets.get(key);
  if (!entry) return false;
  if (now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    distinctFailBuckets.delete(key);
    return false;
  }
  return entry.targets.size >= maxDistinctPerMin;
}

/** Records one failing target id for this IP's distinct-target failure window. */
export function noteWebhookDistinctTargetFailure(
  request: Request,
  bucket: string,
  target: string,
  now = Date.now(),
): void {
  const ip = normalizedClientIp(request);
  if (!ip) return;
  const key = `${bucket}:${ip}`;
  let entry = distinctFailBuckets.get(key);
  if (!entry || now < entry.windowStart || now - entry.windowStart >= WINDOW_MS) {
    if (entry) distinctFailBuckets.delete(key);
    if (distinctFailBuckets.size >= MAX_TRACKED_KEYS) {
      sweepExpired(distinctFailBuckets, now);
      if (distinctFailBuckets.size >= MAX_TRACKED_KEYS) {
        const oldest = distinctFailBuckets.keys().next();
        if (!oldest.done) distinctFailBuckets.delete(oldest.value);
      }
    }
    entry = { windowStart: now, targets: new Set<string>() };
    distinctFailBuckets.set(key, entry);
  }
  if (entry.targets.size < MAX_DISTINCT_PER_ENTRY) {
    entry.targets.add(target);
  }
}

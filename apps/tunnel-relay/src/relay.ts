import { tunnelFailure } from "./sentry";
import { TunnelDurableObject } from "./tunnelDo";
import { openGuestRelayToken } from "../../worker-common/src/guestRelayToken";
import {
  cloudflareTransientKind,
  fetchDurableObject,
  logCloudflareTransient,
  transientUnavailableResponse,
} from "../../worker-common/src/cloudflareTransient";
import {
  GUEST_ADMISSION_HEADER,
  jsonResponse,
  logTunnel,
  MCP_ACCOUNT_FRONT_PATH,
  MCP_ACCOUNT_PATH,
  MCP_CORS_HEADERS,
  MCP_ENDPOINT_PATH,
  MCP_MACHINE_OFF_DESCRIPTION,
  MCP_MAX_REQUEST_BYTES,
  MCP_MOUNT_HEADER,
  MCP_LOST_HEADER,
  MCP_UNDELIVERED_HEADER,
  isReplaySafeMcpBody,
  mcpAccountObjectName,
  mcpEndpointObjectName,
  mcpErrorResponse,
  readBytesCapped,
  routeMcpPath,
  routeTunnelPath,
  validKey,
  type McpAccountState,
  type McpUndeliveredReason,
  type TunnelRelayEnv,
  type TunnelRoute,
} from "./relayShared";
import { scrubString } from "../../worker-common/src/sentryScrub";

export { TunnelDurableObject };
// The Worker entry point's public surface for index.ts and the tests.
export {
  buildHostSignatureBase,
  buildPipeSignatureBase,
  CONNECTION_ID_PATTERN,
  generateConnectionId,
  hmacSha256Hex,
  mcpAccountKeyForSecret,
  routeMcpPath,
  routeTunnelPath,
  verifySignedQuery,
  type TunnelRelayEnv,
} from "./relayShared";

function textResponse(value: string, status = 200): Response {
  return new Response(value, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** Either ADE MCP route: answered with MCP_CORS_HEADERS, OPTIONS by the Worker. */
function isMcpRoute(route: TunnelRoute | null): route is Extract<TunnelRoute, { kind: "mcp" | "mcp-account" }> {
  return route?.kind === "mcp" || route?.kind === "mcp-account";
}

/** The regions Cloudflare accepts as a Durable Object placement hint. */
export type RelayLocationHint = DurableObjectLocationHint;

/**
 * The subset of `request.cf` this router reads, kept looser than Cloudflare's
 * own types: `wrangler dev` omits `cf` entirely and miniflare will hand back
 * whatever a test supplies.
 */
export type RequestPlacementGeo = {
  continent?: string | null;
  longitude?: string | number | null;
};

function parseLongitude(raw: unknown): number | null {
  if (typeof raw === "string" && raw.trim() === "") return null;
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
  return Number.isFinite(value) && value >= -180 && value <= 180 ? value : null;
}

/**
 * Maps the requester's coarse geography onto a Durable Object location hint.
 * Only the machine's own routes (claim/host) supply one: a Durable Object is
 * placed near whichever request creates it, so without a hint a phone that
 * connects before the brain claims would pin the object next to the phone for
 * the life of the machine key. Cloudflare ignores the hint for an object that
 * already exists, so this only steers brand-new machines.
 */
export function locationHintForGeo(
  geo: RequestPlacementGeo | null | undefined,
): RelayLocationHint | undefined {
  const continent = typeof geo?.continent === "string" ? geo.continent.trim().toUpperCase() : "";
  const longitude = parseLongitude(geo?.longitude);
  // Three continents span more than one Cloudflare region: the Americas and
  // Europe split east/west, and western Asia is served by `me`. Each falls back
  // to its most populous region when the longitude is missing.
  switch (continent) {
    case "NA":
      return longitude != null && longitude <= -100 ? "wnam" : "enam";
    case "SA":
      return "sam";
    case "EU":
      return longitude != null && longitude >= 20 ? "eeur" : "weur";
    case "AF":
      return "afr";
    case "OC":
      return "oc";
    case "AS":
      return longitude != null && longitude < 65 ? "me" : "apac";
    default:
      // Unknown or absent geography: let Cloudflare place the object itself.
      return undefined;
  }
}

const MAX_CACHED_ENDPOINTS = 1_000;
const endpointCache = new Map<string, string>();
const MAX_CACHED_ACCOUNTS = 1_000;
const MCP_ACCOUNT_CACHE_TTL_MS = 30_000;
type CachedMcpAccountEntry = {
  state: McpAccountState;
  expiresAt: number;
};

const mcpAccountCache = new Map<string, CachedMcpAccountEntry>();

/** Keeps isolate-scoped MCP account cache state from leaking between unit tests. */
export function clearMcpAccountCacheForTests(): void {
  mcpAccountCache.clear();
}

function readCachedMcpAccount(accountKey: string): CachedMcpAccountEntry | null {
  const cached = mcpAccountCache.get(accountKey);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    mcpAccountCache.delete(accountKey);
    return null;
  }
  // Refresh LRU order without extending `expiresAt`.
  mcpAccountCache.delete(accountKey);
  mcpAccountCache.set(accountKey, cached);
  return cached;
}

function writeCachedMcpAccount(
  accountKey: string,
  state: McpAccountState,
  expiresAt = Date.now() + MCP_ACCOUNT_CACHE_TTL_MS,
): void {
  if (state.members.length === 0 || expiresAt <= Date.now()) {
    mcpAccountCache.delete(accountKey);
    return;
  }
  mcpAccountCache.delete(accountKey);
  if (mcpAccountCache.size >= MAX_CACHED_ACCOUNTS) {
    const now = Date.now();
    for (const [key, entry] of mcpAccountCache) {
      if (entry.expiresAt <= now) mcpAccountCache.delete(key);
    }
    while (mcpAccountCache.size >= MAX_CACHED_ACCOUNTS) {
      const oldest = mcpAccountCache.keys().next().value as string | undefined;
      if (!oldest) break;
      mcpAccountCache.delete(oldest);
    }
  }
  mcpAccountCache.set(accountKey, { state, expiresAt });
}

async function fetchMcpAccountState(
  env: TunnelRelayEnv,
  accountId: DurableObjectId,
): Promise<McpAccountState | null> {
  const stateResponse = await fetchDurableObject(
    () => env.TUNNEL.get(accountId),
    new Request(`https://relay.internal${MCP_ACCOUNT_PATH}`),
  );
  if (!stateResponse.ok) return null;
  return (await stateResponse.json()) as McpAccountState;
}

async function resolveMcpEndpoint(env: TunnelRelayEnv, endpointKey: string): Promise<string | null> {
  const cached = endpointCache.get(endpointKey);
  if (cached) return cached;
  const id = env.TUNNEL.idFromName(mcpEndpointObjectName(endpointKey));
  const response = await fetchDurableObject(
    () => env.TUNNEL.get(id),
    new Request(`https://relay.internal${MCP_ENDPOINT_PATH}`),
  );
  if (!response.ok) return null;
  const machineKey = ((await response.json()) as { machineKey?: unknown }).machineKey;
  if (typeof machineKey !== "string" || !validKey(machineKey)) return null;
  if (endpointCache.size >= MAX_CACHED_ENDPOINTS) endpointCache.clear();
  endpointCache.set(endpointKey, machineKey);
  return machineKey;
}

/** Machines to try for an account request: the front first, then newest-first. */
function mcpAccountCandidates(state: McpAccountState): string[] {
  const newestFirst = [...state.members].reverse();
  if (!state.front || !newestFirst.includes(state.front)) return newestFirst;
  return [state.front, ...newestFirst.filter((key) => key !== state.front)];
}

type WaitUntil = { waitUntil(promise: Promise<unknown>): void };

const MCP_ACCOUNT_OFF_DESCRIPTION =
  "DAEX MCP is off for this account. Turn it on in DAEX Settings → DAEX MCP on one of your computers.";
const MCP_ACCOUNT_UNKNOWN_DESCRIPTION =
  "No computer answers this DAEX MCP address. It may be an old address: copy the Server URL from DAEX Settings → DAEX MCP.";
const MCP_ACCOUNT_OFFLINE_DESCRIPTION =
  "None of your computers with DAEX MCP on are online. Open DAEX on one of them, or try again shortly.";
const MCP_ACCOUNT_VAULT_UNAVAILABLE_DESCRIPTION =
  "Your online computers couldn't sync your DAEX account vault to verify your token right now. Try again shortly.";

/** A machine object's answer as a client gets it: without the relay's own internal markers. */
function withoutLostHeader(response: Response): Response {
  if (!response.headers.has(MCP_LOST_HEADER) && !response.headers.has(MCP_UNDELIVERED_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(MCP_LOST_HEADER);
  headers.delete(MCP_UNDELIVERED_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * An account request. Each computer on the account is tried in turn (the one
 * that last answered first, then the newest), and the next is tried only when
 * a machine object refused before its brain could see the request (offline,
 * or ADE MCP off there). Any other answer is final: a request a brain may have
 * received is never sent to a second one. The body is buffered (1 MiB cap) so
 * it can be resent.
 */
async function handleAccountMcp(
  request: Request,
  env: TunnelRelayEnv,
  accountKey: string,
  ctx: WaitUntil | undefined,
): Promise<Response> {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > MCP_MAX_REQUEST_BYTES) {
    return mcpErrorResponse(413, "too_large", "Request too large.");
  }
  // Only a POST body ever reaches the brain; the machine object answers other
  // methods without reading theirs.
  let body: ArrayBuffer | null = null;
  if (request.method === "POST" && request.body) {
    body = await readBytesCapped(request.body, MCP_MAX_REQUEST_BYTES);
    if (body === null) return mcpErrorResponse(413, "too_large", "Request too large.");
  }

  const accountId = env.TUNNEL.idFromName(mcpAccountObjectName(accountKey));
  const cachedEntry = readCachedMcpAccount(accountKey);
  let state: McpAccountState | null = cachedEntry?.state ?? null;
  let stateFromCache = cachedEntry !== null;
  let cachedExpiresAt: number | null = cachedEntry?.expiresAt ?? null;
  if (!state) {
    state = await fetchMcpAccountState(env, accountId);
    if (!state) return transientUnavailableResponse(MCP_CORS_HEADERS);
  }

  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  headers.set(MCP_MOUNT_HEADER, `a/${accountKey}`);
  // A read-only message (initialize, tools/list…) that a computer's link took
  // with it as it went down may go to the next one; anything else may have
  // run there, so its answer stays final.
  const replaySafe = isReplaySafeMcpBody(body);
  const triedMachines = new Set<string>();
  const machineOutcomes = new Map<string, McpUndeliveredReason>();

  for (let pass = 0; pass < 2; pass += 1) {
    const currentState = state;
    let sawUndeliveredOnCurrentState = false;
    const candidates = mcpAccountCandidates(currentState);
    for (const machineKey of candidates) {
      if (!validKey(machineKey) || triedMachines.has(machineKey)) continue;
      triedMachines.add(machineKey);
      const id = env.TUNNEL.idFromName(machineKey);
      // `manual`: a brain's 302 (the OAuth authorize form's redirect to sign-in)
      // goes back to the client as is. The default, `follow`, made the Worker
      // follow it itself and answer the client with whatever that page said.
      const forwarded = new Request(request.url, { method: request.method, headers, body, redirect: "manual" });
      // May reach a brain: never sent twice, whatever its method.
      const response = await fetchDurableObject(() => env.TUNNEL.get(id), forwarded, { retry: "never" });
      const undelivered = response.headers.get(MCP_UNDELIVERED_HEADER);
      const lostReadOnly = response.status === 503 && replaySafe && response.headers.get(MCP_LOST_HEADER) === "1";
      if (
        (response.status === 503 && (undelivered === "offline" || undelivered === "vault_unavailable"))
        || lostReadOnly
        || (response.status === 404 && (undelivered === "ade_mcp_off" || undelivered === "not_member"))
      ) {
        sawUndeliveredOnCurrentState = true;
        mcpAccountCache.delete(accountKey);
        if (undelivered === "vault_unavailable") {
          machineOutcomes.set(machineKey, "vault_unavailable");
        } else if (lostReadOnly || undelivered === "offline") {
          machineOutcomes.set(machineKey, "offline");
        } else if (undelivered === "ade_mcp_off") {
          machineOutcomes.set(machineKey, "ade_mcp_off");
        } else {
          machineOutcomes.set(machineKey, "not_member");
        }
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      // A computer that lost the request (its link went down) is not the one to
      // try first next time.
      const lost = response.headers.get(MCP_LOST_HEADER) === "1";
      if (lost) {
        mcpAccountCache.delete(accountKey);
      } else if (!stateFromCache) {
        // Freshly read from the account DO: cache with a bounded 30s TTL only
        // when no member reported `not_member`/`ade_mcp_off` (offline alone is
        // transient, while membership mismatch signals stale list).
        writeCachedMcpAccount(accountKey, {
          members: currentState.members,
          front: machineKey,
          ...(currentState.off?.length ? { off: currentState.off } : {}),
        });
      } else if (!sawUndeliveredOnCurrentState && machineKey !== currentState.front && cachedExpiresAt !== null) {
        // Preserve the original account-read deadline so busy accounts still
        // refresh membership within 30s.
        writeCachedMcpAccount(
          accountKey,
          {
            members: currentState.members,
            front: machineKey,
            ...(currentState.off?.length ? { off: currentState.off } : {}),
          },
          cachedExpiresAt,
        );
      }
      if (machineKey !== currentState.front && !lost) {
        const recordFront = fetchDurableObject(
          () => env.TUNNEL.get(accountId),
          new Request(`https://relay.internal${MCP_ACCOUNT_FRONT_PATH}`, {
            method: "POST",
            body: JSON.stringify({ machineKey }),
          }),
          { retry: "replayable" },
        ).then(
          async (answer) => {
            // 409: the machine left the account since it was read.
            if (!answer.ok) {
              mcpAccountCache.delete(accountKey);
              logTunnel("mcp_account_front_failed", { account: accountKey.slice(0, 8), status: answer.status });
            }
            await answer.body?.cancel();
          },
          (error: unknown) => {
            mcpAccountCache.delete(accountKey);
            logTunnel("mcp_account_front_failed", {
              account: accountKey.slice(0, 8),
              error: error instanceof Error ? error.name : "unknown",
            });
          },
        );
        if (ctx) ctx.waitUntil(recordFront);
      }
      return withoutLostHeader(response);
    }
    if (!stateFromCache) break;
    // Cached membership had no deliverable machine: refresh from the account DO
    // immediately so newly joined machines or updated `front` take effect now.
    mcpAccountCache.delete(accountKey);
    stateFromCache = false;
    cachedExpiresAt = null;
    const fresh = await fetchMcpAccountState(env, accountId);
    if (!fresh) return transientUnavailableResponse(MCP_CORS_HEADERS);
    state = fresh;
  }
  // Classify failure strictly against the authoritative `state.members` so
  // machines removed/moved between a cached pass and the fresh DO read cannot
  // report a stale `offline` or `ade_mcp_off` status.
  let sawVaultUnavailable = false;
  let sawOffline = false;
  let sawOff = false;
  for (const machineKey of state.members) {
    const outcome = machineOutcomes.get(machineKey);
    if (outcome === "vault_unavailable") sawVaultUnavailable = true;
    else if (outcome === "offline") sawOffline = true;
    else if (outcome === "ade_mcp_off") sawOff = true;
  }
  if (sawVaultUnavailable) {
    return mcpErrorResponse(503, "temporarily_unavailable", MCP_ACCOUNT_VAULT_UNAVAILABLE_DESCRIPTION, { "retry-after": "10" });
  }
  if (sawOffline) return mcpErrorResponse(503, "offline", MCP_ACCOUNT_OFFLINE_DESCRIPTION, { "retry-after": "30" });
  // Both stay `404 ade_mcp_off` for clients that read the code; `reason` says
  // which. "Off" needs evidence: a computer that answered it is off, or one
  // that left the account because ADE MCP was turned off there. An address
  // nothing ever served, or whose computers all moved to another account (its
  // secret changed), is an old or wrong address.
  if (sawOff || (state.off?.length ?? 0) > 0) {
    return mcpErrorResponse(404, "ade_mcp_off", MCP_ACCOUNT_OFF_DESCRIPTION, {}, { reason: "off" });
  }
  return mcpErrorResponse(404, "ade_mcp_off", MCP_ACCOUNT_UNKNOWN_DESCRIPTION, {}, { reason: "unknown_address" });
}

const DEFAULT_CLAIM_RATE_LIMIT_PER_MIN = 30;
const CLAIM_RATE_WINDOW_MS = 60_000;
const PUBLIC_TUNNEL_RATE_LIMIT_PER_MIN = 600;
const PUBLIC_EXPO_RATE_LIMIT_PER_MIN = 1_200;
const PUBLIC_EXPO_AGGREGATE_RATE_LIMIT_PER_MIN = 3_600;
const PUBLIC_MCP_TARGET_RATE_LIMIT_PER_MIN = 600;
const PUBLIC_MCP_NOTFOUND_DISTINCT_PER_MIN = 60;
const MAX_TRACKED_CLAIM_IPS = 4_096;
const MAX_TRACKED_MCP_MISS_TARGETS = 128;
const KNOWN_MCP_ACCOUNT_TTL_MS = 15 * 60_000;
const claimRateByIp = new Map<string, { windowStart: number; count: number }>();
const aggregateRouteRateByIp = new Map<string, { windowStart: number; count: number }>();
const targetRouteRateByKey = new Map<string, { windowStart: number; count: number }>();
const mcpNotFoundByIp = new Map<string, { windowStart: number; targets: Set<string> }>();
const knownMcpAccounts = new Map<string, number>();

const IPV6_HEXTET = /^[0-9a-f]{1,4}$/;
const IPV4_DOTTED = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function normalizeQuotaIp(address: string): string {
  const bare = address.trim().toLowerCase().split("%")[0]!;
  if (!bare.includes(":")) return bare;
  const halves = bare.split("::");
  if (halves.length > 2) return bare;
  const split = (part: string): string[] => (part ? part.split(":") : []);
  const head = split(halves[0]!);
  const tail = halves.length === 2 ? split(halves[1]!) : [];
  const last = halves.length === 2 ? tail : head;
  const dotted = last.length ? IPV4_DOTTED.exec(last[last.length - 1]!) : null;
  const trailing: number[] = [];
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return bare;
    last.pop();
    trailing.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
  }
  const written = head.length + tail.length + trailing.length;
  const missing = 8 - written;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return bare;
  const parts = [...head, ...new Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!parts.every((part) => IPV6_HEXTET.test(part))) return bare;
  const groups = [...parts.map((part) => parseInt(part, 16)), ...trailing];
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

function sweepExpiredEntries<T extends { windowStart: number }>(map: Map<string, T>, now: number): void {
  for (const [key, entry] of map) {
    if (now < entry.windowStart || now - entry.windowStart >= CLAIM_RATE_WINDOW_MS) {
      map.delete(key);
    }
  }
}

/** Test hook: clear in-isolate `/claim` and public-route rate-limit buckets. */
export function resetTunnelClaimRateLimitsForTests(): void {
  claimRateByIp.clear();
  aggregateRouteRateByIp.clear();
  targetRouteRateByKey.clear();
  mcpNotFoundByIp.clear();
  knownMcpAccounts.clear();
}

function isKnownMcpAccount(accountKey: string, now = Date.now()): boolean {
  const canonical = accountKey.toLowerCase();
  const exp = knownMcpAccounts.get(canonical);
  if (exp == null) return false;
  if (now >= exp) {
    knownMcpAccounts.delete(canonical);
    return false;
  }
  return true;
}

function markKnownMcpAccount(accountKey: string, now = Date.now()): void {
  const canonical = accountKey.toLowerCase();
  if (knownMcpAccounts.has(canonical)) knownMcpAccounts.delete(canonical);
  if (knownMcpAccounts.size >= MAX_CACHED_ENDPOINTS) {
    for (const [k, exp] of knownMcpAccounts) {
      if (now >= exp) knownMcpAccounts.delete(k);
    }
    if (knownMcpAccounts.size >= MAX_CACHED_ENDPOINTS) {
      const oldest = knownMcpAccounts.keys().next();
      if (!oldest.done) knownMcpAccounts.delete(oldest.value);
    }
  }
  knownMcpAccounts.set(canonical, now + KNOWN_MCP_ACCOUNT_TTL_MS);
}

function admitBucketKey(
  map: Map<string, { windowStart: number; count: number }>,
  key: string,
  limit: number,
  now = Date.now(),
): boolean {
  let entry = map.get(key);
  if (!entry || now < entry.windowStart || now - entry.windowStart >= CLAIM_RATE_WINDOW_MS) {
    if (entry) map.delete(key);
    if (map.size >= MAX_TRACKED_CLAIM_IPS) {
      sweepExpiredEntries(map, now);
      if (map.size >= MAX_TRACKED_CLAIM_IPS) {
        const oldest = map.keys().next();
        if (!oldest.done) map.delete(oldest.value);
      }
    }
    entry = { windowStart: now, count: 0 };
    map.set(key, entry);
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

function admitPublicRouteByIp(
  request: Request,
  bucket: "tunnel" | "expo" | "mcp" | "mcp-account",
  limit: number,
  targetKey?: string,
): boolean {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!rawIp) return true;
  const ip = normalizeQuotaIp(rawIp);
  if (targetKey) {
    return admitBucketKey(targetRouteRateByKey, `${bucket}:${ip}:${targetKey.toLowerCase()}`, limit);
  }
  return admitBucketKey(aggregateRouteRateByIp, `${bucket}:${ip}`, limit);
}

function isMcpNotFoundThrottled(request: Request, now = Date.now()): boolean {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!rawIp) return false;
  const ip = normalizeQuotaIp(rawIp);
  const entry = mcpNotFoundByIp.get(ip);
  if (!entry) return false;
  if (now < entry.windowStart || now - entry.windowStart >= CLAIM_RATE_WINDOW_MS) {
    mcpNotFoundByIp.delete(ip);
    return false;
  }
  return entry.targets.size >= PUBLIC_MCP_NOTFOUND_DISTINCT_PER_MIN;
}

function noteMcpNotFound(request: Request, targetKey: string, now = Date.now()): void {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!rawIp) return;
  const ip = normalizeQuotaIp(rawIp);
  let entry = mcpNotFoundByIp.get(ip);
  if (!entry || now < entry.windowStart || now - entry.windowStart >= CLAIM_RATE_WINDOW_MS) {
    if (entry) mcpNotFoundByIp.delete(ip);
    if (mcpNotFoundByIp.size >= MAX_TRACKED_CLAIM_IPS) {
      sweepExpiredEntries(mcpNotFoundByIp, now);
      if (mcpNotFoundByIp.size >= MAX_TRACKED_CLAIM_IPS) {
        const oldest = mcpNotFoundByIp.keys().next();
        if (!oldest.done) mcpNotFoundByIp.delete(oldest.value);
      }
    }
    entry = { windowStart: now, targets: new Set<string>() };
    mcpNotFoundByIp.set(ip, entry);
  }
  if (entry.targets.size < MAX_TRACKED_MCP_MISS_TARGETS) {
    entry.targets.add(targetKey.toLowerCase());
  }
}

function admitClaimByIp(request: Request, env: TunnelRelayEnv): boolean {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!rawIp) return true;
  const parsed = Number(env.CLAIM_RATE_LIMIT_PER_MIN);
  const limit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_CLAIM_RATE_LIMIT_PER_MIN;
  return admitBucketKey(claimRateByIp, normalizeQuotaIp(rawIp), limit);
}

/**
 * Durable Objects restart under Cloudflare now and then ("storage is no longer
 * accessible", "instance is no longer active", "internal error; reference =
 * …"). A request that can be sent twice gets one more try on a fresh stub
 * (`fetchDurableObject`); anything still failing, including every WebSocket
 * upgrade, is answered 503 with Retry-After instead of an unhandled 500. The
 * brain's control socket and the phone both reconnect on a failed upgrade with
 * their usual backoff, whatever its status.
 */
export async function handleRequest(request: Request, env: TunnelRelayEnv, ctx?: WaitUntil): Promise<Response> {
  try {
    return await routeRequest(request, env, ctx);
  } catch (error) {
    const kind = cloudflareTransientKind(error);
    if (!kind) throw error;
    const url = new URL(request.url);
    logCloudflareTransient("ade-tunnel-relay", kind, scrubString(url.pathname), error);
    const mcp = isMcpRoute(routeTunnelPath(url.pathname) ?? routeMcpPath(url));
    return transientUnavailableResponse(mcp ? MCP_CORS_HEADERS : {});
  }
}

async function routeRequest(request: Request, env: TunnelRelayEnv, ctx?: WaitUntil): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    const { id, tag, timestamp } = env.CF_VERSION_METADATA;
    return jsonResponse({
      ok: true,
      service: "ade-tunnel-relay",
      protocolVersion: 2,
      workerVersion: { id, tag, timestamp },
    });
  }

  const route = routeTunnelPath(url.pathname) ?? routeMcpPath(url);
  if (!route) return textResponse("not found", 404);
  // Strip any client-supplied internal guest admission header before routing.
  if (request.headers.has(GUEST_ADMISSION_HEADER)) {
    const headers = new Headers(request.headers);
    headers.delete(GUEST_ADMISSION_HEADER);
    request = new Request(request, { headers });
  }
  if (route.kind === "guest") {
    if (!admitPublicRouteByIp(request, "tunnel", PUBLIC_TUNNEL_RATE_LIMIT_PER_MIN)) {
      logTunnel("public_route_rate_limited", { kind: route.kind });
      return jsonResponse(
        { ok: false, error: "rate limited" },
        { status: 429, headers: { "retry-after": "60" } },
      );
    }
    const secret = env.GUEST_RELAY_ADMISSION_SECRET?.trim();
    if (!secret) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") tunnelFailure("guest_unconfigured");
      return textResponse("guest relay not configured", 503);
    }
    const admitted = await openGuestRelayToken(secret, route.token);
    if (!admitted || !validKey(admitted.mk)) {
      logTunnel("guest_token_rejected", { reason: admitted ? "invalid_machine_key" : "invalid_or_expired" });
      return textResponse("forbidden", 403);
    }
    // Rewrite to `/connect/<machineKey>`, keeping only `ready` and `cid` query
    // params (never `waitMs`, `kind`, or `path`) and tagging as guest.
    const forwardedUrl = new URL(request.url);
    forwardedUrl.pathname = `/connect/${encodeURIComponent(admitted.mk)}`;
    const nextSearch = new URLSearchParams();
    const ready = url.searchParams.get("ready");
    if (ready) nextSearch.set("ready", ready);
    const cid = url.searchParams.get("cid");
    if (cid) nextSearch.set("cid", cid);
    forwardedUrl.search = nextSearch.toString() ? `?${nextSearch.toString()}` : "";
    const headers = new Headers(request.headers);
    headers.set(GUEST_ADMISSION_HEADER, admitted.g);
    // Pass the original `request` as the init base so Cloudflare Workers preserves
    // the caller's WebSocket upgrade across the URL rewrite and header tag.
    const guestRequest = new Request(forwardedUrl.toString(), new Request(request, { headers }));
    const id = env.TUNNEL.idFromName(admitted.mk);
    return await fetchDurableObject(() => env.TUNNEL.get(id), guestRequest, {});
  }
  if (isMcpRoute(route) && request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
  }
  // The mount header is the Worker's own; a client's copy never goes further.
  if (isMcpRoute(route) && request.headers.has(MCP_MOUNT_HEADER)) {
    const headers = new Headers(request.headers);
    headers.delete(MCP_MOUNT_HEADER);
    request = new Request(request, { headers });
  }
  // A brain's redirect goes back to the client as is. An incoming request is
  // already `manual`; one built inside the Worker (or a test) defaults to
  // `follow`, which would follow the redirect here instead.
  if (isMcpRoute(route) && request.redirect !== "manual") {
    request = new Request(request, { redirect: "manual" });
  }
  if (route.kind === "mcp-account") {
    const knownAccount = isKnownMcpAccount(route.accountKey);
    if (
      (!knownAccount && isMcpNotFoundThrottled(request))
      || !admitPublicRouteByIp(request, "mcp-account", PUBLIC_MCP_TARGET_RATE_LIMIT_PER_MIN, route.accountKey)
    ) {
      logTunnel("public_route_rate_limited", { kind: route.kind });
      return mcpErrorResponse(429, "rate_limited", "Too many requests. Try again shortly.", { "retry-after": "60" });
    }
    const response = await handleAccountMcp(request, env, route.accountKey, ctx);
    if (response.status === 404) noteMcpNotFound(request, `a:${route.accountKey}`);
    else if (response.status !== 400 && response.status !== 405 && response.status !== 413) {
      markKnownMcpAccount(route.accountKey);
    }
    return response;
  }
  if (route.kind === "mcp") {
    const canonicalKey = route.machineKey.toLowerCase();
    const knownEndpoint = endpointCache.has(canonicalKey) || endpointCache.has(route.machineKey);
    if (
      (!knownEndpoint && isMcpNotFoundThrottled(request))
      || !admitPublicRouteByIp(request, "mcp", PUBLIC_MCP_TARGET_RATE_LIMIT_PER_MIN, route.machineKey)
    ) {
      logTunnel("public_route_rate_limited", { kind: route.kind });
      return mcpErrorResponse(429, "rate_limited", "Too many requests. Try again shortly.", { "retry-after": "60" });
    }
    const machineKey = await resolveMcpEndpoint(env, route.machineKey);
    if (!machineKey) {
      noteMcpNotFound(request, `m:${route.machineKey}`);
      return mcpErrorResponse(404, "ade_mcp_off", MCP_MACHINE_OFF_DESCRIPTION);
    }
    // An MCP call is forwarded to the brain and may run a tool or open a
    // stream, whatever its method: never sent twice.
    const id = env.TUNNEL.idFromName(machineKey);
    return withoutLostHeader(await fetchDurableObject(() => env.TUNNEL.get(id), request, { retry: "never" }));
  }

  // Rate-limit unauthenticated `/machines/:key/claim` by client IP before touching
  // Durable Objects so an internet caller cannot mint unbounded SQLite DO instances.
  if (route.kind === "claim" && !admitClaimByIp(request, env)) {
    logTunnel("claim_rate_limited", { machineKeyPrefix: route.machineKey.slice(0, 8) });
    return jsonResponse(
      { ok: false, error: "rate limited" },
      { status: 429, headers: { "retry-after": "60" } },
    );
  }
  if ((route.kind === "prewarm" || route.kind === "connect") && !admitPublicRouteByIp(request, "tunnel", PUBLIC_TUNNEL_RATE_LIMIT_PER_MIN)) {
    logTunnel("public_route_rate_limited", { kind: route.kind, machineKeyPrefix: route.machineKey.slice(0, 8) });
    return jsonResponse(
      { ok: false, error: "rate limited" },
      { status: 429, headers: { "retry-after": "60" } },
    );
  }
  if (
    route.kind === "expo"
    && (
      !admitPublicRouteByIp(request, "expo", PUBLIC_EXPO_AGGREGATE_RATE_LIMIT_PER_MIN)
      || !admitPublicRouteByIp(request, "expo", PUBLIC_EXPO_RATE_LIMIT_PER_MIN, route.machineKey)
    )
  ) {
    logTunnel("public_route_rate_limited", { kind: route.kind, machineKeyPrefix: route.machineKey.slice(0, 8) });
    return jsonResponse(
      { ok: false, error: "rate limited" },
      { status: 429, headers: { "retry-after": "60" } },
    );
  }

  // Every route is scoped to a single machine → a single Durable Object
  // instance. The DO owns the claim secret, signature verification, and the
  // per-connection socket pairing; the worker is a thin, stateless router.
  const id = env.TUNNEL.idFromName(route.machineKey);
  // Only the machine's own routes may influence placement — a travelling phone
  // must never drag a machine's object across the planet.
  const locationHint = route.kind === "claim" || route.kind === "host"
    ? locationHintForGeo((request as { cf?: RequestPlacementGeo | null }).cf)
    : undefined;
  // A claim stores the secret first-writer-wins, so sending it twice is safe.
  return await fetchDurableObject(
    () => (locationHint ? env.TUNNEL.get(id, { locationHint }) : env.TUNNEL.get(id)),
    request,
    route.kind === "claim" ? { retry: "replayable" } : route.kind === "expo" ? { retry: "never" } : {},
  );
}

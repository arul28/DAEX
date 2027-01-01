// Its own module, apart from `./account`: the sign-in page builds the account
// namespace, and this one needs the Activity relay and the scout registry, which
// bring the settings manifest, the MCP catalogue and the model registry. Only
// the signed-in adapters import it.

import type { BrowserAccountClient } from "../account/client";
import { webAccountCloudApi } from "../account/cloudApi";
import { ACCOUNT_SCOPE_ALL, splitAccountDeviceSettingKey } from "../../../shared/accountSettingsScope";
import { ANNOUNCEMENTS_SEEN_SETTING_KEY } from "../../../shared/announcementsSeen";
import { machineChecksKeyFromSetting, readMachineChecksSetting } from "../../../shared/machineChecksTrust";
import { CloudApiError } from "../../../shared/cloudApiClient";
import { CLOUD_MACHINE_KEY_METADATA } from "../../../shared/cloudMachineOfInstance";
import type { AdapterInfra } from "./types";
import type { AccountSettingRow } from "../../../shared/types/accountSettings";
import { relayBaseUrl } from "./attention";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import { BRAND } from "../../../shared/brand";
import { BOTS_LIMIT_CODE, BOTS_LIMIT_SENTENCE } from "../../../main/services/bots/botRegistryWrites";

/** A failed account settings call: the caller keeps its local copy. Method and status only, never a key or a value. */
function reportRelayFailure(method: string, status: number, error?: unknown): void {
  console.warn("[cloud] account settings call failed", method, status, error instanceof Error ? error.message : "");
  forwardSignalToSentry("web.account_settings_relay_failed", { method, status }, `account_settings_relay_failed:${method}`, "info");
}

/**
 * Pages one settings read follows at most (the relay serves 1,000 rows a page).
 * Live rows cap at 5,000, but GET also includes retained tombstones, so allow
 * ample pages for accounts with long deletion histories.
 */
const SETTINGS_MAX_PAGES = 25;
/** Maximum items in one batched PUT (matches `MAX_SETTINGS_PER_WRITE` in push-relay). */
const SETTINGS_MAX_BATCH = 200;
/**
 * How long a successful per-scope settings read is reused in memory.
 *
 * Multiple hooks hydrate on boot and on `onChanged` (settings sync, quick slots,
 * scouts, machine placement, fast mode, GitHub connect mode, etc.). Reusing a
 * recent read — and patching it in place on writes — collapses boot storms
 * from 10-100+ identical GETs down to 1 while still letting the 30 s periodic
 * poll read fresh changes from other devices.
 */
const SETTINGS_CACHE_TTL_MS = 15_000;
/** This browser's writer id in the account settings rows. */
const WEB_SETTINGS_DEVICE_ID = "ade-web";

type RelaySettingsPage = { ok?: boolean; settings?: unknown; truncated?: boolean; cursor?: string | null };
type RelayBatchItemResult = { status?: unknown; reason?: unknown; row?: unknown; current?: unknown; updatedAt?: unknown };
type RelayWriteResponse = { ok?: boolean; updatedAt?: unknown; results?: unknown };
type SessionLease = NonNullable<ReturnType<BrowserAccountClient["captureSessionLease"]>>;
type ScopeCacheEntry = { lease: SessionLease; rows: AccountSettingRow[]; fetchedAtMs: number; order: number };
type SharedAccountSettingsCache = {
  scopeCache: Map<string, ScopeCacheEntry>;
  inFlightLists: Map<string, { generation: number; lease: SessionLease; joinFresh: boolean; retryAfterWrite: boolean; promise: Promise<AccountSettingRow[] | null> }>;
  generation: number;
  readOrder: number;
  writesInFlight: Set<{ lease: SessionLease; done: Promise<void> }>;
  failedKeys: Set<string>;
};

// One in-memory read cache per `BrowserAccountClient`, shared across the
// federated adapter and any per-machine adapter created for the same session.
const sharedCaches = new WeakMap<BrowserAccountClient, SharedAccountSettingsCache>();

function getSharedCache(accountClient?: BrowserAccountClient): SharedAccountSettingsCache {
  const existing = accountClient && sharedCaches.get(accountClient);
  if (existing) return existing;
  const cache: SharedAccountSettingsCache = {
    scopeCache: new Map(), inFlightLists: new Map(), generation: 0, readOrder: 0, writesInFlight: new Set(), failedKeys: new Set(),
  };
  if (accountClient) sharedCaches.set(accountClient, cache);
  return cache;
}

function settingRowOf(value: unknown): AccountSettingRow | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.scope !== "string" || typeof row.key !== "string" || typeof row.updatedAt !== "string") return null;
  if (row.deleted === true) return null;
  return {
    scope: row.scope,
    key: row.key,
    value: row.value,
    updatedAt: row.updatedAt,
    changedAt: typeof row.changedAt === "string" ? row.changedAt : null,
    writerDeviceId: typeof row.writerDeviceId === "string" ? row.writerDeviceId : null,
  };
}

/**
 * The account settings store on the web: the push relay's
 * `/attention/account/settings` route with this browser's account token.
 * Account settings hold no secret (secrets live in the vault, which the
 * relay refuses to a browser), so the relay lets the web read and write them.
 *
 * - A signed-out browser, or a relay that fails, answers `unavailable`, the
 *   answer every caller already handles by keeping its local copy.
 * - The "What's new" seen pages (`announcementSeenSync.ts`) stay on the
 *   connected computer's brain while one is connected: its write is a union,
 *   never a replace. With no computer, they go to the relay like the rest.
 */
export function createAccountSettingsNamespace(
  infra?: Pick<AdapterInfra, "commands" | "events">,
  accountClient?: BrowserAccountClient,
): NonNullable<Window["ade"]["accountSettings"]> {
  const unavailable = {
    ok: false as const,
    unavailable: true as const,
    message: `Your ${BRAND.NAME} account settings didn't load. Try again.`,
  };
  const accountChanged = {
    ok: false as const,
    rejected: true as const,
    message: `Your signed-in ${BRAND.NAME} account changed. Try again.`,
  };
  const isSeenKey = (args: { scope: string; key: string }) =>
    args.scope === ACCOUNT_SCOPE_ALL && args.key === ANNOUNCEMENTS_SEEN_SETTING_KEY;
  const brainServesSeen = () => Boolean(infra?.commands.hasAction("announcements.getSeen"));
  const changed = new Set<() => void>();
  let offProject: (() => void) | null = null;

  const captureWriteLease = (
    expectedAccountUserId?: string | null,
  ): { ok: true; lease: SessionLease } | { ok: false; outcome: WriteOutcome } => {
    if (!accountClient) return { ok: false, outcome: unavailable };
    const lease = accountClient.captureSessionLease();
    if (!lease) return { ok: false, outcome: unavailable };
    const expected = typeof expectedAccountUserId === "string" ? expectedAccountUserId.trim() : "";
    if (expected && lease.userId !== expected) return { ok: false, outcome: accountChanged };
    return { ok: true, lease };
  };

  /** One relay call with the account token; null when signed out or it failed. `onRefused` hears a 409's `code`. */
  const relay = async (
    method: "GET" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    onRefused?: (code: string) => void,
    pinnedLease?: SessionLease | null,
  ): Promise<Record<string, unknown> | null> => {
    if (!accountClient) return null;
    const lease = pinnedLease ?? accountClient.captureSessionLease();
    if (!lease || !accountClient.isSessionLeaseCurrent(lease)) return null;
    const once = async (forceRefresh: boolean) => {
      const token = await accountClient.getAccessToken({ forceRefresh });
      if (!accountClient.isSessionLeaseCurrent(lease)) return null;
      return await fetch(`${relayBaseUrl()}${path}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
      });
    };
    try {
      let response = await once(false);
      if (response?.status === 401) response = await once(true);
      // No response: the session changed during the call, which is not a failure.
      if (!response) return null;
      if (!response.ok) {
        if (response.status === 409 && onRefused) {
          const refusal = await response.json().catch(() => null) as Record<string, unknown> | null;
          if (typeof refusal?.code === "string") onRefused(refusal.code);
        }
        reportRelayFailure(method, response.status);
        return null;
      }
      const parsed = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!parsed || parsed.ok === false) {
        reportRelayFailure(method, response.status);
        return null;
      }
      return parsed;
    } catch (error) {
      reportRelayFailure(method, 0, error);
      return null;
    }
  };

  type WriteOutcome = Awaited<ReturnType<NonNullable<Window["ade"]["accountSettings"]>["set"]>>;
  type QueuedWrite = {
    scope: string;
    key: string;
    value: unknown;
    changedAt: string;
    ifRevision?: string;
    lease: SessionLease;
    resolves: Array<(result: WriteOutcome) => void>;
  };

  const cache = getSharedCache(accountClient);
  const { scopeCache, inFlightLists } = cache;

  // All adapters share rows. A write on another adapter fences reads for
  // this session, but a previous account's pending write must not fence them.
  const beginWrite = (lease: SessionLease) => {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const write = { lease, done };
    cache.writesInFlight.add(write);
    cache.generation++;
    return () => {
      cache.writesInFlight.delete(write);
      if (accountClient?.isSessionLeaseCurrent(lease)) cache.generation++;
      finish();
    };
  };

  const waitForWrites = async (lease: SessionLease): Promise<void> => {
    while (accountClient?.isSessionLeaseCurrent(lease)) {
      const active = Array.from(cache.writesInFlight).filter((write) => accountClient.isSessionLeaseCurrent(write.lease));
      if (active.length === 0) return;
      await Promise.all(active.map((write) => write.done));
    }
  };

  const clearCache = () => {
    cache.generation += 1;
    scopeCache.clear();
    inFlightLists.clear();
    cache.failedKeys.clear();
  };

  const isFresh = (entry: ScopeCacheEntry | undefined, nowMs: number): entry is ScopeCacheEntry =>
    Boolean(
      entry
      && accountClient?.isSessionLeaseCurrent(entry.lease)
      && nowMs - entry.fetchedAtMs < SETTINGS_CACHE_TTL_MS,
    );

  const patchCachedRow = (lease: SessionLease, row: AccountSettingRow) => {
    if (!accountClient?.isSessionLeaseCurrent(lease)) return;
    for (const cacheKey of [row.scope, ""]) {
      const existing = scopeCache.get(cacheKey);
      if (!existing || !accountClient.isSessionLeaseCurrent(existing.lease)) continue;
      const next = existing.rows.filter((candidate) => !(candidate.scope === row.scope && candidate.key === row.key));
      next.push(row);
      // Preserve the original fetchedAtMs so local writes cannot starve the next remote poll.
      scopeCache.set(cacheKey, { ...existing, rows: next });
    }
  };

  const deleteCachedRow = (lease: SessionLease, scope: string, key: string) => {
    if (!accountClient?.isSessionLeaseCurrent(lease)) return;
    for (const cacheKey of [scope, ""]) {
      const existing = scopeCache.get(cacheKey);
      if (!existing || !accountClient.isSessionLeaseCurrent(existing.lease)) continue;
      const next = existing.rows.filter((candidate) => !(candidate.scope === scope && candidate.key === key));
      scopeCache.set(cacheKey, { ...existing, rows: next });
    }
  };

  // A scoped read replaces that scope in the combined snapshot (including
  // removals), without extending its TTL. A combined read replaces all older
  // scopes. Merge by request order because either response can arrive first.
  const rememberRows = (key: string, entry: ScopeCacheEntry): AccountSettingRow[] => {
    const replaceScope = (rows: AccountSettingRow[], scope: string, next: AccountSettingRow[]) =>
      rows.filter((row) => row.scope !== scope).concat(next);
    const combined = scopeCache.get("");
    if (combined && accountClient?.isSessionLeaseCurrent(combined.lease) && combined.order > entry.order) {
      return key ? combined.rows.filter((row) => row.scope === key) : combined.rows;
    }
    if (key) {
      if (combined && accountClient?.isSessionLeaseCurrent(combined.lease)) {
        combined.rows = replaceScope(combined.rows, key, entry.rows);
      }
    } else {
      for (const [scope, scoped] of scopeCache) {
        if (!scope) continue;
        if (scoped.order > entry.order && accountClient?.isSessionLeaseCurrent(scoped.lease)) {
          entry.rows = replaceScope(entry.rows, scope, scoped.rows);
        } else {
          scopeCache.delete(scope);
        }
      }
      cache.failedKeys.clear();
    }
    scopeCache.set(key, entry);
    return entry.rows;
  };

  const listRows = async (scope: string | null | undefined, fresh = false): Promise<AccountSettingRow[] | null> => {
    if (!accountClient) return null;
    const lease = accountClient.captureSessionLease();
    if (!lease) {
      clearCache();
      return null;
    }
    const cacheKey = scope ?? "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if ((fresh || attempt > 0) && cache.writesInFlight.size > 0) {
        await waitForWrites(lease);
        if (!accountClient.isSessionLeaseCurrent(lease)) return null;
      }
      const nowMs = Date.now();
      const cached = scopeCache.get(cacheKey);
      if (!fresh && isFresh(cached, nowMs)) return cached.rows;
      if (!fresh && cacheKey) {
        const allCached = scopeCache.get("");
        if (isFresh(allCached, nowMs)) return allCached.rows.filter((row) => row.scope === scope);
      }
      const inFlight = inFlightLists.get(cacheKey);
      if (inFlight && (!fresh || inFlight.joinFresh) && inFlight.generation === cache.generation && accountClient.isSessionLeaseCurrent(inFlight.lease)) {
        const joined = await inFlight.promise;
        if (joined !== null || !inFlight.retryAfterWrite) return joined;
        continue;
      }

      const genAtStart = cache.generation;
      const order = ++cache.readOrder;
      const startedDuringWrite = Array.from(cache.writesInFlight).some((write) => accountClient.isSessionLeaseCurrent(write.lease));
      const request = async (): Promise<AccountSettingRow[] | null> => {
        if (fresh) {
          await waitForWrites(lease);
          if (!accountClient.isSessionLeaseCurrent(lease)) return null;
          if (startedDuringWrite || cache.generation !== genAtStart) {
            entry.retryAfterWrite = true;
            return null;
          }
        }
        const rows: AccountSettingRow[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < SETTINGS_MAX_PAGES; page += 1) {
          const query = new URLSearchParams();
          if (scope) query.set("scope", scope);
          if (cursor) query.set("since", cursor);
          const suffix = query.toString() ? `?${query.toString()}` : "";
          const answer = await relay("GET", `/attention/account/settings${suffix}`, undefined, undefined, lease) as RelaySettingsPage | null;
          if (!accountClient.isSessionLeaseCurrent(lease)) return null;
          if (!answer || !Array.isArray(answer.settings)) {
            if (inFlightLists.get(cacheKey) === entry) cache.failedKeys.add(cacheKey);
            return null;
          }
          for (const value of answer.settings) {
            const row = settingRowOf(value);
            if (row) rows.push(row);
          }
          if (!answer.truncated) break;
          // A partial snapshot cannot establish that a setting or tombstone is absent.
          if (!answer.cursor || answer.cursor === cursor || page + 1 === SETTINGS_MAX_PAGES) {
            reportRelayFailure("GET", 200, new Error("Incomplete account settings page"));
            return fresh ? null : rows;
          }
          cursor = answer.cursor;
        }
        if (startedDuringWrite || cache.generation !== genAtStart) {
          if (fresh) {
            entry.retryAfterWrite = true;
            return null;
          }
          return rows;
        }
        // A preflight superseded by another GET must not overwrite a newer snapshot,
        // but must not discard a valid 200 OK if the superseding read failed.
        const latest = inFlightLists.get(cacheKey);
        if (latest !== entry) {
          if (latest && latest.generation === genAtStart && accountClient.isSessionLeaseCurrent(latest.lease)) {
            const latestRows = await latest.promise;
            if (latestRows !== null) return latestRows;
            if (latest.retryAfterWrite) {
              entry.retryAfterWrite = true;
              return null;
            }
          }
          const newer = scopeCache.get(cacheKey);
          if (isFresh(newer, Date.now()) && newer.order > order) return newer.rows;
          if (!accountClient.isSessionLeaseCurrent(lease)) return null;
          if (cache.generation !== genAtStart) {
            if (fresh) {
              entry.retryAfterWrite = true;
              return null;
            }
            return rows;
          }
        }
        cache.failedKeys.delete(cacheKey);
        return rememberRows(cacheKey, { lease, rows, order, fetchedAtMs: Date.now() });
      };
      // A bulk edit can share one fresh snapshot until the request starts.
      const entry = {
        generation: genAtStart,
        lease,
        joinFresh: fresh,
        retryAfterWrite: false,
        promise: Promise.resolve().then(() => {
          entry.joinFresh = false;
          return request();
        }),
      };
      inFlightLists.set(cacheKey, entry);
      let result: AccountSettingRow[] | null;
      try {
        result = await entry.promise;
      } finally {
        if (inFlightLists.get(cacheKey) === entry) inFlightLists.delete(cacheKey);
      }
      if (result !== null || !entry.retryAfterWrite || !accountClient.isSessionLeaseCurrent(lease)) return result;
    }
    return null;
  };

  /** Key-targeted fresh read (`?key=`), falling back to filtered pagination on older relays that ignore `key`. */
  const readFreshKey = async (scope: string | null | undefined, key: string): Promise<AccountSettingRow[] | null> => {
    if (!accountClient) return null;
    const lease = accountClient.captureSessionLease();
    if (!lease) {
      clearCache();
      return null;
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await waitForWrites(lease);
      if (!accountClient.isSessionLeaseCurrent(lease)) return null;
      const genAtStart = cache.generation;
      const rows: AccountSettingRow[] = [];
      let cursor: string | null = null;
      let complete = true;
      for (let page = 0; page < SETTINGS_MAX_PAGES; page += 1) {
        const query = new URLSearchParams();
        if (scope) query.set("scope", scope);
        query.set("key", key);
        if (cursor) query.set("since", cursor);
        const answer = await relay("GET", `/attention/account/settings?${query.toString()}`, undefined, undefined, lease) as RelaySettingsPage | null;
        if (!accountClient.isSessionLeaseCurrent(lease)) return null;
        if (!answer || !Array.isArray(answer.settings)) return null;
        for (const value of answer.settings) {
          const row = settingRowOf(value);
          if (row && row.key === key && (!scope || row.scope === scope)) rows.push(row);
        }
        if (!answer.truncated) break;
        if (!answer.cursor || answer.cursor === cursor || page + 1 === SETTINGS_MAX_PAGES) {
          reportRelayFailure("GET", 200, new Error("Incomplete account settings page"));
          complete = false;
          break;
        }
        cursor = answer.cursor;
      }
      if (!complete) return null;
      if (cache.generation !== genAtStart) continue;
      return rows;
    }
    return null;
  };

  const notify = () => {
    for (const listener of changed) {
      try {
        listener();
      } catch {
        // One listener's failure is its own.
      }
    }
  };

  // Coalesce same-tick writes (for example the initial preference seed on first
  // sign-in) into a single batched PUT, then notify listeners once after the
  // in-memory cache has been updated with the written rows.
  let pendingWrites: QueuedWrite[] = [];
  let flushScheduled = false;

  const flushWrites = async () => {
    flushScheduled = false;
    const drained = pendingWrites;
    pendingWrites = [];
    if (drained.length === 0) return;

    // Deduplicate unconditional writes to the same (lease, scope, key) in one
    // microtask, keeping the last value without merging across account sessions.
    // Conditional (`ifRevision`) writes are never coalesced so each caller's
    // precondition is checked atomically against the server.
    const byTarget = new Map<string, QueuedWrite>();
    const items: QueuedWrite[] = [];
    for (const item of drained) {
      if (!accountClient?.isSessionLeaseCurrent(item.lease)) {
        for (const resolve of item.resolves) resolve(accountChanged);
        continue;
      }
      const targetKey = `${item.lease.generation}\u0000${item.lease.userId}\u0000${item.scope}\u0000${item.key}`;
      if (item.ifRevision !== undefined) {
        byTarget.delete(targetKey);
        items.push({ ...item, resolves: [...item.resolves] });
        continue;
      }
      const existing = byTarget.get(targetKey);
      if (existing) {
        existing.value = item.value;
        existing.changedAt = item.changedAt;
        existing.resolves.push(...item.resolves);
      } else {
        const queued = { ...item, resolves: [...item.resolves] };
        byTarget.set(targetKey, queued);
        items.push(queued);
      }
    }
    let anyCacheChanged = false;

    for (let offset = 0; offset < items.length; offset += SETTINGS_MAX_BATCH) {
      const chunk = items.slice(offset, offset + SETTINGS_MAX_BATCH);
      const lease = chunk[0]!.lease;
      if (!accountClient?.isSessionLeaseCurrent(lease)) {
        for (const item of chunk) for (const resolve of item.resolves) resolve(accountChanged);
        continue;
      }
      const endWrite = beginWrite(lease);
      const sentAt = new Date().toISOString();
      const refusal: { code: string | null } = { code: null };
      const useItemResults = chunk.length > 1 || chunk.some((item) => item.ifRevision !== undefined);
      let answer: RelayWriteResponse | null = null;
      try {
        answer = await relay("PUT", "/attention/account/settings", {
          deviceId: WEB_SETTINGS_DEVICE_ID,
          sentAt,
          ...(useItemResults ? { itemResults: true } : {}),
          settings: chunk.map((item) => ({
            scope: item.scope,
            key: item.key,
            value: item.value,
            changedAt: item.changedAt,
            ...(item.ifRevision !== undefined ? { ifRevision: item.ifRevision } : {}),
          })),
        }, (code) => {
          refusal.code = code;
        }, lease) as RelayWriteResponse | null;
      } finally {
        endWrite();
      }

      if (!accountClient.isSessionLeaseCurrent(lease)) {
        for (const item of chunk) for (const resolve of item.resolves) resolve(accountChanged);
        continue;
      }

      if (!answer) {
        const outcome: WriteOutcome = !useItemResults && refusal.code === BOTS_LIMIT_CODE
          ? { ok: false as const, rejected: true as const, message: BOTS_LIMIT_SENTENCE }
          : unavailable;
        for (const item of chunk) for (const resolve of item.resolves) resolve(outcome);
        continue;
      }

      const updatedAt = typeof answer.updatedAt === "string" && answer.updatedAt ? answer.updatedAt : sentAt;
      const results = useItemResults && Array.isArray(answer.results) ? answer.results as RelayBatchItemResult[] : null;
      for (let index = 0; index < chunk.length; index += 1) {
        const item = chunk[index]!;
        const itemResult = results?.[index];
        if (itemResult?.status === "stale") {
          const currentRow = settingRowOf(itemResult.current);
          const isAbsent = itemResult.current === null
            || (Boolean(itemResult.current) && typeof itemResult.current === "object" && (itemResult.current as { deleted?: unknown }).deleted === true);
          const current = currentRow ?? (isAbsent ? null : undefined);
          // Do not overwrite `scopeCache` or notify subscribers from a conflict
          // response: a delayed conflict can carry an older revision than a
          // newer write already cached by another adapter. Return `current` to
          // the writer so it can merge and retry.
          const outcome: WriteOutcome = {
            ok: false as const,
            rejected: true as const,
            conflict: true as const,
            ...(current !== undefined ? { current } : {}),
            message: "This setting changed on another device. Try again.",
          };
          for (const resolve of item.resolves) resolve(outcome);
          continue;
        }
        if (itemResult?.status === "rejected") {
          // A malformed client write cannot converge by retrying it. Scope
          // this to known contract errors, excluding size and plan limits.
          if (accountClient.isSessionLeaseCurrent(lease) && (
            itemResult.reason === "invalid setting" || itemResult.reason === "invalid scope"
            || itemResult.reason === "invalid key" || itemResult.reason === "no value" || itemResult.reason === "invalid value"
          )) reportPersistenceFailure("web_settings_write", "invalid_batch_item");
          const outcome: WriteOutcome = itemResult.reason === BOTS_LIMIT_CODE
            ? { ok: false as const, rejected: true as const, message: BOTS_LIMIT_SENTENCE }
            : unavailable;
          for (const resolve of item.resolves) resolve(outcome);
          continue;
        }
        const rowUpdatedAt = typeof itemResult?.updatedAt === "string" && itemResult.updatedAt
          ? itemResult.updatedAt
          : updatedAt;
        const storedRow = settingRowOf(itemResult?.row) ?? {
          scope: item.scope,
          key: item.key,
          value: item.value,
          updatedAt: rowUpdatedAt,
          changedAt: item.changedAt,
          writerDeviceId: WEB_SETTINGS_DEVICE_ID,
        };
        patchCachedRow(lease, storedRow);
        anyCacheChanged = true;
        for (const resolve of item.resolves) resolve({ ok: true as const, value: null });
      }
    }

    if (anyCacheChanged) notify();
  };

  /**
   * Mirrors the desktop brain's `assertNotCloudChecksKey` contract on hosted web:
   * refuses `machine.checks-allowed.*` writes outside `all`, refuses DAEX Cloud
   * computers, and fails closed when directory or Cloud verification cannot run.
   */
  const verifyMachineChecksWrite = async (
    scope: string,
    key: string,
    value: unknown,
    isRemove: boolean,
    pinnedLease?: SessionLease | null,
  ): Promise<WriteOutcome | null> => {
    const plainKey = splitAccountDeviceSettingKey(key.trim())?.key ?? key.trim();
    const targetMachineKey = machineChecksKeyFromSetting(plainKey);
    if (!targetMachineKey) return null;
    if (scope !== ACCOUNT_SCOPE_ALL) {
      return { ok: false, rejected: true, message: "Computer checks settings must be saved in the account scope." };
    }
    if (!accountClient) return unavailable;
    const lease = pinnedLease ?? accountClient.captureSessionLease();
    if (!lease) {
      return { ok: false, rejected: true, message: `Sign in to ${BRAND.NAME} to change automatic checks for your computers.` };
    }
    if (!accountClient.isSessionLeaseCurrent(lease)) return accountChanged;
    const cloudApi = typeof accountClient.cloudApiTransport === "function" || "cloudApi" in accountClient
      ? webAccountCloudApi(accountClient)
      : null;
    const [machinesSnapshot, cloudKeys] = await Promise.all([
      typeof accountClient.loadMachines === "function"
        ? accountClient.loadMachines().catch((error: unknown) => {
            reportRelayFailure("GET", 0, error);
            return null;
          })
        : Promise.resolve(null),
      cloudApi
        ? cloudApi.listComputers()
            .then((instances) => {
              const keys = new Set<string>();
              for (const inst of instances) {
                const rawKey = inst.metadata?.[CLOUD_MACHINE_KEY_METADATA]
                  ?? (inst as { machineKey?: string | null }).machineKey;
                const mk = typeof rawKey === "string" ? rawKey.trim().toLowerCase() : "";
                if (mk) keys.add(mk);
              }
              return keys;
            })
            .catch(async (error: unknown) => {
              // Match desktop (`cloudBrainAccess.ts`): a 403/404 from `/cloud/instances`
              // does NOT by itself prove zero Cloud computers; verify via the
              // authoritative `/cloud/bootstrap?instances=0` machine list and fail
              // closed if bootstrap is absent, malformed, or unreachable.
              if (error instanceof CloudApiError && (error.status === 403 || error.status === 404)) {
                try {
                  const bootstrap = await cloudApi.bootstrap({ includeInstances: false });
                  const rows = (bootstrap as { machines?: { machines?: unknown } } | null)?.machines?.machines;
                  if (!Array.isArray(rows)) return null;
                  const keys = new Set<string>();
                  for (const row of rows) {
                    if (!row || typeof row !== "object") continue;
                    const entry = row as { machineKey?: unknown; cloud?: unknown };
                    const mk = typeof entry.machineKey === "string" ? entry.machineKey.trim().toLowerCase() : "";
                    if (mk && entry.cloud && typeof entry.cloud === "object") keys.add(mk);
                  }
                  return keys;
                } catch (bootstrapError: unknown) {
                  reportRelayFailure(
                    "GET",
                    bootstrapError instanceof CloudApiError ? bootstrapError.status : 0,
                    bootstrapError,
                  );
                  return null;
                }
              }
              reportRelayFailure("GET", error instanceof CloudApiError ? error.status : 0, error);
              return null;
            })
        : Promise.resolve(null),
    ]);
    if (!accountClient.isSessionLeaseCurrent(lease)) return accountChanged;
    if (!cloudKeys) {
      return {
        ok: false,
        unavailable: true,
        message: `Couldn't verify whether that computer is a ${BRAND.CLOUD_NAME} computer right now. Try again in a moment.`,
      };
    }
    const lower = targetMachineKey.toLowerCase();
    const dirMachines = machinesSnapshot?.machines ?? null;
    const dirMatch = Array.isArray(dirMachines)
      ? dirMachines.find((m) => m.machineKey.trim().toLowerCase() === lower) ?? null
      : null;
    if (cloudKeys.has(lower) || dirMatch?.cloud != null) {
      return {
        ok: false,
        rejected: true,
        message: `${BRAND.CLOUD_NAME} computers use credits, so agents always ask before running checks there.`,
      };
    }
    const turningOff = isRemove || readMachineChecksSetting(value).allowed === false;
    if (!turningOff && (!machinesSnapshot || !dirMatch)) {
      return {
        ok: false,
        unavailable: true,
        message: `Couldn't verify that computer on your ${BRAND.NAME} account right now. Refresh your computers list and try again.`,
      };
    }
    return null;
  };

  return {
    list: async (args) => {
      if (args?.key && args.fresh) {
        const rows = await readFreshKey(args.scope ?? null, args.key);
        return rows ? { ok: true as const, value: rows } : unavailable;
      }
      const rows = await listRows(args?.scope ?? null, args?.fresh);
      if (!rows) return unavailable;
      return { ok: true as const, value: args?.key ? rows.filter((row) => row.key === args.key) : rows };
    },
    get: async (args) => {
      if (infra && isSeenKey(args) && brainServesSeen()) {
        try {
          const result = await infra.commands.call<{ available?: boolean; value?: unknown }>(
            "announcements.getSeen",
            {},
            { fallback: { available: false }, requireProject: false, authoritative: true, cacheTtlMs: 0 },
          );
          return result?.available ? { ok: true as const, value: result.value } : unavailable;
        } catch {
          return unavailable;
        }
      }
      const rows = await listRows(args.scope, args.fresh);
      if (!rows) return unavailable;
      return { ok: true as const, value: rows.find((row) => row.key === args.key)?.value ?? null };
    },
    set: async (args) => {
      if (infra && isSeenKey(args) && brainServesSeen()) {
        if (args.expectedAccountUserId) {
          const seenLease = captureWriteLease(args.expectedAccountUserId);
          if (!seenLease.ok) return seenLease.outcome;
        }
        try {
          const result = await infra.commands.call<{ ok?: boolean }>(
            "announcements.markSeen",
            { seen: args.value },
            { idempotent: false, requireProject: false, authoritative: true },
          );
          return result?.ok ? { ok: true as const, value: null } : unavailable;
        } catch {
          return unavailable;
        }
      }
      const captured = captureWriteLease(args.expectedAccountUserId);
      if (!captured.ok) return captured.outcome;
      const checksRefusal = await verifyMachineChecksWrite(args.scope, args.key, args.value, false, captured.lease);
      if (checksRefusal) return checksRefusal;
      if (!accountClient?.isSessionLeaseCurrent(captured.lease)) return accountChanged;
      return await new Promise<WriteOutcome>((resolve) => {
        pendingWrites.push({
          scope: args.scope,
          key: args.key,
          value: args.value,
          changedAt: new Date().toISOString(),
          ...(args.ifRevision !== undefined ? { ifRevision: args.ifRevision } : {}),
          lease: captured.lease,
          resolves: [resolve],
        });
        if (!flushScheduled) {
          flushScheduled = true;
          queueMicrotask(() => { void flushWrites(); });
        }
      });
    },
    remove: async (args) => {
      const captured = captureWriteLease(args.expectedAccountUserId);
      if (!captured.ok) return captured.outcome;
      const checksRefusal = await verifyMachineChecksWrite(args.scope, args.key, undefined, true, captured.lease);
      if (checksRefusal) return checksRefusal;
      if (!accountClient?.isSessionLeaseCurrent(captured.lease)) return accountChanged;
      const endWrite = beginWrite(captured.lease);
      let answer: unknown;
      try {
        answer = await relay(
          "DELETE",
          `/attention/account/settings/${encodeURIComponent(args.scope)}/${encodeURIComponent(args.key)}`,
          undefined,
          undefined,
          captured.lease,
        );
      } finally {
        endWrite();
      }
      if (!accountClient?.isSessionLeaseCurrent(captured.lease)) return accountChanged;
      if (!answer) return unavailable;
      deleteCachedRow(captured.lease, args.scope, args.key);
      notify();
      return { ok: true as const, value: null };
    },
    // The relay is the store: there is nothing to push or pull.
    sync: async () => (accountClient?.captureSessionLease() ? { ok: true as const, value: null } : unavailable),
    // A computer can connect after the first read failed: opening a project
    // on it is the moment to read again. A write from this page reads again too.
    onChanged: (cb) => {
      changed.add(cb);
      if (changed.size === 1 && infra) {
        offProject = infra.events.on("projectChanged", () => {
          const nowMs = Date.now();
          let hasFreshEntry = false;
          for (const entry of scopeCache.values()) {
            if (isFresh(entry, nowMs)) {
              hasFreshEntry = true;
              break;
            }
          }
          // Account settings are account-wide, not per-project: keep a warm
          // cache intact across project tab switches and only clear/re-notify
          // when the cache is currently empty/stale or any scope read failed.
          if (cache.failedKeys.size === 0 && hasFreshEntry) return;
          clearCache();
          notify();
        });
      }
      return () => {
        changed.delete(cb);
        if (changed.size === 0 && offProject) {
          offProject();
          offProject = null;
        }
      };
    },
  };
}

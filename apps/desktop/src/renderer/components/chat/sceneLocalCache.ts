import { useSyncExternalStore } from "react";

import { isWebClientMode } from "../../lib/webClientMode";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import { storageErrorCategory } from "../../lib/storageErrorCategory";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountScope, onAccountScope, type AccountScope } from "../../state/accountScopedStorage";

/**
 * Persistent, account-scoped local cache for chat scene stills and measured
 * heights.
 *
 * Why this exists:
 * - Reopening a remote/cloud chat used to wait up to 1.5 s on cross-machine
 *   `listArtifacts` (and still find nothing because remote chats never filed
 *   stills into the local project folder) and booted every scene at a cold
 *   220 px placeholder height.
 * - Even local chats had to wait for a broker listing before knowing whether a
 *   scene had a still or what height it previously settled at.
 *
 * Design:
 * - Hot in-memory LRU maps hydrate asynchronously from IndexedDB on boot so
 *   render-time lookups (`peekLocalSceneStill`, `peekLocalSceneHeight`) are
 *   synchronous O(1) hits (0 ms still display, zero height jump).
 * - Stills are keyed by `(scopeKey, themeKey)` so dark/light theme switches
 *   never flash a mismatched palette.
 * - Strictly account-scoped: signed-in entries are tagged with `userId`, never
 *   restored across accounts, and wiped completely from memory and IndexedDB on
 *   sign-out or account switch via `registerAccountOwnedCache`.
 * - Graceful degradation: if IndexedDB is unavailable, blocked, or exceeds
 *   quota, the hot in-memory mirror keeps working without throwing.
 */

export const SCENE_LOCAL_CACHE_MAX_STILLS = 160;
export const SCENE_LOCAL_CACHE_MAX_STILL_BYTES_TOTAL = 48 * 1024 * 1024;
export const SCENE_LOCAL_CACHE_MAX_STILL_BYTES_SINGLE = 2 * 1024 * 1024;
export const SCENE_LOCAL_CACHE_MAX_HEIGHTS = 1024;
const SCENE_LOCAL_CACHE_WRITE_COALESCE_MS = 300;
const SCENE_LOCAL_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const DB_NAME = "daex-scene-local-cache";
const DB_VERSION = 1;
const ENTRIES_STORE = "entries";

type CachedStillEntry = {
  key: string;
  kind: "still";
  scopeKey: string;
  themeKey: string;
  dataUrl: string;
  accountId: string | null;
  isRemote: boolean;
  bytes: number;
  updatedAtMs: number;
  lastAccessedAtMs: number;
};

type CachedHeightEntry = {
  key: string;
  kind: "height";
  scopeKey: string;
  height: number;
  accountId: string | null;
  isRemote: boolean;
  updatedAtMs: number;
  lastAccessedAtMs: number;
};

type SceneLocalCacheEntry = CachedStillEntry | CachedHeightEntry;

function stillEntryKey(scopeKey: string, themeKey: string): string {
  return `still:${scopeKey}\0${themeKey}`;
}

function heightEntryKey(scopeKey: string): string {
  return `height:${scopeKey}`;
}

/** Insertion-ordered LRU maps (oldest first, newest last). */
const hotStills = new Map<string, CachedStillEntry>();
let hotStillTotalBytes = 0;
const hotHeights = new Map<string, CachedHeightEntry>();

let pendingHydratedEntries: SceneLocalCacheEntry[] | null = null;
const pendingWrites = new Map<string, SceneLocalCacheEntry>();
const pendingDeletes = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight: Promise<void> | null = null;
let cacheGeneration = 0;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let diskDisabled = false;
let hydratedGeneration: number | null = null;
let hydrationInFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Listener errors never break cache updates.
    }
  }
}

export function subscribeSceneLocalCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentAccountOwner(): { kind: "user"; userId: string } | { kind: "signed-out" } | { kind: "unknown" } {
  const scope: AccountScope = accountScope();
  if (typeof scope === "string" && scope.length > 0) return { kind: "user", userId: scope };
  if (scope === null) return { kind: "signed-out" };
  return { kind: "unknown" };
}

function canUseIndexedDb(): boolean {
  return !diskDisabled
    && !isWebClientMode()
    && typeof indexedDB !== "undefined"
    && typeof indexedDB?.open === "function";
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === "QuotaExceededError"
    || name === "NS_ERROR_DOM_QUOTA_REACHED"
    || code === 22
    || code === 1014;
}

function openDatabase(): Promise<IDBDatabase | null> {
  if (!canUseIndexedDb()) return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch {
        diskDisabled = true;
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          db.createObjectStore(ENTRIES_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        diskDisabled = true;
        resolve(null);
      };
      request.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    });
  }
  return dbPromise;
}

function hotStillSet(entry: CachedStillEntry, moveToEnd = true): void {
  const previous = hotStills.get(entry.key);
  if (previous) {
    hotStillTotalBytes -= previous.bytes;
    if (moveToEnd) hotStills.delete(entry.key);
  }
  hotStills.set(entry.key, entry);
  hotStillTotalBytes += entry.bytes;
}

function hotStillDelete(key: string): boolean {
  const previous = hotStills.get(key);
  if (!previous) return false;
  hotStills.delete(key);
  hotStillTotalBytes -= previous.bytes;
  return true;
}

function hotHeightSet(entry: CachedHeightEntry, moveToEnd = true): void {
  if (moveToEnd) hotHeights.delete(entry.key);
  hotHeights.set(entry.key, entry);
}

function enforceStillLru(): string[] {
  if (
    hotStills.size <= SCENE_LOCAL_CACHE_MAX_STILLS
    && hotStillTotalBytes <= SCENE_LOCAL_CACHE_MAX_STILL_BYTES_TOTAL
  ) {
    return [];
  }
  const evicted: string[] = [];
  for (const [key] of hotStills) {
    if (
      hotStills.size <= SCENE_LOCAL_CACHE_MAX_STILLS
      && hotStillTotalBytes <= SCENE_LOCAL_CACHE_MAX_STILL_BYTES_TOTAL
    ) {
      break;
    }
    hotStillDelete(key);
    evicted.push(key);
  }
  return evicted;
}

function enforceHeightLru(): string[] {
  if (hotHeights.size <= SCENE_LOCAL_CACHE_MAX_HEIGHTS) return [];
  const evicted: string[] = [];
  for (const [key] of hotHeights) {
    if (hotHeights.size <= SCENE_LOCAL_CACHE_MAX_HEIGHTS) break;
    hotHeights.delete(key);
    evicted.push(key);
  }
  return evicted;
}

function scheduleFlush(delayMs = SCENE_LOCAL_CACHE_WRITE_COALESCE_MS): void {
  if (!canUseIndexedDb()) return;
  if (flushTimer != null) return;
  const scheduledGen = cacheGeneration;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (scheduledGen !== cacheGeneration) return;
    void flushSceneLocalCacheWrites();
  }, delayMs);
}

async function applyDiskBatch(
  db: IDBDatabase,
  writes: readonly SceneLocalCacheEntry[],
  deletes: readonly string[],
): Promise<void> {
  const tx = db.transaction(ENTRIES_STORE, "readwrite");
  const store = tx.objectStore(ENTRIES_STORE);
  for (const key of deletes) store.delete(key);
  for (const entry of writes) store.put(entry);
  await transactionDone(tx);
}

async function evictOldestHalfStillsOnQuota(db: IDBDatabase): Promise<void> {
  const half = Math.max(1, Math.floor(hotStills.size / 2));
  const doomed: string[] = [];
  for (const key of hotStills.keys()) {
    if (doomed.length >= half) break;
    doomed.push(key);
  }
  for (const key of doomed) {
    hotStillDelete(key);
    pendingWrites.delete(key);
  }
  if (doomed.length > 0) {
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    const store = tx.objectStore(ENTRIES_STORE);
    for (const key of doomed) store.delete(key);
    await transactionDone(tx);
  }
}

export async function flushSceneLocalCacheWrites(): Promise<void> {
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (flushInFlight) {
    await flushInFlight;
    if (pendingWrites.size === 0 && pendingDeletes.size === 0) return;
  }
  if (pendingWrites.size === 0 && pendingDeletes.size === 0) return;
  if (!canUseIndexedDb()) {
    pendingWrites.clear();
    pendingDeletes.clear();
    return;
  }
  const generation = cacheGeneration;
  const writes = [...pendingWrites.values()];
  const deletes = [...pendingDeletes];
  pendingWrites.clear();
  pendingDeletes.clear();

  const run = (async () => {
    const db = await openDatabase();
    if (!db || generation !== cacheGeneration) return;
    try {
      await applyDiskBatch(db, writes, deletes);
    } catch (error) {
      if (generation !== cacheGeneration) return;
      if (isQuotaExceededError(error)) {
        try {
          await evictOldestHalfStillsOnQuota(db);
          const surviving = writes.filter((entry) =>
            entry.kind === "still" ? hotStills.has(entry.key) : hotHeights.has(entry.key),
          );
          if (surviving.length > 0 || deletes.length > 0) {
            await applyDiskBatch(db, surviving, deletes);
          } else {
            diskDisabled = true;
          }
        } catch {
          diskDisabled = true;
        }
      }
    }
  })();
  flushInFlight = run;
  try {
    await run;
  } finally {
    if (flushInFlight === run) flushInFlight = null;
  }
}

function isValidStoredEntry(raw: unknown): raw is SceneLocalCacheEntry {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<SceneLocalCacheEntry>;
  if (
    typeof candidate.key !== "string"
    || !candidate.key
    || typeof candidate.scopeKey !== "string"
    || !candidate.scopeKey
    || typeof candidate.updatedAtMs !== "number"
    || typeof candidate.lastAccessedAtMs !== "number"
    || (candidate.accountId !== null && typeof candidate.accountId !== "string")
  ) {
    return false;
  }
  if (candidate.kind === "still") {
    return typeof candidate.themeKey === "string"
      && candidate.themeKey.length > 0
      && typeof candidate.dataUrl === "string"
      && candidate.dataUrl.startsWith("data:image/")
      && typeof candidate.bytes === "number"
      && candidate.bytes > 0;
  }
  if (candidate.kind === "height") {
    return typeof candidate.height === "number" && Number.isFinite(candidate.height) && candidate.height > 0;
  }
  return false;
}

function adoptHydratedEntries(
  entries: readonly SceneLocalCacheEntry[],
  owner: ReturnType<typeof currentAccountOwner>,
): void {
  if (owner.kind === "unknown") {
    pendingHydratedEntries = entries.slice();
    return;
  }
  pendingHydratedEntries = null;
  const now = Date.now();
  const staleOrForeignKeys: string[] = [];
  const matchingStills: CachedStillEntry[] = [];
  const matchingHeights: CachedHeightEntry[] = [];

  for (const entry of entries) {
    const expired = now - entry.updatedAtMs > SCENE_LOCAL_CACHE_MAX_AGE_MS;
    const ownerMatches = owner.kind === "user"
      ? entry.accountId === owner.userId
      : entry.accountId === null && !entry.isRemote;
    if (expired || !ownerMatches) {
      staleOrForeignKeys.push(entry.key);
      continue;
    }
    if (entry.kind === "still") matchingStills.push(entry);
    else matchingHeights.push(entry);
  }

  matchingStills.sort((a, b) => a.lastAccessedAtMs - b.lastAccessedAtMs);
  matchingHeights.sort((a, b) => a.lastAccessedAtMs - b.lastAccessedAtMs);

  let adopted = false;
  for (const entry of matchingStills) {
    if (hotStills.has(entry.key)) continue;
    hotStillSet(entry, false);
    adopted = true;
  }
  for (const entry of matchingHeights) {
    if (hotHeights.has(entry.key)) continue;
    hotHeightSet(entry, false);
    adopted = true;
  }

  const evicted = [...enforceStillLru(), ...enforceHeightLru()];
  const toDelete = [...staleOrForeignKeys, ...evicted];
  if (toDelete.length > 0) {
    for (const key of toDelete) pendingDeletes.add(key);
    scheduleFlush();
  }
  if (adopted) notifyListeners();
}

export function hydrateSceneLocalCache(): Promise<void> {
  if (!canUseIndexedDb()) return Promise.resolve();
  if (hydratedGeneration === cacheGeneration) return Promise.resolve();
  if (hydrationInFlight) return hydrationInFlight;
  const generation = cacheGeneration;
  const run = (async () => {
    const db = await openDatabase();
    if (!db || generation !== cacheGeneration) return;
    try {
      const raw = await requestResult(
        db.transaction(ENTRIES_STORE, "readonly").objectStore(ENTRIES_STORE).getAll(),
      ) as unknown[];
      if (generation !== cacheGeneration) return;
      const valid = Array.isArray(raw) ? raw.filter(isValidStoredEntry) : [];
      hydratedGeneration = generation;
      adoptHydratedEntries(valid, currentAccountOwner());
    } catch {
      // Best-effort hydration: ignore corrupted or unavailable IndexedDB.
    }
  })();
  hydrationInFlight = run;
  return run.finally(() => {
    if (hydrationInFlight === run) hydrationInFlight = null;
  });
}

/** Synchronous O(1) lookup for a cached still matching `(scopeKey, themeKey)`. */
export function peekLocalSceneStill(
  scopeKey: string | null | undefined,
  themeKey: string | null | undefined,
): string | null {
  if (!scopeKey || !themeKey) return null;
  return hotStills.get(stillEntryKey(scopeKey, themeKey))?.dataUrl ?? null;
}

/** Reactive lookup for a locally cached still (updates if IDB hydrates after mount or clears on account switch). */
export function useLocalSceneStill(
  scopeKey: string | null | undefined,
  themeKey: string | null | undefined,
): string | null {
  const read = () => peekLocalSceneStill(scopeKey, themeKey);
  return useSyncExternalStore(subscribeSceneLocalCache, read, read);
}

/** Store a captured scene still in RAM immediately and coalesce an async IndexedDB write. */
export function rememberLocalSceneStill(
  scopeKey: string | null | undefined,
  themeKey: string | null | undefined,
  dataUrl: string | null | undefined,
  options: { isRemote?: boolean } = {},
): boolean {
  if (!scopeKey || !themeKey || typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
    return false;
  }
  const bytes = dataUrl.length;
  if (bytes === 0 || bytes > SCENE_LOCAL_CACHE_MAX_STILL_BYTES_SINGLE) return false;
  const isRemote = options.isRemote === true;
  const owner = currentAccountOwner();
  if (owner.kind === "signed-out" && isRemote) return false;

  const key = stillEntryKey(scopeKey, themeKey);
  const now = Date.now();
  const entry: CachedStillEntry = {
    key,
    kind: "still",
    scopeKey,
    themeKey,
    dataUrl,
    accountId: owner.kind === "user" ? owner.userId : null,
    isRemote,
    bytes,
    updatedAtMs: now,
    lastAccessedAtMs: now,
  };
  hotStillSet(entry, true);
  pendingDeletes.delete(key);
  const evicted = enforceStillLru();
  for (const dropped of evicted) {
    pendingWrites.delete(dropped);
    pendingDeletes.add(dropped);
  }
  const shouldPersist = owner.kind === "user" || (owner.kind === "signed-out" && !isRemote);
  if (shouldPersist && hotStills.has(key)) {
    pendingWrites.set(key, entry);
    scheduleFlush();
  } else if (evicted.length > 0) {
    scheduleFlush();
  }
  notifyListeners();
  return true;
}

/** Synchronous O(1) lookup for a persisted scene height. */
export function peekLocalSceneHeight(scopeKey: string | null | undefined): number | null {
  if (!scopeKey) return null;
  return hotHeights.get(heightEntryKey(scopeKey))?.height ?? null;
}

/** Store a measured scene height in RAM immediately and coalesce an async IndexedDB write. */
export function rememberLocalSceneHeight(
  scopeKey: string | null | undefined,
  height: number,
  options: { isRemote?: boolean } = {},
): void {
  if (!scopeKey || !Number.isFinite(height) || height <= 0) return;
  const rounded = Math.round(height);
  const isRemote = options.isRemote === true;
  const owner = currentAccountOwner();
  if (owner.kind === "signed-out" && isRemote) return;

  const key = heightEntryKey(scopeKey);
  const existing = hotHeights.get(key);
  if (existing && existing.height === rounded && existing.isRemote === isRemote) return;

  const now = Date.now();
  const entry: CachedHeightEntry = {
    key,
    kind: "height",
    scopeKey,
    height: rounded,
    accountId: owner.kind === "user" ? owner.userId : null,
    isRemote,
    updatedAtMs: now,
    lastAccessedAtMs: now,
  };
  hotHeightSet(entry, true);
  pendingDeletes.delete(key);
  const evicted = enforceHeightLru();
  for (const dropped of evicted) {
    pendingWrites.delete(dropped);
    pendingDeletes.add(dropped);
  }
  const shouldPersist = owner.kind === "user" || (owner.kind === "signed-out" && !isRemote);
  if (shouldPersist && hotHeights.has(key)) {
    pendingWrites.set(key, entry);
    scheduleFlush();
  } else if (evicted.length > 0) {
    scheduleFlush();
  }
}

async function clearIndexedDbStore(generation: number): Promise<void> {
  const db = await openDatabase();
  if (!db) return;
  try {
    const tx = db.transaction(ENTRIES_STORE, "readwrite");
    tx.objectStore(ENTRIES_STORE).clear();
    await transactionDone(tx);
  } catch (error) {
    // Best effort: account-switch clear never throws.
    if (generation === cacheGeneration && storageErrorCategory(error) !== "blocked") {
      reportPersistenceFailure("scene_cache", "clear_failed");
    }
  }
  if (generation === cacheGeneration) hydratedGeneration = generation;
}

/** Wipe all cached scene stills and heights from memory and IndexedDB (sign-out / account switch). */
export function clearSceneLocalCache(): void {
  cacheGeneration += 1;
  if (flushTimer != null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  hotStills.clear();
  hotStillTotalBytes = 0;
  hotHeights.clear();
  pendingHydratedEntries = null;
  pendingWrites.clear();
  pendingDeletes.clear();
  hydratedGeneration = null;
  hydrationInFlight = null;
  // Always attempt an IndexedDB wipe on sign-out / account switch even if an
  // earlier quota or open error disabled writes (`diskDisabled`), so signed-out
  // scene stills never linger on disk.
  if (typeof indexedDB !== "undefined") {
    diskDisabled = false;
    void clearIndexedDbStore(cacheGeneration);
  }
  notifyListeners();
}

onAccountScope((next, previous) => {
  if (previous === undefined) {
    const owner = currentAccountOwner();
    if (pendingHydratedEntries) {
      adoptHydratedEntries(pendingHydratedEntries, owner);
    }
    if (owner.kind === "user") {
      let queued = false;
      for (const entry of hotStills.values()) {
        if (entry.accountId === null) {
          const tagged: CachedStillEntry = { ...entry, accountId: owner.userId };
          hotStillSet(tagged, false);
          pendingWrites.set(tagged.key, tagged);
          queued = true;
        }
      }
      for (const entry of hotHeights.values()) {
        if (entry.accountId === null) {
          const tagged: CachedHeightEntry = { ...entry, accountId: owner.userId };
          hotHeightSet(tagged, false);
          pendingWrites.set(tagged.key, tagged);
          queued = true;
        }
      }
      if (queued) scheduleFlush();
    } else if (owner.kind === "signed-out") {
      let changed = false;
      for (const [key, entry] of [...hotStills.entries()]) {
        if (entry.isRemote || entry.accountId !== null) {
          hotStillDelete(key);
          pendingWrites.delete(key);
          pendingDeletes.add(key);
          changed = true;
        } else {
          pendingWrites.set(key, entry);
        }
      }
      for (const [key, entry] of [...hotHeights.entries()]) {
        if (entry.isRemote || entry.accountId !== null) {
          hotHeights.delete(key);
          pendingWrites.delete(key);
          pendingDeletes.add(key);
          changed = true;
        } else {
          pendingWrites.set(key, entry);
        }
      }
      if (pendingWrites.size > 0 || pendingDeletes.size > 0) scheduleFlush();
      if (changed) notifyListeners();
    }
    return;
  }
  if (next !== previous) {
    clearSceneLocalCache();
  }
});

registerAccountOwnedCache("sceneLocalCache", clearSceneLocalCache);

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => {
    void flushSceneLocalCacheWrites();
  });
  window.addEventListener("beforeunload", () => {
    void flushSceneLocalCacheWrites();
  });
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void flushSceneLocalCacheWrites();
    }
  });
}

const isTestMode = typeof import.meta !== "undefined"
  && (import.meta as { env?: { MODE?: string } }).env?.MODE === "test";
if (!isTestMode && canUseIndexedDb() && typeof queueMicrotask === "function") {
  queueMicrotask(() => {
    void hydrateSceneLocalCache();
  });
}

/** Test-only reset for memory + IndexedDB cache state. */
export function resetSceneLocalCacheForTests(): void {
  diskDisabled = false;
  dbPromise = null;
  clearSceneLocalCache();
}

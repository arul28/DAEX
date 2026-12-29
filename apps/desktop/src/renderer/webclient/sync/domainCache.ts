/**
 * Persistent, strictly account-scoped IndexedDB stale-while-revalidate (SWR)
 * domain cache for DAEX Web.
 *
 * Caches Work rosters (`sessions`), Lanes (`lanes` + conditional signatures),
 * PRs (`prs` + conditional signatures) and individual chat/Lead summaries
 * (`chatSummary`) so cold/warm reloads, tab switches, and Lead clicks paint
 * real titles and badges on frame 1 before live network revalidation
 * completes. Transcripts are not saved here: `state/cloudTranscriptDiskCache`
 * owns them, and scrubs secrets before it writes.
 *
 * Security & bounds:
 * - Every record is keyed by and tagged with `ownerUserId`. Nothing is ever
 *   persisted while signed out (`ownerUserId == null`).
 * - Account switch or sign-out synchronously clears the hot RAM mirror, cancels
 *   any queued coalesced writes, bumps the account epoch, and wipes all other
 *   accounts' records from IndexedDB.
 * - Bounded LRU by both entry count (`MAX_ENTRIES`) and estimated UTF-16 byte
 *   size (`MAX_TOTAL_BYTES`, `MAX_ENTRY_BYTES`), plus TTL expiry (`MAX_AGE_MS`).
 * - Graceful degradation when IndexedDB is unavailable, blocked, or full.
 */

const DOMAINS = ["sessions", "lanes", "prs", "chatSummary"] as const;
export type WebDomainCacheDomain = (typeof DOMAINS)[number];

export type WebDomainCacheRecord<T = unknown> = {
  key: string;
  ownerUserId: string;
  machineKey: string;
  projectId: string;
  domain: WebDomainCacheDomain;
  subKey: string;
  value: T;
  signature: string | null;
  savedAt: number;
  lastAccessedAt: number;
  estimatedBytes: number;
};

export type WebDomainCacheHit<T = unknown> = {
  value: T;
  signature: string | null;
  savedAt: number;
};

export type WebDomainCacheWriteToken = Readonly<{
  ownerUserId: string;
  epoch: number;
}>;

export type WebDomainCacheLookup = {
  machineKey: string;
  projectId: string;
  domain: WebDomainCacheDomain;
  subKey: string;
  ownerUserId?: string | null;
};

export type WebDomainCacheWrite<T = unknown> = WebDomainCacheLookup & {
  value: T;
  signature?: string | null;
  savedAt?: number;
  /** Token captured before an async read; rejects late writes after account switch/sign-out. */
  token?: WebDomainCacheWriteToken | null;
};

export type WebDomainCacheStorage = {
  listAll(): Promise<WebDomainCacheRecord[]>;
  putMany(records: readonly WebDomainCacheRecord[]): Promise<void>;
  deleteKeys(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
};

export type WebDomainCacheLimits = {
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxAgeMs?: number;
  writeCoalesceMs?: number;
};

export const WEB_DOMAIN_CACHE_DB_NAME = "ade-web-domain-cache";
export const WEB_DOMAIN_CACHE_DB_VERSION = 1;
const ENTRIES_STORE = "entries";
const IDB_OPEN_TIMEOUT_MS = 4_000;

export const WEB_DOMAIN_CACHE_MAX_ENTRIES = 200;
export const WEB_DOMAIN_CACHE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const WEB_DOMAIN_CACHE_MAX_ENTRY_BYTES = 1_536 * 1024;
export const WEB_DOMAIN_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const WEB_DOMAIN_CACHE_WRITE_COALESCE_MS = 200;

const ESTIMATE_MAX_DEPTH = 20;

function estimateValueBytes(value: unknown, limit: number, depth = 0): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "boolean":
    case "number":
      return 8;
    case "string":
      return 32 + value.length * 2;
    case "bigint":
      return 32;
    case "object": {
      if (depth >= ESTIMATE_MAX_DEPTH) return 64;
      if (ArrayBuffer.isView(value)) return 32 + value.byteLength;
      if (value instanceof ArrayBuffer) return 32 + value.byteLength;
      if (Array.isArray(value)) {
        let total = 32 + value.length * 8;
        if (total > limit) return total;
        for (let index = 0; index < value.length; index += 1) {
          total += estimateValueBytes(value[index], limit - total, depth + 1);
          if (total > limit) return total;
        }
        return total;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      let total = 48 + keys.length * 16;
      if (total > limit) return total;
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index]!;
        total += key.length * 2 + estimateValueBytes(record[key], limit - total, depth + 1);
        if (total > limit) return total;
      }
      return total;
    }
    default:
      return 16;
  }
}

function normalizeOwnerUserId(ownerUserId: string | null | undefined): string | null {
  if (typeof ownerUserId !== "string") return null;
  const trimmed = ownerUserId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildWebDomainCacheKey(
  ownerUserId: string,
  machineKey: string,
  projectId: string,
  domain: WebDomainCacheDomain,
  subKey: string,
): string {
  return `${ownerUserId}\u0000${machineKey}\u0000${projectId}\u0000${domain}\u0000${subKey}`;
}

function openIdbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function awaitTransaction(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
  });
}

export class IndexedDbDomainCacheStorage implements WebDomainCacheStorage {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly options: { indexedDb?: Pick<IDBFactory, "open"> } = {}) {}

  private async open(): Promise<IDBDatabase> {
    if (this.dbPromise) return await this.dbPromise;
    const factory = this.options.indexedDb ?? (typeof indexedDB !== "undefined" ? indexedDB : undefined);
    if (!factory) throw new Error("IndexedDB unavailable.");
    const attempt = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(WEB_DOMAIN_CACHE_DB_NAME, WEB_DOMAIN_CACHE_DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      const timer = globalThis.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("Opening domain cache IndexedDB timed out."));
      }, IDB_OPEN_TIMEOUT_MS);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(ENTRIES_STORE)) {
          db.createObjectStore(ENTRIES_STORE, { keyPath: "key" });
        }
      };
      request.onblocked = () => {
        // Leave timer to settle cleanly if another tab holds an upgrade lock.
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        globalThis.clearTimeout(timer);
        const reset = () => {
          if (this.dbPromise === attempt) this.dbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          reset();
        };
        db.onclose = reset;
        resolve(db);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(request.error ?? new Error("Failed to open domain cache IndexedDB."));
      };
    });
    this.dbPromise = attempt;
    void attempt.catch(() => {
      if (this.dbPromise === attempt) this.dbPromise = null;
    });
    return await attempt;
  }

  async listAll(): Promise<WebDomainCacheRecord[]> {
    const db = await this.open();
    const tx = db.transaction([ENTRIES_STORE], "readonly");
    const done = awaitTransaction(tx);
    const items = await openIdbRequest(tx.objectStore(ENTRIES_STORE).getAll()) as WebDomainCacheRecord[];
    await done;
    return Array.isArray(items) ? items : [];
  }

  async putMany(records: readonly WebDomainCacheRecord[]): Promise<void> {
    if (records.length === 0) return;
    const db = await this.open();
    const tx = db.transaction([ENTRIES_STORE], "readwrite");
    const done = awaitTransaction(tx);
    const store = tx.objectStore(ENTRIES_STORE);
    for (const record of records) store.put(record);
    await done;
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const db = await this.open();
    const tx = db.transaction([ENTRIES_STORE], "readwrite");
    const done = awaitTransaction(tx);
    const store = tx.objectStore(ENTRIES_STORE);
    for (const key of keys) store.delete(key);
    await done;
  }

  async clear(): Promise<void> {
    const db = await this.open();
    const tx = db.transaction([ENTRIES_STORE], "readwrite");
    const done = awaitTransaction(tx);
    tx.objectStore(ENTRIES_STORE).clear();
    await done;
  }
}

export class MemoryDomainCacheStorage implements WebDomainCacheStorage {
  private readonly records = new Map<string, WebDomainCacheRecord>();

  async listAll(): Promise<WebDomainCacheRecord[]> {
    return Array.from(this.records.values());
  }

  async putMany(records: readonly WebDomainCacheRecord[]): Promise<void> {
    for (const record of records) this.records.set(record.key, record);
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.records.delete(key);
  }

  async clear(): Promise<void> {
    this.records.clear();
  }

  size(): number {
    return this.records.size;
  }
}

export class WebDomainCache {
  /** Told which account `clearAll` dropped, so the other tabs drop it too. */
  onAccountCleared: ((ownerUserId: string) => void) | null = null;
  private readonly storage: WebDomainCacheStorage;
  private readonly limits: Required<WebDomainCacheLimits>;
  private activeOwnerUserId: string | null = null;
  private accountEpoch = 0;
  /** Accounts another tab signed out: off in this page until it loads again. */
  private readonly revokedOwners = new Set<string>();
  private hydratedForOwner: string | null = null;
  private hydratePromise: Promise<void> | null = null;
  /** Insertion-ordered LRU map (oldest first, most recently used last). */
  private readonly hot = new Map<string, WebDomainCacheRecord>();
  private hotTotalBytes = 0;
  private readonly pendingPuts = new Map<string, WebDomainCacheRecord>();
  private readonly pendingDeletes = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(
    storage: WebDomainCacheStorage = new IndexedDbDomainCacheStorage(),
    limits: WebDomainCacheLimits = {},
  ) {
    this.storage = storage;
    this.limits = {
      maxEntries: Math.max(1, Math.floor(limits.maxEntries ?? WEB_DOMAIN_CACHE_MAX_ENTRIES)),
      maxTotalBytes: Math.max(1024, Math.floor(limits.maxTotalBytes ?? WEB_DOMAIN_CACHE_MAX_TOTAL_BYTES)),
      maxEntryBytes: Math.max(512, Math.floor(limits.maxEntryBytes ?? WEB_DOMAIN_CACHE_MAX_ENTRY_BYTES)),
      maxAgeMs: Math.max(1_000, Math.floor(limits.maxAgeMs ?? WEB_DOMAIN_CACHE_MAX_AGE_MS)),
      writeCoalesceMs: Math.max(0, Math.floor(limits.writeCoalesceMs ?? WEB_DOMAIN_CACHE_WRITE_COALESCE_MS)),
    };
  }

  getActiveOwnerUserId(): string | null {
    return this.activeOwnerUserId;
  }

  /**
   * Capture an epoch-bound token before starting an async read so a late
   * response arriving after sign-out or account switch can never poison the
   * new account's cache.
   */
  captureWriteToken(): WebDomainCacheWriteToken | null {
    if (!this.activeOwnerUserId) return null;
    return {
      ownerUserId: this.activeOwnerUserId,
      epoch: this.accountEpoch,
    };
  }

  isWriteTokenCurrent(token: WebDomainCacheWriteToken | null | undefined): boolean {
    if (!token) return false;
    return token.ownerUserId === this.activeOwnerUserId && token.epoch === this.accountEpoch;
  }

  isHydrated(): boolean {
    return this.activeOwnerUserId != null && this.hydratedForOwner === this.activeOwnerUserId;
  }

  private enqueueStorageOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeTail.then(op, op);
    this.writeTail = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * Synchronously switch active account scope. Immediately drops the hot RAM
   * mirror and cancels any pending coalesced disk writes so an outgoing
   * account can never leak into memory or flush onto disk after sign-out.
   */
  setActiveAccount(ownerUserId: string | null): void {
    const normalized = normalizeOwnerUserId(ownerUserId);
    if (normalized === this.activeOwnerUserId) return;
    this.activeOwnerUserId = normalized;
    this.accountEpoch += 1;
    this.hydratedForOwner = null;
    this.hydratePromise = null;
    this.cancelPendingWrites();
    this.hot.clear();
    this.hotTotalBytes = 0;
  }

  /**
   * Hydrate the hot in-memory mirror from IndexedDB for `ownerUserId` and prune
   * any stale or foreign-account records from disk.
   */
  async hydrate(ownerUserId: string | null): Promise<void> {
    const normalized = normalizeOwnerUserId(ownerUserId);
    if (normalized && this.revokedOwners.has(normalized)) return;
    if (normalized !== this.activeOwnerUserId) {
      this.setActiveAccount(normalized);
    }
    if (!normalized) {
      await this.pruneForAccount(null);
      return;
    }
    if (this.hydratedForOwner === normalized) return;
    if (this.hydratePromise) return await this.hydratePromise;

    const epoch = this.accountEpoch;
    const task = this.enqueueStorageOp(async () => {
      if (epoch !== this.accountEpoch || this.activeOwnerUserId !== normalized) return;
      try {
        const all = await this.storage.listAll();
        if (epoch !== this.accountEpoch || this.activeOwnerUserId !== normalized) return;
        const now = Date.now();
        const staleOrForeignKeys: string[] = [];
        const owned: WebDomainCacheRecord[] = [];
        for (const record of all) {
          if (
            !record
            || typeof record.key !== "string"
            || record.ownerUserId !== normalized
            // A kind of row this build does not keep.
            || !DOMAINS.includes(record.domain)
            || typeof record.savedAt !== "number"
            || now - record.savedAt > this.limits.maxAgeMs
          ) {
            if (record && typeof record.key === "string") staleOrForeignKeys.push(record.key);
            continue;
          }
          owned.push(record);
        }
        // Sort oldest-accessed first so inserting into `this.hot` preserves LRU order.
        owned.sort((left, right) => (left.lastAccessedAt ?? left.savedAt) - (right.lastAccessedAt ?? right.savedAt));
        for (const record of owned) {
          // Do not clobber a fresher live write that arrived while IndexedDB was opening.
          const current = this.hot.get(record.key);
          if (current && current.savedAt >= record.savedAt) continue;
          if (record.estimatedBytes > this.limits.maxEntryBytes) {
            staleOrForeignKeys.push(record.key);
            continue;
          }
          if (current) {
            this.hotTotalBytes = Math.max(0, this.hotTotalBytes - current.estimatedBytes);
            this.hot.delete(record.key);
          }
          this.hot.set(record.key, record);
          this.hotTotalBytes += record.estimatedBytes;
        }
        const evicted = this.evictOverflowKeys();
        if ((staleOrForeignKeys.length > 0 || evicted.length > 0) && epoch === this.accountEpoch) {
          await this.storage.deleteKeys([...staleOrForeignKeys, ...evicted]).catch(() => undefined);
        }
        if (epoch === this.accountEpoch && this.activeOwnerUserId === normalized) {
          this.hydratedForOwner = normalized;
        }
      } catch {
        // Blocked or unavailable IndexedDB degrades cleanly to memory-only caching.
      }
    });
    this.hydratePromise = task;
    try {
      await task;
    } finally {
      if (this.hydratePromise === task) this.hydratePromise = null;
    }
  }

  /**
   * Drop every persisted entry not belonging to `currentOwnerUserId`.
   * When `currentOwnerUserId` is null (signed out), wipes the entire store.
   */
  async pruneForAccount(currentOwnerUserId: string | null): Promise<number> {
    const normalized = normalizeOwnerUserId(currentOwnerUserId);
    if (normalized !== this.activeOwnerUserId) {
      this.setActiveAccount(normalized);
    }
    const epoch = this.accountEpoch;
    return await this.enqueueStorageOp(async () => {
      if (epoch !== this.accountEpoch) return 0;
      try {
        if (!normalized) {
          const existing = await this.storage.listAll();
          if (existing.length === 0 || epoch !== this.accountEpoch) return 0;
          await this.storage.clear();
          return existing.length;
        }
        const all = await this.storage.listAll();
        if (epoch !== this.accountEpoch) return 0;
        const toDelete = all
          .filter((record) => !record || record.ownerUserId !== normalized)
          .map((record) => record?.key)
          .filter((key): key is string => typeof key === "string");
        if (toDelete.length === 0 || epoch !== this.accountEpoch) return 0;
        await this.storage.deleteKeys(toDelete);
        return toDelete.length;
      } catch {
        return 0;
      }
    });
  }

  /**
   * Wipe both RAM and IndexedDB immediately (e.g. sign-out / account switch).
   * Serialized onto the storage queue so an in-flight flush from the outgoing
   * account can never land after the clear, and a newer account's hydrate
   * queued after clearAll is never wiped by a stale clear.
   */
  async clearAll(options: { announce?: boolean } = {}): Promise<void> {
    const clearedOwner = this.activeOwnerUserId;
    this.activeOwnerUserId = null;
    this.accountEpoch += 1;
    const epoch = this.accountEpoch;
    this.hydratedForOwner = null;
    this.hydratePromise = null;
    this.cancelPendingWrites();
    this.hot.clear();
    this.hotTotalBytes = 0;
    if (clearedOwner && options.announce !== false) this.onAccountCleared?.(clearedOwner);
    await this.enqueueStorageOp(async () => {
      if (epoch !== this.accountEpoch) return;
      try {
        await this.storage.clear();
      } catch {
        // Best-effort clear if storage is unavailable.
      }
    });
  }

  /**
   * Another tab signed `ownerUserId` out. This page can still hold that
   * account's token for a while, so a later `hydrate` must not open it again.
   */
  revokeAccount(ownerUserId: string): void {
    this.revokedOwners.add(ownerUserId);
    if (this.activeOwnerUserId === ownerUserId) void this.clearAll({ announce: false });
  }

  /**
   * Synchronous O(1) lookup from the hot mirror. Returns null when signed out,
   * missing, owned by another account, or expired.
   */
  peek<T>(lookup: WebDomainCacheLookup): WebDomainCacheHit<T> | null {
    const owner = normalizeOwnerUserId(lookup.ownerUserId ?? this.activeOwnerUserId);
    if (!owner || owner !== this.activeOwnerUserId) return null;
    const key = buildWebDomainCacheKey(
      owner,
      lookup.machineKey,
      lookup.projectId,
      lookup.domain,
      lookup.subKey,
    );
    const record = this.hot.get(key);
    if (!record || record.ownerUserId !== owner) return null;
    const now = Date.now();
    if (now - record.savedAt > this.limits.maxAgeMs) {
      this.dropRecord(key);
      return null;
    }
    // Refresh LRU recency.
    this.hot.delete(key);
    record.lastAccessedAt = now;
    this.hot.set(key, record);
    return {
      value: record.value as T,
      signature: record.signature,
      savedAt: record.savedAt,
    };
  }

  /**
   * Store a domain payload in RAM immediately and schedule coalesced IndexedDB
   * persistence. Never persists when signed out or when payload exceeds bounds.
   */
  put<T>(entry: WebDomainCacheWrite<T>): boolean {
    if (entry.token !== undefined) {
      if (!this.isWriteTokenCurrent(entry.token)) return false;
    }
    const owner = normalizeOwnerUserId(entry.token?.ownerUserId ?? entry.ownerUserId ?? this.activeOwnerUserId);
    if (!owner || owner !== this.activeOwnerUserId) return false;
    if (!entry.machineKey || !entry.projectId) return false;
    const key = buildWebDomainCacheKey(
      owner,
      entry.machineKey,
      entry.projectId,
      entry.domain,
      entry.subKey,
    );
    const estimatedBytes = key.length * 2
      + estimateValueBytes(entry.value, this.limits.maxEntryBytes + 1)
      + 128;
    if (estimatedBytes > this.limits.maxEntryBytes) {
      // Too large to save, and newer than the copy saved before: that one goes.
      this.dropRecord(key);
      return false;
    }

    const now = Date.now();
    const record: WebDomainCacheRecord<T> = {
      key,
      ownerUserId: owner,
      machineKey: entry.machineKey,
      projectId: entry.projectId,
      domain: entry.domain,
      subKey: entry.subKey,
      value: entry.value,
      signature: entry.signature ?? null,
      savedAt: entry.savedAt ?? now,
      lastAccessedAt: now,
      estimatedBytes,
    };
    const existing = this.hot.get(key);
    if (existing) {
      this.hotTotalBytes = Math.max(0, this.hotTotalBytes - existing.estimatedBytes);
      this.hot.delete(key);
    }
    this.hot.set(key, record);
    this.hotTotalBytes += estimatedBytes;
    const evicted = this.evictOverflowKeys();
    for (const evictedKey of evicted) this.enqueueDelete(evictedKey);
    this.pendingDeletes.delete(key);
    this.pendingPuts.set(key, record);
    this.scheduleFlush();
    return true;
  }

  /**
   * Remove cached entries matching machine, optional project, and optional domain/subKey.
   */
  deleteMatching(filter: {
    machineKey: string;
    projectId?: string;
    domain?: WebDomainCacheDomain;
    subKey?: string;
    token?: WebDomainCacheWriteToken | null;
  }): number {
    if (filter.token !== undefined && !this.isWriteTokenCurrent(filter.token)) return 0;
    let removed = 0;
    for (const [key, record] of [...this.hot.entries()]) {
      if (record.machineKey !== filter.machineKey) continue;
      if (filter.projectId !== undefined && record.projectId !== filter.projectId) continue;
      if (filter.domain !== undefined && record.domain !== filter.domain) continue;
      if (filter.subKey !== undefined && record.subKey !== filter.subKey) continue;
      this.dropRecord(key);
      removed += 1;
    }
    // Another tab can have saved matching rows after this page loaded.
    const { projectId, domain, subKey } = filter;
    if (!this.activeOwnerUserId) return removed;
    if (projectId !== undefined && domain && subKey !== undefined) {
      if (removed === 0) {
        this.enqueueDelete(buildWebDomainCacheKey(this.activeOwnerUserId, filter.machineKey, projectId, domain, subKey));
      }
    } else {
      this.deleteStoredMatching(filter);
    }
    return removed;
  }

  /** The rows of a wider filter that only the store holds. A row this page saves after the call stays. */
  private deleteStoredMatching(filter: { machineKey: string; projectId?: string; domain?: WebDomainCacheDomain; subKey?: string }): void {
    const epoch = this.accountEpoch;
    void this.enqueueStorageOp(async () => {
      if (epoch !== this.accountEpoch) return;
      try {
        const keys = (await this.storage.listAll())
          .filter((record) => record?.machineKey === filter.machineKey
            && (filter.projectId === undefined || record.projectId === filter.projectId)
            && (filter.domain === undefined || record.domain === filter.domain)
            && (filter.subKey === undefined || record.subKey === filter.subKey)
            && !this.hot.has(record.key))
          .map((record) => record.key);
        if (keys.length > 0 && epoch === this.accountEpoch) await this.storage.deleteKeys(keys);
      } catch {
        // Best effort: the rows expire, and a sign-out clears them.
      }
    });
  }

  /** Flush any queued coalesced writes immediately (useful in tests and pagehide). */
  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      globalThis.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const epoch = this.accountEpoch;
    const puts = Array.from(this.pendingPuts.values());
    const deletes = Array.from(this.pendingDeletes);
    this.pendingPuts.clear();
    this.pendingDeletes.clear();
    if (puts.length === 0 && deletes.length === 0) {
      await this.writeTail;
      return;
    }
    await this.enqueueStorageOp(async () => {
      if (epoch !== this.accountEpoch) return;
      try {
        if (deletes.length > 0) await this.storage.deleteKeys(deletes);
        if (epoch !== this.accountEpoch) return;
        if (puts.length > 0) await this.storage.putMany(puts);
      } catch {
        // QuotaExceeded or blocked storage: memory mirror stays authoritative.
      }
    });
  }

  stats(): { entries: number; bytes: number; ownerUserId: string | null } {
    return {
      entries: this.hot.size,
      bytes: this.hotTotalBytes,
      ownerUserId: this.activeOwnerUserId,
    };
  }

  private evictOverflowKeys(): string[] {
    const evicted: string[] = [];
    while (
      this.hot.size > this.limits.maxEntries
      || this.hotTotalBytes > this.limits.maxTotalBytes
    ) {
      const oldest = this.hot.entries().next().value as [string, WebDomainCacheRecord] | undefined;
      if (!oldest) break;
      this.hot.delete(oldest[0]);
      this.hotTotalBytes = Math.max(0, this.hotTotalBytes - oldest[1].estimatedBytes);
      evicted.push(oldest[0]);
    }
    return evicted;
  }

  private dropRecord(key: string): void {
    const record = this.hot.get(key);
    if (!record) return;
    this.hot.delete(key);
    this.hotTotalBytes = Math.max(0, this.hotTotalBytes - record.estimatedBytes);
    this.enqueueDelete(key);
  }

  private enqueueDelete(key: string): void {
    this.pendingPuts.delete(key);
    this.pendingDeletes.add(key);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = globalThis.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.limits.writeCoalesceMs);
  }

  private cancelPendingWrites(): void {
    if (this.flushTimer !== null) {
      globalThis.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingPuts.clear();
    this.pendingDeletes.clear();
  }
}

const ACCOUNT_CLEARED_CHANNEL = "daex-web-domain-cache-cleared";

let sharedInstance: WebDomainCache | null = null;

/**
 * Returns the shared WebDomainCache ONLY if it has already been initialized by
 * the web shell (returns null on Electron desktop, avoiding unused IDB/pagehide
 * listeners on desktop).
 */
export function peekSharedWebDomainCache(): WebDomainCache | null {
  return sharedInstance;
}

/**
 * The one cache of this page. `WebClientRoot` registers its account drop: this
 * module is in the first download, before the account modules can start.
 */
export function sharedWebDomainCache(): WebDomainCache {
  if (!sharedInstance) {
    const cache = new WebDomainCache();
    sharedInstance = cache;
    if (typeof BroadcastChannel === "function") {
      // Every tab of this browser writes to one database. A tab that still shows
      // the account that signed out in another tab must not save it again.
      const channel = new BroadcastChannel(ACCOUNT_CLEARED_CHANNEL);
      cache.onAccountCleared = (ownerUserId) => channel.postMessage({ ownerUserId });
      channel.onmessage = (event: MessageEvent<{ ownerUserId?: unknown } | null>) => {
        const cleared = event.data?.ownerUserId;
        if (typeof cleared === "string") cache.revokeAccount(cleared);
      };
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => {
        void cache.flush();
      });
    }
  }
  return sharedInstance;
}

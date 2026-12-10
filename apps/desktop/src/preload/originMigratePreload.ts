import { ipcRenderer } from "electron";

import {
  decodeStructuredValue,
  encodeStructuredValue,
  KNOWN_LEGACY_INDEXEDDB_NAMES,
  ORIGIN_MIGRATE_MODE_ARGV_PREFIX,
  ORIGIN_MIGRATE_RUN_ARGV_PREFIX,
  originMigrateChannels,
  type OriginMigrateImportPlan,
  type SerializedIdbDatabaseMeta,
  type SerializedIdbIndexSchema,
  type SerializedIdbRecord,
  type SerializedIdbStoreSchema,
} from "../shared/originStorageCodec";

/**
 * Isolated preload for the temporary hidden `file://` -> `daex-ui://app/`
 * origin storage migration window.
 *
 * Security invariants:
 * - Never exposes `window.ade` or any privileged DAEX IPC API.
 * - Communicates ONLY on ephemeral per-run channels checked against this
 *   hidden window's exact `webContents.id` in main.
 * - Never deletes or modifies legacy `file://` storage.
 */

const EXPORT_CHUNK_MAX_RECORDS = 25;
const EXPORT_CHUNK_MAX_CHARS = 2 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 2_000;

function createThrottledHeartbeat(heartbeatChannel: string): () => void {
  let lastSentAt = 0;
  return () => {
    const now = Date.now();
    if (now - lastSentAt < HEARTBEAT_INTERVAL_MS) return;
    lastSentAt = now;
    // Fire-and-forget IPC ping keeps the main-process stall timer reset during
    // long IndexedDB cursor scans or Blob encodings without breaking IDB transactions.
    ipcRenderer.send(heartbeatChannel);
  };
}

function readArgvFlag(prefix: string): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length).trim();
      return value || null;
    }
  }
  return null;
}

function idbRequestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Opens an IndexedDB database ONLY if it already exists on this origin.
 * If `onupgradeneeded` fires with `oldVersion === 0`, aborts immediately so we
 * never create an empty ghost database on `file://`.
 */
function openExistingIdbDatabase(name: string): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let abortedFreshCreate = false;
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(name);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) {
        abortedFreshCreate = true;
        try {
          request.transaction?.abort();
        } catch {
          // Ignore abort errors; `onerror` will resolve null.
        }
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (abortedFreshCreate) {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve(null);
        return;
      }
      resolve(db);
    };
    request.onerror = () => {
      if (abortedFreshCreate) {
        resolve(null);
        return;
      }
      reject(request.error ?? new Error(`IndexedDB open failed for ${name}`));
    };
    request.onblocked = () => {
      reject(new Error(`IndexedDB open blocked for ${name}`));
    };
  });
}

function normalizeKeyPath(keyPath: string | string[] | null): string | string[] | null {
  if (keyPath === null || keyPath === undefined) return null;
  if (Array.isArray(keyPath)) return [...keyPath];
  return String(keyPath);
}

function extractStoreSchemas(db: IDBDatabase): SerializedIdbStoreSchema[] {
  const storeNames = Array.from(db.objectStoreNames);
  if (storeNames.length === 0) return [];
  const tx = db.transaction(storeNames, "readonly");
  const schemas: SerializedIdbStoreSchema[] = [];
  for (const storeName of storeNames) {
    const store = tx.objectStore(storeName);
    const indexes: SerializedIdbIndexSchema[] = [];
    for (const indexName of Array.from(store.indexNames)) {
      const index = store.index(indexName);
      indexes.push({
        name: index.name,
        keyPath: Array.isArray(index.keyPath) ? [...index.keyPath] : String(index.keyPath),
        unique: Boolean(index.unique),
        multiEntry: Boolean(index.multiEntry),
      });
    }
    schemas.push({
      name: store.name,
      keyPath: normalizeKeyPath(store.keyPath as string | string[] | null),
      autoIncrement: Boolean(store.autoIncrement),
      indexes,
    });
  }
  return schemas;
}

async function readStoreRecords(
  db: IDBDatabase,
  storeName: string,
  onProgress: () => void,
): Promise<Array<{ key: IDBValidKey; value: unknown }>> {
  return new Promise((resolve, reject) => {
    const records: Array<{ key: IDBValidKey; value: unknown }> = [];
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        resolve(records);
        return;
      }
      records.push({ key: cursor.primaryKey, value: cursor.value });
      if (records.length % 25 === 0) onProgress();
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error ?? new Error(`Cursor failed for ${storeName}`));
    tx.onabort = () => reject(tx.error ?? new Error(`Transaction aborted for ${storeName}`));
  });
}

async function discoverLegacyDatabaseNames(): Promise<string[]> {
  const names = new Set<string>(KNOWN_LEGACY_INDEXEDDB_NAMES);
  if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
    try {
      const listed = await indexedDB.databases();
      for (const info of listed) {
        if (typeof info?.name === "string" && info.name.length > 0) {
          names.add(info.name);
        }
      }
    } catch {
      // Fall back to explicit known DAEX database names.
    }
  }
  return Array.from(names);
}

async function runExport(runId: string): Promise<void> {
  const channels = originMigrateChannels(runId);
  const pulseHeartbeat = createThrottledHeartbeat(channels.heartbeat);

  // 1. Export all localStorage entries.
  const localStorageEntries: Array<[string, string]> = [];
  if (typeof window.localStorage !== "undefined") {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (key === null) continue;
      const value = window.localStorage.getItem(key);
      if (value !== null) {
        localStorageEntries.push([key, value]);
      }
    }
  }
  await ipcRenderer.invoke(channels.exportLocalStorage, localStorageEntries);

  // 2. Export all existing IndexedDB databases (preserving schema + binary values).
  const dbNames = await discoverLegacyDatabaseNames();
  let exportedDatabases = 0;
  let exportedRecords = 0;

  for (const dbName of dbNames) {
    const db = await openExistingIdbDatabase(dbName);
    if (!db) continue;
    try {
      const stores = extractStoreSchemas(db);
      if (stores.length === 0) continue;
      const meta: SerializedIdbDatabaseMeta = {
        name: db.name,
        version: db.version,
        stores,
      };
      await ipcRenderer.invoke(channels.exportDbMeta, meta);
      exportedDatabases += 1;

      for (const storeSchema of stores) {
        pulseHeartbeat();
        const rawRecords = await readStoreRecords(db, storeSchema.name, pulseHeartbeat);
        let batch: SerializedIdbRecord[] = [];
        let approxChars = 0;
        let chunkIndex = 0;

        const flushBatch = async (): Promise<void> => {
          if (batch.length === 0) return;
          await ipcRenderer.invoke(channels.exportStoreChunk, {
            dbName: db.name,
            storeName: storeSchema.name,
            chunkIndex,
            records: batch,
          });
          chunkIndex += 1;
          batch = [];
          approxChars = 0;
        };

        for (const rawRecord of rawRecords) {
          pulseHeartbeat();
          const encodedRecord: SerializedIdbRecord = {
            key: await encodeStructuredValue(rawRecord.key),
            value: await encodeStructuredValue(rawRecord.value),
          };
          const recordSize = JSON.stringify(encodedRecord).length;
          if (
            batch.length > 0
            && (batch.length >= EXPORT_CHUNK_MAX_RECORDS || approxChars + recordSize > EXPORT_CHUNK_MAX_CHARS)
          ) {
            await flushBatch();
          }
          batch.push(encodedRecord);
          approxChars += recordSize;
          exportedRecords += 1;
        }
        await flushBatch();
      }
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  await ipcRenderer.invoke(channels.exportDone, {
    localStorageKeys: localStorageEntries.length,
    indexedDbDatabases: exportedDatabases,
    indexedDbRecords: exportedRecords,
  });
}

async function openTargetIdbForImport(meta: SerializedIdbDatabaseMeta): Promise<IDBDatabase> {
  // Probe existing database first so we never downgrade version and know if we
  // need a version bump to add missing object stores or indexes.
  const existing = await openExistingIdbDatabase(meta.name);
  let targetVersion = Math.max(1, meta.version);
  if (existing) {
    try {
      let needsSchemaUpgrade = false;
      const existingStores = extractStoreSchemas(existing);
      const existingByName = new Map(existingStores.map((store) => [store.name, store]));
      for (const store of meta.stores) {
        const currentStore = existingByName.get(store.name);
        if (!currentStore) {
          needsSchemaUpgrade = true;
          break;
        }
        const existingIndexNames = new Set(currentStore.indexes.map((idx) => idx.name));
        for (const idx of store.indexes) {
          if (!existingIndexNames.has(idx.name)) {
            needsSchemaUpgrade = true;
            break;
          }
        }
        if (needsSchemaUpgrade) break;
      }
      targetVersion = needsSchemaUpgrade
        ? Math.max(existing.version + 1, meta.version)
        : Math.max(existing.version, meta.version);
    } finally {
      try {
        existing.close();
      } catch {
        // ignore
      }
    }
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(meta.name, targetVersion);
    request.onupgradeneeded = () => {
      const db = request.result;
      const upgradeTx = request.transaction;
      for (const storeSchema of meta.stores) {
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(storeSchema.name)) {
          const createOptions: IDBObjectStoreParameters = {
            autoIncrement: storeSchema.autoIncrement,
          };
          if (storeSchema.keyPath !== null) {
            createOptions.keyPath = storeSchema.keyPath;
          }
          store = db.createObjectStore(storeSchema.name, createOptions);
        } else if (upgradeTx) {
          store = upgradeTx.objectStore(storeSchema.name);
        } else {
          continue;
        }
        for (const indexSchema of storeSchema.indexes) {
          if (!store.indexNames.contains(indexSchema.name)) {
            store.createIndex(indexSchema.name, indexSchema.keyPath, {
              unique: indexSchema.unique,
              multiEntry: indexSchema.multiEntry,
            });
          }
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`IndexedDB target open failed for ${meta.name}`));
    request.onblocked = () => reject(new Error(`IndexedDB target open blocked for ${meta.name}`));
  });
}

async function runImport(runId: string): Promise<void> {
  const channels = originMigrateChannels(runId);
  const plan = (await ipcRenderer.invoke(channels.importGetPlan)) as OriginMigrateImportPlan;

  // 1. Import localStorage without clobbering any key already set on daex-ui://app/.
  for (const [key, value] of plan.localStorageEntries) {
    if (window.localStorage.getItem(key) === null) {
      window.localStorage.setItem(key, value);
    }
  }
  for (const [key] of plan.localStorageEntries) {
    if (window.localStorage.getItem(key) === null) {
      throw new Error("localStorage verification failed after origin migration import");
    }
  }

  // 2. Import IndexedDB databases, stores, indexes, and records.
  const pulseHeartbeat = createThrottledHeartbeat(channels.heartbeat);
  let importedRecords = 0;
  for (const dbMeta of plan.databases) {
    pulseHeartbeat();
    const db = await openTargetIdbForImport(dbMeta);
    try {
      for (const storeSchema of dbMeta.stores) {
        const chunkCount = storeSchema.chunkCount;
        const expectedKeys: IDBValidKey[] = [];
        let storeImportedCount = 0;

        for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
          pulseHeartbeat();
          const chunk = (await ipcRenderer.invoke(channels.importGetChunk, {
            dbName: dbMeta.name,
            storeName: storeSchema.name,
            chunkIndex,
          })) as SerializedIdbRecord[];

          const decodedRecords = chunk.map((record) => ({
            key: decodeStructuredValue(record.key) as IDBValidKey,
            value: decodeStructuredValue(record.value),
          }));

          // Never clobber records already present on `daex-ui://app/`: check
          // existence inside the same readwrite transaction before writing.
          const tx = db.transaction(storeSchema.name, "readwrite");
          const store = tx.objectStore(storeSchema.name);
          for (const item of decodedRecords) {
            expectedKeys.push(item.key);
            const existsReq = store.count(item.key);
            existsReq.onsuccess = () => {
              if (existsReq.result === 0) {
                if (storeSchema.keyPath !== null) {
                  store.put(item.value);
                } else {
                  store.put(item.value, item.key);
                }
              }
            };
          }
          await idbTransactionDone(tx);
          storeImportedCount += decodedRecords.length;
          importedRecords += decodedRecords.length;
        }

        if (storeImportedCount !== storeSchema.recordCount) {
          throw new Error(
            `IndexedDB record count mismatch for ${dbMeta.name}/${storeSchema.name}: imported ${storeImportedCount}, expected ${storeSchema.recordCount}`,
          );
        }

        // Verify every migrated key is readable in the destination store.
        if (expectedKeys.length > 0) {
          const verifyTx = db.transaction(storeSchema.name, "readonly");
          const verifyStore = verifyTx.objectStore(storeSchema.name);
          const checks = expectedKeys.map((key) => idbRequestPromise(verifyStore.count(key)));
          const counts = await Promise.all(checks);
          if (counts.some((count) => count < 1)) {
            throw new Error(`IndexedDB key verification failed for ${dbMeta.name}/${storeSchema.name}`);
          }
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  await ipcRenderer.invoke(channels.importDone, {
    verified: true,
    localStorageKeys: plan.localStorageEntries.length,
    indexedDbDatabases: plan.databases.length,
    indexedDbRecords: importedRecords,
  });
}

function startMigrationWorker(): void {
  const mode = readArgvFlag(ORIGIN_MIGRATE_MODE_ARGV_PREFIX);
  const runId = readArgvFlag(ORIGIN_MIGRATE_RUN_ARGV_PREFIX);
  if (!runId || (mode !== "export" && mode !== "import")) return;

  const channels = originMigrateChannels(runId);
  const execute = mode === "export" ? () => runExport(runId) : () => runImport(runId);
  void execute().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    void ipcRenderer.invoke(channels.reportError, { message }).catch(() => undefined);
  });
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", startMigrationWorker, { once: true });
} else {
  startMigrationWorker();
}

import fs from "node:fs";
import path from "node:path";
import {
  createAccountCacheStore,
  createStoreRegistry,
  type AccountCacheHealth,
  type AccountCacheLogger,
  type AccountCacheSyncListener,
  type AccountCacheSyncStatus,
  type AccountCacheUploadResult,
} from "./accountCacheStore";
import { machineAccountStoreLogger } from "./accountCacheDiagnostics";
import { uploadAccountItems } from "./accountCacheUpload";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import {
  ACCOUNT_VAULT_PULL_SCHEMA,
  NEWER_VAULT_KINDS,
  isAccountVaultItemKind,
  readVaultItemAccount,
  readWhereScope,
  type AccountStaleDelete,
  type AccountVaultItem,
  type AccountVaultItemKind,
  type AccountVaultWhereChange,
  type AccountVaultWrite,
  type VaultItemAccount,
  type AccountWriteResult,
} from "../push/accountRelayRows";
import {
  ACCOUNT_VAULT_LOCAL_REVISION_PREFIX,
  ACCOUNT_VAULT_NO_REVISION,
  type AccountVaultWriteOptions,
} from "../../../../desktop/src/shared/types/accountVault";
import { isClaudeSetupVaultKey } from "../../../../desktop/src/shared/cloudClaude";
import { copilotCloudKeyScope, isRetiredClaudeSignIn, isRetiredLoginCopy, isRetiredOpenCodeSignIn } from "../../../../desktop/src/shared/cloudSignIns";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { whereAllowsLocalMachine } from "../../../../desktop/src/main/services/account/localMachineIdentity";
import type { WhereScope } from "../../../../desktop/src/shared/whereScope";

/**
 * The machine's copy of the vault.
 *
 * Same cache machinery as the settings store — it is literally the same helper
 * — and for the same reason: an agent that needed a network round trip to read
 * an API key would stall on every launch, and a laptop on a train would stop
 * working. The account makes credentials follow you; it does not make them
 * require a server.
 *
 * What is different, and therefore what lives here, is three things: a
 * `<scope, kind, key>` axis; the rule that the server's "I cannot read this"
 * must never overwrite a value that still works here; and sign-out behaviour.
 * The file holds credentials, so it is **purged on a deliberate sign-out** —
 * settings survive a sign-out, the vault does not. Resetting someone's theme
 * because their token expired reads as data loss; leaving synced API keys
 * readable on a machine they just signed out of is the wrong default for a
 * shared or handed-on laptop.
 */

const CACHE_FILE = "account-vault.json.enc";
const LEGACY_CACHE_FILE = "account-vault.json";
const CACHE_VERSION = 1;
const DEFAULT_SYNC_INTERVAL_MS = 30_000;
/** How long checked writes over a row the relay cannot open wait (see `unreadableHolds`). */
const UNREADABLE_HOLD_MIN_MS = 60_000;
const UNREADABLE_HOLD_MAX_MS = 60 * 60_000;
const CACHE_PAYLOAD_KEY = "account.vault.cache.v1";
/** The Worker's `MAX_ITEMS_PER_WRITE`; a longer batch is refused whole (413). */
const MAX_ITEMS_PER_PUT = 100;

/** Separator for the composite cache key. NUL cannot occur in any of the three. */
const KEY_SEPARATOR = "\u0000";

export type AccountVaultLogger = AccountCacheLogger;

type CachedItem = {
  value: string | null;
  updatedAt: string;
  writerDeviceId: string | null;
  refreshOwner: string | null;
  /** True on a tombstone: the key was deleted on some machine. */
  deleted?: boolean;
  /**
   * Not for this computer: the relay sends no value. A value this machine held
   * before stays until `forgetWithheld`, so the sign-in sync can tell whose
   * files to remove and whether the newest login is in the account.
   */
  withheld?: true;
  /** Whose sign-in a withheld item is. */
  account?: VaultItemAccount;
  where?: WhereScope;
  keyRevision?: string;
  whereAt?: string;
  /** True when the row holds an unconfirmed local write awaiting server pull reconciliation. */
  unconfirmed?: true;
};

type PendingWrite = {
  scope: string;
  kind: AccountVaultItemKind;
  key: string;
  value: string | null;
  deleted: boolean;
  refreshOwner: string | null;
  /** Monotonic per cache; see `AccountCachePending` for why it is not a time. */
  seq: number;
  /** Cache-owned; see `AccountCachePending`. */
  queuedAt?: string;
  parked?: { reason: string; at: string };
  /**
   * The account's revision of the item this write replaces, as far as this
   * machine knows (`ACCOUNT_VAULT_NO_REVISION` for none). Absent on an entry
   * queued before revisions existed.
   */
  baseRevision?: string;
  /** The caller named a revision: the relay writes this only while the row still has `baseRevision`. */
  checkRevision?: true;
  /**
   * Exact value of an earlier in-flight write from THIS machine whose transport
   * acknowledgment was lost after this newer checked write superseded it. Used
   * to distinguish our own just-committed upload from another machine's edit.
   */
  uncertainPriorValue?: string;
  /** The computers a new sign-in is for; absent keeps the row's. */
  where?: WhereScope | null;
};

/**
 * What a write answers: `queued` (this machine holds it and uploads it),
 * `stale` (it named a revision the item no longer has here; nothing changed),
 * or `refused` (signed out, another account, or the cache could not be saved).
 */
export type AccountVaultWriteAnswer = "queued" | "stale" | "refused";

type AccountVaultStoreWriteOptions = AccountVaultWriteOptions & {
  /** Relay metadata stays local to the brain store and is never a wire arg. */
  refreshOwner?: string | null;
  /** The computers a new sign-in is for; absent keeps the row's, null is every computer. */
  where?: WhereScope | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}


function readNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function decodeCachedItem(value: unknown): CachedItem | null {
  if (!isRecord(value)) return null;
  const updatedAt = nonEmptyString(value.updatedAt);
  const itemValue = value.value === null || typeof value.value === "string" ? value.value : undefined;
  const writerDeviceId = readNullableString(value.writerDeviceId);
  const refreshOwner = readNullableString(value.refreshOwner);
  if (!updatedAt || itemValue === undefined || writerDeviceId === undefined || refreshOwner === undefined) return null;
  if (value.deleted !== undefined && typeof value.deleted !== "boolean") return null;
  const where = readWhereScope(value.where);
  const whereAt = nonEmptyString(value.whereAt);
  return {
    value: itemValue,
    updatedAt,
    writerDeviceId,
    refreshOwner,
    ...(value.deleted === true ? { deleted: true } : {}),
    ...(value.withheld === true ? { withheld: true as const, ...readVaultItemAccount(value.account) } : {}),
    ...(typeof value.keyRevision === "string" ? { keyRevision: value.keyRevision } : {}),
    ...(where && whereAt ? { where, whereAt } : {}),
    ...(value.unconfirmed === true ? { unconfirmed: true as const } : {}),
  };
}

function decodePendingWrite(value: unknown): PendingWrite | null {
  if (!isRecord(value)) return null;
  const scope = nonEmptyString(value.scope);
  const kind = isAccountVaultItemKind(value.kind) ? value.kind : null;
  const key = nonEmptyString(value.key);
  const itemValue = value.value === null || typeof value.value === "string" ? value.value : undefined;
  const refreshOwner = readNullableString(value.refreshOwner);
  if (
    !scope
    || !kind
    || !key
    || itemValue === undefined
    || typeof value.deleted !== "boolean"
    || refreshOwner === undefined
    || typeof value.seq !== "number"
    || !Number.isSafeInteger(value.seq)
    || value.seq <= 0
  ) return null;
  const baseRevision = nonEmptyString(value.baseRevision);
  return {
    scope,
    kind,
    key,
    value: itemValue,
    deleted: value.deleted,
    refreshOwner,
    seq: value.seq,
    ...(baseRevision ? { baseRevision } : {}),
    // A check without a revision to check against would never pass; it goes as a plain write.
    ...(baseRevision && value.checkRevision === true ? { checkRevision: true as const } : {}),
    ...(typeof value.uncertainPriorValue === "string" ? { uncertainPriorValue: value.uncertainPriorValue } : {}),
    ...(value.where === null ? { where: null } : readWhereScope(value.where) ? { where: readWhereScope(value.where) } : {}),
  };
}

/** `<scope> <kind> <key>`, NUL-separated. */
function cacheKey(scope: string, kind: string, key: string): string {
  return `${scope}${KEY_SEPARATOR}${kind}${KEY_SEPARATOR}${key}`;
}

function splitCacheKey(
  composite: string,
): { scope: string; kind: AccountVaultItemKind; key: string } | null {
  const parts = composite.split(KEY_SEPARATOR);
  if (parts.length !== 3 || !parts[0] || !parts[2] || !isAccountVaultItemKind(parts[1])) return null;
  return {
    scope: parts[0]!,
    kind: parts[1],
    key: parts[2]!,
  };
}

export type AccountVaultRelay = {
  /**
   * Where the relay lives (the push relay client's `baseUrl`). What the cache
   * learned about the relay is kept against it, so a different relay is asked
   * again.
   */
  baseUrl?: string;
  getAccountVault(options?: { since?: string | null; scope?: string | null }): Promise<{
    items: AccountVaultItem[];
    cursor: string | null;
    truncated: boolean;
  } | null>;
  /** `results` only from a relay that answers per item; see `AccountWriteResult`. */
  putAccountVault(
    items: AccountVaultWrite[],
    deviceId: string | null,
  ): Promise<{ updatedAt: string | null; results?: AccountWriteResult<AccountVaultItem>[] } | null>;
  deleteAccountVaultItem(
    scope: string,
    kind: string,
    key: string,
    options?: { writtenAt?: string | null; deviceId?: string | null; ifRevision?: string | null },
  ): Promise<boolean | AccountStaleDelete<AccountVaultItem> | null>;
  putAccountVaultWhere?(
    items: ReadonlyArray<{ scope: string; kind: AccountVaultItemKind; key: string }>,
    change: AccountVaultWhereChange,
  ): Promise<"ok" | "unsupported" | "stale" | null>;
};

export function createAccountVaultStore(args: {
  adeDir: string;
  relay: AccountVaultRelay | null;
  getAccountUserId: () => string | null;
  getDeviceId?: () => string | null;
  logger?: AccountVaultLogger;
  now?: () => number;
}) {
  const excludedKey = (kind: string, key: string, where?: WhereScope | null) => {
    if (kind === "integration" && isClaudeSetupVaultKey(key) && !isAdeCloudComputer()) return true;
    // Older relay responses and offline caches predate scope metadata.
    const cloudOnly = copilotCloudKeyScope(kind, key, where);
    return (cloudOnly !== null || kind === "provider_api_key") && !whereAllowsLocalMachine(cloudOnly ?? where);
  };
  const now = args.now ?? Date.now;
  const logger = args.logger ?? { info: () => {}, warn: () => {} };
  const cachePath = path.join(args.adeDir, CACHE_FILE);
  const legacyCachePath = path.join(args.adeDir, LEGACY_CACHE_FILE);
  // The cache payload uses the same machine key as credentials.json.enc, but
  // has its own encrypted envelope and path. Tests can point both paths at a
  // temporary directory without touching the user's live ADE state.
  const encryptedCacheStore = new EncryptedFileCredentialStore({
    credentialsPath: cachePath,
    machineKeyPath: path.join(args.adeDir, "secrets", ".machine-key"),
    lockPath: `${cachePath}.lock`,
    // The account cache parses this payload once and keeps the rows; a
    // settled-read copy would be a second decrypted vault, never read again.
    cacheSettledReads: false,
  });
  let legacyCacheLoaded = false;

  const removeLegacyCache = (): void => {
    if (!fs.existsSync(legacyCachePath)) {
      legacyCacheLoaded = false;
      return;
    }
    try {
      fs.rmSync(legacyCachePath, { force: true });
      legacyCacheLoaded = false;
    } catch (error) {
      logger.warn("account.vault_legacy_cache_remove_failed", {
        error: error instanceof Error ? error.message : String(error ?? ""),
      });
    }
  };

  const readCacheFile = (targetPath: string): unknown | null => {
    if (fs.existsSync(targetPath)) {
      const encrypted = encryptedCacheStore.getSync(CACHE_PAYLOAD_KEY);
      if (!encrypted) return null;
      try {
        const parsed = JSON.parse(encrypted) as unknown;
        // A previous migration may have completed before its cleanup. Once a
        // valid encrypted copy is readable, the plaintext sibling is no longer
        // needed and must not remain as a second credential source.
        removeLegacyCache();
        return parsed;
      } catch {
        return null;
      }
    }
    if (!fs.existsSync(legacyCachePath)) return null;
    try {
      legacyCacheLoaded = true;
      return JSON.parse(fs.readFileSync(legacyCachePath, "utf8")) as unknown;
    } catch {
      legacyCacheLoaded = false;
      return null;
    }
  };

  const writeCacheFile = (_targetPath: string, contents: string): void => {
    // EncryptedFileCredentialStore performs the lock, atomic replacement, and
    // 0600 creation. The plaintext legacy file is removed only after this
    // encrypted write succeeds.
    encryptedCacheStore.setSync(CACHE_PAYLOAD_KEY, contents);
    if (legacyCacheLoaded || fs.existsSync(legacyCachePath)) removeLegacyCache();
  };

  /**
   * Checked writes on hold, by cache key. A checked write that loses to a row
   * the relay cannot open (a rotated `VAULT_ENCRYPTION_KEY`) leaves the cache
   * on its old revision, because the cache keeps the readable value (see
   * `toRow`). Without this hold, the caller reads that old revision again
   * and sends the same refused write on each tick. The wait doubles from 1
   * minute to 1 hour, and a write that reaches the account clears it.
   */
  const unreadableHolds = new Map<string, { refusals: number; until: number }>();
  const holdUnreadable = (composite: string, kind: string): void => {
    const refusals = (unreadableHolds.get(composite)?.refusals ?? 0) + 1;
    const waitMs = Math.min(UNREADABLE_HOLD_MAX_MS, UNREADABLE_HOLD_MIN_MS * 2 ** Math.min(refusals - 1, 6));
    unreadableHolds.set(composite, { refusals, until: now() + waitMs });
    logger.info("account.vault_checked_write_held", { kind, refusals, waitMs });
  };
  const noteUploadResult = (
    pending: readonly PendingWrite[],
    result: AccountCacheUploadResult<AccountVaultItem> | null,
  ): void => {
    if (!result) return;
    const bySeq = new Map(pending.map((entry) => [entry.seq, entry]));
    for (const seq of result.completedSeqs ?? []) {
      const entry = bySeq.get(seq);
      if (entry) unreadableHolds.delete(cacheKey(entry.scope, entry.kind, entry.key));
    }
    for (const { seq, current } of result.superseded ?? []) {
      const entry = bySeq.get(seq);
      if (!entry || !current || current.deleted || current.value !== null) continue;
      holdUnreadable(cacheKey(entry.scope, entry.kind, entry.key), entry.kind);
    }
  };

  const cache = createAccountCacheStore<CachedItem, PendingWrite, AccountVaultItem>({
    adeDir: args.adeDir,
    cacheFileName: CACHE_FILE,
    cacheVersion: CACHE_VERSION,
    rowsField: "items",
    getAccountUserId: args.getAccountUserId,
    logger,
    defaultSyncIntervalMs: DEFAULT_SYNC_INTERVAL_MS,
    changeMarkKind: "vault",
    flushOnWriteAfterMs: 250,
    pullSchema: { schema: ACCOUNT_VAULT_PULL_SCHEMA, resetEvent: "account.vault_cursor_reset" },
    now,
    events: {
      writeFailed: "account.vault_cache_write_failed",
      mutationDropped: "account.vault_mutation_dropped",
      uploadFailed: "account.vault_upload_failed",
      pullFailed: "account.vault_pull_failed",
      pullTruncated: "account.vault_pull_truncated",
      cacheEntryDropped: "account.vault_cache_entry_dropped",
      purgeFailed: "account.vault_purge_failed",
      itemsParked: "account.vault_items_parked",
      writesSuperseded: "account.vault_writes_superseded",
    },
    readFile: (file) => {
      const loaded = readCacheFile(file);
      // Discard offline and hourly parked uploads from older versions before
      // scheduling sync. Keep the rows visible for cleanup and preserve deletes.
      if (isRecord(loaded) && Array.isArray(loaded.pending)) {
        loaded.pending = loaded.pending.filter((entry) => !isRecord(entry) || entry.deleted === true
          || typeof entry.kind !== "string" || typeof entry.key !== "string"
          || (!isRetiredClaudeSignIn(entry.kind, entry.key) && !isRetiredLoginCopy(entry.kind, entry.key)));
      }
      if (isRecord(loaded) && isRecord(loaded.items)) {
        for (const [composite, row] of Object.entries(loaded.items)) {
          const parts = splitCacheKey(composite);
          if (parts && isRetiredLoginCopy(parts.kind, parts.key) && isRecord(row)) row.value = null;
        }
      }
      return loaded;
    },
    writeFile: writeCacheFile,
    hasRelay: () => args.relay !== null,
    relayId: () => args.relay?.baseUrl ?? null,
    pendingMatches: (existing, write) =>
      existing.scope === write.scope
      && existing.kind === write.kind
      && existing.key === write.key,
    advancePendingOnLanded: (pending, landed, updatedAt) => (
      pending.baseRevision !== undefined && pending.baseRevision === landed.baseRevision
        ? { ...pending, baseRevision: updatedAt, uncertainPriorValue: undefined }
        : pending
    ),
    noteUncertainInFlight: (pending, inFlight) => (
      !inFlight.deleted
      && typeof inFlight.value === "string"
      && (pending.seq === inFlight.seq
        || (pending.checkRevision && pending.baseRevision !== undefined && pending.baseRevision === inFlight.baseRevision))
        ? { ...pending, uncertainPriorValue: inFlight.value }
        : pending
    ),
    pendingKey: (entry) => cacheKey(entry.scope, entry.kind, entry.key),
    remoteKey: (item) => cacheKey(item.scope, item.kind, item.key),
    decodeRow: decodeCachedItem,
    decodePending: decodePendingWrite,
    async upload(pending, abandoned) {
      const relay = args.relay!;
      const deviceId = args.getDeviceId?.() ?? null;
      let lastGatedSuperseded: { firstSeq: number; second: PendingWrite } | null = null;
      const runUploadBatch = async (entries: PendingWrite[]) => {
        const batchWrites = entries.filter((entry) => !entry.deleted && entry.value != null);
        const batchDeletes = entries.filter((entry) => entry.deleted);
        // Two-row CAS safety for App Store Connect split storage: whenever a
        // sync batch mutates BOTH `appstore` and `appstore_teams` (with at least
        // the earlier-queued op being a write), execute the earlier-queued row
        // FIRST and gate the second row (write OR delete) on the first landing.
        // - Removing the default team queues `appstore` first, then companion
        //   PUT (if bindings survive) or DELETE: if `appstore` is stale/rejected,
        //   `appstore_teams` is untouched (and marked superseded/rejected so it
        //   never runs alone on the next sync), keeping all surviving teams intact.
        // - Adding/updating teams queues `appstore_teams` first, then `appstore`:
        //   if `appstore_teams` is stale/rejected, `appstore` is not updated.
        const ascPrimary = entries.find(
          (entry) => entry.scope === "all" && entry.kind === "integration" && entry.key === "appstore",
        );
        const ascCompanion = entries.find(
          (entry) => entry.scope === "all" && entry.kind === "integration" && entry.key === "appstore_teams",
        );
        const sequencedPair = ascPrimary && ascCompanion
          ? (ascPrimary.deleted && ascCompanion.deleted
              // When disconnecting both rows, delete `appstore_teams` FIRST so a
              // failed companion delete can never leave an orphan behind a tombstoned primary.
              ? { first: ascCompanion, second: ascPrimary }
              : !ascPrimary.deleted && ascCompanion.deleted
                // Whenever `appstore` is being written and `appstore_teams` is being deleted,
                // ALWAYS land `appstore` first regardless of seq so a stale primary never
                // deletes the surviving companion team.
                ? { first: ascPrimary, second: ascCompanion }
                : ascPrimary.seq < ascCompanion.seq
                  ? (!ascPrimary.deleted ? { first: ascPrimary, second: ascCompanion } : null)
                  : (!ascCompanion.deleted ? { first: ascCompanion, second: ascPrimary } : null))
          : null;
        const initialWrites = sequencedPair
          ? batchWrites.filter((entry) => entry.seq !== sequencedPair.second.seq)
          : batchWrites;
        const initialDeletes = sequencedPair
          ? batchDeletes.filter((entry) => entry.seq !== sequencedPair.second.seq)
          : batchDeletes;
        const firstResult = await uploadAccountItems<PendingWrite, AccountVaultItem>({
          groups: [
            initialWrites.filter((entry) => !NEWER_VAULT_KINDS.has(entry.kind)),
            initialWrites.filter((entry) => NEWER_VAULT_KINDS.has(entry.kind)),
          ],
          deletes: initialDeletes,
          maxBatch: MAX_ITEMS_PER_PUT,
          put: (batch) => relay.putAccountVault(
            batch.map((entry) => ({
              scope: entry.scope,
              kind: entry.kind,
              key: entry.key,
              value: entry.value!,
              refreshOwner: entry.refreshOwner,
              ...(entry.queuedAt ? { writtenAt: entry.queuedAt } : {}),
              ...(entry.checkRevision && entry.baseRevision ? { ifRevision: entry.baseRevision } : {}),
              ...(entry.where !== undefined ? { where: entry.where } : {}),
            })),
            deviceId,
          ),
          del: (entry) => relay.deleteAccountVaultItem(entry.scope, entry.kind, entry.key, {
            writtenAt: entry.queuedAt ?? null,
            deviceId,
            ...(entry.checkRevision && entry.baseRevision ? { ifRevision: entry.baseRevision } : {}),
          }),
          abandoned,
        });
        if (!firstResult || !sequencedPair) return firstResult;
        const { first: firstAsc, second: secondAsc } = sequencedPair;
        const firstSuperseded = (firstResult.superseded ?? []).some((item) => item.seq === firstAsc.seq);
        const firstRejectedEntry = (firstResult.rejected ?? []).find((item) => item.seq === firstAsc.seq);
        const firstCompleted = (firstResult.completedSeqs ?? []).includes(firstAsc.seq)
          && !firstSuperseded
          && !firstRejectedEntry;
        if (!firstCompleted) {
          if (firstSuperseded) {
            lastGatedSuperseded = { firstSeq: firstAsc.seq, second: secondAsc };
            // Paginate the scoped vault view so a companion beyond page 1 or a
            // failed lookup never produces a false `current: null` that deletes
            // a real local row.
            let foundSecond: AccountVaultItem | null = null;
            let lookupComplete = false;
            let cursor: string | null = null;
            for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
              const page: Awaited<ReturnType<typeof relay.getAccountVault>> =
                await relay.getAccountVault({ scope: secondAsc.scope, since: cursor }).catch(() => null);
              if (!page) break;
              const match = page.items.find(
                (item) => item.scope === secondAsc.scope && item.kind === secondAsc.kind && item.key === secondAsc.key,
              );
              if (match) {
                foundSecond = match;
                lookupComplete = true;
                break;
              }
              if (!page.truncated || !page.cursor || page.cursor === cursor) {
                lookupComplete = !page.truncated;
                break;
              }
              cursor = page.cursor;
            }
            return {
              ...firstResult,
              superseded: [
                ...(firstResult.superseded ?? []),
                {
                  seq: secondAsc.seq,
                  current: foundSecond,
                  ...(!foundSecond && !lookupComplete ? { keepCachedRow: true } : {}),
                },
              ],
            };
          }
          if (firstRejectedEntry) {
            return {
              ...firstResult,
              rejected: [...(firstResult.rejected ?? []), { seq: secondAsc.seq, reason: firstRejectedEntry.reason }],
            };
          }
          return firstResult;
        }
        const secondResult = await uploadAccountItems<PendingWrite, AccountVaultItem>({
          groups: !secondAsc.deleted && secondAsc.value != null ? [[secondAsc]] : [],
          deletes: secondAsc.deleted ? [secondAsc] : [],
          maxBatch: MAX_ITEMS_PER_PUT,
          put: (batch) => relay.putAccountVault(
            batch.map((entry) => ({
              scope: entry.scope,
              kind: entry.kind,
              key: entry.key,
              value: entry.value!,
              refreshOwner: entry.refreshOwner,
              ...(entry.queuedAt ? { writtenAt: entry.queuedAt } : {}),
              ...(entry.checkRevision && entry.baseRevision ? { ifRevision: entry.baseRevision } : {}),
              ...(entry.where !== undefined ? { where: entry.where } : {}),
            })),
            deviceId,
          ),
          del: (entry) => relay.deleteAccountVaultItem(entry.scope, entry.kind, entry.key, {
            writtenAt: entry.queuedAt ?? null,
            deviceId,
            ...(entry.checkRevision && entry.baseRevision ? { ifRevision: entry.baseRevision } : {}),
          }),
          abandoned,
        });
        if (!secondResult) return firstResult;
        return {
          ...firstResult,
          // Keep the earlier stamp (`firstResult.updatedAt`), matching `uploadAccountItems`:
          // adopting a later stamp for the first row would mask a remote edit that landed
          // between the two sequential uploads.
          updatedAt: firstResult.updatedAt ?? secondResult.updatedAt,
          completedSeqs: [...new Set([
            ...(firstResult.completedSeqs ?? []),
            ...(secondResult.completedSeqs ?? []),
          ])],
          rejected: [...(firstResult.rejected ?? []), ...(secondResult.rejected ?? [])],
          superseded: [...(firstResult.superseded ?? []), ...(secondResult.superseded ?? [])],
          ...(secondResult.error !== undefined ? { error: secondResult.error } : {}),
        };
      };
      let result = await runUploadBatch(pending);
      // If a checked write/delete lost its prior in-flight upload's transport
      // acknowledgment and now hits `stale` against the exact row THIS device
      // just committed, advance its revision to that committed stamp and retry once.
      if (result && result.superseded?.length) {
        const gated = lastGatedSuperseded as { firstSeq: number; second: PendingWrite } | null;
        const pendingBySeq = new Map(pending.map((entry) => [entry.seq, entry]));
        const retryEntries: PendingWrite[] = [];
        const retrySeqs = new Set<number>();
        for (const item of result.superseded) {
          // Never retry a synthetically gated companion op on its own; it may
          // only retry if its gating primary/first op is also being retried.
          if (gated && item.seq === gated.second.seq) continue;
          const entry = pendingBySeq.get(item.seq);
          const cur = item.current;
          if (
            entry?.uncertainPriorValue !== undefined
            && cur
            && !cur.deleted
            && cur.value === entry.uncertainPriorValue
            && (deviceId === null || cur.writerDeviceId === deviceId)
          ) {
            retrySeqs.add(entry.seq);
            retryEntries.push({
              ...entry,
              baseRevision: cur.updatedAt,
              uncertainPriorValue: undefined,
            });
          }
        }
        if (gated && retrySeqs.has(gated.firstSeq) && !retrySeqs.has(gated.second.seq)) {
          retrySeqs.add(gated.second.seq);
          retryEntries.push(gated.second);
        }
        if (retryEntries.length > 0) {
          const retried = await runUploadBatch(retryEntries);
          const keptSuperseded = result.superseded.filter((item) => !retrySeqs.has(item.seq));
          const baseCompleted = result.completedSeqs ?? pending.map((entry) => entry.seq).filter((seq) => !retrySeqs.has(seq));
          if (retried) {
            const retriedCompleted = retried.completedSeqs ?? retryEntries.map((entry) => entry.seq);
            result = {
              ...result,
              updatedAt: result.updatedAt ?? retried.updatedAt,
              completedSeqs: [...new Set([...baseCompleted, ...retriedCompleted])],
              rejected: [...(result.rejected ?? []), ...(retried.rejected ?? [])],
              superseded: [...keptSuperseded, ...(retried.superseded ?? [])],
              ...(retried.error !== undefined ? { error: retried.error } : {}),
            };
          } else {
            // Keep retryEntries queued for the next sync rather than dropping them as superseded.
            result = {
              ...result,
              completedSeqs: baseCompleted,
              superseded: keptSuperseded,
              error: result.error ?? new Error("Account vault retry upload unavailable."),
            };
          }
        }
      }
      noteUploadResult(pending, result);
      return result;
    },
    async pull(cursor) {
      const page = await args.relay!.getAccountVault({ since: cursor });
      if (!page) return null;
      return { rows: page.items, cursor: page.cursor, truncated: page.truncated };
    },
    // A switch of computers that landed just before this machine's own write has that write's stamp.
    changedAtSameStamp: (item, cached) =>
      Boolean(item.withheld || (!item.deleted && excludedKey(item.kind, item.key, item.where))) !== Boolean(cached.withheld)
      || item.keyRevision !== cached.keyRevision
      || JSON.stringify(item.where ?? null) !== JSON.stringify(cached.where ?? null),
    toRow: (item, cached, context) => {
      const where = {
        ...(item.keyRevision ? { keyRevision: item.keyRevision } : {}),
        ...(item.where && item.whereAt ? { where: item.where, whereAt: item.whereAt } : {}),
      };
      // A tombstone is the one row that DOES have to replace a readable local
      // value: it says the credential was deleted on another machine, and the
      // consumer has to hear it.
      if (item.deleted) {
        return {
          value: null,
          updatedAt: item.updatedAt,
          writerDeviceId: item.writerDeviceId,
          refreshOwner: item.refreshOwner,
          deleted: true,
          ...where,
        };
      }
      if (isRetiredLoginCopy(item.kind, item.key)) {
        return {
          value: null, updatedAt: item.updatedAt, writerDeviceId: item.writerDeviceId,
          refreshOwner: item.refreshOwner, ...(item.withheld ? { withheld: true as const } : {}), ...where,
        };
      }
      if (item.withheld || excludedKey(item.kind, item.key, item.where)) {
        return {
          // Only provider_login keeps the cached value until its own reconciler calls
          // `forgetWithheld`. Other kinds (like MCP secrets) drop it immediately so
          // excluded computers and DAEX Cloud never retain stale credentials.
          value: item.kind === "provider_login" ? (cached?.value ?? null) : null,
          updatedAt: item.updatedAt,
          writerDeviceId: item.writerDeviceId,
          refreshOwner: item.refreshOwner,
          withheld: true,
          ...(item.account ? { account: item.account } : {}),
          ...where,
        };
      }
      // On a regular pull, a row the relay could not open keeps an existing
      // confirmed local credential visible so a server key rotation does not
      // wipe a working copy. When a local write was JUST superseded by an
      // unreadable server row, however, we MUST adopt `{ value: null }` rather
      // than leaving the rejected optimistic write looking server-confirmed.
      if (item.value === null && cached?.value != null && !context?.supersededLocalWrite) return null;
      return {
        value: item.value,
        updatedAt: item.updatedAt,
        writerDeviceId: item.writerDeviceId,
        refreshOwner: item.refreshOwner,
        ...where,
      };
    },
  });

  /**
   * Revisions. A row that came from the account (a pull, a landed write, a
   * refused write's answer) carries the relay's `updatedAt`, which is the
   * account's revision of it. A row with a write still queued here gets
   * `local:<seq>`: two local writes can share a clock stamp, a sequence never
   * repeats, so a caller that read before the other one never matches after.
   */
  const pendingFor = (current: { pending: PendingWrite[] }, composite: string): PendingWrite | undefined =>
    current.pending.find((entry) => cacheKey(entry.scope, entry.kind, entry.key) === composite);

  const revisionOf = (
    current: { pending: PendingWrite[]; rows: Record<string, CachedItem> },
    composite: string,
  ): string => {
    const pending = pendingFor(current, composite);
    if (pending) return `${ACCOUNT_VAULT_LOCAL_REVISION_PREFIX}${pending.seq}`;
    const row = current.rows[composite];
    if (!row) return ACCOUNT_VAULT_NO_REVISION;
    if (row.unconfirmed) return `${ACCOUNT_VAULT_LOCAL_REVISION_PREFIX}unconfirmed:${row.updatedAt}`;
    return row.updatedAt;
  };

  /**
   * The account's revision a new write replaces. A queued write that the new
   * one replaces never reaches the account, so its base carries over; if it was
   * already in flight and lands first, the relay lets the new one through as
   * this device's own last write. Undefined when a queued entry is older than
   * revisions, so its base is not known.
   */
  const baseFor = (
    current: { pending: PendingWrite[]; rows: Record<string, CachedItem> },
    composite: string,
  ): string | undefined => {
    const pending = pendingFor(current, composite);
    if (pending) return pending.baseRevision;
    const row = current.rows[composite];
    if (row?.unconfirmed) return undefined;
    return row?.updatedAt ?? ACCOUNT_VAULT_NO_REVISION;
  };

  /**
   * One write or delete. With `expectedRevision`, it goes only while the item
   * here still has that revision (else `stale`, and nothing changes), and the
   * relay checks it again against the account's row when it uploads.
   */
  const write = (
    scope: string,
    kind: AccountVaultItemKind,
    key: string,
    value: string | null,
    options: AccountVaultStoreWriteOptions | undefined,
  ): AccountVaultWriteAnswer => {
    if (value !== null && (isRetiredClaudeSignIn(kind, key) || isRetiredLoginCopy(kind, key))) return "refused";
    const expectedRevision = options?.expectedRevision;
    let stale = false;
    const queued = cache.mutate((current, queue) => {
      const composite = cacheKey(scope, kind, key);
      const before = current.rows[composite];
      const priorPending = pendingFor(current, composite);
      const baseRevision = baseFor(current, composite);
      if (expectedRevision !== undefined
        && (revisionOf(current, composite) !== expectedRevision
          || baseRevision === undefined
          || (unreadableHolds.get(composite)?.until ?? 0) > now()
          || (before && !before.deleted && before.withheld === true))) {
        stale = true;
        return;
      }
      const check = expectedRevision !== undefined ? { checkRevision: true as const } : {};
      const revision = baseRevision !== undefined ? { baseRevision } : {};
      const uncertain = priorPending?.uncertainPriorValue !== undefined
        ? { uncertainPriorValue: priorPending.uncertainPriorValue }
        : {};
      if (value === null) {
        // Keep a local tombstone rather than dropping the row. It is what stops
        // a stale page from a cursor taken before this delete from resurrecting
        // the key here, and it is what the pull hands to a consumer on another
        // machine so it can drop its own copy too.
        current.rows[composite] = {
          value: null,
          updatedAt: new Date(now()).toISOString(),
          writerDeviceId: args.getDeviceId?.() ?? null,
          refreshOwner: null,
          deleted: true,
        };
        queue({ scope, kind, key, value: null, deleted: true, refreshOwner: null, ...revision, ...check, ...uncertain });
        return;
      }
      const refreshOwner = options?.refreshOwner !== undefined
        ? options.refreshOwner
        : kind === "linear_refresh_token"
          ? (args.getDeviceId?.() ?? null)
          : null;
      // Writing the key again is what un-deletes it: the tombstone goes. The
      // item keeps its where, as it does on the account, unless the write names one.
      const kept = before && !before.deleted && options?.where === undefined
        ? {
          ...(before.withheld ? { withheld: true as const } : {}),
          ...(before.where && before.whereAt ? { where: before.where, whereAt: before.whereAt } : {}),
        }
        : options?.where ? { where: options.where, whereAt: new Date(now()).toISOString() } : {};
      // A queued write that this one replaces may have named the where the account has not heard yet.
      const queuedWhere = pendingFor(current, composite)?.where;
      const where = options?.where !== undefined ? options.where : queuedWhere;
      // A scoped write can originate outside its destination. Keep the upload
      // in the encrypted queue only until the relay acknowledges it.
      const withheld = (kind === "provider_api_key" && kept.withheld) || excludedKey(kind, key, kept.where);
      current.rows[composite] = {
        value: withheld ? null : value,
        ...(withheld ? { withheld: true as const } : {}),
        updatedAt: new Date(now()).toISOString(),
        writerDeviceId: args.getDeviceId?.() ?? null,
        refreshOwner,
        ...kept,
      };
      queue({ scope, kind, key, value, deleted: false, refreshOwner, ...revision, ...check, ...uncertain, ...(where !== undefined ? { where } : {}) });
    }, { expectedAccountUserId: options?.expectedAccountUserId });
    if (!queued) return "refused";
    return stale ? "stale" : "queued";
  };

  /**
   * The cached items' keys, split and sorted by key, for each scope and for
   * all of them. Every provider login pass, Jira read and
   * project secret read lists the vault, and each list split every key again.
   * Built once per cache revision (any write, pull, reset or account switch
   * changes it); the items themselves are always read live.
   */
  type SplitKey = { composite: string; split: { scope: string; kind: AccountVaultItemKind; key: string } };
  let keyIndex: { revision: number; all: SplitKey[]; byScope: Map<string, SplitKey[]> } | null = null;
  const indexedKeys = (scope: string | undefined): SplitKey[] => {
    const revision = cache.revision();
    if (keyIndex?.revision !== revision) {
      const all: SplitKey[] = [];
      for (const composite of Object.keys(cache.readCache().rows)) {
        const split = splitCacheKey(composite);
        if (split && !isRetiredOpenCodeSignIn(split.kind, split.key)) all.push({ composite, split });
      }
      // Stable, so keys equal across scopes keep the cache's order, as before.
      all.sort((left, right) => left.split.key.localeCompare(right.split.key));
      const byScope = new Map<string, SplitKey[]>();
      for (const entry of all) {
        const inScope = byScope.get(entry.split.scope);
        if (inScope) inScope.push(entry);
        else byScope.set(entry.split.scope, [entry]);
      }
      keyIndex = { revision, all, byScope };
    }
    return scope ? keyIndex.byScope.get(scope) ?? [] : keyIndex.all;
  };

  return {
    /**
     * Every item this machine knows about, with values omitted.
     *
     * The list surface never needs the credentials themselves, and a list call
     * that returned them would be one careless log line away from printing
     * every key a user owns.
     */
    list(scope?: string): Array<{
      scope: string;
      kind: AccountVaultItemKind;
      key: string;
      updatedAt: string;
      /** False when the relay could not open the stored bytes. */
      readable: boolean;
      refreshOwner: string | null;
      /** True on a tombstone, so a consumer can drop its own copy of the key. */
      deleted?: boolean;
      /** Pass back as `expectedRevision` to write only while the item is still this. */
      revision: string;
      /** Not for this computer. */
      withheld?: true;
      /** Whose sign-in a withheld item is. */
      account?: VaultItemAccount;
      where?: WhereScope;
      keyRevision?: string;
      whereAt?: string;
    }> {
      const entries = indexedKeys(scope);
      const current = cache.readCache();
      const queuedSeq = new Map(current.pending.map((entry) => [cacheKey(entry.scope, entry.kind, entry.key), entry.seq]));
      const rows = [];
      for (const { composite, split } of entries) {
        const item = current.rows[composite];
        if (!item) continue;
        const seq = queuedSeq.get(composite);
        const excluded = !item.deleted && excludedKey(split.kind, split.key, item.where);
        rows.push({
          ...split,
          updatedAt: item.updatedAt,
          ...(item.keyRevision ? { keyRevision: item.keyRevision } : {}),
          readable: !excluded && item.value !== null,
          refreshOwner: item.refreshOwner,
          ...(item.deleted === true ? { deleted: true } : {}),
          // Same rule as `revisionOf`, without a scan of the queue per row.
          revision: seq !== undefined ? `${ACCOUNT_VAULT_LOCAL_REVISION_PREFIX}${seq}` : item.updatedAt,
          ...(item.withheld || excluded ? { withheld: true as const, ...(item.account ? { account: item.account } : {}) } : {}),
          ...(item.where && item.whereAt ? { where: item.where, whereAt: item.whereAt } : {}),
        });
      }
      // Already in key order: the index is sorted.
      return rows;
    },

    /** The credential itself. Callers are the services that use it, not the UI. */
    get(scope: string, kind: AccountVaultItemKind, key: string): string | null {
      const row = cache.readCache().rows[cacheKey(scope, kind, key)];
      return row && !excludedKey(kind, key, row.where) ? row.value : null;
    },

    /** Queue a write. False when it was refused, or (with `expectedRevision`) stale. */
    set(
      scope: string,
      kind: AccountVaultItemKind,
      key: string,
      value: string,
      options?: AccountVaultStoreWriteOptions,
    ): boolean {
      return write(scope, kind, key, value, options) === "queued";
    },

    /** Queue a delete (a tombstone). False when it was refused, or (with `expectedRevision`) stale. */
    remove(
      scope: string,
      kind: AccountVaultItemKind,
      key: string,
      options?: AccountVaultWriteOptions,
    ): boolean {
      return write(scope, kind, key, null, options) === "queued";
    },

    /** `set` with the answer, so a caller that named a revision can tell `stale` from refused. */
    trySet(
      scope: string,
      kind: AccountVaultItemKind,
      key: string,
      value: string,
      options?: AccountVaultStoreWriteOptions,
    ): AccountVaultWriteAnswer {
      return write(scope, kind, key, value, options);
    },

    /** `remove` with the answer; see `trySet`. */
    tryRemove(
      scope: string,
      kind: AccountVaultItemKind,
      key: string,
      options?: AccountVaultWriteOptions,
    ): AccountVaultWriteAnswer {
      return write(scope, kind, key, null, options);
    },

    /**
     * Change which computers these items are for, on the account at once (it
     * is the person's click, and the account decides), then take the answer.
     * Never queued: a switch that could not be made now says so.
     */
    async setWhere(
      items: ReadonlyArray<{ scope: string; kind: AccountVaultItemKind; key: string }>,
      change: AccountVaultWhereChange,
      options?: Pick<AccountVaultWriteOptions, "expectedAccountUserId">,
    ): Promise<"ok" | "unsupported" | "stale" | "unavailable"> {
      // A caller that doesn't name the account is still bound to the one
      // signed in before the first await, for every kind of vault item.
      const currentOwner = args.getAccountUserId();
      const owner = options?.expectedAccountUserId ?? currentOwner;
      if (!owner || owner !== currentOwner) return "unavailable";
      if (!args.relay?.putAccountVaultWhere || items.some(({ kind, key }) => isRetiredOpenCodeSignIn(kind, key))) return "unsupported";
      // A write still queued here goes first, so the account has every row the
      // switch is about. If sync fails or any requested item is still queued
      // locally (not yet uploaded), refuse rather than scoping only a subset
      // and letting a later upload land unrestricted.
      const preSync = await cache.sync();
      // No wait between this check and the relay call, which holds the same
      // account until its answer.
      if (owner !== args.getAccountUserId()) return "unavailable";
      const targetKeys = new Set(items.map((item) => cacheKey(item.scope, item.kind, item.key)));
      const hasPendingTarget = cache.readCache().pending.some((entry) => targetKeys.has(cacheKey(entry.scope, entry.kind, entry.key)));
      if (preSync !== "ready" || hasPendingTarget) return "unavailable";
      const answer = await args.relay.putAccountVaultWhere(items, change);
      if (answer === "ok") await cache.sync();
      return answer ?? "unavailable";
    },

    /** Drop the value this machine still holds of an item that is not for it (see `CachedItem.withheld`). */
    forgetWithheld(scope: string, kind: AccountVaultItemKind, key: string): void {
      const composite = cacheKey(scope, kind, key);
      const row = cache.readCache().rows[composite];
      if (!row?.withheld || row.value === null) return;
      cache.mutate((current) => {
        const held = current.rows[composite];
        if (held?.withheld) current.rows[composite] = { ...held, value: null };
      });
    },

    /**
     * Flush what is queued, then take what changed. Single-flight. With
     * `maxAgeMs`, answers from the cache when the last successful pull is
     * younger than that and nothing is queued, so a read path can ask for
     * freshness without paying a request per call.
     */
    sync(options?: { maxAgeMs?: number } | null): Promise<AccountCacheSyncStatus> {
      const maxAgeMs = options?.maxAgeMs;
      return typeof maxAgeMs === "number" && Number.isFinite(maxAgeMs)
        ? cache.syncIfStale(maxAgeMs)
        : cache.sync();
    },

    /**
     * How this machine's vault sync is doing, without the network. ADE MCP's
     * status and Settings show it: a vault that cannot sync never receives the
     * account's ADE MCP secret.
     */
    health(): AccountCacheHealth {
      return cache.health();
    },

    /** Keys in one scope and kind whose write from this machine has not reached the account yet. */
    pendingKeys(scope: string, kind: AccountVaultItemKind): string[] {
      return cache.pendingKeys()
        .map(splitCacheKey)
        .filter((split): split is NonNullable<typeof split> => split !== null && split.scope === scope && split.kind === kind)
        .map((split) => split.key);
    },

    /** Keys in one scope and kind whose write the account service refused (parked, retried hourly). */
    parkedKeys(scope: string, kind: AccountVaultItemKind): string[] {
      return cache.parkedKeys()
        .map(splitCacheKey)
        .filter((split): split is NonNullable<typeof split> => split !== null && split.scope === scope && split.kind === kind)
        .map((split) => split.key);
    },

    /** Start (or join) the shared background sync. Refcounted; see the helper. */
    startPeriodicSync(intervalMs = DEFAULT_SYNC_INTERVAL_MS, onSync?: AccountCacheSyncListener): () => void {
      return cache.startPeriodicSync(intervalMs, onSync);
    },

    /**
     * Remove every account-held credential from this machine.
     *
     * Called on a deliberate sign-out. The cache file is deleted rather than
     * emptied, so nothing is left for a later reader to find, and any queued
     * upload goes with it — a signed-out machine has no business finishing a
     * write to an account it just left. A sync already in flight is abandoned
     * by the cache epoch rather than allowed to persist what it pulled.
     *
     * Device-only secrets are untouched: they never lived here.
     */
    purge(): void {
      cache.resetAndDelete();
      removeLegacyCache();
      logger.info("account.vault_purged", {});
    },

    /** Drop the in-memory cache so the next read reloads the encrypted file from disk. */
    reloadFromDisk(): void {
      cache.reloadFromDisk();
    },

    /** Also log to `logger`; see `getSharedAccountVaultStore`. */
    attachLogger(logger: AccountVaultLogger): void {
      cache.attachLogger(logger);
    },

    cachePathForTests(): string {
      return cache.cachePath;
    },
  };
}

export type AccountVaultStore = ReturnType<typeof createAccountVaultStore>;

const registry = createStoreRegistry<AccountVaultStore>();

export function getSharedAccountVaultStore(
  adeDir: string,
  create: () => AccountVaultStore,
): AccountVaultStore {
  return registry.get(adeDir, () => {
    const store = create();
    // Machine-shared: its failures belong in the machine's log, whoever built it.
    const machineLogger = machineAccountStoreLogger(adeDir);
    if (machineLogger) store.attachLogger(machineLogger);
    return store;
  });
}

export function resetSharedAccountVaultStoresForTests(): void {
  registry.resetForTests();
}

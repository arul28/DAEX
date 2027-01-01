import {
  createAccountCacheStore,
  createStoreRegistry,
  type AccountCacheHealth,
  type AccountCacheLogger,
  type AccountCacheSyncStatus,
} from "./accountCacheStore";
import { isDeepStrictEqual } from "node:util";
import {
  accountSettingSize,
  LANE_TEMPLATES_KEY,
  MAX_ACCOUNT_SETTING_CHARS,
  editedLaneTemplateTimes,
  laneTemplateTimes,
  mergeLaneTemplates,
  takeLaneTemplateTimes,
  withLaneTemplateTimes,
  type LaneTemplateTimes,
} from "../../../../desktop/src/main/services/lanes/laneTemplateRow";
import { machineAccountStoreLogger } from "./accountCacheDiagnostics";
import { uploadAccountItems, type AccountPutAnswer } from "./accountCacheUpload";
import type {
  AccountSettingRecord,
  AccountSettingWrite,
  AccountStaleDelete,
  AccountWriteResult,
} from "../push/accountRelayRows";
import { ACCOUNT_SCOPE_ALL } from "../../../../desktop/src/shared/accountSettingsScope";
import {
  PROVIDER_LOGINS_CLOUD_SETTING,
  applyCloudSettingDelta,
  composeCloudSettingDelta,
  type CloudSettingDelta,
} from "../../../../desktop/src/shared/providerLoginsCloudSetting";
import {
  ACCOUNT_SETTINGS_REVISION_ABSENT,
  type AccountSettingsWriteOptions,
} from "../../../../desktop/src/shared/types/accountSettings";

/**
 * The machine's copy of the account settings store.
 *
 * All of the cache machinery — the `0600` file, the queue, single-flight
 * push-then-pull, the shared timer — lives in `accountCacheStore`. What is here
 * is only what is settings-shaped: a `<scope, key>` axis, values of any JSON
 * type, and the fact that settings SURVIVE a sign-out (the vault does not).
 *
 * Reads never touch the network: a write lands in the cache and is answered
 * immediately, then queues for upload. The machine is the fast path, the Worker
 * is the authority.
 */

const CACHE_FILE = "account-settings.json";
const CACHE_VERSION = 1;

/** Matches the account-directory heartbeat, so the two converge together. */
const DEFAULT_SYNC_INTERVAL_MS = 30_000;
/** Long enough that dragging a slider stays well under the relay's request limit. */
const FLUSH_ON_WRITE_AFTER_MS = 2_000;

/** The relay replaces a row stamped up to this long after `writtenAt` (`WRITE_CONFLICT_TOLERANCE_MS` in push-relay). */
const RELAY_CONFLICT_TOLERANCE_MS = 5_000;
/** How often one upload joins a list that other machines keep changing; the next sync goes on. */
const MAX_JOINS_PER_UPLOAD = 4;
/** The Worker's `MAX_SETTINGS_PER_WRITE`; a longer batch is refused whole (413). */
const MAX_SETTINGS_PER_PUT = 200;

/**
 * The relay's item reason for a new scout past the account's cap
 * (`SCOUTS_LIMIT_CODE` in push-relay `accountSettings.ts`; keep the two the same).
 */
export const ACCOUNT_SCOUTS_LIMIT_REASON = "scouts_limit";

/** Separator for the composite cache key. NUL cannot occur in either half. */
const KEY_SEPARATOR = "\u0000";
/** Internal sentinel used to abort `cache.mutate` before persistence on a CAS mismatch. */
const EXPECTED_VALUE_MISMATCH = new Error("account_settings_expected_value_mismatch");
const isCloudSharingSetting = (scope: string, key: string): boolean =>
  scope === ACCOUNT_SCOPE_ALL && key === PROVIDER_LOGINS_CLOUD_SETTING;

export type AccountSettingsLogger = AccountCacheLogger;

type CachedSetting = {
  value: unknown;
  updatedAt: string;
  changedAt: string | null;
  writerDeviceId: string | null;
  /** True on a tombstone: this key was deleted on some machine. */
  deleted?: boolean;
  /** `LANE_TEMPLATES_KEY` only: when each template was edited. The value itself never holds these here. */
  times?: LaneTemplateTimes;
};

type PendingWrite = {
  scope: string;
  key: string;
  /** `undefined` means "delete this", which is why it is a distinct field. */
  value: unknown;
  deleted: boolean;
  changedAt: string;
  /** Monotonic per cache; see `AccountCachePending` for why it is not a time. */
  seq: number;
  /** Cache-owned; see `AccountCachePending`. */
  queuedAt?: string;
  parked?: { reason: string; at: string };
} & LastOnAccount;

/** For a setting that joins (`LANE_TEMPLATES_KEY`, `PROVIDER_LOGINS_CLOUD_SETTING`): what the account held last, and its stamp (`baseAbsent: true` when confirmed absent). Absent when unknown (cold cache or pre-upgrade queue). `cloudDelta` holds composed explicit local field changes across sequential edits and lost acknowledgments. */
type LastOnAccount = { base?: unknown; baseAt?: string; baseAbsent?: true; cloudDelta?: CloudSettingDelta; times?: LaneTemplateTimes };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** A row's value as this store keeps it. A version from before the times may have cached one with them in it. */
const rowValue = (key: string | undefined, value: unknown): { value: unknown; times?: LaneTemplateTimes } => {
  if (key !== LANE_TEMPLATES_KEY) return { value };
  const taken = takeLaneTemplateTimes(value);
  return Object.keys(taken.times).length > 0 ? taken : { value: taken.value };
};

function decodeCachedSetting(value: unknown, composite: string): CachedSetting | null {
  if (!isRecord(value) || !("value" in value)) return null;
  const updatedAt = nonEmptyString(value.updatedAt);
  const changedAt = value.changedAt === null || typeof value.changedAt === "string"
    ? value.changedAt
    : undefined;
  const writerDeviceId = value.writerDeviceId === null || typeof value.writerDeviceId === "string"
    ? value.writerDeviceId
    : undefined;
  if (!updatedAt || changedAt === undefined || writerDeviceId === undefined) return null;
  if (value.deleted !== undefined && typeof value.deleted !== "boolean") return null;
  return {
    ...rowValue(splitCacheKey(composite)?.key, value.value),
    updatedAt,
    changedAt,
    writerDeviceId,
    ...(value.deleted === true ? { deleted: true } : {}),
    ...(isRecord(value.times) ? { times: value.times as LaneTemplateTimes } : {}),
  };
}

function decodePendingWrite(value: unknown): PendingWrite | null {
  if (!isRecord(value)) return null;
  const scope = nonEmptyString(value.scope);
  const key = nonEmptyString(value.key);
  const changedAt = nonEmptyString(value.changedAt);
  if (
    !scope
    || !key
    || !changedAt
    || typeof value.deleted !== "boolean"
    || typeof value.seq !== "number"
    || !Number.isSafeInteger(value.seq)
    || value.seq <= 0
    || (!value.deleted && !("value" in value))
  ) return null;
  return {
    scope,
    key,
    ...rowValue(key, value.value),
    deleted: value.deleted,
    changedAt,
    seq: value.seq,
    ...(typeof value.baseAt === "string" ? { base: rowValue(key, value.base).value, baseAt: value.baseAt } : {}),
    ...(value.baseAbsent === true ? { baseAbsent: true as const } : {}),
    ...(isRecord(value.cloudDelta) ? { cloudDelta: value.cloudDelta as CloudSettingDelta } : {}),
    ...(isRecord(value.times) ? { times: value.times as LaneTemplateTimes } : {}),
  };
}

function cacheKey(scope: string, key: string): string {
  return `${scope}${KEY_SEPARATOR}${key}`;
}

function splitCacheKey(composite: string): { scope: string; key: string } | null {
  const index = composite.indexOf(KEY_SEPARATOR);
  if (index <= 0) return null;
  return { scope: composite.slice(0, index), key: composite.slice(index + 1) };
}

export type AccountSettingsRelay = {
  /**
   * Where the relay lives (the push relay client's `baseUrl`). What the cache
   * learned about the relay is kept against it, so a different relay is asked
   * again.
   */
  baseUrl?: string;
  getAccountSettings(options?: { since?: string | null; scope?: string | null }): Promise<{
    settings: AccountSettingRecord[];
    cursor: string | null;
    truncated: boolean;
  } | null>;
  /** `results` only from a relay that answers per item; see `AccountWriteResult`. */
  putAccountSettings(
    settings: AccountSettingWrite[],
    deviceId: string | null,
    options?: { relayTimes?: boolean },
  ): Promise<{ updatedAt: string | null; results?: AccountWriteResult<AccountSettingRecord>[] } | null>;
  deleteAccountSetting(
    scope: string,
    key: string,
    options?: { writtenAt?: string | null; deviceId?: string | null },
  ): Promise<boolean | AccountStaleDelete<AccountSettingRecord> | null>;
};

export function createAccountSettingsStore(args: {
  /** The machine ADE directory; the cache is a sibling of `projects.json`. */
  adeDir: string;
  relay: AccountSettingsRelay | null;
  /** The signed-in account, or null. Re-read on every call, never captured. */
  getAccountUserId: () => string | null;
  getDeviceId?: () => string | null;
  logger?: AccountSettingsLogger;
  now?: () => number;
}) {
  const now = args.now ?? Date.now;
  const logger = args.logger ?? { info: () => {}, warn: () => {} };

  const lastOnAccount = (
    current: { rows: Record<string, CachedSetting>; pending: PendingWrite[]; cursor: string | null },
    scope: string,
    key: string,
  ): LastOnAccount => {
    const queued = current.pending.find((entry) => entry.scope === scope && entry.key === key);
    if (queued) {
      const delta = queued.cloudDelta ? { cloudDelta: queued.cloudDelta } : {};
      if (queued.baseAt) return { base: queued.base, baseAt: queued.baseAt, ...delta };
      return queued.baseAbsent ? { baseAbsent: true, ...delta } : delta;
    }
    const row = current.rows[cacheKey(scope, key)];
    // A value over the cap never reached the account.
    if (!row || row.deleted) {
      // Only claim the row is absent when this machine has pulled from the account
      // (or saw a tombstone); a cold pre-pull cache or pre-upgrade write has no base.
      return row?.deleted || current.cursor !== null ? { baseAbsent: true } : {};
    }
    if (accountSettingSize(row.value) > MAX_ACCOUNT_SETTING_CHARS) return {};
    return { base: row.value, baseAt: row.updatedAt };
  };

  /**
   * Sends one list of lane templates. The relay takes it only while the account
   * holds the list this machine started from; when another machine changed it,
   * the two lists are joined and sent again.
   */
  const putLaneTemplates = async (entry: PendingWrite, joined: () => void, abandoned: () => boolean): Promise<AccountPutAnswer<AccountSettingRecord> | null> => {
    const owner = cache.readCache().accountUserId;
    let { value, changedAt, times = {} } = entry;
    let last: LastOnAccount = { base: entry.base, baseAt: entry.baseAt };
    /**
     * From here on `next` is this write and the account holds `on`: in the queue
     * too, before it is sent, so a lost answer never sends the older list over a
     * joined one. A list saved since goes on from it.
     */
    const goOnFrom = (next: unknown, nextTimes: LaneTemplateTimes, on: LastOnAccount): void => {
      const live = cache.readCache();
      const queued = live.pending.find((other) => !other.deleted && other.scope === entry.scope && other.key === entry.key);
      const row = live.rows[cacheKey(entry.scope, entry.key)];
      if (live.accountUserId === owner && queued && row) {
        if (!isDeepStrictEqual(next, value)) {
          if (queued.seq === entry.seq) Object.assign(queued, { value: next, changedAt, times: nextTimes });
          else {
            const saved = { value: queued.value, times: queued.times };
            queued.value = mergeLaneTemplates(next, saved.value, value, () => true);
            queued.times = laneTemplateTimes(queued.value, saved, { value: next, times: nextTimes });
          }
          row.value = queued.value;
          row.times = queued.times;
          joined();
        }
        Object.assign(queued, on);
      }
      value = next;
      times = nextTimes;
      last = on;
    };
    for (let round = 0; round < MAX_JOINS_PER_UPLOAD; round += 1) {
      if (abandoned()) return null;
      // The project keeps what doesn't fit on this computer (`projectNewLaneSettings.ts`) and saves the rest again.
      if (accountSettingSize(value) > MAX_ACCOUNT_SETTING_CHARS) return { updatedAt: null, results: [{ status: "rejected", reason: "too_large" }] };
      // DAEX can stop before the answer: what is sent is on disk first.
      if (!cache.persist()) throw new Error("The lane templates couldn't be saved on this computer.");
      const writtenAt = new Date(last.baseAt ? Date.parse(last.baseAt) - RELAY_CONFLICT_TOLERANCE_MS : 0).toISOString();
      // The times go along when there is room: without them a template is as old as its list.
      const timed = withLaneTemplateTimes(value, times);
      const answer = await args.relay!.putAccountSettings(
        [{ scope: entry.scope, key: entry.key, value: accountSettingSize(timed) > MAX_ACCOUNT_SETTING_CHARS ? value : timed, changedAt, writtenAt }],
        // The relay lets a device replace its own row unchecked, so not before this one knows that row.
        last.baseAt ? args.getDeviceId?.() ?? null : null,
        { relayTimes: true },
      );
      if (abandoned()) return null;
      const result = answer?.results?.[0];
      if (result?.status !== "stale") {
        if (answer?.updatedAt && result?.status !== "rejected") goOnFrom(value, times, { base: value, baseAt: answer.updatedAt });
        return answer;
      }
      const theirs = result.current;
      if (!theirs) break;
      const theirsAt = theirs.changedAt ?? theirs.updatedAt;
      const onAccount = takeLaneTemplateTimes(theirs.value);
      const [mineAt, mine] = [changedAt, { value, times }];
      const joinedList = mergeLaneTemplates(onAccount.value, value, last.base, (id) =>
        Date.parse(mine.times[id] ?? mineAt) > Date.parse(onAccount.times[id] ?? theirsAt));
      if (Date.parse(theirsAt) >= Date.parse(changedAt)) changedAt = theirsAt;
      goOnFrom(joinedList, laneTemplateTimes(joinedList, mine, onAccount), { base: onAccount.value, baseAt: theirs.updatedAt });
      if (!theirs.deleted && isDeepStrictEqual(value, onAccount.value)) return { updatedAt: theirs.updatedAt, results: [{ status: "written" }] };
    }
    throw new Error("Another computer keeps changing these lane templates.");
  };

  /**
   * Sends `providerLogins.cloud` with exact-revision CAS (`ifRevision`). When
   * another device saved a newer revision (even in the same millisecond),
   * three-way merge the fields (`enabled`, `off`, `inUse`, `claudePassMachines`,
   * `turnedOn`, unknown fields) onto the server's row and retry. Older relays
   * ignore `ifRevision` and accept the write as before.
   */
  const putCloudSharingSetting = async (
    entry: PendingWrite,
    joined: () => void,
    abandoned: () => boolean,
  ): Promise<AccountPutAnswer<AccountSettingRecord> | null> => {
    const owner = cache.readCache().accountUserId;
    let { value, changedAt } = entry;
    const delta = entry.cloudDelta ?? composeCloudSettingDelta(undefined, entry.base, entry.value);
    let last: LastOnAccount = entry.baseAt
      ? { base: entry.base, baseAt: entry.baseAt }
      : entry.baseAbsent
        ? { baseAbsent: true }
        : {};
    const goOnFrom = (next: unknown, on: LastOnAccount, committed = false): void => {
      const live = cache.readCache();
      const queued = live.pending.find((other) => !other.deleted && other.scope === entry.scope && other.key === entry.key);
      const row = live.rows[cacheKey(entry.scope, entry.key)];
      if (live.accountUserId === owner && queued && row) {
        if (!isDeepStrictEqual(next, value)) {
          if (queued.seq === entry.seq) {
            Object.assign(queued, { value: next, changedAt });
          } else {
            const supersedingDelta = composeCloudSettingDelta(undefined, value, queued.value);
            queued.value = applyCloudSettingDelta(next, supersedingDelta);
            if (committed) queued.cloudDelta = supersedingDelta;
          }
          row.value = queued.value;
          joined();
        } else if (committed && queued.seq !== entry.seq) {
          // `value` committed cleanly on the server: only edits made after it remain uncommitted.
          queued.cloudDelta = composeCloudSettingDelta(undefined, value, queued.value);
        }
        if (on.baseAt) {
          queued.base = on.base;
          queued.baseAt = on.baseAt;
          delete queued.baseAbsent;
        } else if (on.baseAbsent) {
          delete queued.base;
          delete queued.baseAt;
          queued.baseAbsent = true;
        } else {
          delete queued.base;
          delete queued.baseAt;
          delete queued.baseAbsent;
        }
      }
      value = next;
      last = on;
    };
    for (let round = 0; round < MAX_JOINS_PER_UPLOAD; round += 1) {
      if (abandoned()) return null;
      if (accountSettingSize(value) > MAX_ACCOUNT_SETTING_CHARS) {
        return { updatedAt: null, results: [{ status: "rejected", reason: "too_large" }] };
      }
      if (!cache.persist()) throw new Error("Cloud sign-in settings couldn't be saved on this computer.");
      const writtenAt = round === 0 ? (entry.queuedAt ?? entry.changedAt) : new Date(now()).toISOString();
      const answer = await args.relay!.putAccountSettings(
        [{
          scope: entry.scope,
          key: entry.key,
          value,
          changedAt,
          writtenAt,
          ifRevision: last.baseAt ?? ACCOUNT_SETTINGS_REVISION_ABSENT,
        }],
        args.getDeviceId?.() ?? null,
      );
      if (abandoned()) return null;
      const result = answer?.results?.[0];
      if (result?.status !== "stale") {
        if (answer?.updatedAt && result?.status !== "rejected") goOnFrom(value, { base: value, baseAt: answer.updatedAt }, true);
        return answer;
      }
      const theirs = result.current;
      const remoteValue = theirs && !theirs.deleted ? theirs.value : undefined;
      // Replay the composed explicit local field intent (`delta`) over the
      // authoritative server row so sequential edits and repeated lost
      // acknowledgments (e.g. OFF -> ON (lost ack) -> OFF -> add exclusion)
      // preserve every local intent without overwriting unrelated remote fields.
      const merged = applyCloudSettingDelta(remoteValue, delta);
      const nextLast: LastOnAccount = theirs && !theirs.deleted
        ? { base: theirs.value, baseAt: theirs.updatedAt }
        : { baseAbsent: true };
      if (theirs) {
        const theirsAt = theirs.changedAt ?? theirs.updatedAt;
        if (Date.parse(theirsAt) >= Date.parse(changedAt)) changedAt = theirsAt;
      }
      const alreadyMatches = Boolean(theirs && !theirs.deleted && isDeepStrictEqual(merged, theirs.value));
      goOnFrom(merged, nextLast, alreadyMatches);
      if (alreadyMatches) {
        return { updatedAt: theirs!.updatedAt, results: [{ status: "written" }] };
      }
    }
    throw new Error("Another computer keeps changing Cloud sign-in settings.");
  };

  const cache = createAccountCacheStore<CachedSetting, PendingWrite, AccountSettingRecord>({
    adeDir: args.adeDir,
    cacheFileName: CACHE_FILE,
    cacheVersion: CACHE_VERSION,
    rowsField: "settings",
    getAccountUserId: args.getAccountUserId,
    logger,
    defaultSyncIntervalMs: DEFAULT_SYNC_INTERVAL_MS,
    changeMarkKind: "settings",
    flushOnWriteAfterMs: FLUSH_ON_WRITE_AFTER_MS,
    now,
    events: {
      writeFailed: "account.settings_cache_write_failed",
      mutationDropped: "account.settings_mutation_dropped",
      uploadFailed: "account.settings_upload_failed",
      pullFailed: "account.settings_pull_failed",
      pullTruncated: "account.settings_pull_truncated",
      cacheEntryDropped: "account.settings_cache_entry_dropped",
      itemsParked: "account.settings_items_parked",
      writesSuperseded: "account.settings_writes_superseded",
    },
    // The relay's scouts cap (`SCOUTS_LIMIT_CODE`, push-relay `accountSettings.ts`):
    // a new scout past it never lands, so this machine drops it instead of
    // retrying it every hour while showing a scout the account doesn't have.
    isFinalRejection: (reason) => reason === ACCOUNT_SCOUTS_LIMIT_REASON,
    hasRelay: () => args.relay !== null,
    relayId: () => args.relay?.baseUrl ?? null,
    joinsNewerRow: (entry) => entry.key === LANE_TEMPLATES_KEY,
    pendingMatches: (existing, write) =>
      existing.scope === write.scope && existing.key === write.key,
    pendingKey: (entry) => cacheKey(entry.scope, entry.key),
    remoteKey: (row) => cacheKey(row.scope, row.key),
    decodeRow: decodeCachedSetting,
    decodePending: decodePendingWrite,
    async upload(pending, abandoned) {
      const relay = args.relay!;
      const completedSeqs: number[] = [];
      const hasCloudCasBase = (entry: PendingWrite): boolean =>
        isCloudSharingSetting(entry.scope, entry.key) && (Boolean(entry.baseAt) || entry.baseAbsent === true);
      const writes = pending.filter((entry) => {
        if (entry.deleted || entry.key === LANE_TEMPLATES_KEY || hasCloudCasBase(entry)) return false;
        if (accountSettingSize(entry.value) <= MAX_ACCOUNT_SETTING_CHARS) return true;
        // Retrying it can never succeed, and while it waits in the batch every
        // other setting this machine changes stays off the account too. It
        // stays in this machine's cache; the next smaller write replaces it.
        logger.warn("account.settings_value_too_large", { scope: entry.scope, key: entry.key });
        completedSeqs.push(entry.seq);
        return false;
      });
      // One setting the Worker will not take is set aside on its own, never
      // held against the rest of the batch.
      let rowsChanged = false;
      const mergedWrites = pending.filter(
        (entry) => !entry.deleted && (entry.key === LANE_TEMPLATES_KEY || hasCloudCasBase(entry)),
      );
      const result = await uploadAccountItems<PendingWrite, AccountSettingRecord>({
        groups: [writes, ...mergedWrites.map((entry) => [entry])],
        deletes: pending.filter((entry) => entry.deleted),
        maxBatch: MAX_SETTINGS_PER_PUT,
        completedSeqs,
        put: (batch) => {
          const single = batch[0]!;
          if (single.key === LANE_TEMPLATES_KEY) return putLaneTemplates(single, () => { rowsChanged = true; }, abandoned);
          if (hasCloudCasBase(single)) return putCloudSharingSetting(single, () => { rowsChanged = true; }, abandoned);
          return relay.putAccountSettings(
            batch.map((entry) => ({
              scope: entry.scope,
              key: entry.key,
              value: entry.value,
              changedAt: entry.changedAt,
              writtenAt: entry.queuedAt ?? entry.changedAt,
            })),
            args.getDeviceId?.() ?? null,
          );
        },
        del: (entry) => relay.deleteAccountSetting(entry.scope, entry.key, {
          writtenAt: entry.queuedAt ?? entry.changedAt,
          deviceId: args.getDeviceId?.() ?? null,
        }),
        abandoned,
      });
      // A joined list is shown at once, also when the account couldn't be asked again for it.
      if (!result) return rowsChanged ? { updatedAt: null, completedSeqs: [], rowsChanged } : null;
      return { ...result, rowsChanged };
    },
    async pull(cursor) {
      const page = await args.relay!.getAccountSettings({ since: cursor });
      if (!page) return null;
      return { rows: page.settings, cursor: page.cursor, truncated: page.truncated };
    },
    toRow: (row) => ({
      ...rowValue(row.key, row.value),
      updatedAt: row.updatedAt,
      changedAt: row.changedAt,
      writerDeviceId: row.writerDeviceId,
      // A delete is a row here, not an absence. Dropping it would leave the
      // value readable on this machine after it was deleted on another one.
      ...(row.deleted === true ? { deleted: true } : {}),
    }),
  });

  /**
   * The cached rows' keys, split and sorted by key, for each scope and for all
   * of them. Settings are listed on every config read and account pass, and
   * each list split every key in the cache again. Built once per cache
   * revision (which changes with any write, pull, reset or account switch);
   * the rows themselves are always read live.
   */
  type SplitKey = { composite: string; scope: string; key: string };
  let keyIndex: { revision: number; all: SplitKey[]; byScope: Map<string, SplitKey[]> } | null = null;
  const indexedKeys = (scope: string | undefined): SplitKey[] => {
    const revision = cache.revision();
    if (keyIndex?.revision !== revision) {
      const all: SplitKey[] = [];
      for (const composite of Object.keys(cache.readCache().rows)) {
        const split = splitCacheKey(composite);
        if (split) all.push({ composite, ...split });
      }
      // Stable, so keys equal across scopes keep the cache's order, as before.
      all.sort((left, right) => left.key.localeCompare(right.key));
      const byScope = new Map<string, SplitKey[]>();
      for (const entry of all) {
        const inScope = byScope.get(entry.scope);
        if (inScope) inScope.push(entry);
        else byScope.set(entry.scope, [entry]);
      }
      keyIndex = { revision, all, byScope };
    }
    return scope ? keyIndex.byScope.get(scope) ?? [] : keyIndex.all;
  };

  /** Hears this machine's own writes (`onLocalChange`); a remote pull has `startPeriodicSync`'s callback. */
  const localChangeListeners = new Set<(scope: string, key: string) => void>();
  const noteLocalChange = (scope: string, key: string): void => {
    for (const listener of [...localChangeListeners]) {
      try {
        listener(scope, key);
      } catch {
        // A listener never breaks a write.
      }
    }
  };

  // A rollback can need to delete a row that didn't exist before the edit.
  // Apply the same comparison to sets and tombstones, inside the mutation.
  function changeSetting(
    scope: string, key: string, options: AccountSettingsWriteOptions | undefined,
    mutate: Parameters<typeof cache.mutate>[0],
  ): boolean {
    try {
      const written = cache.mutate((current, queue) => {
        if (options?.expectedValue !== undefined) {
          const before = current.rows[cacheKey(scope, key)];
          const previous = before?.deleted ? null : before?.value ?? null;
          if (JSON.stringify(previous) !== JSON.stringify(options.expectedValue)) throw EXPECTED_VALUE_MISMATCH;
        }
        mutate(current, queue);
      }, { expectedAccountUserId: options?.expectedAccountUserId });
      if (written) noteLocalChange(scope, key);
      return written;
    } catch (error) {
      if (error === EXPECTED_VALUE_MISMATCH) return false;
      throw error;
    }
  }

  return {
    /** The whole cached view, optionally narrowed to one scope. */
    list(scope?: string): AccountSettingRecord[] {
      const entries = indexedKeys(scope);
      const current = cache.readCache();
      const rows: AccountSettingRecord[] = [];
      for (const { composite, scope: rowScope, key } of entries) {
        const setting = current.rows[composite];
        // A tombstone is bookkeeping, not a setting. Callers list settings.
        if (!setting || setting.deleted) continue;
        const { times: _times, ...shown } = setting;
        rows.push({ scope: rowScope, key, ...shown });
      }
      return rows;
    },

    /**
     * Keys in one scope that some machine deleted. `list` hides tombstones;
     * a copy between scopes needs them so it does not bring a deleted row back.
     */
    deletedKeys(scope: string): Array<{ key: string; updatedAt: string }> {
      const entries = indexedKeys(scope);
      const current = cache.readCache();
      const keys: Array<{ key: string; updatedAt: string }> = [];
      for (const { composite, key } of entries) {
        const setting = current.rows[composite];
        if (setting?.deleted) keys.push({ key, updatedAt: setting.updatedAt });
      }
      return keys;
    },

    get(scope: string, key: string): unknown {
      const row = cache.readCache().rows[cacheKey(scope, key)];
      // A key deleted on another machine reads as absent here too, which is what
      // makes an account-scoped setting match on every machine.
      return row?.deleted ? undefined : row?.value;
    },

    /** What the account held last, without a change that still waits to go up; undefined when unknown. */
    lastOnAccount(scope: string, key: string): unknown {
      return lastOnAccount(cache.readCache(), scope, key).base;
    },

    /**
     * Record a change. Answers from the cache immediately; the upload is the
     * store's problem, not the caller's.
     */
    set(
      scope: string,
      key: string,
      value: unknown,
      options?: AccountSettingsWriteOptions,
    ): boolean {
      const composite = cacheKey(scope, key);
      return changeSetting(scope, key, options, (current, queue) => {
        const before = current.rows[composite];
        const changedAt = new Date(now()).toISOString();
        const cloudBase = isCloudSharingSetting(scope, key) ? lastOnAccount(current, scope, key) : null;
        const last: LastOnAccount = key === LANE_TEMPLATES_KEY
          ? {
              ...lastOnAccount(current, scope, key),
              times: editedLaneTemplateTimes(value, before, changedAt),
            }
          : cloudBase && (cloudBase.baseAt || cloudBase.baseAbsent)
            ? {
                ...cloudBase,
                cloudDelta: composeCloudSettingDelta(
                  cloudBase.cloudDelta,
                  before && !before.deleted ? before.value : undefined,
                  value,
                ),
              }
            : {};
        current.rows[composite] = {
          value,
          // Provisional until the relay stamps it. Marked with the local clock so
          // a later pull, whose stamps come from the Worker, always wins a tie.
          updatedAt: changedAt,
          changedAt,
          writerDeviceId: args.getDeviceId?.() ?? null,
          ...(last.times ? { times: last.times } : {}),
        };
        queue({ scope, key, value, deleted: false, changedAt, ...last });
      });
    },

    remove(scope: string, key: string, options?: AccountSettingsWriteOptions): boolean {
      return changeSetting(scope, key, options, (current, queue) => {
        // Keep a tombstone rather than dropping the row, for the same reason the
        // vault store does: a dropped row leaves nothing for a stale page from a
        // pre-delete cursor to lose against, so the key comes back.
        const stamp = new Date(now()).toISOString();
        current.rows[cacheKey(scope, key)] = {
          value: undefined,
          updatedAt: stamp,
          changedAt: stamp,
          writerDeviceId: args.getDeviceId?.() ?? null,
          deleted: true,
        };
        queue({
          scope,
          key,
          value: undefined,
          deleted: true,
          changedAt: new Date(now()).toISOString(),
        });
      });
    },

    /**
     * Hears each write this machine makes (any caller of this shared store:
     * a project runtime, the brain's routes, the DAEX Scouts registry). Called
     * after the cache took the row; returns the stop.
     */
    onLocalChange(listener: (scope: string, key: string) => void): () => void {
      localChangeListeners.add(listener);
      return () => {
        localChangeListeners.delete(listener);
      };
    },

    /** Flush what is queued, then take what changed. Single-flight. */
    sync(): Promise<AccountCacheSyncStatus> {
      return cache.sync();
    },

    /**
     * Drop every cached account setting. Called on an account switch.
     *
     * Settings survive sign-out by design — the vault does not. Resetting a
     * user's theme and keybindings because their token expired would read as
     * data loss for values that were never secret. So this is only for the
     * account-switch path, where the alternative is showing one user another
     * user's configuration.
     */
    clearForAccountSwitch(): void {
      cache.reset();
    },

    /** Start (or join) the shared background sync. Refcounted; see the helper. */
    startPeriodicSync(intervalMs = DEFAULT_SYNC_INTERVAL_MS, onRemoteRowsApplied?: () => void): () => void {
      return cache.startPeriodicSync(intervalMs, undefined, onRemoteRowsApplied);
    },

    /** How this machine's settings sync is doing, without the network. */
    health(): AccountCacheHealth {
      return cache.health();
    },

    /** Changes whenever the cached settings may have changed; see `AccountCacheStore.revision`. */
    revision(): number {
      return cache.revision();
    },

    /** False on a brain with no account service to sync with (`--no-sync`): no other computer shares its settings. */
    hasRelay(): boolean {
      return args.relay !== null;
    },

    /** Also log to `logger`; see `getSharedAccountSettingsStore`. */
    attachLogger(logger: AccountSettingsLogger): void {
      cache.attachLogger(logger);
    },

    /** Drop in-memory settings, bump epoch, and delete `account-settings.json` (used on account removal). */
    purge(): void {
      cache.resetAndDelete();
    },

    /** Test seam; never used in production. */
    cachePathForTests(): string {
      return cache.cachePath;
    },
  };
}

export type AccountSettingsStore = ReturnType<typeof createAccountSettingsStore>;

/**
 * One store per machine ADE directory: two stores over one cache file would
 * race each other's cursor and queue.
 */
const registry = createStoreRegistry<AccountSettingsStore>();

export function getSharedAccountSettingsStore(
  adeDir: string,
  create: () => AccountSettingsStore,
): AccountSettingsStore {
  return registry.get(adeDir, () => {
    const store = create();
    // Machine-shared: its failures belong in the machine's log, whoever built it.
    const machineLogger = machineAccountStoreLogger(adeDir);
    if (machineLogger) store.attachLogger(machineLogger);
    return store;
  });
}

/** Test seam: drops the singletons so one test cannot see another's store. */
export function resetSharedAccountSettingsStoresForTests(): void {
  registry.resetForTests();
}

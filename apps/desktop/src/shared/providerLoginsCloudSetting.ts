/**
 * The account setting that holds ADE Cloud's sign-in choices (P5 §2.2),
 * `providerLogins.cloud`, and the one way to read it. Only the person writes
 * it (the sign-in sync's writes, from Settings). The sync and
 * the Settings pages read it through `readCloudSetting`.
 */
import { ACCOUNT_SCOPE_ALL } from "./accountSettingsScope";
import { isClaudePassKey, type ProviderLoginProvider } from "./types/providerLogins";
import {
  ACCOUNT_SETTINGS_REVISION_ABSENT,
  type AccountSettingRow,
  type AccountSettingsResult,
  type AccountSettingsWriteOptions,
} from "./types/accountSettings";
import { isRecord } from "./guards";

export const PROVIDER_LOGINS_CLOUD_SETTING = "providerLogins.cloud";

/**
 * - `enabled`: the one off switch for all of ADE Cloud's sign-ins (absent = on).
 * - `inUse`: the pick by place (`cloudChoiceKey`): a vault key, or "key" for the saved key.
 * - `off`: the keys switched off for ADE Cloud.
 * - `claudePassMachines`: obsolete selections retained for cleanup (`machineKey -> passKey[]`).
 */
export type ProviderLoginsCloudSetting = {
  enabled: boolean;
  inUse: Record<string, string>;
  off: string[];
  claudePassMachines: Record<string, string[]>;
};

export function readCloudSetting(raw: unknown): ProviderLoginsCloudSetting {
  const record = isRecord(raw) ? raw : {};
  const inUse: Record<string, string> = {};
  if (isRecord(record.inUse)) {
    for (const [place, key] of Object.entries(record.inUse)) if (typeof key === "string") inUse[place] = key;
  }
  const claudePassMachines: Record<string, string[]> = {};
  if (isRecord(record.claudePassMachines)) {
    for (const [machineKey, list] of Object.entries(record.claudePassMachines)) {
      const trimmedMachine = machineKey.trim();
      if (!trimmedMachine || !Array.isArray(list)) continue;
      const keys = [...new Set(list.filter((entry): entry is string => typeof entry === "string" && isClaudePassKey(entry)))];
      if (keys.length) claudePassMachines[trimmedMachine] = keys;
    }
  }
  return {
    enabled: record.enabled !== false,
    inUse,
    off: Array.isArray(record.off) ? record.off.filter((key): key is string => typeof key === "string") : [],
    claudePassMachines,
  };
}

/** Remove an old selection from `providerLogins.cloud.claudePassMachines` preserving all other fields. */
export function withoutClaudePassOnMachine(
  raw: unknown,
  machineKey: string,
  passKey: string,
): Record<string, unknown> {
  const base = isRecord(raw) ? raw : { v: 1 };
  const current = readCloudSetting(base).claudePassMachines;
  const trimmedMachine = machineKey.trim();
  const nextMachines: Record<string, string[]> = { ...current };
  const existing = nextMachines[trimmedMachine] ?? [];
  const nextKeys = existing.filter((entry) => entry !== passKey);
  if (nextKeys.length) nextMachines[trimmedMachine] = nextKeys;
  else delete nextMachines[trimmedMachine];
  return {
    ...base,
    v: typeof base.v === "number" ? base.v : 1,
    claudePassMachines: nextMachines,
  };
}

/**
 * What ADE Cloud picks one sign-in for. One per provider, except Pi, whose
 * sub-providers (xAI, OpenRouter, ...) are separate logins: `pi:<sub>`.
 */
export function cloudChoiceKey(provider: ProviderLoginProvider, slot: string): string {
  return provider === "pi" ? `pi:${slot}` : provider;
}

const KNOWN_CLOUD_SETTING_FIELDS = new Set([
  "v",
  "enabled",
  "inUse",
  "off",
  "claudePassMachines",
  "turnedOn",
]);

function readTurnedOnMap(raw: unknown): Record<string, Record<string, unknown>> {
  if (!isRecord(raw) || !isRecord(raw.turnedOn)) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [machineKey, places] of Object.entries(raw.turnedOn)) {
    if (!isRecord(places)) continue;
    result[machineKey] = { ...places };
  }
  return result;
}

function turnedOnTime(entry: unknown): number | null {
  return isRecord(entry) && typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : null;
}

/**
 * Three-way merge for `providerLogins.cloud` when two devices edit concurrently.
 * Computes the local delta against `baseRaw` and applies it onto `remoteRaw` so
 * independent edits to `enabled`, `off` exclusions, `inUse` picks,
 * `claudePassMachines`, `turnedOn`, and unknown fields never clobber each other.
 */
export function mergeCloudSetting(
  baseRaw: unknown,
  localRaw: unknown,
  remoteRaw: unknown,
): Record<string, unknown> {
  const baseRec = isRecord(baseRaw) ? baseRaw : {};
  const localRec = isRecord(localRaw) ? localRaw : {};
  const remoteRec = isRecord(remoteRaw) ? remoteRaw : {};
  const base = readCloudSetting(baseRaw);
  const local = readCloudSetting(localRaw);
  const remote = readCloudSetting(remoteRaw);

  const merged: Record<string, unknown> = { ...remoteRec };

  // Preserve unknown future fields added or changed locally without dropping remote ones.
  for (const key of new Set([...Object.keys(baseRec), ...Object.keys(localRec)])) {
    if (KNOWN_CLOUD_SETTING_FIELDS.has(key)) continue;
    if (JSON.stringify(localRec[key]) !== JSON.stringify(baseRec[key])) {
      if (key in localRec) merged[key] = localRec[key];
      else delete merged[key];
    }
  }

  merged.v = typeof remoteRec.v === "number" ? remoteRec.v : typeof localRec.v === "number" ? localRec.v : 1;
  merged.enabled = local.enabled !== base.enabled ? local.enabled : remote.enabled;

  // `off` exclusions: set-delta merge so concurrent exclusions from two devices both survive.
  const baseOff = new Set(base.off);
  const localOff = new Set(local.off);
  const nextOff = new Set(remote.off);
  for (const key of localOff) if (!baseOff.has(key)) nextOff.add(key);
  for (const key of baseOff) if (!localOff.has(key)) nextOff.delete(key);
  merged.off = [...nextOff].sort();

  // `inUse` picks: per-place delta merge, ensuring excluded keys never stay picked.
  const nextInUse: Record<string, string> = { ...remote.inUse };
  for (const place of new Set([...Object.keys(base.inUse), ...Object.keys(local.inUse)])) {
    if (local.inUse[place] !== base.inUse[place]) {
      if (place in local.inUse) nextInUse[place] = local.inUse[place]!;
      else delete nextInUse[place];
    }
  }
  for (const [place, key] of Object.entries(nextInUse)) {
    if (key !== "key" && nextOff.has(key)) delete nextInUse[place];
  }
  merged.inUse = nextInUse;

  // `claudePassMachines`: per-machine set-delta merge.
  const nextMachines: Record<string, string[]> = {};
  for (const machineKey of new Set([
    ...Object.keys(base.claudePassMachines),
    ...Object.keys(local.claudePassMachines),
    ...Object.keys(remote.claudePassMachines),
  ])) {
    const baseSet = new Set(base.claudePassMachines[machineKey] ?? []);
    const localSet = new Set(local.claudePassMachines[machineKey] ?? []);
    const mergedSet = new Set(remote.claudePassMachines[machineKey] ?? []);
    for (const key of localSet) if (!baseSet.has(key)) mergedSet.add(key);
    for (const key of baseSet) if (!localSet.has(key)) mergedSet.delete(key);
    if (mergedSet.size > 0) nextMachines[machineKey] = [...mergedSet].sort();
  }
  if (Object.keys(nextMachines).length > 0) merged.claudePassMachines = nextMachines;
  else delete merged.claudePassMachines;

  // `turnedOn`: per-(machineKey, place) merge, preserving concurrent computers.
  const baseTurned = readTurnedOnMap(baseRaw);
  const localTurned = readTurnedOnMap(localRaw);
  const remoteTurned = readTurnedOnMap(remoteRaw);
  const nextTurned: Record<string, Record<string, unknown>> = {};
  for (const machineKey of new Set([
    ...Object.keys(baseTurned),
    ...Object.keys(localTurned),
    ...Object.keys(remoteTurned),
  ])) {
    const bPlaces = baseTurned[machineKey] ?? {};
    const lPlaces = localTurned[machineKey] ?? {};
    const rPlaces = remoteTurned[machineKey] ?? {};
    const mergedPlaces: Record<string, unknown> = { ...rPlaces };
    for (const place of new Set([...Object.keys(bPlaces), ...Object.keys(lPlaces)])) {
      if (JSON.stringify(lPlaces[place]) === JSON.stringify(bPlaces[place])) continue;
      if (!(place in lPlaces)) {
        if (JSON.stringify(rPlaces[place]) === JSON.stringify(bPlaces[place])) delete mergedPlaces[place];
        continue;
      }
      const remoteChanged = JSON.stringify(rPlaces[place]) !== JSON.stringify(bPlaces[place]);
      const localAt = turnedOnTime(lPlaces[place]);
      const remoteAt = turnedOnTime(rPlaces[place]);
      if (remoteChanged && remoteAt !== null && (localAt === null || remoteAt > localAt)) continue;
      mergedPlaces[place] = lPlaces[place];
    }
    if (Object.keys(mergedPlaces).length > 0) nextTurned[machineKey] = mergedPlaces;
  }
  if (Object.keys(nextTurned).length > 0) merged.turnedOn = nextTurned;
  else delete merged.turnedOn;

  return merged;
}

const MAX_CLOUD_SHARING_CAS_ATTEMPTS = 5;

export type CloudSharingSettingsStore = {
  list: (args?: { scope?: string | null; key?: string | null; fresh?: boolean }) => Promise<AccountSettingsResult<AccountSettingRow[]>>;
  set: (
    args: { scope: string; key: string; value: unknown } & AccountSettingsWriteOptions,
  ) => Promise<AccountSettingsResult<null>>;
};

/**
 * Toggle `providerLogins.cloud.enabled` with server-side optimistic concurrency
 * (`ifRevision`). If another device saves concurrently (even in the same
 * millisecond), adopts the authoritative server row, reapplies `enabled` while
 * preserving every other field (`off`, `inUse`, etc.), and retries.
 * Degrades gracefully when talking to an older relay that ignores `ifRevision`.
 */
export async function saveCloudSignInSharingEnabled(
  store: CloudSharingSettingsStore,
  enabled: boolean,
  expectedAccountUserId?: string,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "read_failed" | "write_failed" | "conflict" }
> {
  const initial = await store.list({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, fresh: true });
  if (!initial.ok) return { ok: false, reason: "read_failed" };
  let currentRow: AccountSettingRow | null | undefined =
    initial.value.find((row) => row.key === PROVIDER_LOGINS_CLOUD_SETTING) ?? null;

  for (let attempt = 0; attempt < MAX_CLOUD_SHARING_CAS_ATTEMPTS; attempt += 1) {
    if (currentRow === undefined) {
      const refreshed = await store.list({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, fresh: true });
      if (!refreshed.ok) return { ok: false, reason: "read_failed" };
      currentRow = refreshed.value.find((row) => row.key === PROVIDER_LOGINS_CLOUD_SETTING) ?? null;
    }
    const base = isRecord(currentRow?.value) ? currentRow.value : {};
    const value: Record<string, unknown> = {
      ...base,
      v: typeof base.v === "number" ? base.v : 1,
      enabled,
    };
    const ifRevision = currentRow?.updatedAt ?? ACCOUNT_SETTINGS_REVISION_ABSENT;
    const answer = await store.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: PROVIDER_LOGINS_CLOUD_SETTING,
      value,
      expectedAccountUserId,
      ifRevision,
    });
    if (answer.ok) return { ok: true, value };
    if ("rejected" in answer && answer.conflict) {
      currentRow = answer.current;
      continue;
    }
    return { ok: false, reason: "write_failed" };
  }
  return { ok: false, reason: "conflict" };
}

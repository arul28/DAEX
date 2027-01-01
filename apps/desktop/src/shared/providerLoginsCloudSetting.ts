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
 * Explicit local field changes made to `providerLogins.cloud`, composable across
 * sequential edits and repeated lost acknowledgments until an authoritative
 * server revision confirms them.
 */
export type CloudSettingDelta = {
  enabled?: boolean;
  offAdd?: string[];
  offRemove?: string[];
  inUse?: Record<string, string | null>;
  claudePassMachinesAdd?: Record<string, string[]>;
  claudePassMachinesRemove?: Record<string, string[]>;
  turnedOn?: Record<string, Record<string, unknown | null>>;
  extra?: Record<string, unknown>;
  extraRemove?: string[];
};

/** Compose the explicit field changes from `prevRaw -> nextRaw` onto `existing`. */
export function composeCloudSettingDelta(
  existing: CloudSettingDelta | undefined,
  prevRaw: unknown,
  nextRaw: unknown,
): CloudSettingDelta {
  const prevRec = isRecord(prevRaw) ? prevRaw : {};
  const nextRec = isRecord(nextRaw) ? nextRaw : {};
  const prev = readCloudSetting(prevRaw);
  const next = readCloudSetting(nextRaw);

  const delta: CloudSettingDelta = {};

  const enabled = next.enabled !== prev.enabled ? next.enabled : existing?.enabled;
  if (enabled !== undefined) delta.enabled = enabled;

  const offAdd = new Set(existing?.offAdd ?? []);
  const offRemove = new Set(existing?.offRemove ?? []);
  const prevOff = new Set(prev.off);
  const nextOff = new Set(next.off);
  for (const key of nextOff) if (!prevOff.has(key)) { offAdd.add(key); offRemove.delete(key); }
  for (const key of prevOff) if (!nextOff.has(key)) { offRemove.add(key); offAdd.delete(key); }
  if (offAdd.size > 0) delta.offAdd = [...offAdd].sort();
  if (offRemove.size > 0) delta.offRemove = [...offRemove].sort();

  const inUse: Record<string, string | null> = { ...(existing?.inUse ?? {}) };
  for (const place of new Set([...Object.keys(prev.inUse), ...Object.keys(next.inUse)])) {
    if (next.inUse[place] !== prev.inUse[place]) {
      inUse[place] = place in next.inUse ? next.inUse[place]! : null;
    }
  }
  if (Object.keys(inUse).length > 0) delta.inUse = inUse;

  const passAdd: Record<string, string[]> = {};
  const passRemove: Record<string, string[]> = {};
  for (const machineKey of new Set([
    ...Object.keys(existing?.claudePassMachinesAdd ?? {}),
    ...Object.keys(existing?.claudePassMachinesRemove ?? {}),
    ...Object.keys(prev.claudePassMachines),
    ...Object.keys(next.claudePassMachines),
  ])) {
    const added = new Set(existing?.claudePassMachinesAdd?.[machineKey] ?? []);
    const removed = new Set(existing?.claudePassMachinesRemove?.[machineKey] ?? []);
    const prevSet = new Set(prev.claudePassMachines[machineKey] ?? []);
    const nextSet = new Set(next.claudePassMachines[machineKey] ?? []);
    for (const key of nextSet) if (!prevSet.has(key)) { added.add(key); removed.delete(key); }
    for (const key of prevSet) if (!nextSet.has(key)) { removed.add(key); added.delete(key); }
    if (added.size > 0) passAdd[machineKey] = [...added].sort();
    if (removed.size > 0) passRemove[machineKey] = [...removed].sort();
  }
  if (Object.keys(passAdd).length > 0) delta.claudePassMachinesAdd = passAdd;
  if (Object.keys(passRemove).length > 0) delta.claudePassMachinesRemove = passRemove;

  const prevTurned = readTurnedOnMap(prevRaw);
  const nextTurned = readTurnedOnMap(nextRaw);
  const turnedOn: Record<string, Record<string, unknown | null>> = {};
  for (const machineKey of new Set([
    ...Object.keys(existing?.turnedOn ?? {}),
    ...Object.keys(prevTurned),
    ...Object.keys(nextTurned),
  ])) {
    const entries: Record<string, unknown | null> = { ...(existing?.turnedOn?.[machineKey] ?? {}) };
    const pPlaces = prevTurned[machineKey] ?? {};
    const nPlaces = nextTurned[machineKey] ?? {};
    for (const place of new Set([...Object.keys(pPlaces), ...Object.keys(nPlaces)])) {
      if (JSON.stringify(nPlaces[place]) !== JSON.stringify(pPlaces[place])) {
        entries[place] = place in nPlaces ? nPlaces[place]! : null;
      }
    }
    if (Object.keys(entries).length > 0) turnedOn[machineKey] = entries;
  }
  if (Object.keys(turnedOn).length > 0) delta.turnedOn = turnedOn;

  const extra: Record<string, unknown> = { ...(existing?.extra ?? {}) };
  const extraRemove = new Set(existing?.extraRemove ?? []);
  for (const key of new Set([...Object.keys(prevRec), ...Object.keys(nextRec)])) {
    if (KNOWN_CLOUD_SETTING_FIELDS.has(key)) continue;
    if (JSON.stringify(nextRec[key]) !== JSON.stringify(prevRec[key])) {
      if (key in nextRec) { extra[key] = nextRec[key]; extraRemove.delete(key); }
      else { delete extra[key]; extraRemove.add(key); }
    }
  }
  if (Object.keys(extra).length > 0) delta.extra = extra;
  if (extraRemove.size > 0) delta.extraRemove = [...extraRemove].sort();

  return delta;
}

/** Apply an explicit `CloudSettingDelta` onto `remoteRaw` without clobbering unrelated remote fields. */
export function applyCloudSettingDelta(
  remoteRaw: unknown,
  delta: CloudSettingDelta,
): Record<string, unknown> {
  const remoteRec = isRecord(remoteRaw) ? remoteRaw : {};
  const remote = readCloudSetting(remoteRaw);
  const merged: Record<string, unknown> = { ...remoteRec };

  if (delta.extraRemove) for (const key of delta.extraRemove) delete merged[key];
  if (delta.extra) for (const [key, value] of Object.entries(delta.extra)) merged[key] = value;

  merged.v = typeof remoteRec.v === "number" ? remoteRec.v : 1;
  merged.enabled = delta.enabled !== undefined ? delta.enabled : remote.enabled;

  const nextOff = new Set(remote.off);
  for (const key of delta.offRemove ?? []) nextOff.delete(key);
  for (const key of delta.offAdd ?? []) nextOff.add(key);
  merged.off = [...nextOff].sort();

  const nextInUse: Record<string, string> = { ...remote.inUse };
  for (const [place, value] of Object.entries(delta.inUse ?? {})) {
    if (value === null) delete nextInUse[place];
    else nextInUse[place] = value;
  }
  for (const [place, key] of Object.entries(nextInUse)) {
    if (key !== "key" && nextOff.has(key)) delete nextInUse[place];
  }
  merged.inUse = nextInUse;

  const nextMachines: Record<string, string[]> = {};
  for (const machineKey of new Set([
    ...Object.keys(remote.claudePassMachines),
    ...Object.keys(delta.claudePassMachinesAdd ?? {}),
    ...Object.keys(delta.claudePassMachinesRemove ?? {}),
  ])) {
    const mergedSet = new Set(remote.claudePassMachines[machineKey] ?? []);
    for (const key of delta.claudePassMachinesRemove?.[machineKey] ?? []) mergedSet.delete(key);
    for (const key of delta.claudePassMachinesAdd?.[machineKey] ?? []) mergedSet.add(key);
    if (mergedSet.size > 0) nextMachines[machineKey] = [...mergedSet].sort();
  }
  if (Object.keys(nextMachines).length > 0) merged.claudePassMachines = nextMachines;
  else delete merged.claudePassMachines;

  const remoteTurned = readTurnedOnMap(remoteRaw);
  const nextTurned: Record<string, Record<string, unknown>> = {};
  for (const machineKey of new Set([
    ...Object.keys(remoteTurned),
    ...Object.keys(delta.turnedOn ?? {}),
  ])) {
    const mergedPlaces: Record<string, unknown> = { ...(remoteTurned[machineKey] ?? {}) };
    for (const [place, value] of Object.entries(delta.turnedOn?.[machineKey] ?? {})) {
      if (value === null) {
        delete mergedPlaces[place];
        continue;
      }
      const localAt = turnedOnTime(value);
      const remoteAt = turnedOnTime(mergedPlaces[place]);
      if (remoteAt !== null && (localAt === null || remoteAt > localAt)) continue;
      mergedPlaces[place] = value;
    }
    if (Object.keys(mergedPlaces).length > 0) nextTurned[machineKey] = mergedPlaces;
  }
  if (Object.keys(nextTurned).length > 0) merged.turnedOn = nextTurned;
  else delete merged.turnedOn;

  return merged;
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
  return applyCloudSettingDelta(remoteRaw, composeCloudSettingDelta(undefined, baseRaw, localRaw));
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

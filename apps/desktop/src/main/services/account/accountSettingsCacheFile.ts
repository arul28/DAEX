/**
 * Reading the account settings cache straight off this machine's disk.
 *
 * Deliberately a file read rather than a handle on `AccountSettingsStore`: the
 * store is built by the runtime lifecycle with a relay and a timer, and a chat
 * launch that had to construct one would either start a network sync or fail
 * where the cache alone answers. Every write goes through the same file, so a
 * read here sees the same value the store would return.
 */

import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../../shared/guards";

const ACCOUNT_SETTINGS_CACHE_FILE = "account-settings.json";
export const ACCOUNT_SETTINGS_OWNER_FILE = "account-settings-owner.json";
/**
 * The on-disk name of the settings cache's row map.
 *
 * `createAccountCacheStore` writes its rows under a per-store field name, and
 * the settings store names that field `settings` (the vault names its own
 * `items`). Reading the in-memory name `rows` finds nothing, which is
 * indistinguishable from "this account has no such setting". The seam test in
 * `harnessPresetLaunch.test.ts` writes through the real settings store, so the
 * two names cannot drift apart again without a red test.
 */
const ACCOUNT_SETTINGS_ROWS_FIELD = "settings";
/** The settings cache keys `<scope>` and `<key>` with a NUL, which neither can contain. */
const ACCOUNT_SETTINGS_KEY_SEPARATOR = "\u0000";

/**
 * Active signed-in account owner in the current process (`undefined` when not
 * wired, e.g. standalone unit tests; `null` when signed out; string userId when
 * signed in). Prevents readers that omit `accountUserId` from leaking a prior
 * account's `account-settings.json` after sign-out or account switch.
 */
let activeAccountSettingsCacheOwner: string | null | undefined = undefined;

function readPersistedAccountSettingsOwner(adeHome: string): string | null | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(adeHome, ACCOUNT_SETTINGS_OWNER_FILE), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !("accountUserId" in parsed)) return undefined;
    return typeof parsed.accountUserId === "string" && parsed.accountUserId.trim()
      ? parsed.accountUserId.trim()
      : null;
  } catch {
    return undefined;
  }
}

export function setActiveAccountSettingsCacheOwner(
  accountUserId: string | null | undefined,
  adeHome?: string | null,
): void {
  const normalized = accountUserId === undefined
    ? undefined
    : (typeof accountUserId === "string" && accountUserId.trim() ? accountUserId.trim() : null);
  if (normalized !== activeAccountSettingsCacheOwner) lastSnapshot = null;
  activeAccountSettingsCacheOwner = normalized;
  if (adeHome && normalized !== undefined) {
    try {
      const target = path.join(adeHome, ACCOUNT_SETTINGS_OWNER_FILE);
      const tmp = `${target}.${process.pid}.tmp`;
      fs.mkdirSync(adeHome, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, accountUserId: normalized }), { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch {
      // Best-effort cross-process marker; in-process isolation remains active.
    }
  }
}

/**
 * Every cached row, or `null` when this machine cannot answer.
 *
 * WHY the null: an unreadable or unparsable cache is *not* "this account has
 * no settings". A caller that deletes state on the strength of the answer
 * would erase it the first time the file was mid-write, unreadable, or written
 * by a newer shape.
 */
export function readAccountSettingsCacheRows(adeHome: string, accountUserId?: string | null): Record<string, unknown> | null {
  return readAccountSettingsCache(adeHome, accountUserId)?.rows ?? null;
}

type SettingsSnapshot = { accountUserId: string | null; rows: Record<string, unknown> };
let lastSnapshot: { stamp: string; value: SettingsSnapshot } | null = null;

/** The local store atomically replaces its file. Reuse one parse across the
 * launch, native config check and token refresh, checking ownership on every
 * read. Never fall back to a previous version on a failed stat or parse. */
function settingsSnapshot(adeHome: string, accountUserId?: string | null): SettingsSnapshot | null {
  const expectedOwner = accountUserId !== undefined ? accountUserId
    : activeAccountSettingsCacheOwner !== undefined ? activeAccountSettingsCacheOwner
      : readPersistedAccountSettingsOwner(adeHome);
  const file = path.join(adeHome, ACCOUNT_SETTINGS_CACHE_FILE);
  try {
    const stat = fs.statSync(file, { bigint: true });
    const stamp = `${file}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    let snapshot = lastSnapshot?.stamp === stamp ? lastSnapshot.value : null;
    if (!snapshot) {
      lastSnapshot = null;
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isRecord(parsed)) return null;
      const rows = parsed[ACCOUNT_SETTINGS_ROWS_FIELD];
      if (!isRecord(rows)) return null;
      snapshot = {
        accountUserId: typeof parsed.accountUserId === "string" ? parsed.accountUserId.trim() || null : null,
        rows,
      };
      if (stat.size <= 4 * 1024 * 1024) lastSnapshot = { stamp, value: snapshot };
    }
    return expectedOwner === undefined || expectedOwner === snapshot.accountUserId ? snapshot : null;
  } catch {
    lastSnapshot = null;
    return null;
  }
}

/** Callers can edit their copy without mutating the snapshot for later launches. */
export function readAccountSettingsCache(adeHome: string, accountUserId?: string | null): SettingsSnapshot | null {
  const snapshot = settingsSnapshot(adeHome, accountUserId);
  return snapshot && structuredClone(snapshot);
}

/** Read just the required rows, from a single version of the account file. */
export function readAccountSettingsLookup(adeHome: string, accountUserId?: string | null) {
  const snapshot = settingsSnapshot(adeHome, accountUserId);
  return snapshot && {
    accountUserId: snapshot.accountUserId,
    get: (scope: string, key: string) => structuredClone(accountSettingsCacheValue(snapshot.rows, scope, key)),
  };
}

/** One setting's value out of the rows, or `undefined` when there is no such row. */
export function accountSettingsCacheValue(rows: Record<string, unknown>, scope: string, key: string): unknown {
  const row = rows[`${scope}${ACCOUNT_SETTINGS_KEY_SEPARATOR}${key}`];
  return isRecord(row) && row.deleted !== true ? row.value : undefined;
}

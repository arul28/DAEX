import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import type { AppDropVaultStore, SavedAppDropVaultRecord } from "./appDropShareProvider";

/**
 * Where AppDrop management keys are kept: DAEX's encrypted account vault,
 * else this computer's encrypted credential store, under a scope key built
 * from the project's git origin and the lane. Reads merge both stores and
 * every key layout; nothing here ever returns a key to a caller's output.
 */

export function buildAppDropVaultKey(projectRoot: string, laneOrBranch?: string | null, bundleId?: string | null): string {
  const resolved = path.resolve(projectRoot);
  // Preserve path case on case-sensitive POSIX filesystems (Linux); normalize on Windows.
  const normalizedRoot = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const projectHash = createHash("sha256").update(normalizedRoot).digest("hex").slice(0, 16);
  const rawScope = laneOrBranch?.trim() || "default";
  const scopeHash = createHash("sha256").update(rawScope).digest("hex").slice(0, 16);
  const bundleSuffix = bundleId?.trim()
    ? `:${createHash("sha256").update(bundleId.trim()).digest("hex").slice(0, 12)}`
    : "";
  return `appdrop:${projectHash}:${scopeHash}${bundleSuffix}`;
}

/**
 * The project's identity across computers: its normalized git origin, so the
 * same repository on a Mac, a Windows PC or a synced work copy finds the same
 * saved link. Null outside git or with no origin (the path-keyed form stays).
 */
const projectIdentityCache = new Map<string, { at: number; value: Promise<string | null> }>();
/** How long an origin read is reused: long enough for one share's calls, short enough to follow a changed remote. */
const PROJECT_IDENTITY_TTL_MS = 30_000;
export function resolveAppDropProjectIdentity(projectRoot: string): Promise<string | null> {
  const root = path.resolve(projectRoot);
  const cached = projectIdentityCache.get(root);
  if (cached && Date.now() - cached.at < PROJECT_IDENTITY_TTL_MS) return cached.value;
  const value = new Promise<string | null>((resolve) => {
    execFile("git", ["-C", root, "config", "--get", "remote.origin.url"], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : normalizeGitRemoteIdentity(String(stdout ?? "")));
    });
  });
  projectIdentityCache.set(root, { at: Date.now(), value });
  // A failed read is not kept: the next call asks git again.
  void value.then((identity) => {
    if (identity === null && projectIdentityCache.get(root)?.value === value) projectIdentityCache.delete(root);
  });
  return value;
}

/**
 * The vault keys of one project + lane: `primary` (origin-keyed when the
 * project has an origin) and the older path-keyed key, read when the primary
 * has nothing so links shared before this layout are still found and moved.
 */
export function buildAppDropScopeKeys(
  projectRoot: string,
  laneOrBranch: string | null | undefined,
  projectIdentity: string | null,
): { primary: string; legacy: string[] } {
  const legacy = buildAppDropVaultKey(projectRoot, laneOrBranch);
  if (!projectIdentity) return { primary: legacy, legacy: [] };
  const rawScope = laneOrBranch?.trim() || "default";
  const projectHash = createHash("sha256").update(`origin:${projectIdentity}`).digest("hex").slice(0, 16);
  const scopeHash = createHash("sha256").update(rawScope).digest("hex").slice(0, 16);
  return { primary: `appdrop:v3:${projectHash}:${scopeHash}`, legacy: [legacy] };
}

export const MAX_VAULT_BUNDLE_RECORDS = 20;

export type SavedAppDropVaultEnvelope = {
  version: 2;
  latestBundleId: string;
  records: Record<string, SavedAppDropVaultRecord>;
};

function normalizeVaultRecord(raw: unknown): SavedAppDropVaultRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = raw as Partial<SavedAppDropVaultRecord>;
  if (typeof parsed.dropId !== "string" || typeof parsed.manageKey !== "string" || typeof parsed.shareUrl !== "string") {
    return null;
  }
  return {
    dropId: parsed.dropId,
    manageKey: parsed.manageKey,
    shareUrl: parsed.shareUrl,
    bundleId: typeof parsed.bundleId === "string" ? parsed.bundleId : "",
    appName: typeof parsed.appName === "string" ? parsed.appName : "App",
    revision: typeof parsed.revision === "number" ? parsed.revision : 1,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
  };
}

export type VaultReadResult =
  | { status: "ok"; envelope: SavedAppDropVaultEnvelope }
  | { status: "empty" }
  | { status: "error"; detail: string };

export async function readVaultEnvelope(
  vault: AppDropVaultStore | null | undefined,
  key: string | null | undefined,
): Promise<VaultReadResult> {
  if (!vault || !key) return { status: "empty" };
  let raw: string | null;
  try {
    raw = await vault.get(key);
  } catch (error) {
    return { status: "error", detail: error instanceof Error ? error.message : String(error) };
  }
  if (!raw) return { status: "empty" };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // Never include the V8 JSON.parse error message, which can echo fragments of raw vault secrets.
    return { status: "error", detail: "Corrupt AppDrop vault record (invalid JSON)." };
  }
  if (parsed && parsed.version === 2 && parsed.records && typeof parsed.records === "object" && !Array.isArray(parsed.records)) {
    const rawEntries = Object.entries(parsed.records as Record<string, unknown>);
    const records: Record<string, SavedAppDropVaultRecord> = {};
    for (const [bundleKey, entry] of rawEntries) {
      const rec = normalizeVaultRecord(entry);
      if (rec) records[bundleKey] = rec;
    }
    const latestBundleId = typeof parsed.latestBundleId === "string" && records[parsed.latestBundleId]
      ? parsed.latestBundleId
      : Object.keys(records)[0] ?? "";
    if (Object.keys(records).length === 0) {
      return rawEntries.length > 0
        ? { status: "error", detail: "Corrupt AppDrop vault records." }
        : { status: "empty" };
    }
    return { status: "ok", envelope: { version: 2, latestBundleId, records } };
  }
  const legacy = normalizeVaultRecord(parsed);
  if (legacy) {
    const bundleKey = legacy.bundleId || "__default__";
    return {
      status: "ok",
      envelope: {
        version: 2,
        latestBundleId: bundleKey,
        records: { [bundleKey]: legacy },
      },
    };
  }
  return { status: "error", detail: "Unrecognized AppDrop vault record format." };
}

export function mergeVaultEnvelope(
  existing: SavedAppDropVaultEnvelope | null,
  record: SavedAppDropVaultRecord,
): { ok: true; envelope: SavedAppDropVaultEnvelope } | { ok: false; capacityReached: true } {
  const bundleKey = record.bundleId || "__default__";
  const existingRecords = existing?.records ?? {};
  // Never silently evict another bundle's saved manageKey when capacity is reached;
  // leave existing records untouched and let the caller warn that this key was not saved.
  if (!(bundleKey in existingRecords) && Object.keys(existingRecords).length >= MAX_VAULT_BUNDLE_RECORDS) {
    return { ok: false, capacityReached: true };
  }
  const nextRecords: Record<string, SavedAppDropVaultRecord> = {
    ...existingRecords,
    [bundleKey]: record,
  };
  return { ok: true, envelope: { version: 2, latestBundleId: bundleKey, records: nextRecords } };
}


export type AppDropStores = { vault: AppDropVaultStore | null; deviceVault: AppDropVaultStore | null };

/** The newer of two records for one app (by `updatedAt`). */
export function newerRecord(left: SavedAppDropVaultRecord | undefined, right: SavedAppDropVaultRecord): SavedAppDropVaultRecord {
  return !left || Date.parse(right.updatedAt) > Date.parse(left.updatedAt) ? right : left;
}

/** The app shared most recently among `records` (greatest `updatedAt`), or "". */
export function latestBundleKeyOf(records: Record<string, SavedAppDropVaultRecord>): string {
  let best = "";
  for (const [key, record] of Object.entries(records)) {
    if (!best || Date.parse(record.updatedAt) > Date.parse(records[best]!.updatedAt)) best = key;
  }
  return best;
}

/** One envelope found in one place: which store, under which scope key. */
export type ScopedEnvelope = { store: AppDropVaultStore; key: string; envelope: SavedAppDropVaultEnvelope };

/**
 * Every place a scope's links may be saved, read once: the account vault and
 * this computer's encrypted store, each under every key in `keys`. The first
 * store that fails to read makes the whole read that error.
 */
export async function readEveryScoped(
  stores: AppDropStores,
  keys: readonly string[],
): Promise<{ status: "ok"; found: ScopedEnvelope[] } | { status: "error"; detail: string }> {
  const found: ScopedEnvelope[] = [];
  for (const store of [stores.vault, stores.deviceVault]) {
    if (!store) continue;
    for (const key of keys) {
      const read = await readVaultEnvelope(store, key);
      if (read.status === "error") return read;
      if (read.status === "ok") found.push({ store, key, envelope: read.envelope });
    }
  }
  return { status: "ok", found };
}

/**
 * Rewrites one envelope without the records `drop` matches, re-read right
 * before the write so a record saved meanwhile is kept. `"unchanged"` when
 * nothing matched; `false` when the store refused or failed.
 */
export async function rewriteWithout(
  store: AppDropVaultStore,
  key: string,
  drop: (record: SavedAppDropVaultRecord, bundleKey: string) => boolean,
): Promise<"unchanged" | boolean> {
  try {
    const fresh = await readVaultEnvelope(store, key);
    if (fresh.status === "error") return false;
    if (fresh.status !== "ok") return "unchanged";
    const kept = Object.entries(fresh.envelope.records).filter(([bundleKey, record]) => !drop(record, bundleKey));
    if (kept.length === Object.keys(fresh.envelope.records).length) return "unchanged";
    const records = Object.fromEntries(kept);
    return (await Promise.resolve(store.set(key, JSON.stringify({ version: 2, latestBundleId: latestBundleKeyOf(records), records })))) !== false;
  } catch {
    return false;
  }
}

/** The scope key first, then the older keys (never repeated). */
export function scopeKeysOf(key: string, legacyKeys: readonly string[] = []): string[] {
  return [key, ...legacyKeys.filter((legacyKey) => legacyKey && legacyKey !== key)];
}

/**
 * Every saved link of a scope, merged: the account vault and this computer's
 * encrypted store, each under the current key and the older keys (a record
 * found only under an older key is moved forward on the next save). For one
 * app the newest record wins. Any store that fails to read makes the whole
 * read an error, so a share never makes a duplicate link while an existing
 * key is unreadable (`--new` makes a fresh one on purpose).
 */
export async function readScopedEnvelope(
  stores: AppDropStores,
  key: string | null | undefined,
  legacyKeys: readonly string[] = [],
): Promise<VaultReadResult> {
  if (!key) return { status: "empty" };
  const read = await readEveryScoped(stores, scopeKeysOf(key, legacyKeys));
  if (read.status === "error") return read;
  const records: Record<string, SavedAppDropVaultRecord> = {};
  for (const { envelope } of read.found) {
    for (const [bundleKey, record] of Object.entries(envelope.records)) {
      records[bundleKey] = newerRecord(records[bundleKey], record);
    }
  }
  if (Object.keys(records).length === 0) return { status: "empty" };
  return { status: "ok", envelope: { version: 2, latestBundleId: latestBundleKeyOf(records), records } };
}

/** Where a new manage key ended up. Never the key itself: it stays out of every result an agent can read. */
export type ManageKeyStorage = { savedIn: "account-vault" | "this-computer" | null; warning: string | null };

async function writeEnvelope(
  store: AppDropVaultStore | null,
  key: string,
  fallback: SavedAppDropVaultEnvelope | null,
  record: SavedAppDropVaultRecord,
): Promise<"saved" | "refused" | "capacity" | { error: string }> {
  if (!store) return "refused";
  try {
    const latest = await readVaultEnvelope(store, key);
    if (latest.status === "error") return { error: latest.detail };
    const merged = mergeVaultEnvelope(latest.status === "ok" ? latest.envelope : fallback, record);
    if (!merged.ok) return "capacity";
    const persisted = await Promise.resolve(store.set(key, JSON.stringify(merged.envelope)));
    return persisted === false ? "refused" : "saved";
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Drops one app's record from the other places it may still sit (older keys,
 * the other store) once the new one is saved, so a stale record never comes
 * back after the new one is revoked. Best effort: a refused cleanup leaves an
 * older duplicate, never a lost key (the newer record wins on read).
 */
async function retireOtherCopies(
  stores: AppDropStores,
  keep: { store: AppDropVaultStore; key: string },
  keys: readonly string[],
  bundleKey: string,
): Promise<void> {
  for (const store of [stores.vault, stores.deviceVault]) {
    if (!store) continue;
    for (const scopeKey of keys) {
      if (store === keep.store && scopeKey === keep.key) continue;
      await rewriteWithout(store, scopeKey, (_record, key) => key === bundleKey);
    }
  }
}

export async function persistManageKey(
  stores: AppDropStores,
  key: string,
  legacyKeys: readonly string[],
  record: SavedAppDropVaultRecord,
): Promise<ManageKeyStorage> {
  const bundleKey = record.bundleId || "__default__";
  const allKeys = [key, ...legacyKeys];
  // The account vault starts from its own records (and its older keys), never
  // this computer's: a key kept here on purpose is not uploaded by a later save.
  const accountOwn = stores.vault ? await readScopedEnvelope({ vault: stores.vault, deviceVault: null }, key, legacyKeys) : null;
  const account = stores.vault
    ? await writeEnvelope(stores.vault, key, accountOwn?.status === "ok" ? accountOwn.envelope : null, record)
    : null;
  if (account === "saved") {
    await retireOtherCopies(stores, { store: stores.vault!, key }, allKeys, bundleKey);
    return { savedIn: "account-vault", warning: null };
  }
  const why = account === null
    ? "no DAEX account vault is connected"
    : account === "refused"
      ? "the account vault refused the save"
      : account === "capacity"
        ? `this lane already has ${MAX_VAULT_BUNDLE_RECORDS} AppDrop apps saved in the account vault`
        : `the account vault save failed (${account.error})`;
  const device = await writeEnvelope(stores.deviceVault, key, null, record);
  if (device === "saved") {
    // The account vault refused the save, so its own old record is usually still
    // there; retiring it (best effort) keeps a later revoke from reviving it.
    await retireOtherCopies(stores, { store: stores.deviceVault!, key }, allKeys, bundleKey);
    return {
      savedIn: "this-computer",
      warning: `AppDrop upload succeeded, but ${why}; the management key was saved in this computer's encrypted DAEX store instead, so only this computer can update the link or read its crashes.`,
    };
  }
  return {
    savedIn: null,
    warning: `AppDrop upload succeeded, but ${why} and this computer's encrypted store could not save it either; the next share makes a new link. The link works for testers as it is. Run \`daex apple share revoke\` on links you no longer need.`,
  };
}


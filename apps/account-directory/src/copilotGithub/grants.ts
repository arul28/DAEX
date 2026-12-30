import {
  DEFAULT_WHERE_SCOPE,
  whereAllowsMachine,
  type WhereScope,
} from "../../../desktop/src/shared/whereScope";
import {
  parseCopilotWhere,
  toggleCopilotWhereTarget,
  type CopilotWhereTarget,
} from "../../../desktop/src/shared/types/copilotAccounts";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { logGithubApp } from "../logging";
import {
  DAEX_GITHUB_APP,
  githubAppRuntime,
  loadGrant as loadGithubAppGrant,
  serveToken as serveGithubAppToken,
  type GithubAppEnv,
} from "../githubApp/grants";
import type { GithubAppNeedsReauthReason } from "../githubApp/contract";
import {
  checkToken,
  deleteToken,
  githubBases,
  NON_EXPIRING_ACCESS_AT,
  refreshTokens,
  type GithubOAuthConfig,
  type GithubTokens,
  type GithubUser,
} from "../githubApp/oauth";
import { randomHex, seal, tokenKey, unseal } from "../githubApp/seal";
import {
  COPILOT_GITHUB_CLIENT_SAFETY_SEC,
  COPILOT_GITHUB_TOKEN_MARGIN_MS,
  type CopilotGithubAccountSource,
  type CopilotGithubAccountSummary,
  type CopilotGithubAccountsResponse,
  type CopilotGithubTokenRequest,
} from "./contract";

export type CopilotGithubEnv = GithubAppEnv & {
  COPILOT_GITHUB_APP_CLIENT_ID?: string;
  COPILOT_GITHUB_APP_CLIENT_SECRET?: string;
};

export type CopilotGithubRuntime = {
  db: D1Database;
  key: CryptoKey;
  config: GithubOAuthConfig & { clientSecret: string };
};

export async function copilotGithubRuntime(env: CopilotGithubEnv): Promise<CopilotGithubRuntime | null> {
  const clientId = env.COPILOT_GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.COPILOT_GITHUB_APP_CLIENT_SECRET?.trim();
  const bases = githubBases(env);
  if (!clientId || !clientSecret || !bases || !env.DB) return null;
  const key = await tokenKey(env.GITHUB_APP_TOKEN_KEY);
  if (!key) return null;
  return { db: env.DB, key, config: { clientId, clientSecret, ...bases } };
}

export type CopilotGrantRow = {
  user_id: string;
  github_user_id: number;
  github_login: string;
  source: CopilotGithubAccountSource;
  access_token_sealed: string | null;
  access_token_sha256: string | null;
  access_expires_at: number | null;
  refresh_token_sealed: string | null;
  refresh_expires_at: number | null;
  where_json: string | null;
  state: "active" | "needs_reauth";
  state_reason: GithubAppNeedsReauthReason | null;
  generation: number;
  lease_id: string | null;
  lease_until: number | null;
  refresh_not_before: number | null;
  refresh_failures: number;
  last_rejected_check_at: number | null;
  created_at: number;
  updated_at: number;
};

const LEASE_MS = 45_000;
const HOLD_AFTER_CLIENT_STOP_MS = 15_000;
const CLIENT_SAFETY_MS = COPILOT_GITHUB_CLIENT_SAFETY_SEC * 1000;
const WAIT_POLL_MS = 250;
const WAIT_TOTAL_MS = 3_000;
const REJECTED_WAIT_MS = 5_000;
const REJECTED_CHECK_INTERVAL_MS = 60_000;
const BACKOFF_MIN_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const SDK_MIN_REMAINING_MS = 60 * 60_000;
const DEGRADED_MAX_USE_MS = 5 * 60_000;
const DEGRADED_MIN_USE_MS = 60_000;
const NON_EXPIRING_MAX_USE_SEC = 8 * 60 * 60;
const KEEPALIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const KEEPALIVE_BATCH = 50;
const SIGN_IN_RETENTION_MS = 24 * 60 * 60 * 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const copilotGrantAad = (userId: string, githubUserId: number, field: "access" | "refresh"): string =>
  `ade.copilot-github.v1:${userId}:${githubUserId}:${field}`;

export const copilotSignInAad = (signInId: string, userId: string): string =>
  `ade.copilot-github.v1:sign-in:${signInId}:${userId}`;

export const copilotSignInTokensAad = (signInId: string, userId: string): string =>
  `ade.copilot-github.v1:sign-in-tokens:${signInId}:${userId}`;

function decodeStoredWhere(raw: string | null | undefined): WhereScope {
  if (!raw) return DEFAULT_WHERE_SCOPE;
  try {
    return parseCopilotWhere(JSON.parse(raw)) ?? DEFAULT_WHERE_SCOPE;
  } catch {
    return DEFAULT_WHERE_SCOPE;
  }
}

export async function lookupMachineKeptSeparate(
  db: D1Database,
  userId: string,
  machineKey: string | null | undefined,
): Promise<boolean> {
  const key = machineKey?.trim();
  if (!key) return false;
  try {
    const row = await db.prepare(
      "select kept_separate from machines where user_id = ? and machine_key = ? limit 1",
    ).bind(userId, key).first<{ kept_separate: number | null }>();
    return row?.kept_separate === 1;
  } catch (error) {
    // Minimal test schemas can omit machines. A failed lookup must not grant access.
    if (/no such (table|column)/i.test(error instanceof Error ? error.message : String(error))) return false;
    throw error;
  }
}

function readCopilotPreferences(db: D1Database, userId: string) {
  return db.prepare(
    "select reuse_github_opt_out, default_cloud_github_user_id from copilot_github_preferences where user_id = ?",
  ).bind(userId).first<{ reuse_github_opt_out: number; default_cloud_github_user_id: number | null }>();
}

export async function setCopilotCloudDefault(db: D1Database, userId: string, githubUserId: number | null): Promise<void> {
  await db.prepare(`
    insert into copilot_github_preferences (user_id, default_cloud_github_user_id, updated_at)
    values (?, ?, ?)
    on conflict(user_id) do update set default_cloud_github_user_id = excluded.default_cloud_github_user_id,
      updated_at = excluded.updated_at
  `).bind(userId, githubUserId, Date.now()).run();
}

function reusePreference(db: D1Database, userId: string, optedOut: boolean, now: number) {
  return db.prepare(`
    insert into copilot_github_preferences (user_id, reuse_github_opt_out, updated_at)
    values (?, ?, ?)
    on conflict(user_id) do update set reuse_github_opt_out = excluded.reuse_github_opt_out, updated_at = excluded.updated_at
  `).bind(userId, optedOut ? 1 : 0, now);
}

export async function setReuseGithubOptOut(db: D1Database, userId: string, optedOut: boolean, now = Date.now()): Promise<void> {
  await reusePreference(db, userId, optedOut, now).run();
}

export async function listCopilotGithubAccounts(
  env: CopilotGithubEnv,
  userId: string,
  caller: { machineKey?: string | null; isCloud?: boolean } = {},
): Promise<CopilotGithubAccountsResponse> {
  const db = env.DB;
  const copilotAppConfigured = Boolean(await copilotGithubRuntime(env));
  const [rowsResult, ghGrant, preferences, keptSeparate] = await Promise.all([
    db.prepare("select * from copilot_github_grants where user_id = ? order by created_at asc").bind(userId).all<CopilotGrantRow>(),
    loadGithubAppGrant({ db, app: DAEX_GITHUB_APP }, userId),
    readCopilotPreferences(db, userId),
    lookupMachineKeptSeparate(db, userId, caller.machineKey),
  ]);
  const rows = rowsResult.results ?? [];
  const accounts: CopilotGithubAccountSummary[] = [];
  const seenIds = new Set<number>();

  const toSummary = (input: {
    githubUserId: number;
    login: string;
    source: CopilotGithubAccountSource;
    state: "active" | "needs_reauth";
    reason: GithubAppNeedsReauthReason | null;
    where: WhereScope;
    createdAt: number;
    updatedAt: number;
  }): CopilotGithubAccountSummary => ({
    githubUserId: input.githubUserId,
    login: input.login,
    source: input.source,
    state: input.state,
    reason: input.reason,
    where: input.where,
    availableHere: whereAllowsMachine(input.where, caller.machineKey ?? null, caller.isCloud === true, keptSeparate),
    availableOnCloud: whereAllowsMachine(input.where, null, true, false),
    createdAt: new Date(input.createdAt).toISOString(),
    updatedAt: new Date(input.updatedAt).toISOString(),
  });

  for (const row of rows) {
    seenIds.add(row.github_user_id);
    if (row.source === "github_app") {
      // Delegated row is only live while `DAEX for GitHub` still holds this same GitHub user.
      if (!ghGrant || ghGrant.github_user_id !== row.github_user_id) continue;
      accounts.push(toSummary({
        githubUserId: ghGrant.github_user_id,
        login: ghGrant.github_login,
        source: "github_app",
        state: ghGrant.state,
        reason: ghGrant.state === "needs_reauth" ? ghGrant.state_reason : null,
        where: decodeStoredWhere(row.where_json),
        createdAt: row.created_at,
        updatedAt: Math.max(row.updated_at, ghGrant.updated_at),
      }));
      continue;
    }
    accounts.push(toSummary({
      githubUserId: row.github_user_id,
      login: row.github_login,
      source: "copilot_app",
      state: row.state,
      reason: row.state === "needs_reauth" ? row.state_reason : null,
      where: decodeStoredWhere(row.where_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  let reusableGithubApp: CopilotGithubAccountsResponse["reusableGithubApp"] = null;
  if (ghGrant && !seenIds.has(ghGrant.github_user_id)) {
    if (preferences?.reuse_github_opt_out !== 1) {
      // Automatic upgrade by default: connected `DAEX for GitHub` immediately works for Copilot everywhere.
      accounts.unshift(toSummary({
        githubUserId: ghGrant.github_user_id,
        login: ghGrant.github_login,
        source: "github_app",
        state: ghGrant.state,
        reason: ghGrant.state === "needs_reauth" ? ghGrant.state_reason : null,
        where: DEFAULT_WHERE_SCOPE,
        createdAt: ghGrant.created_at,
        updatedAt: ghGrant.updated_at,
      }));
    } else if (ghGrant.state === "active") {
      reusableGithubApp = { githubUserId: ghGrant.github_user_id, login: ghGrant.github_login };
    }
  }

  const preferred = preferences?.default_cloud_github_user_id;
  const defaultCloudGithubUserId = accounts.find((account) => account.githubUserId === preferred)?.githubUserId ?? null;
  return { accounts, reusableGithubApp, copilotAppConfigured, defaultCloudGithubUserId };
}

/** True when the user has at least one active Copilot GitHub OAuth account allowed on DAEX Cloud. */
export async function hasActiveCloudCopilotGithubAccount(env: CopilotGithubEnv, userId: string): Promise<boolean> {
  try {
    const listed = await listCopilotGithubAccounts(env, userId, { isCloud: true });
    return listed.accounts.some((account) => account.state === "active" && account.availableOnCloud);
  } catch {
    logGithubApp({ app: "copilot", event: "github_app.account_lookup_failed", userId, kind: "cloud_availability" });
    return false;
  }
}

export async function saveCopilotAppGrant(
  rt: CopilotGithubRuntime,
  userId: string,
  user: GithubUser,
  tokens: GithubTokens,
  now = Date.now(),
): Promise<{ previousAccessToken: string | null }> {
  const existing = await rt.db.prepare(
    "select * from copilot_github_grants where user_id = ? and github_user_id = ?",
  ).bind(userId, user.id).first<CopilotGrantRow>();
  let previousAccessToken: string | null = null;
  if (existing?.source === "copilot_app" && existing.access_token_sealed) {
    try {
      previousAccessToken = await unseal(rt.key, existing.access_token_sealed, copilotGrantAad(userId, user.id, "access"));
    } catch {
      previousAccessToken = null;
    }
  }
  const accessSealed = await seal(rt.key, tokens.accessToken, copilotGrantAad(userId, user.id, "access"));
  const accessSha = await sha256Hex(tokens.accessToken);
  const refreshSealed = tokens.refreshToken
    ? await seal(rt.key, tokens.refreshToken, copilotGrantAad(userId, user.id, "refresh"))
    : null;
  const generation = (existing?.generation ?? 0) + 1;
  // New sign-ins default to everywhere + DAEX Cloud (preserving an existing custom scope on reauth).
  const whereJson = existing?.where_json ?? null;
  await rt.db.prepare(`
    insert into copilot_github_grants (
      user_id, github_user_id, github_login, source,
      access_token_sealed, access_token_sha256, access_expires_at,
      refresh_token_sealed, refresh_expires_at, where_json,
      state, state_reason, generation,
      lease_id, lease_until, refresh_not_before, refresh_failures, last_rejected_check_at,
      created_at, updated_at
    ) values (?, ?, ?, 'copilot_app', ?, ?, ?, ?, ?, ?, 'active', null, ?, null, null, null, 0, null, ?, ?)
    on conflict(user_id, github_user_id) do update set
      github_login = excluded.github_login,
      source = 'copilot_app',
      access_token_sealed = excluded.access_token_sealed,
      access_token_sha256 = excluded.access_token_sha256,
      access_expires_at = excluded.access_expires_at,
      refresh_token_sealed = excluded.refresh_token_sealed,
      refresh_expires_at = excluded.refresh_expires_at,
      state = 'active',
      state_reason = null,
      generation = excluded.generation,
      lease_id = null,
      lease_until = null,
      refresh_not_before = null,
      refresh_failures = 0,
      last_rejected_check_at = null,
      updated_at = excluded.updated_at
  `).bind(
    userId,
    user.id,
    user.login,
    accessSealed,
    accessSha,
    tokens.accessExpiresAt,
    refreshSealed,
    tokens.refreshExpiresAt,
    whereJson,
    generation,
    existing?.created_at ?? now,
    now,
  ).run();
  logGithubApp({ app: "copilot", event: "github_app.sign_in_completed", userId, githubUserId: user.id, generation });
  return { previousAccessToken };
}

/** 1-click enable reuse of the user's connected `DAEX for GitHub` account (defaults to all computers + DAEX Cloud). */
export async function reuseConnectedGithubAccount(
  env: CopilotGithubEnv,
  userId: string,
  now = Date.now(),
): Promise<{ ok: true; githubUserId: number; login: string } | { ok: false; code: "not_connected" | "needs_reauth" }> {
  const ghGrant = await loadGithubAppGrant({ db: env.DB, app: DAEX_GITHUB_APP }, userId);
  if (!ghGrant) return { ok: false, code: "not_connected" };
  if (ghGrant.state !== "active") return { ok: false, code: "needs_reauth" };
  await setReuseGithubOptOut(env.DB, userId, false, now);
  const existing = await env.DB.prepare(
    "select source from copilot_github_grants where user_id = ? and github_user_id = ?",
  ).bind(userId, ghGrant.github_user_id).first<{ source: CopilotGithubAccountSource }>();
  if (!existing) {
    await env.DB.prepare(`
      insert into copilot_github_grants (
        user_id, github_user_id, github_login, source,
        where_json, state, generation, created_at, updated_at
      ) values (?, ?, ?, 'github_app', null, 'active', 1, ?, ?)
    `).bind(userId, ghGrant.github_user_id, ghGrant.github_login, now, now).run();
  }
  logGithubApp({ app: "copilot", event: "github_app.adopted", userId, githubUserId: ghGrant.github_user_id });
  return { ok: true, githubUserId: ghGrant.github_user_id, login: ghGrant.github_login };
}

export async function setCopilotAccountWhere(
  env: CopilotGithubEnv,
  userId: string,
  githubUserId: number,
  change: WhereScope | CopilotWhereTarget,
  now = Date.now(),
): Promise<boolean | "conflict" | "invalid"> {
  const db = env.DB;
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await db.prepare(
      "select where_json, updated_at from copilot_github_grants where user_id = ? and github_user_id = ?",
    ).bind(userId, githubUserId).first<Pick<CopilotGrantRow, "where_json" | "updated_at">>();
    const where = "targetKey" in change
      ? toggleCopilotWhereTarget(decodeStoredWhere(existing?.where_json), change.targetKey, change.enabled, change.knownMachineKeys)
      : change;
    // Never truncate an exclusion list or persist a scope that reads back as everywhere.
    if (!parseCopilotWhere(where)) return "invalid";
    const whereJson = where.mode === "everywhere" ? null : JSON.stringify(where);
    if (existing) {
      // Compare the scope too, since writes can share a millisecond. A lost
      // race replays this one edit against the winner's scope.
      const saved = await db.prepare(`
        update copilot_github_grants set where_json = ?, updated_at = max(updated_at + 1, ?)
        where user_id = ? and github_user_id = ? and where_json is ? and updated_at = ?
      `).bind(whereJson, now, userId, githubUserId, existing.where_json, existing.updated_at).run();
      if (saved.meta.changes === 1) return true;
      continue;
    }
    // Two computers can materialize the same virtual GitHub grant at once.
    const grant = await loadGithubAppGrant({ db, app: DAEX_GITHUB_APP }, userId);
    if (!grant || grant.github_user_id !== githubUserId || (await readCopilotPreferences(db, userId))?.reuse_github_opt_out === 1) return false;
    const inserted = await db.prepare(`
      insert into copilot_github_grants (
        user_id, github_user_id, github_login, source,
        where_json, state, generation, created_at, updated_at
      ) values (?, ?, ?, 'github_app', ?, ?, 1, ?, ?)
      on conflict(user_id, github_user_id) do nothing
    `).bind(userId, githubUserId, grant.github_login, whereJson, grant.state, grant.created_at, now).run();
    if (inserted.meta.changes === 1) return true;
  }
  return "conflict";
}

export async function removeCopilotAccount(
  env: CopilotGithubEnv,
  userId: string,
  githubUserId: number,
  now = Date.now(),
): Promise<{ removed: boolean; revokedAtGitHub: boolean }> {
  const db = env.DB;
  const ghGrant = await loadGithubAppGrant({ db, app: DAEX_GITHUB_APP }, userId);
  const optOut = ghGrant?.github_user_id === githubUserId;
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await db.prepare(
      "select * from copilot_github_grants where user_id = ? and github_user_id = ?",
    ).bind(userId, githubUserId).first<CopilotGrantRow>();
    if (!existing && (!optOut || (await readCopilotPreferences(db, userId))?.reuse_github_opt_out === 1)) {
      return { removed: false, revokedAtGitHub: false };
    }
    // Only remove the generation whose token we can revoke. Opt out in
    // the same transaction so automatic reuse cannot take over on deletion.
    const [deleted] = await db.batch([
      db.prepare(`
        delete from copilot_github_grants where user_id = ? and github_user_id = ?
          and generation = ? and access_token_sha256 is ?
      `).bind(userId, githubUserId, existing?.generation ?? null, existing?.access_token_sha256 ?? null),
      ...(optOut ? [reusePreference(db, userId, true, now)] : []),
      db.prepare(`
        update copilot_github_preferences set default_cloud_github_user_id = null, updated_at = ?
        where user_id = ? and default_cloud_github_user_id = ?
      `).bind(now, userId, githubUserId),
    ]);
    if (existing && deleted?.meta?.changes !== 1) continue;
    let revokedAtGitHub = false;
    if (existing?.source === "copilot_app" && existing.access_token_sealed) {
      const rt = await copilotGithubRuntime(env);
      if (rt) {
        try {
          const accessToken = await unseal(rt.key, existing.access_token_sealed, copilotGrantAad(userId, githubUserId, "access"));
          revokedAtGitHub = await deleteToken(rt.config, accessToken);
        } catch {
          revokedAtGitHub = false;
        }
      }
    }
    logGithubApp({ app: "copilot", event: "github_app.disconnected", userId, githubUserId, source: existing?.source ?? "github_app" });
    return { removed: true, revokedAtGitHub };
  }
  throw new Error("copilot_github_grant_kept_changing");
}

export type CopilotServedToken = {
  accessToken: string;
  expiresAt: number;
  useForSec: number;
  githubLogin: string;
  githubUserId: number;
  source: CopilotGithubAccountSource;
  generation: number;
  verified?: boolean;
  degraded?: boolean;
};

export type CopilotTokenOutcome =
  | { kind: "token"; token: CopilotServedToken; reason: "current" | "refreshed" | "degraded" | "verified" | "unpersisted" }
  | { kind: "not_connected" }
  | { kind: "scope_excluded" }
  | { kind: "needs_reauth"; reason: GithubAppNeedsReauthReason }
  | { kind: "renewing"; retryAfterSec: number }
  | { kind: "unavailable"; retryAfterSec: number }
  | { kind: "not_configured" };

const clientDeadlineBase = (expiresAt: number): number => expiresAt - COPILOT_GITHUB_TOKEN_MARGIN_MS;
const refreshAllowedAt = (expiresAt: number): number => clientDeadlineBase(expiresAt) - HOLD_AFTER_CLIENT_STOP_MS;

function useForSecOf(expiresAt: number, now: number): number {
  const seconds = Math.floor((clientDeadlineBase(expiresAt) - now) / 1000);
  return expiresAt >= NON_EXPIRING_ACCESS_AT ? Math.min(seconds, NON_EXPIRING_MAX_USE_SEC) : seconds;
}

async function serveCopilotAppRow(
  rt: CopilotGithubRuntime,
  row: CopilotGrantRow,
  now: number,
  extra: Partial<CopilotServedToken> = {},
  useForSec?: number,
): Promise<CopilotServedToken> {
  if (!row.access_token_sealed || !row.access_expires_at) {
    throw new Error("copilot_grant_missing_token");
  }
  return {
    accessToken: await unseal(rt.key, row.access_token_sealed, copilotGrantAad(row.user_id, row.github_user_id, "access")),
    expiresAt: row.access_expires_at,
    useForSec: useForSec ?? useForSecOf(row.access_expires_at, now),
    githubLogin: row.github_login,
    githubUserId: row.github_user_id,
    source: "copilot_app",
    generation: row.generation,
    ...extra,
  };
}

async function markCopilotNeedsReauth(
  rt: CopilotGithubRuntime,
  row: CopilotGrantRow,
  reason: GithubAppNeedsReauthReason,
  now: number,
  leaseId: string | null,
): Promise<void> {
  await rt.db.prepare(`
    update copilot_github_grants
       set state = 'needs_reauth', state_reason = ?, lease_id = null, lease_until = null, updated_at = ?
     where user_id = ? and github_user_id = ? and generation = ? and (? is null or lease_id = ?)
  `).bind(reason, now, row.user_id, row.github_user_id, row.generation, leaseId, leaseId).run();
  logGithubApp({ app: "copilot", event: "github_app.needs_reauth", userId: row.user_id, githubUserId: row.github_user_id, reason });
}

async function waitForCopilotRenewal(
  rt: CopilotGithubRuntime,
  row: CopilotGrantRow,
  limitMs: number,
): Promise<CopilotTokenOutcome | null> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    await sleep(WAIT_POLL_MS);
    const fresh = await rt.db.prepare(
      "select * from copilot_github_grants where user_id = ? and github_user_id = ?",
    ).bind(row.user_id, row.github_user_id).first<CopilotGrantRow>();
    if (!fresh) return { kind: "not_connected" };
    if (fresh.state === "needs_reauth") return { kind: "needs_reauth", reason: fresh.state_reason ?? "bad_refresh_token" };
    if (fresh.generation > row.generation) {
      return { kind: "token", token: await serveCopilotAppRow(rt, fresh, Date.now()), reason: "current" };
    }
    if (!fresh.lease_id || (fresh.lease_until ?? 0) <= Date.now()) return null;
  }
  return null;
}

async function degradedCopilot(rt: CopilotGithubRuntime, row: CopilotGrantRow, now: number): Promise<CopilotTokenOutcome> {
  const expiresAt = row.access_expires_at ?? 0;
  const retryAt = Math.max(row.refresh_not_before ?? now, now);
  const useMs = Math.min(retryAt - now + HOLD_AFTER_CLIENT_STOP_MS, expiresAt - now - SDK_MIN_REMAINING_MS - CLIENT_SAFETY_MS, DEGRADED_MAX_USE_MS);
  if (useMs >= DEGRADED_MIN_USE_MS) {
    return { kind: "token", token: await serveCopilotAppRow(rt, row, now, { degraded: true }, Math.floor(useMs / 1000)), reason: "degraded" };
  }
  return { kind: "unavailable", retryAfterSec: Math.max(1, Math.min(3600, Math.ceil((retryAt - now) / 1000))) };
}

async function renewCopilotAppRow(
  rt: CopilotGithubRuntime,
  row: CopilotGrantRow,
  now: number,
  options: { force: boolean },
): Promise<CopilotTokenOutcome> {
  if (!row.refresh_token_sealed) {
    if (!options.force && (row.access_expires_at ?? 0) >= NON_EXPIRING_ACCESS_AT) {
      return { kind: "token", token: await serveCopilotAppRow(rt, row, now), reason: "current" };
    }
    await markCopilotNeedsReauth(rt, row, "bad_refresh_token", now, null);
    return { kind: "needs_reauth", reason: "bad_refresh_token" };
  }
  if (!options.force && row.refresh_not_before && now < row.refresh_not_before) {
    return degradedCopilot(rt, row, now);
  }
  const leaseId = randomHex(16);
  const claim = await rt.db.prepare(`
    update copilot_github_grants set lease_id = ?, lease_until = ?
    where user_id = ? and github_user_id = ? and generation = ? and state = 'active'
      and (lease_until is null or lease_until <= ?)
      and (? = 1 or refresh_not_before is null or refresh_not_before <= ?)
  `).bind(leaseId, now + LEASE_MS, row.user_id, row.github_user_id, row.generation, now, options.force ? 1 : 0, now).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    const settled = await waitForCopilotRenewal(rt, row, WAIT_TOTAL_MS);
    return settled ?? { kind: "renewing", retryAfterSec: 3 };
  }

  let refreshToken: string;
  try {
    refreshToken = await unseal(rt.key, row.refresh_token_sealed, copilotGrantAad(row.user_id, row.github_user_id, "refresh"));
  } catch {
    await markCopilotNeedsReauth(rt, row, "bad_refresh_token", now, leaseId);
    return { kind: "needs_reauth", reason: "bad_refresh_token" };
  }

  const refreshed = await refreshTokens(rt.config, refreshToken, Date.now());
  const doneAt = Date.now();
  if (!refreshed.ok) {
    if (refreshed.kind === "bad_refresh_token" || refreshed.kind === "refused") {
      await markCopilotNeedsReauth(rt, row, "bad_refresh_token", doneAt, leaseId);
      return { kind: "needs_reauth", reason: "bad_refresh_token" };
    }
    const failures = row.refresh_failures + 1;
    const backoffMs = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * (2 ** Math.min(failures - 1, 6)));
    const retryAfterMs = refreshed.kind === "transient" && refreshed.retryAfterSec ? refreshed.retryAfterSec * 1000 : backoffMs;
    const notBefore = doneAt + Math.max(backoffMs, retryAfterMs);
    await rt.db.prepare(`
      update copilot_github_grants
         set lease_id = null, lease_until = null, refresh_failures = ?, refresh_not_before = ?, updated_at = ?
       where user_id = ? and github_user_id = ? and generation = ? and lease_id = ?
    `).bind(failures, notBefore, doneAt, row.user_id, row.github_user_id, row.generation, leaseId).run();
    return degradedCopilot(rt, { ...row, refresh_failures: failures, refresh_not_before: notBefore }, doneAt);
  }

  const nextTokens = refreshed.tokens;
  const accessSealed = await seal(rt.key, nextTokens.accessToken, copilotGrantAad(row.user_id, row.github_user_id, "access"));
  const accessSha = await sha256Hex(nextTokens.accessToken);
  const refreshSealed = nextTokens.refreshToken
    ? await seal(rt.key, nextTokens.refreshToken, copilotGrantAad(row.user_id, row.github_user_id, "refresh"))
    : row.refresh_token_sealed;
  const nextGeneration = row.generation + 1;
  const save = rt.db.prepare(`
    update copilot_github_grants
       set access_token_sealed = ?, access_token_sha256 = ?, access_expires_at = ?,
           refresh_token_sealed = ?, refresh_expires_at = ?,
           generation = ?, lease_id = null, lease_until = null,
           refresh_not_before = null, refresh_failures = 0, last_rejected_check_at = null,
           updated_at = ?
     where user_id = ? and github_user_id = ? and generation = ? and lease_id = ? and state = 'active'
  `).bind(
    accessSealed,
    accessSha,
    nextTokens.accessExpiresAt,
    refreshSealed,
    nextTokens.refreshExpiresAt ?? row.refresh_expires_at,
    nextGeneration,
    doneAt,
    row.user_id,
    row.github_user_id,
    row.generation,
    leaseId,
  );

  // Retry the same sealed pair, never the spent refresh token. After each
  // ambiguous write check ownership before trying again or serving a token.
  let persisted = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await save.run().catch(() => null);
    if (saved?.meta?.changes === 1) {
      persisted = true;
      break;
    }
    let current: CopilotGrantRow | null | undefined;
    try {
      current = await rt.db.prepare(
        "select * from copilot_github_grants where user_id = ? and github_user_id = ?",
      ).bind(row.user_id, row.github_user_id).first<CopilotGrantRow>();
    } catch {
      current = undefined;
    }
    if (current?.state === "active" && current.access_token_sha256 === accessSha) {
      return { kind: "token", token: await serveCopilotAppRow(rt, current, doneAt), reason: "refreshed" };
    }
    if (!current || current.state !== "active" || current.generation !== row.generation
      || !row.access_token_sha256 || current.access_token_sha256 !== row.access_token_sha256) {
      const revoked = await deleteToken(rt.config, nextTokens.accessToken);
      logGithubApp({ app: "copilot", event: "github_app.refresh_unpersisted_dropped",
        userId: row.user_id, generation: nextGeneration, ownerKnown: current !== undefined, revoked });
      if (current === null) return { kind: "not_connected" };
      if (current?.state === "needs_reauth") return { kind: "needs_reauth", reason: current.state_reason ?? "bad_refresh_token" };
      if (current?.source === "copilot_app" && current.generation > row.generation) {
        return { kind: "token", token: await serveCopilotAppRow(rt, current, doneAt), reason: "current" };
      }
      return { kind: "unavailable", retryAfterSec: 15 };
    }
    if (current.lease_id !== leaseId) break;
    if (attempt < 2) await sleep(200 * (attempt + 1));
  }
  if (!persisted) {
    logGithubApp({ app: "copilot", event: "github_app.refresh_unpersisted", userId: row.user_id, generation: nextGeneration });
  }

  const token: CopilotServedToken = {
    accessToken: nextTokens.accessToken,
    expiresAt: nextTokens.accessExpiresAt,
    useForSec: useForSecOf(nextTokens.accessExpiresAt, doneAt),
    githubLogin: row.github_login,
    githubUserId: row.github_user_id,
    source: "copilot_app",
    generation: nextGeneration,
  };
  return { kind: "token", token, reason: persisted ? "refreshed" : "unpersisted" };
}

/**
 * Issue a Copilot GitHub `ghu_` token for `userId`, enforcing `WhereScope` and
 * the 75-minute Copilot SDK refresh lead time.
 */
export async function serveCopilotGithubToken(
  env: CopilotGithubEnv,
  userId: string,
  request: CopilotGithubTokenRequest,
  now = Date.now(),
): Promise<CopilotTokenOutcome> {
  const listed = await listCopilotGithubAccounts(env, userId, {
    machineKey: request.machineKey,
    isCloud: request.isCloud,
  });
  const preferred = request.isCloud && request.githubUserId == null
    ? listed.accounts.find(entry => entry.githubUserId === listed.defaultCloudGithubUserId && entry.state === "active" && entry.availableOnCloud)
    : undefined;
  const target = request.githubUserId != null
    ? listed.accounts.find((entry) => entry.githubUserId === request.githubUserId) ?? null
    : preferred ?? listed.accounts.find((entry) => entry.state === "active" && entry.availableHere)
      ?? listed.accounts.find((entry) => entry.availableHere)
      ?? listed.accounts[0]
      ?? null;
  if (!target) return { kind: "not_connected" };
  const pinnedResume = request.purpose === "existing_chat" && request.githubUserId != null;
  if (!target.availableHere && !pinnedResume) return { kind: "scope_excluded" };
  if (target.state === "needs_reauth") return { kind: "needs_reauth", reason: target.reason ?? "bad_refresh_token" };

  if (target.source === "github_app") {
    const ghRt = await githubAppRuntime(env, DAEX_GITHUB_APP);
    if (!ghRt) return { kind: "not_configured" };
    const outcome = await serveGithubAppToken(ghRt, userId, {
      rejectedSha256: request.rejectedSha256 ?? null,
      minRemainingMs: COPILOT_GITHUB_TOKEN_MARGIN_MS,
      minUsableMs: SDK_MIN_REMAINING_MS,
    }, now);
    if (outcome.kind !== "token") return outcome;
    if (outcome.token.githubUserId !== target.githubUserId) return { kind: "not_connected" };
    return {
      kind: "token",
      reason: outcome.reason,
      token: {
        ...outcome.token,
        source: "github_app",
      },
    };
  }

  const rt = await copilotGithubRuntime(env);
  if (!rt) return { kind: "not_configured" };
  const row = await rt.db.prepare(
    "select * from copilot_github_grants where user_id = ? and github_user_id = ?",
  ).bind(userId, target.githubUserId).first<CopilotGrantRow>();
  if (!row || row.source !== "copilot_app") return { kind: "not_connected" };
  if (row.state === "needs_reauth") return { kind: "needs_reauth", reason: row.state_reason ?? "bad_refresh_token" };

  if (request.rejectedSha256 && request.rejectedSha256 === row.access_token_sha256 && row.access_token_sealed) {
    const claim = await rt.db.prepare(`
      update copilot_github_grants set last_rejected_check_at = ?
      where user_id = ? and github_user_id = ? and generation = ?
        and (last_rejected_check_at is null or last_rejected_check_at <= ?)
    `).bind(now, userId, row.github_user_id, row.generation, now - REJECTED_CHECK_INTERVAL_MS).run();
    if ((claim.meta?.changes ?? 0) === 1) {
      const accessToken = await unseal(rt.key, row.access_token_sealed, copilotGrantAad(userId, row.github_user_id, "access"));
      const check = await checkToken(rt.config, accessToken);
      if (check.kind === "valid" && row.access_expires_at && now < clientDeadlineBase(row.access_expires_at) - CLIENT_SAFETY_MS) {
        return { kind: "token", token: await serveCopilotAppRow(rt, row, now, { verified: true }), reason: "verified" };
      }
      if (check.kind === "invalid") return renewCopilotAppRow(rt, row, now, { force: true });
    } else {
      const settled = await waitForCopilotRenewal(rt, row, REJECTED_WAIT_MS);
      if (settled) return settled;
      now = Date.now();
    }
  }

  const expiresAt = row.access_expires_at ?? 0;
  if (now < clientDeadlineBase(expiresAt) - CLIENT_SAFETY_MS) {
    return { kind: "token", token: await serveCopilotAppRow(rt, row, now), reason: "current" };
  }
  const allowedAt = refreshAllowedAt(expiresAt);
  if (now < allowedAt) {
    await sleep(allowedAt - now);
    now = Date.now();
  }
  return renewCopilotAppRow(rt, row, now, { force: false });
}

export async function deleteCopilotGithubAccount(env: CopilotGithubEnv, userId: string): Promise<void> {
  const rows = await env.DB.prepare(
    "select * from copilot_github_grants where user_id = ?",
  ).bind(userId).all<CopilotGrantRow>();
  const rt = await copilotGithubRuntime(env);
  if (rt) {
    for (const row of rows.results ?? []) {
      if (row.source !== "copilot_app" || !row.access_token_sealed) continue;
      try {
        const accessToken = await unseal(rt.key, row.access_token_sealed, copilotGrantAad(userId, row.github_user_id, "access"));
        await deleteToken(rt.config, accessToken);
      } catch {
        // Best-effort revocation during account erasure.
      }
    }
  }
  await env.DB.batch([
    env.DB.prepare("delete from copilot_github_grants where user_id = ?").bind(userId),
    env.DB.prepare("delete from copilot_github_sign_ins where user_id = ?").bind(userId),
    env.DB.prepare("delete from copilot_github_preferences where user_id = ?").bind(userId),
  ]);
}

/** Expire unanswered confirmations before opening their tokens. A claimed
 * save gets a grace period and its committed grant must never be revoked. */
async function dropAbandonedConfirms(rt: CopilotGithubRuntime, now: number): Promise<void> {
  const due = await rt.db.prepare(`
    update copilot_github_sign_ins
       set status = case when status = 'failed' then status else 'expired' end, confirm_hash = null
     where id in (
       select id from copilot_github_sign_ins where tokens_sealed is not null
         and ((status = 'confirming' and expires_at <= ?) or (status = 'exchanging' and expires_at <= ?)
              or status in ('expired', 'failed'))
       order by expires_at limit 50
     )
     returning id, user_id, tokens_sealed
  `).bind(now, now - 10 * 60_000).all<{ id: string; user_id: string; tokens_sealed: string }>();
  for (const row of due.results) {
    let tokens: GithubTokens;
    try {
      tokens = JSON.parse(await unseal(rt.key, row.tokens_sealed, copilotSignInTokensAad(row.id, row.user_id)));
    } catch {
      // A key rotation can make old confirmations unreadable.
      await rt.db.prepare("update copilot_github_sign_ins set tokens_sealed = null where id = ?").bind(row.id).run();
      continue;
    }
    const saved = await rt.db.prepare(
      "select 1 from copilot_github_grants where user_id = ? and access_token_sha256 = ? limit 1",
    ).bind(row.user_id, await sha256Hex(tokens.accessToken)).first();
    if (!saved && !await deleteToken(rt.config, tokens.accessToken)) continue;
    await rt.db.prepare(`
      update copilot_github_sign_ins set tokens_sealed = null,
        status = case when ? then 'done' else status end, result_code = case when ? then 'ok' else result_code end
      where id = ? and status in ('expired', 'failed')
    `).bind(saved ? 1 : 0, saved ? 1 : 0, row.id).run();
  }
}

export async function runCopilotGithubCron(env: CopilotGithubEnv, scheduledTime = Date.now()): Promise<void> {
  const date = new Date(scheduledTime);
  if (date.getUTCMinutes() !== 21) return;
  const now = Date.now();
  const rt = await copilotGithubRuntime(env);
  if (rt) await dropAbandonedConfirms(rt, now);
  await env.DB.prepare("delete from copilot_github_sign_ins where created_at < ? and tokens_sealed is null").bind(now - SIGN_IN_RETENTION_MS).run();
  if (!rt || date.getUTCHours() !== 3) return;
  const due = await rt.db.prepare(`
    select * from copilot_github_grants
    where source = 'copilot_app' and state = 'active'
      and refresh_expires_at is not null and refresh_expires_at < ?
      and access_expires_at <= ?
      and (refresh_not_before is null or refresh_not_before <= ?)
    order by refresh_expires_at limit ?
  `).bind(now + KEEPALIVE_WINDOW_MS, now + COPILOT_GITHUB_TOKEN_MARGIN_MS - HOLD_AFTER_CLIENT_STOP_MS, now, KEEPALIVE_BATCH).all<CopilotGrantRow>();
  for (const row of due.results ?? []) {
    await renewCopilotAppRow(rt, row, now, { force: false });
  }
}

import { verifyCallerToken, type CallerTokenEnv } from "./callerToken";
import { seal, sha256Hex, tokenKey, unseal } from "./githubApp/seal";
import { logCloud, reportCloudFailure } from "./cloud/store";

/**
 * What the server keeps to end a removed computer's sign-in, and the check
 * that turns a signed-out computer away.
 *
 * A computer signs in to DAEX with a Clerk OAuth grant: a short access token
 * and a refresh token it renews directly at Clerk. Clerk ends a grant when it
 * is handed any refresh token of that grant (`revoke_token`), including the
 * grant's first one after it rotated. So the server keeps the first refresh
 * token of each grant a computer holds (`machine_grants`), sealed with
 * `MACHINE_GRANT_SEAL_KEY`, and on "Remove from account" (and on its own
 * sign-out, and when its DAEX Cloud computer is deleted) hands each one to
 * Clerk. A stored token is NEVER used to refresh: Clerk treats a rotated token
 * presented at `/oauth/token` as reuse and ends the grant, so a refresh with it
 * would sign the computer out by accident. It is only ever revoked.
 *
 * Access tokens are short-lived JWTs that name no grant, so the server also
 * refuses by machine: DAEX builds send their machine key in
 * `X-ADE-Machine-Key`, and `refuseSignedOutMachine` answers
 * `machine_signed_out` for a key that was removed: one point read, only when
 * the header is there.
 */

export const MACHINE_KEY_HEADER = "x-ade-machine-key";
export const MACHINE_SIGNED_OUT_CODE = "machine_signed_out";

const CLERK_BACKEND_API_URL = "https://api.clerk.com/v1";
const CLERK_TIMEOUT_MS = 5_000;
const MAX_MACHINE_KEY_CHARS = 128;
/** A Clerk refresh token is a few dozen characters; the cap is slack, not a shape check. */
export const MAX_REFRESH_TOKEN_CHARS = 4_096;
/**
 * Grants one machine key may keep on file. A computer holds one grant at a
 * time; a few more cover re-sign-ins whose old grant is still being revoked.
 * The cap only bounds a client that uploads in a loop.
 */
export const MAX_GRANTS_PER_MACHINE = 10;
/** One revoke call is held this long, so the cron and a request never both send it. */
const REVOKE_LEASE_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Waits between failed revokes; the last repeats. */
const REVOKE_BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000, DAY_MS];
/** After this many failed calls a grant stops being retried and is reported once. */
const MAX_REVOKE_ATTEMPTS = 12;
/** Grants the minute cron revokes per tick. */
const CRON_BATCH = 20;

/** Revoked-session tombstones expire after 7 days (well beyond any in-flight device sign-in). */
const REVOKED_SESSION_RETENTION_MS = 7 * DAY_MS;

export type MachineGrantRevokeEnv = {
  DB: D1Database;
  CLERK_OAUTH_CLIENT_ID?: string;
  /** 32 random bytes, base64. Unset or malformed: nothing is kept and the grant upload answers 503. */
  MACHINE_GRANT_SEAL_KEY?: string;
  /** Clerk Backend API key, for `revoke_token`. */
  CLERK_SECRET_KEY?: string;
  /** The Clerk OAuth application's id (`oa_…`) that DAEX computers sign in with. */
  CLERK_OAUTH_APPLICATION_ID?: string;
};

export type MachineGrantEnv = CallerTokenEnv & MachineGrantRevokeEnv;

type GrantRow = {
  user_id: string;
  machine_key: string;
  grant_id: string;
  sealed_refresh_token: string;
  revoke_attempts: number;
};

export type GrantRevocationSummary = {
  /** Grants Clerk confirmed ended in this call. */
  revoked: number;
  /** Grants still waiting (the cron retries them). */
  pending: number;
  /** No grant was on file for the key: an install from before grants were kept. */
  unknown: boolean;
};

function json(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(init.headers ?? {}) },
  });
}

/** The additional data a stored token is sealed with: it opens only on its own row. */
const grantAad = (userId: string, machineKey: string, grantId: string): string =>
  `ade.machine-grant.v1:${userId}:${machineKey}:${grantId}`;

/** The machine key a DAEX build named in `X-ADE-Machine-Key`, or null. */
export function requestMachineKey(request: Request): string | null {
  const value = request.headers.get(MACHINE_KEY_HEADER)?.trim() ?? "";
  return value && value.length <= MAX_MACHINE_KEY_CHARS ? value : null;
}

/** A token issued before the account's latest removal, on a route that holds secrets: renew it and retry. */
export const ACCOUNT_TOKEN_STALE_CODE = "account_token_stale";

/**
 * The 401 that asks the caller to renew its token (`ACCOUNT_TOKEN_STALE_CODE`).
 * The brain, the web client and the iPhone renew theirs and retry. The desktop
 * and the CLI send the token the brain last renewed, so they pass once the
 * brain has renewed it.
 */
export function accountTokenStaleResponse(): Response {
  return json({
    error: "Your DAEX sign-in needs a refresh. Try again.",
    code: ACCOUNT_TOKEN_STALE_CODE,
  }, { status: 401 });
}

/**
 * The refusal for a request from a computer that was removed from this
 * account (`revoked_machines.sign_out = 1`), or null. Call it right after the
 * bearer is verified.
 *
 * - `X-ADE-Machine-Key` names a removed computer: `403 machine_signed_out`.
 *   Without `secrets`, no header means no read.
 * - `secrets` (routes that hold secrets or hand out credentials): the access
 *   token was issued before the account's latest removal, with or without the
 *   header: `401 account_token_stale`. A token renewed since is accepted.
 *   Deleting a DAEX Cloud computer is no removal here: idle cleanup does it
 *   too, with nobody at the account's other computers.
 *
 * One query: the named key is one primary-key read, and the cloud computers
 * deleted in the day before a removal are read only when that removal is newer
 * than the token.
 */
export async function refuseSignedOutMachine(
  request: Request,
  userId: string,
  env: Pick<MachineGrantEnv, "DB">,
  secrets?: { tokenIssuedAtMs: number | null },
): Promise<Response | null> {
  const machineKey = requestMachineKey(request);
  if (!machineKey && !secrets) return null;
  // `iat` is whole seconds: a token from the removal's own second passes.
  const staleFrom = !secrets ? null : secrets.tokenIssuedAtMs === null ? 0 : secrets.tokenIssuedAtMs + 1_000;
  // A key that went on a cloud computer's row only after its removal still counts as removed (`deleted_at`).
  const row = await env.DB.prepare(`
    select
      (select revoked_at from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1) as revoked_at,
      case when ?3 is not null then exists (
        select 1 from revoked_machines r
         where r.user_id = ?1 and r.sign_out = 1 and r.revoked_at >= ?3
           and not exists (
             select 1 from cloud_computers c
              where c.user_id = ?1 and c.deleted_at between r.revoked_at - ${DAY_MS} and r.revoked_at and lower(c.machine_key) = lower(r.machine_key)
           )
      ) else 0 end as stale
  `).bind(userId, machineKey, staleFrom).first<{ revoked_at: number | null; stale: number }>();
  const path = new URL(request.url).pathname.split("/").slice(0, 3).join("/");
  if (machineKey && row?.revoked_at != null) {
    logCloud("directory.signed_out_refused", { machineKeyPrefix: machineKey.slice(0, 8), path });
    return json({
      error: "This computer was removed from your account and signed out. Sign in again to use it.",
      code: MACHINE_SIGNED_OUT_CODE,
      revokedAt: row.revoked_at,
    }, { status: 403 });
  }
  if (!row?.stale) return null;
  logCloud("directory.stale_token_refused", { path });
  return accountTokenStaleResponse();
}

/**
 * Keep a grant's refresh token for this machine key. Idempotent per token.
 * `revokeOlder`: the token is the first of a grant the server just watched
 * being made (the device sign-in), so the key's other grants are left over
 * from earlier sign-ins and are queued for revocation, unless another live
 * DAEX Cloud computer of the account carries the same key (a copy). Such a
 * sign-in is kept past the per-key cap (the device flow bounds it, and the old
 * grants leave as they are revoked); an upload is not.
 */
export async function storeMachineGrant(
  env: MachineGrantRevokeEnv,
  args: {
    userId: string;
    machineKey: string;
    refreshToken: string;
    clerkSessionId?: string | null;
    nowMs: number;
    revokeOlder: boolean;
    bypassCap?: boolean;
    queueIfSignedOut?: boolean;
    queueImmediately?: boolean;
  },
): Promise<"stored" | "unavailable" | "too_many"> {
  const key = await tokenKey(env.MACHINE_GRANT_SEAL_KEY);
  if (!key) return "unavailable";
  const grantId = await sha256Hex(args.refreshToken);
  const sealed = await seal(key, args.refreshToken, grantAad(args.userId, args.machineKey, grantId));
  const clerkSessionId = args.clerkSessionId?.trim() || null;
  const bypassCap = args.bypassCap === true || args.revokeOlder;
  const result = await env.DB.prepare(`
    insert into machine_grants (user_id, machine_key, grant_id, sealed_refresh_token, oauth_client_id, created_at, revoke_requested_at, revoke_next_at, clerk_session_id)
    -- An upload that lands after Remove (?9 = 1), an explicit queue (?11 = 1),
    -- or a grant for a session already recorded in revoked_sessions goes
    -- straight into the revoke queue in this same statement.
    select ?1, ?2, ?3, ?4, ?5, ?6,
      case
        when ?11 = 1
          or (?9 = 1 and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1))
          or (?10 is not null and exists (select 1 from revoked_sessions where user_id = ?1 and clerk_session_id = ?10))
        then ?6
      end,
      case
        when ?11 = 1
          or (?9 = 1 and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1))
          or (?10 is not null and exists (select 1 from revoked_sessions where user_id = ?1 and clerk_session_id = ?10))
        then ?6
      end,
      ?10
     where exists (select 1 from machine_grants where user_id = ?1 and machine_key = ?2 and grant_id = ?3)
        or ?8 = 1
        or (select count(*) from machine_grants where user_id = ?1 and machine_key = ?2) < ?7
    on conflict (user_id, machine_key, grant_id) do update
      set clerk_session_id = coalesce(machine_grants.clerk_session_id, excluded.clerk_session_id),
          revoke_requested_at = coalesce(machine_grants.revoke_requested_at, excluded.revoke_requested_at),
          revoke_next_at = coalesce(machine_grants.revoke_next_at, excluded.revoke_next_at)
      where (machine_grants.clerk_session_id is null and excluded.clerk_session_id is not null)
         or (machine_grants.revoke_requested_at is null and excluded.revoke_requested_at is not null)
  `).bind(
    args.userId,
    args.machineKey,
    grantId,
    sealed,
    env.CLERK_OAUTH_CLIENT_ID ?? "",
    args.nowMs,
    MAX_GRANTS_PER_MACHINE,
    bypassCap ? 1 : 0,
    args.queueIfSignedOut ? 1 : 0,
    clerkSessionId,
    args.queueImmediately ? 1 : 0,
  ).run();
  if ((result.meta?.changes ?? 0) === 0) {
    const kept = await env.DB.prepare("select 1 as n from machine_grants where user_id = ? and machine_key = ? and grant_id = ?")
      .bind(args.userId, args.machineKey, grantId).first<{ n: number }>();
    if (!kept) return "too_many";
  }
  if (args.revokeOlder && args.machineKey) {
    // Queued, not sent here: the cron sends it within a minute, so the sign-in
    // that made the new grant never waits on Clerk.
    await env.DB.prepare(`
      update machine_grants
         set revoke_requested_at = coalesce(revoke_requested_at, ?1), revoke_next_at = coalesce(revoke_next_at, ?1)
       where user_id = ?2 and machine_key = ?3 and grant_id <> ?4
         and (select count(*) from cloud_computers c
               where c.user_id = ?2 and c.machine_key = ?3 and c.deleted_at is null) < 2
    `).bind(args.nowMs, args.userId, args.machineKey, grantId).run();
  }
  return "stored";
}

/**
 * Atomically marks `machineKey` signed out in `revoked_machines` (and removes
 * it from `machines` and `forgotten_machines`) ONLY when it has no active
 * unrevoked grant remaining in `machine_grants`. Returns true when the machine
 * was marked signed out.
 */
async function signOutMachineIfNoActiveGrant(
  db: D1Database,
  userId: string,
  machineKey: string,
  nowMs: number,
): Promise<boolean> {
  // Only sign out a machine key this account actually registered (or hid/removed):
  // `/device/code` accepts an unverified caller-supplied machine_key, so an
  // unregistered key gets its OAuth grant revoked without creating a machine block.
  const upserted = await db.prepare(`
    insert into revoked_machines (user_id, machine_key, device_id, pubkey, revoked_at, reason, sign_out)
    select
      ?1, ?2,
      (select device_id from machines where user_id = ?1 and machine_key = ?2),
      (select pubkey from machines where user_id = ?1 and machine_key = ?2),
      ?3, 'session_revoked', 1
     where (
       exists (select 1 from machines where user_id = ?1 and machine_key = ?2)
       or exists (select 1 from forgotten_machines where user_id = ?1 and machine_key = ?2)
       or exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2)
     )
       and not exists (
       select 1 from machine_grants
        where user_id = ?1 and machine_key = ?2 and revoke_requested_at is null
     )
    on conflict (user_id, machine_key) do update set
      device_id = coalesce(excluded.device_id, revoked_machines.device_id),
      pubkey = coalesce(excluded.pubkey, revoked_machines.pubkey),
      revoked_at = excluded.revoked_at,
      reason = excluded.reason,
      sign_out = 1
  `).bind(userId, machineKey, nowMs).run();
  if ((upserted.meta?.changes ?? 0) < 1) return false;
  await db.batch([
    db.prepare(`
      delete from machines
       where user_id = ?1 and machine_key = ?2
         and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)
    `).bind(userId, machineKey),
    db.prepare(`
      delete from forgotten_machines
       where user_id = ?1 and machine_key = ?2
         and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)
    `).bind(userId, machineKey),
  ]);
  return true;
}

/**
 * `/device/token`'s hook, after the one-time consume was won: keep the new
 * grant for the machine or session that signed in. The account comes from the
 * access token minted with it. Never fails the sign-in.
 */
export async function escrowDeviceGrant(
  env: MachineGrantEnv,
  args: { accessToken: string; refreshToken: string; machineKey: string | null; clerkSessionId?: string | null; nowMs: number },
): Promise<boolean> {
  const machineKey = args.machineKey?.trim() ?? "";
  const clerkSessionId = args.clerkSessionId?.trim() || null;
  if (!machineKey && !clerkSessionId) return false;
  let userId: string;
  try {
    userId = await verifyCallerToken(args.accessToken, env);
  } catch {
    return false;
  }
  const outcome = await storeMachineGrant(env, {
    userId,
    machineKey,
    refreshToken: args.refreshToken,
    clerkSessionId,
    nowMs: args.nowMs,
    revokeOlder: Boolean(machineKey),
    bypassCap: true,
  });
  if (outcome !== "stored") {
    logCloud("directory.grant_not_kept", { outcome, machineKeyPrefix: machineKey ? machineKey.slice(0, 8) : "session" });
    return false;
  }
  if (machineKey && clerkSessionId) {
    const revoked = await env.DB.prepare(
      "select 1 as hit from revoked_sessions where user_id = ? and clerk_session_id = ?",
    ).bind(userId, clerkSessionId).first<{ hit: number }>();
    if (revoked) {
      await signOutMachineIfNoActiveGrant(env.DB, userId, machineKey, args.nowMs);
    }
  }
  return true;
}

/**
 * Revokes or queues a refresh token returned at `/device/callback` when its
 * Clerk session was already recorded in `revoked_sessions`.
 */
export async function revokeEarlySessionGrant(
  env: MachineGrantRevokeEnv,
  args: { userId: string; sessionId: string; machineKey: string | null; refreshToken: string; nowMs: number },
): Promise<void> {
  const stored = await storeMachineGrant(env, {
    userId: args.userId,
    machineKey: args.machineKey?.trim() ?? "",
    refreshToken: args.refreshToken,
    clerkSessionId: args.sessionId,
    nowMs: args.nowMs,
    revokeOlder: false,
    bypassCap: true,
    queueImmediately: true,
  });
  if (stored !== "stored") {
    await revokeAtClerk(env, args.refreshToken);
  }
}

/** Hand one refresh token to Clerk's revoke endpoint. True once Clerk says the grant is gone. */
async function revokeAtClerk(env: MachineGrantRevokeEnv, refreshToken: string): Promise<{ ok: true } | { ok: false; status: number }> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  const applicationId = env.CLERK_OAUTH_APPLICATION_ID?.trim();
  if (!secretKey || !applicationId) return { ok: false, status: 0 };
  let status = 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(`${CLERK_BACKEND_API_URL}/oauth_applications/${encodeURIComponent(applicationId)}/revoke_token`, {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" },
        body: JSON.stringify({ token: refreshToken }),
        signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
      });
      status = response.status;
      await response.body?.cancel().catch(() => {});
      if (response.ok) return { ok: true };
      // A refused request heals on no retry; a 5xx or a 429 may.
      if (status < 500 && status !== 429) break;
    } catch {
      status = 0;
    }
  }
  return { ok: false, status };
}

/**
 * Revoke one claimed grant. A grant Clerk confirmed is deleted; a failure
 * waits its backoff, and after the last attempt stops (reported once).
 */
async function revokeClaimedGrant(env: MachineGrantRevokeEnv, row: GrantRow, nowMs: number): Promise<boolean> {
  const key = await tokenKey(env.MACHINE_GRANT_SEAL_KEY);
  let outcome: { ok: true } | { ok: false; status: number };
  if (!key) {
    // The seal key is unset or malformed: nothing can be opened yet; retry.
    outcome = { ok: false, status: 0 };
  } else {
    let refreshToken: string | null = null;
    try {
      refreshToken = await unseal(key, row.sealed_refresh_token, grantAad(row.user_id, row.machine_key, row.grant_id));
    } catch {
      refreshToken = null;
    }
    outcome = refreshToken ? await revokeAtClerk(env, refreshToken) : { ok: false, status: -1 };
  }
  const where = "where user_id = ? and machine_key = ? and grant_id = ?";
  const binds = [row.user_id, row.machine_key, row.grant_id];
  if (outcome.ok) {
    await env.DB.prepare(`delete from machine_grants ${where}`).bind(...binds).run();
    return true;
  }
  const attempts = row.revoke_attempts + 1;
  // A token this Worker can't open (the seal key changed) can never be sent: stop at once.
  const giveUp = attempts >= MAX_REVOKE_ATTEMPTS || outcome.status === -1;
  const nextAt = giveUp ? null : nowMs + REVOKE_BACKOFF_MS[Math.min(attempts - 1, REVOKE_BACKOFF_MS.length - 1)]!;
  await env.DB.prepare(`update machine_grants set revoke_attempts = ?, revoke_next_at = ? ${where}`)
    .bind(attempts, nextAt, ...binds).run();
  reportCloudFailure(giveUp ? "directory.grant_revoke_abandoned" : "directory.grant_revoke_failed", {
    userId: row.user_id,
    machineKeyPrefix: row.machine_key ? row.machine_key.slice(0, 8) : "session",
    code: outcome.status === -1 ? "unreadable" : outcome.status === 0 ? "unreachable_or_unconfigured" : `http_${outcome.status}`,
    attempts,
  }, "directory");
  return false;
}

/**
 * Take one grant for a revoke call: true when this caller holds it. One
 * statement, so the cron and a request never both send the same token.
 */
async function claimGrant(env: MachineGrantRevokeEnv, row: GrantRow, nowMs: number): Promise<boolean> {
  const claimed = await env.DB.prepare(`
    update machine_grants set revoke_next_at = ?
     where user_id = ? and machine_key = ? and grant_id = ? and revoke_next_at is not null and revoke_next_at <= ?
  `).bind(nowMs + REVOKE_LEASE_MS, row.user_id, row.machine_key, row.grant_id, nowMs).run();
  return (claimed.meta?.changes ?? 0) === 1;
}

async function claimAndRevokeGrants(env: MachineGrantRevokeEnv, rows: GrantRow[], nowMs: number): Promise<number> {
  let revoked = 0;
  for (const row of rows) {
    if (!(await claimGrant(env, row, nowMs))) continue;
    if (await revokeClaimedGrant(env, row, nowMs)) revoked += 1;
  }
  return revoked;
}

/**
 * End every grant on file for this machine key at Clerk, now. Each grant is
 * first queued, so a failure here is retried by the minute cron rather than
 * dropped. Returns what happened, for the removal's answer.
 */
export async function revokeMachineGrants(
  env: MachineGrantRevokeEnv,
  args: { userId: string; machineKey: string; nowMs: number },
): Promise<GrantRevocationSummary> {
  await env.DB.prepare(`
    update machine_grants
       set revoke_requested_at = coalesce(revoke_requested_at, ?1),
           revoke_next_at = case when revoke_next_at is null or revoke_next_at > ?1 then ?1 else revoke_next_at end
     where user_id = ?2 and machine_key = ?3
  `).bind(args.nowMs, args.userId, args.machineKey).run();
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, grant_id, sealed_refresh_token, revoke_attempts
      from machine_grants where user_id = ? and machine_key = ?
  `).bind(args.userId, args.machineKey).all<GrantRow>()).results ?? [];
  const revoked = await claimAndRevokeGrants(env, rows, args.nowMs);
  return { revoked, pending: rows.length - revoked, unknown: rows.length === 0 };
}

/**
 * End every OAuth grant linked to a Clerk session (`session.revoked` /
 * `session.removed`), plus any still-unconsumed device authorization approved
 * by that session. Records a tombstone in `revoked_sessions`, marks affected
 * machines signed out atomically before deleting grants, syncs push-relay via
 * `onMachinesSignedOut` when provided, and revokes every grant at Clerk.
 */
export async function revokeSessionGrants(
  env: MachineGrantRevokeEnv,
  args: {
    userId: string;
    sessionId: string;
    nowMs: number;
    onMachinesSignedOut?: (machineKeys: string[]) => Promise<boolean>;
  },
): Promise<GrantRevocationSummary & { signedOutMachineKeys: string[]; needsRetry: boolean }> {
  await env.DB.prepare(`
    insert into revoked_sessions (user_id, clerk_session_id, revoked_at)
    values (?, ?, ?)
    on conflict (user_id, clerk_session_id) do update set revoked_at = excluded.revoked_at
  `).bind(args.userId, args.sessionId, args.nowMs).run();

  let directRevoked = 0;
  let directPending = 0;
  let needsRetry = false;
  const affectedMachineKeys = new Set<string>();

  // Catch any approved device sign-in that has not been redeemed by `/device/token` yet.
  // Escrow or revoke BEFORE clearing `refresh_token` so a failure remains retryable.
  const pendingAuthorizations = (await env.DB.prepare(`
    select device_code, machine_key, refresh_token
      from device_authorizations
     where clerk_session_id = ? and status = 'approved'
  `).bind(args.sessionId).all<{ device_code: string; machine_key: string | null; refresh_token: string | null }>()).results ?? [];
  for (const auth of pendingAuthorizations) {
    const machineKey = auth.machine_key?.trim() ?? "";
    let safeToExpire = true;
    if (auth.refresh_token) {
      if (machineKey) affectedMachineKeys.add(machineKey);
      const stored = await storeMachineGrant(env, {
        userId: args.userId,
        machineKey,
        refreshToken: auth.refresh_token,
        clerkSessionId: args.sessionId,
        nowMs: args.nowMs,
        revokeOlder: false,
        bypassCap: true,
        queueImmediately: true,
      });
      if (stored !== "stored") {
        const direct = await revokeAtClerk(env, auth.refresh_token);
        if (direct.ok) {
          directRevoked += 1;
        } else {
          directPending += 1;
          needsRetry = true;
          safeToExpire = false;
        }
      }
    }
    if (safeToExpire) {
      await env.DB.prepare(`
        update device_authorizations
           set status = 'expired', code_verifier = null, oauth_state_hash = null,
               access_token = null, refresh_token = null, clerk_session_id = null
         where device_code = ? and status = 'approved'
      `).bind(auth.device_code).run();
    }
  }

  await env.DB.prepare(`
    update machine_grants
       set revoke_requested_at = coalesce(revoke_requested_at, ?1),
           revoke_next_at = case when revoke_next_at is null or revoke_next_at > ?1 then ?1 else revoke_next_at end
     where user_id = ?2 and clerk_session_id = ?3
  `).bind(args.nowMs, args.userId, args.sessionId).run();

  const rows = (await env.DB.prepare(`
    select user_id, machine_key, grant_id, sealed_refresh_token, revoke_attempts
      from machine_grants
     where user_id = ? and clerk_session_id = ?
  `).bind(args.userId, args.sessionId).all<GrantRow>()).results ?? [];

  for (const row of rows) {
    if (row.machine_key) affectedMachineKeys.add(row.machine_key);
  }

  // Mark affected machines signed out BEFORE deleting grant rows, so a failure
  // here or in relay sync stays idempotent and retryable on webhook redelivery.
  const signedOutMachineKeys: string[] = [];
  for (const machineKey of affectedMachineKeys) {
    if (await signOutMachineIfNoActiveGrant(env.DB, args.userId, machineKey, args.nowMs)) {
      signedOutMachineKeys.push(machineKey);
    }
  }

  if (signedOutMachineKeys.length > 0 && args.onMachinesSignedOut) {
    const relayOk = await args.onMachinesSignedOut(signedOutMachineKeys);
    if (!relayOk) {
      needsRetry = true;
    }
  }

  // When a retry is needed (e.g. relay sync failed), keep the grant rows queued
  // in `machine_grants` rather than deleting them in this turn so Clerk's retry
  // still sees the affected machine keys while the minute cron also revokes.
  const revoked = needsRetry
    ? directRevoked
    : directRevoked + await claimAndRevokeGrants(env, rows, args.nowMs);

  const total = rows.length + directRevoked + directPending;
  return {
    revoked,
    pending: total - revoked,
    unknown: total === 0,
    signedOutMachineKeys,
    needsRetry,
  };
}

/**
 * The minute cron: grants whose revoke is due (a failed call's retry, a
 * re-sign-in's leftover grant, a deleted DAEX Cloud computer's), plus pruning
 * old `revoked_sessions` tombstones.
 */
export async function runMachineGrantRevokes(env: MachineGrantRevokeEnv, nowMs: number): Promise<void> {
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, grant_id, sealed_refresh_token, revoke_attempts
      from machine_grants
     where revoke_next_at is not null and revoke_next_at <= ?
     order by revoke_next_at
     limit ?
  `).bind(nowMs, CRON_BATCH).all<GrantRow>()).results ?? [];
  await claimAndRevokeGrants(env, rows, nowMs);
  await env.DB.prepare("delete from revoked_sessions where revoked_at < ?")
    .bind(nowMs - REVOKED_SESSION_RETENTION_MS)
    .run();
}

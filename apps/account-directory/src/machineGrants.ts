import { verifyCallerToken, type CallerTokenEnv } from "./callerToken";
import { seal, tokenKey, unseal } from "./githubApp/seal";
import { sha256Hex } from "../../worker-common/src/crypto";
import { claimEvery, logCloud, reportCloudFailure } from "./cloud/store";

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
 *
 * A grant made by a device sign-in also keeps the Clerk session that approved
 * it. When that session is revoked or removed its grants end the same way,
 * from Clerk's webhook or from the minute cron's read of the session
 * (`checkGrantSessions`), whichever comes first.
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
/** The wait while Clerk can't be asked at all (`misconfigured`): the token may still be live, so these tries never run out. */
const MISCONFIGURED_RETRY_MS = 2 * 60 * 60_000;
/** Grants the minute cron revokes per tick. */
const CRON_BATCH = 20;

/** Revoked-session tombstones expire after 7 days (well beyond any in-flight device sign-in). */
const REVOKED_SESSION_RETENTION_MS = 7 * DAY_MS;

/** How often the cron asks Clerk about a session that a live kept grant was made through. */
export const SESSION_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
/** The wait after a read Clerk did not answer (unreachable, rate-limited, 5xx). */
const SESSION_CHECK_RETRY_MS = 30 * 60_000;
/** Sessions read per minute tick, `SESSION_CHECK_PARALLEL` at a time: about 12,000 open sessions every 6 hours. */
const SESSION_CHECK_BATCH = 30;
const SESSION_CHECK_PARALLEL = 5;
/** A claimed session is held this long, so overlapping ticks never read it twice. */
const SESSION_CHECK_LEASE_MS = 2 * 60_000;
/** Session states that end the grants made through the session: the same two events the webhook takes. */
const ENDING_SESSION_STATUSES = new Set(["revoked", "removed"]);
/**
 * Final states that leave the grants alone: signing out of the browser that
 * approved a sign-in (`ended`) does not sign the computer out, as with any
 * device sign-in. Never asked about again. Every other state (`active`,
 * `pending`, one Clerk adds later) is asked about again later.
 */
const FINAL_SESSION_STATUSES = new Set(["ended", "expired", "abandoned", "replaced"]);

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
  /** The OAuth client the sign-in was made with; "" when it wasn't known. */
  oauth_client_id: string;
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
  const grantInsert = env.DB.prepare(`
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
  );
  // One transaction: a kept grant with a session is never left off
  // `checkGrantSessions`'s schedule, where it is due at once.
  const [result] = await env.DB.batch([
    grantInsert,
    env.DB.prepare(`
      insert into clerk_session_checks (user_id, clerk_session_id, next_check_at)
      select ?1, ?2, ?3
       where ?2 is not null
         and exists (select 1 from machine_grants where user_id = ?1 and machine_key = ?4 and grant_id = ?5)
      on conflict (user_id, clerk_session_id) do nothing
    `).bind(args.userId, clerkSessionId, args.nowMs, args.machineKey, grantId),
  ]);
  if ((result?.meta?.changes ?? 0) === 0) {
    const kept = await env.DB.prepare("select 1 as n from machine_grants where user_id = ? and machine_key = ? and grant_id = ?")
      .bind(args.userId, args.machineKey, grantId).first<{ n: number }>();
    if (!kept) return "too_many";
  }
  if (args.revokeOlder && args.machineKey) {
    // Queued, not sent here: the cron sends it within a minute, so the sign-in
    // that made the new grant never waits on Clerk. Guarded so a late-arriving
    // tombstoned grant (already queued on insert) can never supersede a newer
    // live grant on the same machine.
    await env.DB.prepare(`
      update machine_grants
         set revoke_requested_at = coalesce(revoke_requested_at, ?1), revoke_next_at = coalesce(revoke_next_at, ?1)
       where user_id = ?2 and machine_key = ?3 and grant_id <> ?4
         and exists (
           select 1 from machine_grants
            where user_id = ?2 and machine_key = ?3 and grant_id = ?4 and revoke_requested_at is null
         )
         and (select count(*) from cloud_computers c
               where c.user_id = ?2 and c.machine_key = ?3 and c.deleted_at is null) < 2
    `).bind(args.nowMs, args.userId, args.machineKey, grantId).run();
  }
  return "stored";
}

/**
 * Atomically marks `machineKey` signed out in `revoked_machines` (and removes
 * it from `machines`, `forgotten_machines`, and `machine_pairing_grants`, while
 * recording a durable pending relay sign-out) ONLY when it has no active
 * unrevoked grant remaining in `machine_grants`. Returns true when the machine
 * was marked signed out.
 */
async function signOutMachineIfNoActiveGrant(
  db: D1Database,
  userId: string,
  machineKey: string,
  nowMs: number,
): Promise<boolean> {
  // Always record (userId, machineKey) in `revoked_machines` (which is strictly
  // scoped to `user_id`) so even a first-time device that redeemed its token
  // before registering in `machines` cannot register after its session ends.
  // Preserve device_id/pubkey from `forgotten_machines` before deleting it so
  // offline removal-status verification still works. Push-relay enforces its
  // own account-ownership check before creating a cross-account-visible block.
  const upserted = await db.prepare(`
    insert into revoked_machines (user_id, machine_key, device_id, pubkey, revoked_at, reason, sign_out)
    select
      ?1, ?2,
      coalesce(
        (select device_id from machines where user_id = ?1 and machine_key = ?2),
        (select device_id from forgotten_machines where user_id = ?1 and machine_key = ?2)
      ),
      coalesce(
        (select pubkey from machines where user_id = ?1 and machine_key = ?2),
        (select pubkey from forgotten_machines where user_id = ?1 and machine_key = ?2)
      ),
      ?3, 'session_revoked', 1
     where not exists (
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
    db.prepare(`
      delete from machine_pairing_grants
       where user_id = ?1 and machine_key = ?2 and created_at <= ?3
         and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)
    `).bind(userId, machineKey, nowMs),
    db.prepare(`
      delete from cloud_runner_memberships
       where user_id = ?1 and lower(machine_key) = lower(?2)
         and exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)
    `).bind(userId, machineKey),
    db.prepare(`
      insert into pending_relay_sign_outs (user_id, machine_key, revoked_at)
      select ?1, ?2, ?3
       where exists (select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)
      on conflict (user_id, machine_key) do update set
        revoked_at = max(pending_relay_sign_outs.revoked_at, excluded.revoked_at)
    `).bind(userId, machineKey, nowMs),
  ]);
  return true;
}

export type PendingRelaySignOut = {
  userId: string;
  machineKey: string;
  revokedAtMs: number;
};

/**
 * Sync one pending relay sign-out entry if the machine is still signed out in
 * `revoked_machines`, clearing the pending row once the relay acknowledges it
 * (or if the machine has already been re-paired).
 */
async function syncPendingRelaySignOut(
  db: D1Database,
  entry: PendingRelaySignOut,
  syncRelay: (entry: PendingRelaySignOut) => Promise<boolean>,
): Promise<boolean> {
  const stillSignedOut = await db.prepare(
    "select revoked_at from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1",
  ).bind(entry.userId, entry.machineKey).first<{ revoked_at: number }>();
  if (!stillSignedOut) {
    // Re-paired since the sign-out was queued: drop the stale relay work.
    await db.prepare(
      "delete from pending_relay_sign_outs where user_id = ?1 and machine_key = ?2 and revoked_at <= ?3",
    ).bind(entry.userId, entry.machineKey, entry.revokedAtMs).run();
    return true;
  }
  const effectiveRevokedAt = Math.max(entry.revokedAtMs, stillSignedOut.revoked_at);
  const ok = await syncRelay({
    userId: entry.userId,
    machineKey: entry.machineKey,
    revokedAtMs: effectiveRevokedAt,
  }).catch(() => false);
  if (!ok) return false;
  await db.prepare(
    "delete from pending_relay_sign_outs where user_id = ?1 and machine_key = ?2 and revoked_at <= ?3",
  ).bind(entry.userId, entry.machineKey, effectiveRevokedAt).run();
  return true;
}

/**
 * `/device/token`'s hook, after the one-time consume was won: keep the new
 * grant for the machine or session that signed in. The account comes from the
 * access token minted with it. Never fails the sign-in.
 */
export async function escrowDeviceGrant(
  env: MachineGrantEnv,
  args: {
    accessToken: string;
    refreshToken: string;
    machineKey: string | null;
    clerkSessionId?: string | null;
    nowMs: number;
    syncRelaySignOut?: (entry: PendingRelaySignOut) => Promise<boolean>;
  },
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
      const signedOut = await signOutMachineIfNoActiveGrant(env.DB, userId, machineKey, args.nowMs);
      if (signedOut && args.syncRelaySignOut) {
        await syncPendingRelaySignOut(
          env.DB,
          { userId, machineKey, revokedAtMs: args.nowMs },
          args.syncRelaySignOut,
        );
      }
    }
  }
  return true;
}

/**
 * Revokes or queues a refresh token returned at `/device/callback` when its
 * Clerk session was already recorded in `revoked_sessions`. Returns true once
 * the token is either durably escrowed or confirmed revoked at Clerk.
 */
export async function revokeEarlySessionGrant(
  env: MachineGrantRevokeEnv,
  args: { userId: string; sessionId: string; machineKey: string | null; refreshToken: string; nowMs: number },
): Promise<boolean> {
  let stored: "stored" | "unavailable" | "too_many" = "unavailable";
  try {
    stored = await storeMachineGrant(env, {
      userId: args.userId,
      machineKey: args.machineKey?.trim() ?? "",
      refreshToken: args.refreshToken,
      clerkSessionId: args.sessionId,
      nowMs: args.nowMs,
      revokeOlder: false,
      bypassCap: true,
      queueImmediately: true,
    });
  } catch {
    stored = "unavailable";
  }
  if (stored === "stored") return true;
  const direct = await revokeAtClerk(env, args.refreshToken);
  return direct.ok;
}

/** `misconfigured`: no key or OAuth application id is set, or the id isn't the application DAEX computers sign in with. */
type RevokeOutcome = { ok: true } | { ok: false; status: number; misconfigured?: true };

/** Tells Sentry, once a day while it lasts, that no grant can be revoked until the Worker's Clerk settings are fixed. */
async function misconfigured(env: MachineGrantRevokeEnv, status: number, code: "not_set" | "unknown_application" | "other_application"): Promise<RevokeOutcome> {
  logCloud("directory.grant_revoke_misconfigured", { code });
  // A claim that can't be saved must not hide it.
  if (await claimEvery(env, "grant_revoke_misconfigured_alert_at", DAY_MS, Date.now()).catch(() => true)) {
    reportCloudFailure("directory.grant_revoke_misconfigured", { code }, "directory");
  }
  return { ok: false, status, misconfigured: true };
}

/**
 * What a 404 from the revoke endpoint means: Clerk's reference says "Resource
 * not found" and not whether that is the token or the OAuth application. So
 * Clerk is asked for the application itself. Only when it is there and is the
 * one the grant was made with (`grantClientId`) is the token the part that is
 * gone; under any other application a live token is not found either. When it
 * is the one DAEX computers sign in with now (`CLERK_OAUTH_CLIENT_ID`), the
 * settings are right and the grant is from an earlier application: an ordinary
 * failure. An answer that isn't Clerk's own error (a proxy's page) says
 * nothing about the token.
 */
async function readRevokeNotFound(env: MachineGrantRevokeEnv, answer: Response, applicationUrl: string, secretKey: string, grantClientId: string): Promise<RevokeOutcome> {
  const body = await answer.json().catch(() => null) as { errors?: Array<{ code?: unknown }> } | null;
  if (typeof body?.errors?.[0]?.code !== "string") return { ok: false, status: 404 };
  const application = await fetch(applicationUrl, {
    headers: { authorization: `Bearer ${secretKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
  }).catch(() => null);
  if (application?.status === 404) return misconfigured(env, 404, "unknown_application");
  const clientId = application?.ok ? (await application.json().catch(() => null) as { client_id?: unknown } | null)?.client_id : null;
  if (typeof clientId !== "string" || !clientId) return { ok: false, status: 404 };
  if (clientId === grantClientId.trim()) {
    logCloud("directory.grant_already_gone");
    return { ok: true };
  }
  return clientId === env.CLERK_OAUTH_CLIENT_ID?.trim() ? { ok: false, status: 404 } : misconfigured(env, 404, "other_application");
}

/**
 * Hand one refresh token to Clerk's revoke endpoint. True once Clerk says the
 * grant is gone, now or already. `grantClientId`: the OAuth client it was made
 * with, today's for a sign-in still under way.
 */
async function revokeAtClerk(env: MachineGrantRevokeEnv, refreshToken: string, grantClientId = env.CLERK_OAUTH_CLIENT_ID ?? ""): Promise<RevokeOutcome> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  const applicationId = env.CLERK_OAUTH_APPLICATION_ID?.trim();
  if (!secretKey || !applicationId) return misconfigured(env, 0, "not_set");
  const applicationUrl = `${CLERK_BACKEND_API_URL}/oauth_applications/${encodeURIComponent(applicationId)}`;
  let status = 0;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(`${applicationUrl}/revoke_token`, {
        method: "POST",
        headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" },
        body: JSON.stringify({ token: refreshToken }),
        signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
      });
      status = response.status;
      if (status === 404) return await readRevokeNotFound(env, response, applicationUrl, secretKey, grantClientId);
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
 * waits its backoff, and after the last attempt stops (reported once). While
 * the Worker's Clerk settings are wrong it waits without spending an attempt.
 */
async function revokeClaimedGrant(env: MachineGrantRevokeEnv, row: GrantRow, nowMs: number): Promise<boolean> {
  const key = await tokenKey(env.MACHINE_GRANT_SEAL_KEY);
  let outcome: RevokeOutcome;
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
    outcome = refreshToken ? await revokeAtClerk(env, refreshToken, row.oauth_client_id) : { ok: false, status: -1 };
  }
  const where = "where user_id = ? and machine_key = ? and grant_id = ?";
  const binds = [row.user_id, row.machine_key, row.grant_id];
  if (outcome.ok) {
    await env.DB.prepare(`delete from machine_grants ${where}`).bind(...binds).run();
    return true;
  }
  if (outcome.misconfigured) {
    await env.DB.prepare(`update machine_grants set revoke_next_at = ? ${where}`).bind(nowMs + MISCONFIGURED_RETRY_MS, ...binds).run();
    return false;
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
    select user_id, machine_key, grant_id, sealed_refresh_token, oauth_client_id, revoke_attempts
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
    syncRelaySignOut?: (entry: PendingRelaySignOut) => Promise<boolean>;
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

  // Catch any device sign-in for this session that still holds a refresh token
  // (approved, expired-but-retained, or errored-but-retained). Escrow or revoke
  // at Clerk BEFORE clearing `refresh_token` so failures remain retryable.
  const pendingAuthorizations = (await env.DB.prepare(`
    select device_code, machine_key, refresh_token
      from device_authorizations
     where clerk_session_id = ? and status in ('approved', 'expired', 'error')
  `).bind(args.sessionId).all<{ device_code: string; machine_key: string | null; refresh_token: string | null }>()).results ?? [];
  for (const auth of pendingAuthorizations) {
    const machineKey = auth.machine_key?.trim() ?? "";
    let safeToClear = true;
    if (auth.refresh_token) {
      if (machineKey) affectedMachineKeys.add(machineKey);
      let stored: "stored" | "unavailable" | "too_many" = "unavailable";
      try {
        stored = await storeMachineGrant(env, {
          userId: args.userId,
          machineKey,
          refreshToken: auth.refresh_token,
          clerkSessionId: args.sessionId,
          nowMs: args.nowMs,
          revokeOlder: false,
          bypassCap: true,
          queueImmediately: true,
        });
      } catch {
        stored = "unavailable";
      }
      if (stored !== "stored") {
        const direct = await revokeAtClerk(env, auth.refresh_token);
        if (direct.ok) {
          directRevoked += 1;
        } else {
          directPending += 1;
          needsRetry = true;
          safeToClear = false;
        }
      }
    }
    if (safeToClear) {
      await env.DB.prepare(`
        update device_authorizations
           set status = case when status = 'approved' then 'expired' else status end,
               code_verifier = null, oauth_state_hash = null,
               access_token = null, refresh_token = null, clerk_session_id = null
         where device_code = ? and status in ('approved', 'expired', 'error')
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
    select user_id, machine_key, grant_id, sealed_refresh_token, oauth_client_id, revoke_attempts
      from machine_grants
     where user_id = ? and clerk_session_id = ?
  `).bind(args.userId, args.sessionId).all<GrantRow>()).results ?? [];

  for (const row of rows) {
    if (row.machine_key) affectedMachineKeys.add(row.machine_key);
  }

  // Mark affected machines signed out and record durable `pending_relay_sign_outs`
  // entries BEFORE revoking/deleting grants so Clerk revocation and relay retries
  // are completely decoupled and never block or erase each other.
  const signedOutMachineKeys: string[] = [];
  for (const machineKey of affectedMachineKeys) {
    if (await signOutMachineIfNoActiveGrant(env.DB, args.userId, machineKey, args.nowMs)) {
      signedOutMachineKeys.push(machineKey);
    }
  }

  // Revoke queued grants at Clerk immediately; pending relay sign-outs live in
  // `pending_relay_sign_outs` independently of `machine_grants`.
  const revoked = directRevoked + await claimAndRevokeGrants(env, rows, args.nowMs);

  // Drain any pending relay sign-outs for this user (both newly queued and any
  // remaining from an earlier failed webhook attempt).
  if (args.syncRelaySignOut) {
    const pendingRelay = (await env.DB.prepare(`
      select user_id, machine_key, revoked_at
        from pending_relay_sign_outs
       where user_id = ?
       order by revoked_at
       limit ?
    `).bind(args.userId, CRON_BATCH).all<{ user_id: string; machine_key: string; revoked_at: number }>()).results ?? [];
    for (const entry of pendingRelay) {
      const ok = await syncPendingRelaySignOut(
        env.DB,
        { userId: entry.user_id, machineKey: entry.machine_key, revokedAtMs: entry.revoked_at },
        args.syncRelaySignOut,
      );
      if (!ok) needsRetry = true;
    }
  }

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
 * re-sign-in's leftover grant, a deleted DAEX Cloud computer's), retained
 * device authorizations whose session ended, pending relay sign-outs, plus
 * pruning old `revoked_sessions` tombstones.
 */
export async function runMachineGrantRevokes(
  env: MachineGrantRevokeEnv,
  nowMs: number,
  options?: { syncRelaySignOut?: (entry: PendingRelaySignOut) => Promise<boolean> },
): Promise<void> {
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, grant_id, sealed_refresh_token, oauth_client_id, revoke_attempts
      from machine_grants
     where revoke_next_at is not null and revoke_next_at <= ?
     order by revoke_next_at
     limit ?
  `).bind(nowMs, CRON_BATCH).all<GrantRow>()).results ?? [];
  await claimAndRevokeGrants(env, rows, nowMs);

  // Retry any device authorizations whose refresh token was retained because
  // both escrow and direct revoke failed when their session ended.
  const retainedAuths = (await env.DB.prepare(`
    select d.device_code, d.machine_key, d.refresh_token, d.clerk_session_id, r.user_id
      from device_authorizations d
      join revoked_sessions r on r.clerk_session_id = d.clerk_session_id
     where d.refresh_token is not null and d.clerk_session_id is not null
     limit ?
  `).bind(CRON_BATCH).all<{
    device_code: string;
    machine_key: string | null;
    refresh_token: string;
    clerk_session_id: string;
    user_id: string;
  }>()).results ?? [];
  for (const auth of retainedAuths) {
    const handled = await revokeEarlySessionGrant(env, {
      userId: auth.user_id,
      sessionId: auth.clerk_session_id,
      machineKey: auth.machine_key,
      refreshToken: auth.refresh_token,
      nowMs,
    });
    if (handled) {
      await env.DB.prepare(`
        update device_authorizations
           set status = case when status = 'approved' then 'expired' else status end,
               access_token = null, refresh_token = null, clerk_session_id = null
         where device_code = ?
      `).bind(auth.device_code).run();
    }
  }

  if (options?.syncRelaySignOut) {
    const pendingRelay = (await env.DB.prepare(`
      select user_id, machine_key, revoked_at
        from pending_relay_sign_outs
       order by revoked_at
       limit ?
    `).bind(CRON_BATCH).all<{ user_id: string; machine_key: string; revoked_at: number }>()).results ?? [];
    for (const entry of pendingRelay) {
      await syncPendingRelaySignOut(
        env.DB,
        { userId: entry.user_id, machineKey: entry.machine_key, revokedAtMs: entry.revoked_at },
        options.syncRelaySignOut,
      );
    }
  }

  await env.DB.prepare(`
    delete from revoked_sessions
     where revoked_at < ?
       and not exists (
         select 1 from device_authorizations d
          where d.clerk_session_id = revoked_sessions.clerk_session_id
            and d.refresh_token is not null
       )
  `)
    .bind(nowMs - REVOKED_SESSION_RETENTION_MS)
    .run();
}

type ClerkSessionRead =
  | { kind: "found"; status: string; userId: string | null }
  | { kind: "missing" }
  | { kind: "unavailable"; status: number; error?: string };

/** One read of a Clerk session's state through the Backend API. */
async function readClerkSession(env: MachineGrantRevokeEnv, sessionId: string): Promise<ClerkSessionRead> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return { kind: "unavailable", status: 0 };
  try {
    const response = await fetch(`${CLERK_BACKEND_API_URL}/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { kind: "missing" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { kind: "unavailable", status: response.status };
    }
    const body = await response.json().catch(() => null) as { status?: unknown; user_id?: unknown } | null;
    const status = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
    if (!status) return { kind: "unavailable", status: response.status };
    return { kind: "found", status, userId: typeof body?.user_id === "string" ? body.user_id : null };
  } catch (error) {
    return { kind: "unavailable", status: 0, error: error instanceof Error ? error.name : "unknown" };
  }
}

/** Does the Clerk user still exist? `null` when Clerk did not answer. */
async function clerkUserExists(env: MachineGrantRevokeEnv, userId: string): Promise<boolean | null> {
  const secretKey = env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) return null;
  try {
    const response = await fetch(`${CLERK_BACKEND_API_URL}/users/${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(CLERK_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return true;
    return response.status === 404 ? false : null;
  } catch {
    return null;
  }
}

/**
 * The webhook's outcome without the webhook: ask Clerk about each session a
 * live kept grant was made through, and end that session's grants when Clerk
 * says the session was revoked or removed (`revokeSessionGrants`, the same
 * path the webhook takes, so a later or repeated delivery changes nothing).
 *
 * A session is asked about while it can still be revoked, every
 * `SESSION_CHECK_INTERVAL_MS`; once Clerk reports a final state it is never
 * asked again. Grants kept without a session (an upload, or a sign-in from
 * before sessions were recorded) are not covered here; Remove from account
 * still ends them.
 */
export async function checkGrantSessions(
  env: MachineGrantRevokeEnv,
  nowMs: number,
  options?: { syncRelaySignOut?: (entry: PendingRelaySignOut) => Promise<boolean> },
): Promise<void> {
  if (!env.CLERK_SECRET_KEY?.trim()) return;
  type DueSession = { user_id: string; clerk_session_id: string };
  // One read of the time index; rows are added when a grant is kept (`storeMachineGrant`).
  const due = (await env.DB.prepare(`
    select user_id, clerk_session_id from clerk_session_checks
     where next_check_at is not null and next_check_at <= ?1
     order by next_check_at
     limit ?2
  `).bind(nowMs, SESSION_CHECK_BATCH).all<DueSession>()).results ?? [];
  if (due.length === SESSION_CHECK_BATCH) logCloud("directory.session_check_backlog", { batch: SESSION_CHECK_BATCH });

  const where = "where user_id = ?1 and clerk_session_id = ?2";
  const reschedule = (row: DueSession, nextCheckAt: number, status: string) =>
    env.DB.prepare(`update clerk_session_checks set next_check_at = ?3, last_status = ?4, checked_at = ?5 ${where}`)
      .bind(row.user_id, row.clerk_session_id, nextCheckAt, status, nowMs).run();
  // Nothing left to ask about: the row goes (a later grant through the same session adds it back).
  const finish = (row: DueSession) =>
    env.DB.prepare(`delete from clerk_session_checks ${where}`).bind(row.user_id, row.clerk_session_id).run();

  const check = async (row: DueSession): Promise<void> => {
    // The lease: overlapping ticks never read one session twice, and a check
    // that throws part-way comes due again when the lease runs out.
    const claimed = await env.DB.prepare(`
      update clerk_session_checks set next_check_at = ?3
       ${where} and next_check_at is not null and next_check_at <= ?4
    `).bind(row.user_id, row.clerk_session_id, nowMs + SESSION_CHECK_LEASE_MS, nowMs).run();
    if ((claimed.meta?.changes ?? 0) !== 1) return;
    // Grants still queued for revoke count: a cleanup that stopped part-way runs again.
    const grant = await env.DB.prepare("select 1 as n from machine_grants where user_id = ?1 and clerk_session_id = ?2 limit 1")
      .bind(row.user_id, row.clerk_session_id).first<{ n: number }>();
    if (!grant) {
      await finish(row);
      return;
    }
    const read = await readClerkSession(env, row.clerk_session_id);
    if (read.kind === "unavailable") {
      await reschedule(row, nowMs + SESSION_CHECK_RETRY_MS, "unavailable");
      const fields = {
        code: read.status === 0 ? "unreachable" : `http_${read.status}`,
        ...(read.error ? { error: read.error } : {}),
      };
      // A refused key never heals on a retry: someone has to fix the secret.
      if (read.status === 401 || read.status === 403) {
        reportCloudFailure("directory.session_check_refused", fields, "directory");
      } else {
        logCloud("directory.session_check_unavailable", fields);
      }
      return;
    }
    let status = read.kind === "found" ? read.status : "missing";
    if (read.kind === "missing") {
      // Gone from Clerk. A deleted user's sessions read this way, and Clerk
      // already refuses that user's grants; so does every session when the key
      // is for another Clerk instance, which must not sign every computer out.
      // A user who still exists has lost the session: its grants end.
      const userExists = await clerkUserExists(env, row.user_id);
      logCloud("directory.session_check_missing", { userExists });
      if (userExists === null) {
        await reschedule(row, nowMs + SESSION_CHECK_RETRY_MS, "unavailable");
        return;
      }
      if (!userExists) {
        await finish(row);
        return;
      }
      status = "removed";
    }
    if (read.kind === "found" && read.userId !== null && read.userId !== row.user_id) {
      // Never expected: the session was recorded from a verified id_token of this account.
      await finish(row);
      reportCloudFailure("directory.session_check_account_mismatch", { userId: row.user_id }, "directory");
      return;
    }
    if (ENDING_SESSION_STATUSES.has(status)) {
      // Throws before the row goes when any write fails, so the lease brings it back.
      // The grant, device sign-in and relay retries after it belong to `runMachineGrantRevokes`.
      const result = await revokeSessionGrants(env, {
        userId: row.user_id,
        sessionId: row.clerk_session_id,
        nowMs,
        ...(options?.syncRelaySignOut ? { syncRelaySignOut: options.syncRelaySignOut } : {}),
      });
      await finish(row);
      logCloud("directory.session_check_ended_grants", {
        status,
        grantsRevoked: result.revoked,
        grantsPending: result.pending,
        machinesSignedOut: result.signedOutMachineKeys.length,
      });
      return;
    }
    if (FINAL_SESSION_STATUSES.has(status)) {
      await finish(row);
      return;
    }
    await reschedule(row, nowMs + SESSION_CHECK_INTERVAL_MS, status);
  };

  for (let index = 0; index < due.length; index += SESSION_CHECK_PARALLEL) {
    const settled = await Promise.allSettled(due.slice(index, index + SESSION_CHECK_PARALLEL).map(check));
    // A session whose check threw keeps its lease and is checked again once the lease runs out.
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        reportCloudFailure("directory.session_check_failed", {
          message: outcome.reason instanceof Error ? outcome.reason.message : "unknown",
        }, "directory");
      }
    }
  }
}

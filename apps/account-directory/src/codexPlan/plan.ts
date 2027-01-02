import { sha256Hex } from "../../../worker-common/src/crypto";
import {
  CODEX_PLAN_ID, MAX_PLAN_ACCOUNTS, providerPlanSwitchOn,
  type PlanAccount, type CodexPlanSignIn, type CodexPlanSignInStatus, type CodexPlanToken,
} from "../../../desktop/src/shared/providerPlans";
import { existingUserKeys, openJson, sealJson, userKeys, type UserKeys } from "../cloud/seal";
import { logCloud, reportCloudFailure, type CloudEnv } from "../cloud/store";
import { randomHex } from "../githubApp/seal";
import {
  DEVICE_CODE_TTL_MS, DEVICE_PAGE_URL, exchangeDeviceCode, readDeviceCode, renewLogin, revokeLogin, startDeviceCode, type CodexLogin,
} from "./openai";

/**
 * A person's ChatGPT sign-ins for Codex on DAEX Cloud. A ChatGPT login renews
 * by spending its refresh token, so two holders of one login sign each other
 * out. This server is the only holder: it signs in with a device code, keeps
 * the login sealed, renews it under a lease, and gives each Cloud computer the
 * current access token.
 */
export type CodexPlanEnv = Pick<CloudEnv, "DB" | "CLOUD_CHAT_MASTER_KEY" | "CLOUD_CODEX_SUBSCRIPTION">;

type PlanRow = {
  user_id: string;
  account_id: string;
  identity_hash: string;
  login_sealed: string;
  access_expires_at: number;
  renew_at: number;
  state: "active" | "needs_sign_in";
  generation: number;
  lease_id: string | null;
  lease_until: number | null;
  refresh_not_before: number | null;
  refresh_failures: number;
  issued_at: number;
  saved_at: number;
  created_at: number;
};

type SignInRow = {
  id: string;
  user_id: string;
  account_id: string;
  state: "waiting" | "done" | "failed";
  code_sealed: string | null;
  interval_sec: number;
  poll_not_before: number;
  saved_account_id: string | null;
  message: string | null;
  expires_at: number;
};

/** `grant`: ChatGPT's page is done and the exchange can be tried again. */
type DeviceCode = { deviceAuthId: string; userCode: string; grant?: { code: string; verifier: string } };

const LEASE_MS = 45_000;
const WAIT_TOTAL_MS = 4_000;
const WAIT_POLL_MS = 250;
const BACKOFF_MIN_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** A token is renewed this long before it ends, or at three quarters of its life when that is shorter. */
const RENEW_AHEAD_MS = 24 * 60 * 60_000;
/** An access token that ends sooner than this is not worth handing out. */
const MIN_USE_MS = 60_000;
/** A computer that says its token was refused gets a new one at most this often. */
const REJECTED_RENEW_MS = 60_000;
/** An open code with less time than this is replaced, not shown again. */
const CODE_REUSE_MS = 3 * 60_000;
const KEEPALIVE_BATCH = 50;
const KEEPALIVE_CONCURRENCY = 5;
const UNREADABLE_BACKOFF_MS = 6 * 60 * 60_000;
const SIGN_IN_RETENTION_MS = 24 * 60 * 60_000;
const START_AGAIN = "Start the sign-in again to get a new code.";

export const codexPlansOn = (env: Pick<CloudEnv, "CLOUD_CODEX_SUBSCRIPTION">): boolean => providerPlanSwitchOn(env.CLOUD_CODEX_SUBSCRIPTION);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const loginAad = (userId: string, accountId: string) => `ade.codex-plan.v1:${userId}:${accountId}`;
const codeAad = (userId: string, signInId: string) => `ade.codex-plan.v1:sign-in:${userId}:${signInId}`;
const identityHash = (userId: string, login: CodexLogin) => sha256Hex(`${userId}\0${login.chatgptAccountId}\0${login.chatgptUserId ?? ""}`);
const renewAtOf = (login: CodexLogin, now: number) => Math.floor(login.accessExpiresAt - Math.min(RENEW_AHEAD_MS, Math.max(0, login.accessExpiresAt - now) / 4));
const openLogin = async (keys: UserKeys, row: PlanRow) =>
  await openJson(keys, loginAad(row.user_id, row.account_id), row.login_sealed) as CodexLogin | undefined;

const rowsOf = async (db: D1Database, userId: string): Promise<PlanRow[]> =>
  (await db.prepare("select * from codex_plans where user_id = ? order by created_at, account_id").bind(userId).all<PlanRow>()).results ?? [];
const rowOf = (db: D1Database, userId: string, accountId: string) =>
  db.prepare("select * from codex_plans where user_id = ? and account_id = ?").bind(userId, accountId).first<PlanRow>();

/** What the sign-in list shows. Never a token. */
export async function listCodexPlans(env: CodexPlanEnv, userId: string, now: number): Promise<{ main: PlanAccount | null; accounts: PlanAccount[] }> {
  const rows = await rowsOf(env.DB, userId);
  const keys = rows.length ? await userKeys(env, userId, now) : null;
  const shown = await Promise.all(rows.map(async (row) => {
    const login = keys ? await openLogin(keys, row) : undefined;
    return { id: row.account_id, email: login?.email ?? "ChatGPT", plan: login?.plan ?? null, savedAt: row.saved_at, needsSignIn: row.state === "needs_sign_in" };
  }));
  // One email can be in two workspaces; the plan tells them apart.
  const accounts = shown.map(({ email, plan, needsSignIn, ...rest }) => ({
    ...rest,
    name: plan && shown.filter((other) => other.email === email).length > 1 ? `${email} (${plan})` : email,
    ...(needsSignIn ? { needsSignIn } : {}),
  }));
  return { main: accounts.find((account) => account.id === CODEX_PLAN_ID) ?? null, accounts: accounts.filter((account) => account.id !== CODEX_PLAN_ID) };
}

type Refusal = { ok: false; code: string; message: string; status: number };
const refusal = (code: string, message: string, status: number): Refusal => ({ ok: false, code, message, status });
const UNAVAILABLE = refusal("unavailable", "DAEX can't reach your account's sign-ins right now. Try again soon.", 503);

export async function startCodexSignIn(env: CodexPlanEnv, userId: string, accountId: string, now: number): Promise<{ ok: true; signIn: CodexPlanSignIn } | Refusal> {
  const keys = await userKeys(env, userId, now);
  if (!keys) return UNAVAILABLE;
  const answer = (row: Pick<SignInRow, "id" | "interval_sec" | "expires_at">, userCode: string) => ({
    ok: true as const,
    signIn: { signInId: row.id, userCode, verificationUrl: DEVICE_PAGE_URL, expiresAt: row.expires_at, intervalSec: row.interval_sec },
  });
  // A card closed and opened again shows the code the person may be typing.
  const open = await env.DB.prepare(
    "select * from codex_plan_sign_ins where user_id = ? and account_id = ? and state = 'waiting' and expires_at > ? order by created_at desc limit 1",
  ).bind(userId, accountId, now + CODE_REUSE_MS).first<SignInRow>();
  const held = open && await openJson(keys, codeAad(userId, open.id), open.code_sealed) as DeviceCode | undefined;
  if (open && held) return answer(open, held.userCode);

  const rows = await rowsOf(env.DB, userId);
  if (!rows.some((row) => row.account_id === accountId) && rows.length >= MAX_PLAN_ACCOUNTS) {
    return refusal("bad_request", `You can save up to ${MAX_PLAN_ACCOUNTS} ChatGPT accounts. Disconnect one first.`, 400);
  }
  const started = await startDeviceCode();
  if (!started.ok) {
    logCloud("codex_plan.sign_in_start_failed", { userId, status: started.status });
    return refusal("unavailable", "ChatGPT didn't give DAEX a sign-in code. Try again in a minute.", 503);
  }
  const id = randomHex(16);
  const row = { id, interval_sec: started.intervalSec, expires_at: now + DEVICE_CODE_TTL_MS };
  const code: DeviceCode = { deviceAuthId: started.deviceAuthId, userCode: started.userCode };
  await env.DB.prepare(`
    insert into codex_plan_sign_ins (id, user_id, account_id, code_sealed, interval_sec, poll_not_before, created_at, expires_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, userId, accountId, await sealJson(keys, codeAad(userId, id), code), row.interval_sec, now, now, row.expires_at).run();
  return answer(row, started.userCode);
}

/** Reads a sign-in, and moves it on when ChatGPT has an answer. Safe to call as often as a client likes. */
export async function readCodexSignIn(env: CodexPlanEnv, userId: string, accountId: string, signInId: string, now: number): Promise<CodexPlanSignInStatus | null> {
  const read = () => env.DB.prepare("select * from codex_plan_sign_ins where id = ? and user_id = ? and account_id = ?").bind(signInId, userId, accountId).first<SignInRow>();
  const statusOf = (row: SignInRow): CodexPlanSignInStatus => ({
    state: row.state === "waiting" && row.expires_at <= now ? "expired" : row.state,
    ...(row.saved_account_id ? { accountId: row.saved_account_id } : {}),
    ...(row.message ? { message: row.message } : {}),
  });
  const row = await read();
  if (!row) return null;
  if (row.state !== "waiting" || row.expires_at <= now || row.poll_not_before > now) return statusOf(row);
  // One request at a time asks ChatGPT, and a slow answer is not asked for twice.
  const leaseUntil = now + LEASE_MS;
  const claimed = await env.DB.prepare(
    "update codex_plan_sign_ins set poll_not_before = ? where id = ? and state = 'waiting' and poll_not_before = ?",
  ).bind(leaseUntil, signInId, row.poll_not_before).run();
  if (claimed.meta.changes !== 1) return statusOf(row);
  const again = async (): Promise<CodexPlanSignInStatus> => {
    const updated = await env.DB.prepare(
      "update codex_plan_sign_ins set poll_not_before = ? where id = ? and state = 'waiting' and poll_not_before = ?",
    ).bind(Date.now() + (row.interval_sec - 1) * 1000, signInId, leaseUntil).run();
    if (updated.meta.changes !== 1) return (await read().then((fresh) => (fresh ? statusOf(fresh) : null))) ?? statusOf(row);
    return statusOf(row);
  };
  const end = async (message: string): Promise<CodexPlanSignInStatus> => {
    const updated = await env.DB.prepare(
      "update codex_plan_sign_ins set state = 'failed', code_sealed = null, message = ? where id = ? and state = 'waiting' and poll_not_before = ?",
    ).bind(message, signInId, leaseUntil).run();
    if (updated.meta.changes !== 1) {
      const fresh = await read();
      if (fresh) return statusOf(fresh);
    }
    return { state: "failed", message };
  };

  const keys = await userKeys(env, userId, now);
  const code = keys ? await openJson(keys, codeAad(userId, signInId), row.code_sealed) as DeviceCode | undefined : undefined;
  if (!keys || !code) return end(START_AGAIN);
  let grant = code.grant;
  if (!grant) {
    const answer = await readDeviceCode(code.deviceAuthId, code.userCode);
    if (!answer.ok) {
      if (answer.kind === "unavailable") logCloud("codex_plan.sign_in_poll_failed", { userId, status: answer.status });
      return again();
    }
    grant = { code: answer.code, verifier: answer.verifier };
    // ChatGPT answers once. Kept, so an exchange that fails can be tried again.
    await env.DB.prepare("update codex_plan_sign_ins set code_sealed = ? where id = ? and state = 'waiting' and poll_not_before = ?")
      .bind(await sealJson(keys, codeAad(userId, signInId), { ...code, grant }), signInId, leaseUntil).run();
  }
  const exchanged = await exchangeDeviceCode(grant.code, grant.verifier, Date.now());
  if (!exchanged.ok) {
    logCloud("codex_plan.exchange_failed", { userId, status: exchanged.status, refused: exchanged.kind === "refused" });
    return exchanged.kind === "refused" ? end(`ChatGPT didn't finish the sign-in. ${START_AGAIN}`) : again();
  }
  const saved = await saveLogin(env, keys, userId, row, exchanged.login, Date.now());
  if (!saved.ok) {
    await revokeLogin(exchanged.login);
    return end(saved.message);
  }
  return { state: "done", accountId: saved.accountId };
}

async function saveLogin(
  env: CodexPlanEnv, keys: UserKeys, userId: string, signIn: SignInRow, login: CodexLogin, now: number,
): Promise<{ ok: true; accountId: string } | { ok: false; message: string }> {
  const identity = await identityHash(userId, login);
  // Keep one sealed payload per target slot across retries so a retry after an uncertain
  // D1 batch error can recognize its own committed write and never revoke the saved login.
  const sealedByAccount = new Map<string, string>();
  const sealedFor = async (accountId: string): Promise<string> => {
    let sealed = sealedByAccount.get(accountId);
    if (!sealed) {
      sealed = await sealJson(keys, loginAad(userId, accountId), login);
      sealedByAccount.set(accountId, sealed);
    }
    return sealed;
  };
  let initialRows: PlanRow[] | null = null;
  const finish = async (accountId: string, beforeRows: readonly PlanRow[]): Promise<{ ok: true; accountId: string }> => {
    logCloud("codex_plan.signed_in", { userId, added: accountId !== CODEX_PLAN_ID });
    // Another ChatGPT account took this place: nothing uses the old sign-in any more.
    const replaced = beforeRows.find((row) => row.account_id === accountId && row.identity_hash !== identity);
    const old = replaced && await openLogin(keys, replaced);
    if (old) await revokeLogin(old);
    return { ok: true, accountId };
  };
  const committedOnEarlierAttempt = async (): Promise<string | null> => {
    if (sealedByAccount.size === 0) return null;
    const currentSignIn = await env.DB.prepare(
      "select state, saved_account_id from codex_plan_sign_ins where id = ? and user_id = ?",
    ).bind(signIn.id, userId).first<{ state: string; saved_account_id: string | null }>();
    if (currentSignIn?.state !== "done" || !currentSignIn.saved_account_id) return null;
    const savedAccountId = currentSignIn.saved_account_id;
    const expectedSealed = sealedByAccount.get(savedAccountId);
    if (!expectedSealed) return null;
    const committed = await rowOf(env.DB, userId, savedAccountId);
    return committed?.login_sealed === expectedSealed ? savedAccountId : null;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rows = await rowsOf(env.DB, userId);
      initialRows ??= rows;
      // The same ChatGPT account signed in again renews the account that holds it, never a second copy.
      const accountId = rows.find((row) => row.identity_hash === identity)?.account_id ?? signIn.account_id;
      if (!rows.some((row) => row.account_id === accountId) && rows.length >= MAX_PLAN_ACCOUNTS) {
        return { ok: false, message: `You can save up to ${MAX_PLAN_ACCOUNTS} ChatGPT accounts. Disconnect one first.` };
      }
      // A disconnect deletes the sign-in's own row, so an answer that lands after it saves nothing.
      // When renewing an existing identity in a different slot, require that slot to still exist so a concurrent disconnect cannot be resurrected.
      const existingByIdentity = rows.find((row) => row.identity_hash === identity);
      const redirected = existingByIdentity && existingByIdentity.account_id !== signIn.account_id;
      const sealed = await sealedFor(accountId);
      const [written] = await env.DB.batch([
        env.DB.prepare(`
          insert into codex_plans (user_id, account_id, identity_hash, login_sealed, access_expires_at, renew_at, issued_at, saved_at, created_at)
          select ?, ?, ?, ?, ?, ?, ?, ?, ?
          where exists (select 1 from codex_plan_sign_ins where id = ? and state = 'waiting')
            and (? = 0 or exists (select 1 from codex_plans where user_id = ? and account_id = ?))
            and (exists (select 1 from codex_plans where user_id = ? and account_id = ?) or (select count(*) from codex_plans where user_id = ?) < ?)
          on conflict(user_id, account_id) do update set
            identity_hash = excluded.identity_hash, login_sealed = excluded.login_sealed,
            access_expires_at = excluded.access_expires_at, renew_at = excluded.renew_at,
            issued_at = excluded.issued_at, saved_at = excluded.saved_at,
            state = 'active', generation = codex_plans.generation + 1,
            lease_id = null, lease_until = null, refresh_not_before = null, refresh_failures = 0
        `).bind(
          userId, accountId, identity, sealed, login.accessExpiresAt, renewAtOf(login, now), now, now, now,
          signIn.id,
          redirected ? 1 : 0, userId, accountId,
          userId, accountId, userId, MAX_PLAN_ACCOUNTS,
        ),
        // Only mark the sign-in done if the insert above actually wrote this attempt's sealed login.
        env.DB.prepare(`
          update codex_plan_sign_ins
          set state = 'done', code_sealed = null, saved_account_id = ?
          where id = ? and state = 'waiting'
            and exists (select 1 from codex_plans where user_id = ? and account_id = ? and login_sealed = ?)
        `).bind(accountId, signIn.id, userId, accountId, sealed),
      ]);
      if (written?.meta.changes === 0) {
        const committedAccountId = await committedOnEarlierAttempt();
        if (committedAccountId) return await finish(committedAccountId, initialRows);
        const currentRows = await rowsOf(env.DB, userId);
        if (!currentRows.some((row) => row.account_id === accountId) && currentRows.length >= MAX_PLAN_ACCOUNTS) {
          return { ok: false, message: `You can save up to ${MAX_PLAN_ACCOUNTS} ChatGPT accounts. Disconnect one first.` };
        }
        return { ok: false, message: `This account was disconnected. ${START_AGAIN}` };
      }
      return await finish(accountId, rows);
    } catch (error) {
      if (attempt === 2) {
        const committedAccountId = await committedOnEarlierAttempt().catch(() => null);
        if (committedAccountId) return await finish(committedAccountId, initialRows ?? []);
        reportCloudFailure("codex_plan.save_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
      } else {
        await sleep(200 * (attempt + 1));
      }
    }
  }
  return { ok: false, message: `DAEX couldn't save this sign-in. ${START_AGAIN}` };
}

/** Forgets an account and signs its login out at ChatGPT. Works with the switch off too. */
export async function removeCodexPlan(env: CodexPlanEnv, userId: string, accountId: string, now: number): Promise<void> {
  const [removed] = await env.DB.batch<PlanRow>([
    env.DB.prepare("delete from codex_plans where user_id = ? and account_id = ? returning *").bind(userId, accountId),
    env.DB.prepare("delete from codex_plan_sign_ins where user_id = ? and account_id = ?").bind(userId, accountId),
  ]);
  const row = removed?.results?.[0];
  if (row) await signOutRow(env, row);
}

async function signOutRow(env: CodexPlanEnv, row: PlanRow, keys?: UserKeys | null): Promise<void> {
  const resolved = keys !== undefined ? keys : await existingUserKeys(env, row.user_id);
  const login = resolved ? await openLogin(resolved, row) : undefined;
  const revoked = login ? await revokeLogin(login) : false;
  logCloud("codex_plan.disconnected", { userId: row.user_id, revoked });
}

/** Account deletion. Deletes D1 rows first, then revokes upstream in parallel without recreating `cloud_user_keys`. */
export async function deleteCodexPlans(env: CodexPlanEnv, userId: string): Promise<void> {
  const [removed] = await env.DB.batch<PlanRow>([
    env.DB.prepare("delete from codex_plans where user_id = ? returning *").bind(userId),
    env.DB.prepare("delete from codex_plan_sign_ins where user_id = ?").bind(userId),
  ]);
  const rows = removed?.results ?? [];
  if (rows.length === 0) return;
  const keys = await existingUserKeys(env, userId);
  await Promise.allSettled(rows.map((row) => signOutRow(env, row, keys)));
}

export type CodexTokenOutcome =
  | { kind: "token"; token: CodexPlanToken }
  | { kind: "not_connected" }
  | { kind: "needs_sign_in" }
  | { kind: "unavailable"; retryAfterSec: number };

const tokenOf = (row: Pick<PlanRow, "renew_at" | "issued_at">, login: CodexLogin): CodexTokenOutcome => ({
  kind: "token",
  token: {
    accessToken: login.accessToken, idToken: login.idToken, chatgptAccountId: login.chatgptAccountId,
    expiresAt: login.accessExpiresAt, renewAt: Math.round(row.renew_at), issuedAt: row.issued_at,
  },
});

/** ChatGPT no longer renews this sign-in, but its last token works until it ends or ChatGPT refuses it. */
const lastTokenOf = (row: PlanRow, login: CodexLogin): CodexTokenOutcome =>
  tokenOf({ renew_at: row.access_expires_at - MIN_USE_MS, issued_at: row.issued_at }, login);

/** The account's current access token, renewed first when it is due or `rejectedSha256` says ChatGPT refused it. */
export async function serveCodexToken(
  env: CodexPlanEnv, userId: string, accountId: string, rejectedSha256: string | null, now = Date.now(),
): Promise<CodexTokenOutcome> {
  const row = await rowOf(env.DB, userId, accountId);
  if (!row) return { kind: "not_connected" };
  const ended = row.state === "needs_sign_in";
  if (ended && row.access_expires_at - now <= MIN_USE_MS) return { kind: "needs_sign_in" };
  const keys = await existingUserKeys(env, userId);
  const login = keys ? await openLogin(keys, row) : undefined;
  // A wrong master key reads like this too, so the sign-in is not called dead.
  if (!keys) return { kind: "unavailable", retryAfterSec: 60 };
  if (!login) {
    // Master key is valid, so this row itself cannot decrypt: push back keepalive so it cannot starve the cron queue.
    reportCloudFailure("codex_plan.row_unreadable", { userId });
    await env.DB.prepare(
      "update codex_plans set refresh_not_before = ? where user_id = ? and account_id = ? and generation = ?",
    ).bind(now + UNREADABLE_BACKOFF_MS, userId, accountId, row.generation).run().catch(() => undefined);
    return { kind: "unavailable", retryAfterSec: 60 };
  }
  if (ended) {
    if (rejectedSha256 === null || await sha256Hex(login.accessToken) !== rejectedSha256) return lastTokenOf(row, login);
    await env.DB.prepare("update codex_plans set access_expires_at = 0 where user_id = ? and account_id = ? and generation = ?")
      .bind(userId, accountId, row.generation).run();
    return { kind: "needs_sign_in" };
  }
  const rejected = rejectedSha256 !== null && now - row.issued_at >= REJECTED_RENEW_MS && await sha256Hex(login.accessToken) === rejectedSha256;
  return rejected || now >= row.renew_at ? renew(env, keys, row, login, rejected, now) : tokenOf(row, login);
}

async function renew(env: CodexPlanEnv, keys: UserKeys, row: PlanRow, login: CodexLogin, rejected: boolean, now: number): Promise<CodexTokenOutcome> {
  /** The token in hand, while it still works. */
  const current = (retryAt: number): CodexTokenOutcome =>
    !rejected && row.access_expires_at - Date.now() > MIN_USE_MS ? tokenOf(row, login)
      : { kind: "unavailable", retryAfterSec: Math.min(3600, Math.max(3, Math.ceil((retryAt - Date.now()) / 1000))) };
  const endedOutcome = (): CodexTokenOutcome =>
    !rejected && row.access_expires_at - Date.now() > MIN_USE_MS ? lastTokenOf(row, login) : { kind: "needs_sign_in" };
  /** What the row says after another request, or another sign-in, changed it. */
  const settled = async (): Promise<CodexTokenOutcome | null> => {
    const fresh = await rowOf(env.DB, row.user_id, row.account_id);
    if (!fresh) return { kind: "not_connected" };
    if (fresh.generation === row.generation) {
      if (fresh.state === "needs_sign_in") return endedOutcome();
      if (fresh.lease_id === null && fresh.refresh_not_before && fresh.refresh_not_before > Date.now()) {
        return current(fresh.refresh_not_before);
      }
      return null;
    }
    const next = await openLogin(keys, fresh);
    return next ? tokenOf(fresh, next) : { kind: "unavailable", retryAfterSec: 60 };
  };

  if (row.refresh_not_before && now < row.refresh_not_before) return current(row.refresh_not_before);
  const leaseId = randomHex(16);
  const claimed = await env.DB.prepare(`
    update codex_plans set lease_id = ?, lease_until = ?
    where user_id = ? and account_id = ? and generation = ? and state = 'active' and (lease_until is null or lease_until <= ?)
  `).bind(leaseId, now + LEASE_MS, row.user_id, row.account_id, row.generation, now).run();
  if (claimed.meta.changes !== 1) {
    for (let waited = 0; waited < WAIT_TOTAL_MS; waited += WAIT_POLL_MS) {
      const other = await settled();
      if (other) return other;
      await sleep(WAIT_POLL_MS);
    }
    return current(Date.now() + 5_000);
  }

  const renewed = await renewLogin(login, Date.now());
  const doneAt = Date.now();
  if (!renewed.ok) {
    logCloud("codex_plan.renew_failed", { userId: row.user_id, status: renewed.status, refused: renewed.kind === "refused" });
    if (renewed.kind === "refused") {
      const ended = await env.DB.prepare(`
        update codex_plans set state = 'needs_sign_in', access_expires_at = ?, lease_id = null, lease_until = null
        where user_id = ? and account_id = ? and generation = ? and lease_id = ?
      `).bind(rejected ? 0 : row.access_expires_at, row.user_id, row.account_id, row.generation, leaseId).run();
      return ended.meta.changes === 1 ? endedOutcome() : await settled() ?? { kind: "needs_sign_in" };
    }
    const retryAt = doneAt + Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(row.refresh_failures, 7));
    await env.DB.prepare(`
      update codex_plans set lease_id = null, lease_until = null, refresh_failures = refresh_failures + 1, refresh_not_before = ?
      where user_id = ? and account_id = ? and generation = ? and lease_id = ?
    `).bind(retryAt, row.user_id, row.account_id, row.generation, leaseId).run();
    return current(retryAt);
  }

  const next = renewed.login;
  const nextRow = { renew_at: renewAtOf(next, doneAt), issued_at: doneAt };
  const sealed = await sealJson(keys, loginAad(row.user_id, row.account_id), next);
  // The old refresh token is spent: write `next` for this generation even if the 45s lease expired or a racer marked
  // `needs_sign_in` on the spent token, so a slow renewal never revokes the only live refresh token.
  let lastError = "unknown";
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const saved = await env.DB.prepare(`
        update codex_plans set login_sealed = ?, access_expires_at = ?, renew_at = ?, issued_at = ?, state = 'active',
          generation = generation + 1, lease_id = null, lease_until = null, refresh_not_before = null, refresh_failures = 0
        where user_id = ? and account_id = ? and generation = ?
      `).bind(sealed, next.accessExpiresAt, nextRow.renew_at, nextRow.issued_at, row.user_id, row.account_id, row.generation).run();
      if (saved.meta.changes === 1) return tokenOf(nextRow, next);
      const fresh = await rowOf(env.DB, row.user_id, row.account_id);
      if (fresh?.login_sealed === sealed) return tokenOf(nextRow, next);
      // Only revoke when the row was genuinely deleted or replaced by a newer generation.
      if (!fresh || fresh.generation !== row.generation) {
        await revokeLogin(next);
        return await settled() ?? { kind: "unavailable", retryAfterSec: 5 };
      }
      return tokenOf(nextRow, next);
    } catch (error) {
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      if (attempt < 4) await sleep(200 * 2 ** attempt);
    }
  }
  reportCloudFailure("codex_plan.renew_unsaved", { userId: row.user_id, error: lastError });
  return tokenOf(nextRow, next);
}

/** Hourly: drops old sign-ins and renews logins that are due, so one stays good while every computer sleeps. */
export async function runCodexPlanCron(env: CodexPlanEnv, scheduledTime: number): Promise<void> {
  if (new Date(scheduledTime).getUTCMinutes() !== 41) return;
  const now = Date.now();
  await env.DB.prepare("delete from codex_plan_sign_ins where created_at < ?").bind(now - SIGN_IN_RETENTION_MS).run();
  if (!codexPlansOn(env)) return;
  const due = await env.DB.prepare(`
    select user_id, account_id from codex_plans
    where state = 'active' and renew_at <= ? and (refresh_not_before is null or refresh_not_before <= ?)
    order by renew_at limit ?
  `).bind(now, now, KEEPALIVE_BATCH).all<Pick<PlanRow, "user_id" | "account_id">>();
  const rows = due.results ?? [];
  for (let index = 0; index < rows.length; index += KEEPALIVE_CONCURRENCY) {
    await Promise.allSettled(rows.slice(index, index + KEEPALIVE_CONCURRENCY).map(async (row) => {
      try {
        await serveCodexToken(env, row.user_id, row.account_id, null);
      } catch (error) {
        reportCloudFailure("codex_plan.cron_renew_failed", {
          userId: row.user_id,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }));
  }
}

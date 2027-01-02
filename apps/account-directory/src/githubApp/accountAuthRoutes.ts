import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { alertSignupBurst, recordSignupIp } from "../cloud/abuseSignals";
import { captureGithubAppConnect } from "../cloud/analytics";
import { BlockLookupUnavailable, isCloudBlockedForRequest, isRequestIpBlocked } from "../cloud/blocks";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { logGithubApp } from "../logging";
import { trustedWebClientOrigins } from "../trustedOrigin";
import {
  GITHUB_APP_AUTH_START_LIMIT_PER_10_MIN,
  GITHUB_APP_AUTH_TICKET_TTL_SEC,
  GITHUB_APP_PATHS,
  GITHUB_APP_SIGN_IN_ID_PATTERN,
  GITHUB_APP_SIGN_IN_TTL_MS,
  type GithubAppAccountAuthRedeemResponse,
  type GithubAppAccountAuthStartResponse,
  type GithubAppConnectMode,
  type GithubAppSignupMeta,
} from "./contract";
import {
  deletePreviousToken,
  overLimit,
  saveGrant,
  type GithubAppEnv,
  type GithubAppRuntime,
} from "./grants";
import {
  deleteToken,
  readGithubUser,
  readGithubVerifiedEmails,
  type GithubTokens,
  type GithubUser,
} from "./oauth";
import {
  mintClerkSignInTicket,
  resolveOrCreateClerkUserForGithub,
  sanitizeSignupMeta,
} from "./clerkAccountAuth";
import {
  randomBase64Url,
  randomHex,
  seal,
  signInAad,
  signInTokensAad,
  unseal,
} from "./seal";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import {
  badRequest,
  buildAuthorizeUrl,
  clientReturn,
  failureResponse,
  finishSignIn,
  installCallbackOrigin,
  isIosClientScheme,
  parseReturnTo,
  rateLimited,
  readBody,
  redirect,
  type SignInRow,
  type WaitUntil,
} from "./signInHelpers";

const SECRET_TOKEN_SHAPE = /^[A-Za-z0-9_-]{32,128}$/;
const GITHUB_APP_AUTH_REDEEM_LIMIT_PER_10_MIN = 60;

async function authRateKey(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip")?.trim()
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
  return `ip:${(await sha256Hex(ip)).slice(0, 32)}`;
}

/**
 * The person's own address behind an account this sign-in just made, for the
 * sign-up burst alarm (`cloud/abuseSignals.ts`). Clerk's `user.created` can't
 * give it: it saw this Worker make the account, so the webhook skips it.
 * Neither step throws.
 */
async function noteSignupAddress(request: Request, env: GithubAppEnv, userId: string, now: number): Promise<void> {
  const cloudEnv = env as GithubAppEnv & CloudEnv;
  const ip = request.headers.get("cf-connecting-ip")?.trim().toLowerCase() || null;
  const ipHash = await recordSignupIp(cloudEnv, userId, ip, now);
  if (ipHash) await alertSignupBurst(cloudEnv, userId, ipHash, now);
}

function redeemJson(
  row: Pick<SignInRow, "setup_action" | "connect_mode">,
  fields: Omit<GithubAppAccountAuthRedeemResponse, "setupAction" | "connectMode">,
): Response {
  const body: GithubAppAccountAuthRedeemResponse = {
    ...fields,
    setupAction: row.setup_action,
    connectMode: row.connect_mode,
  };
  return json(body);
}

/**
 * `POST /github/app/auth/start` (unauthenticated).
 *
 * Restricted to clients with a verified callback destination (`web` with a
 * required trusted `returnTo`, or `ios` with `ade`/`ade-beta`). Desktop and
 * CLI sign in through the hosted web `/sign-in` handoff as `client: "web"`.
 */
export async function handleAccountAuthStart(
  request: Request,
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  now: number,
): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const client = body.client === "web" || body.client === "ios" ? body.client : null;
  if (!client) return badRequest("One-step GitHub sign-in requires client web or ios.");

  let returnTo: string | null = null;
  if (client === "web") {
    const parsed = parseReturnTo(body.returnTo, trustedWebClientOrigins(env));
    if (!parsed) return badRequest("The return address must be a page of the DAEX web app.");
    returnTo = parsed;
  } else {
    if (body.clientScheme !== undefined && body.clientScheme !== null && !isIosClientScheme(body.clientScheme)) {
      return badRequest("The client scheme must be ade or ade-beta.");
    }
    returnTo = body.clientScheme === "ade-beta" ? "ade-beta" : null;
  }

  const requested = body.mode === undefined || body.mode === null
    ? "install"
    : body.mode === "install" || body.mode === "authorize" ? body.mode : null;
  if (!requested) return badRequest("The mode must be install or authorize.");

  const wait = await overLimit(rt.db, await authRateKey(request), "auth_start", GITHUB_APP_AUTH_START_LIMIT_PER_10_MIN, 10 * 60_000, now);
  if (wait) return rateLimited(wait);

  const installCallback = installCallbackOrigin(env);
  const connectMode: GithubAppConnectMode = !installCallback || requested === "authorize"
    ? "oauth_reauth"
    : "install_and_auth";

  const id = `gs_${randomHex(16)}`;
  const anonUserId = `anon:${id}`;
  const state = randomBase64Url(32);
  const verifier = randomBase64Url(32);
  const redeemSecret = randomBase64Url(32);
  const signupMeta = sanitizeSignupMeta(body.signupOrigin);
  const redirectUri = `${connectMode === "install_and_auth" && installCallback ? installCallback : new URL(request.url).origin}${GITHUB_APP_PATHS.callback}`;
  const expiresAt = now + GITHUB_APP_SIGN_IN_TTL_MS;

  await rt.db.prepare(`
    insert into github_app_sign_ins (
      id, state_hash, user_id, code_verifier_sealed, client_kind, return_to, redirect_uri,
      status, created_at, expires_at, connect_mode, flow_kind, redeem_secret_hash, signup_meta_json
    )
    values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 'account_auth', ?, ?)
  `).bind(
    id,
    await sha256Hex(state),
    anonUserId,
    await seal(rt.key, verifier, signInAad(id, anonUserId)),
    client,
    returnTo,
    redirectUri,
    now,
    expiresAt,
    connectMode,
    await sha256Hex(redeemSecret),
    signupMeta ? JSON.stringify(signupMeta) : null,
  ).run();

  const authorize = await buildAuthorizeUrl(rt, { connectMode, state, verifier, redirectUri });
  logGithubApp({ event: "github_app.account_auth_started", userId: anonUserId, client, connectMode, requested });
  const response: GithubAppAccountAuthStartResponse = {
    signInId: id,
    authorizeUrl: authorize.toString(),
    redeemSecret,
    expiresAt,
    connectMode,
  };
  return json(response, 201);
}

/**
 * Callback side of 1-step GitHub auth.
 *
 * Security boundary (prevents OAuth login CSRF): do NOT resolve/create Clerk
 * users, overwrite `github_app_grants`, or mint Clerk tickets here. Instead
 * seal the GitHub tokens on the row under `status = 'confirming'` with a fresh
 * `confirm_hash = sha256(callbackCode)` and deliver `callbackCode` ONLY to the
 * verified trusted redirect target (`returnTo` or `ade://github/auth`).
 * Unredeemed rows are automatically revoked at GitHub by `dropAbandonedConfirms`.
 */
export async function finishAccountAuthCallback(
  rt: GithubAppRuntime,
  row: SignInRow,
  githubUser: GithubUser,
  tokens: GithubTokens,
  waitUntil?: WaitUntil,
): Promise<Response> {
  const dropToken = () => {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped);
    return dropped;
  };

  const callbackCode = randomBase64Url(32);
  const location = clientReturn(row, "ok", row.setup_action, callbackCode);
  if (!location) {
    await dropToken();
    await finishSignIn(rt, row, "failed", "error");
    logGithubApp({
      event: "github_app.account_auth_failed",
      userId: row.user_id,
      client: row.client_kind,
      kind: "missing_return_target",
      connectMode: row.connect_mode,
    });
    return failureResponse(row, "error");
  }

  const held = await rt.db.prepare(`
    update github_app_sign_ins
       set status = 'confirming',
           github_login = ?,
           github_user_id = ?,
           tokens_sealed = ?,
           confirm_hash = ?,
           expires_at = ?
     where id = ? and status = 'exchanging'
  `).bind(
    githubUser.login,
    githubUser.id,
    await seal(rt.key, JSON.stringify(tokens), signInTokensAad(row.id, row.user_id)),
    await sha256Hex(callbackCode),
    Date.now() + GITHUB_APP_AUTH_TICKET_TTL_SEC * 1_000,
    row.id,
  ).run();

  if ((held.meta?.changes ?? 0) !== 1) {
    await dropToken();
    return failureResponse(row, "error");
  }
  return redirect(location);
}

/**
 * `POST /github/app/auth/redeem` (unauthenticated, proof-of-possession).
 *
 * Requires BOTH `redeemSecret` (proves caller initiated `auth/start`) AND
 * `callbackCode` (proves caller received the trusted callback redirect). Only
 * after both match in a single atomic claim does the server resolve/create the
 * Clerk user, mint a single-use Clerk ticket, and save the GitHub App grant.
 */
export async function handleAccountAuthRedeem(
  request: Request,
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  now: number,
  waitUntil?: WaitUntil,
): Promise<Response> {
  const wait = await overLimit(rt.db, await authRateKey(request), "auth_redeem", GITHUB_APP_AUTH_REDEEM_LIMIT_PER_10_MIN, 10 * 60_000, now);
  if (wait) return rateLimited(wait);

  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const signInId = typeof body.signInId === "string" && GITHUB_APP_SIGN_IN_ID_PATTERN.test(body.signInId) ? body.signInId : null;
  const redeemSecret = typeof body.redeemSecret === "string" && SECRET_TOKEN_SHAPE.test(body.redeemSecret) ? body.redeemSecret : null;
  const callbackCode = typeof body.callbackCode === "string" && SECRET_TOKEN_SHAPE.test(body.callbackCode) ? body.callbackCode : null;
  if (!signInId || !redeemSecret) return badRequest("signInId and redeemSecret are required.");

  const row = await rt.db.prepare(
    "select * from github_app_sign_ins where id = ? and flow_kind = 'account_auth'",
  ).bind(signInId).first<SignInRow>();
  if (!row || !row.redeem_secret_hash) {
    return fail("not_found", "That GitHub sign-in wasn't found.", 404);
  }
  const secretHash = await sha256Hex(redeemSecret);
  if (!constantTimeEqual(secretHash, row.redeem_secret_hash)) {
    return fail("forbidden", "That GitHub sign-in secret doesn't match.", 403);
  }
  if (row.status === "expired" || ((row.status === "pending" || row.status === "confirming") && row.expires_at <= now)) {
    return redeemJson(row, { status: "expired", resultCode: null });
  }
  if (row.status === "failed") {
    return redeemJson(row, { status: "failed", resultCode: row.result_code ?? "error" });
  }
  if (row.status === "pending") {
    return redeemJson(row, { status: "pending", resultCode: null });
  }
  if (row.status === "done") {
    return redeemJson(row, { status: "expired", resultCode: null });
  }
  if (row.status !== "confirming" || !row.confirm_hash || !row.tokens_sealed) {
    return redeemJson(row, { status: "failed", resultCode: row.result_code ?? "error" });
  }
  if (!callbackCode) {
    return fail("forbidden", "That GitHub sign-in callback code is missing.", 403);
  }
  const codeHash = await sha256Hex(callbackCode);
  if (!constantTimeEqual(codeHash, row.confirm_hash)) {
    return fail("forbidden", "That GitHub sign-in callback code doesn't match.", 403);
  }

  // Atomic single-use claim: move `confirming` -> `exchanging` while clearing
  // `confirm_hash` and keeping `tokens_sealed` until completion or revoke (so a
  // Worker crash mid-redeem is still cleaned up by `dropAbandonedConfirms`).
  // `redeem_secret_hash` stays so retries receive a structured `expired`/`failed` status.
  const claim = await rt.db.prepare(`
    update github_app_sign_ins
       set status = 'exchanging', confirm_hash = null
     where id = ? and flow_kind = 'account_auth' and status = 'confirming'
       and expires_at > ? and redeem_secret_hash = ? and confirm_hash = ?
  `).bind(row.id, now, secretHash, codeHash).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    return redeemJson(row, { status: "expired", resultCode: null });
  }

  let tokens: GithubTokens;
  try {
    tokens = JSON.parse(await unseal(rt.key, row.tokens_sealed, signInTokensAad(row.id, row.user_id))) as GithubTokens;
  } catch {
    await finishSignIn(rt, row, "failed", "error");
    logGithubApp({ event: "github_app.account_auth_failed", userId: row.user_id, client: row.client_kind, kind: "tokens_unreadable", connectMode: row.connect_mode });
    return redeemJson(row, { status: "failed", resultCode: "error" });
  }

  const dropAndFail = async (
    resultCode: "error" | "no_verified_email" | "two_factor_required" | "account_locked",
    logKind: string,
    userId = row.user_id,
    clerkCreateStatus?: number,
  ): Promise<Response> => {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    await finishSignIn(rt, row, "failed", resultCode);
    logGithubApp({
      event: "github_app.account_auth_failed",
      userId,
      client: row.client_kind,
      kind: logKind,
      clerkCreateStatus,
      connectMode: row.connect_mode,
    });
    return redeemJson(row, { status: "failed", resultCode });
  };

  let signupMeta: GithubAppSignupMeta | null = null;
  if (row.signup_meta_json) {
    try { signupMeta = sanitizeSignupMeta(JSON.parse(row.signup_meta_json)); } catch { signupMeta = null; }
  }

  const [userRead, emailsRead] = await Promise.all([
    readGithubUser(rt.config, tokens.accessToken),
    readGithubVerifiedEmails(rt.config, tokens.accessToken),
  ]);
  if (!userRead.ok) {
    return dropAndFail("error", `user_${userRead.kind}`);
  }
  const githubUser = userRead.user;
  const verifiedEmails = emailsRead.ok ? emailsRead.emails : [];

  // Refuse explicit IP-prefix blocks before resolving or creating any Clerk account.
  if (await isRequestIpBlocked(env as GithubAppEnv & CloudEnv, request)) {
    return dropAndFail("account_locked", "account_blocked", row.user_id);
  }

  const resolved = await resolveOrCreateClerkUserForGithub(
    env,
    rt.db,
    githubUser,
    verifiedEmails,
    emailsRead.ok,
    signupMeta,
  );
  if (!resolved.ok) {
    const resultCode = resolved.kind === "no_verified_email"
      || resolved.kind === "two_factor_required"
      || resolved.kind === "account_locked"
      ? resolved.kind
      : "error";
    return dropAndFail(resultCode, resolved.kind, row.user_id, resolved.clerkCreateStatus);
  }

  // Record the new account's sign-up IP immediately so a later transient error
  // never causes `recordSignupIp` / `alertSignupBurst` to be skipped on retry.
  if (resolved.isNewAccount) {
    const noted = noteSignupAddress(request, env, resolved.userId, Date.now());
    if (waitUntil) waitUntil(noted); else await noted;
  } else {
    // Existing matched accounts still undergo full account + identity block checks
    // before minting a Clerk ticket or overwriting grants.
    let blocked = false;
    try {
      blocked = await isCloudBlockedForRequest(env as GithubAppEnv & CloudEnv, resolved.userId, request);
    } catch (error) {
      if (error instanceof BlockLookupUnavailable) {
        reportCloudFailure("github_app.block_lookup_unavailable", { surface: "worker", component: "github-app" });
        return dropAndFail("error", "block_lookup_unavailable", resolved.userId);
      }
      throw error;
    }
    if (blocked) {
      return dropAndFail("account_locked", "account_blocked", resolved.userId);
    }
  }

  // Mint the Clerk ticket BEFORE saving/overwriting `github_app_grants`, so a
  // ticket failure never replaces an existing healthy grant or leaks a token.
  const ticket = await mintClerkSignInTicket(env, resolved.userId);
  if (!ticket) {
    return dropAndFail("error", "clerk_error", resolved.userId);
  }

  const { previous, saved } = await saveGrant(rt, resolved.userId, githubUser, tokens, "web_flow", Date.now());
  if (!saved) {
    return dropAndFail("error", "grant_save_failed", resolved.userId);
  }
  if (previous) {
    const cleanup = deletePreviousToken(rt, previous, saved.access_token_sha256);
    if (waitUntil) waitUntil(cleanup); else await cleanup;
  }

  await rt.db.prepare(`
    update github_app_sign_ins
       set status = 'done',
           result_code = 'ok',
           user_id = ?,
           github_login = ?,
           github_user_id = ?,
           tokens_sealed = null
     where id = ? and status = 'exchanging'
  `).bind(resolved.userId, githubUser.login, githubUser.id, row.id).run();

  logGithubApp({
    event: "github_app.account_auth_completed",
    userId: resolved.userId,
    client: row.client_kind,
    connectMode: row.connect_mode,
    setupAction: row.setup_action ?? undefined,
    isNewAccount: resolved.isNewAccount,
  });
  captureGithubAppConnect(
    env,
    waitUntil,
    resolved.userId,
    { step: "connected", client: row.client_kind, connectMode: row.connect_mode, setupAction: row.setup_action },
    row.id,
    Date.now(),
  );
  return redeemJson(row, {
    status: "done",
    resultCode: "ok",
    ticket,
    githubLogin: githubUser.login,
    isNewAccount: resolved.isNewAccount,
  });
}

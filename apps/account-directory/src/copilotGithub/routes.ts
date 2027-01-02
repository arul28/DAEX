import { parseCopilotWhereChange } from "../../../desktop/src/shared/types/copilotAccounts";
import { authenticate } from "../callerToken";
import { MACHINE_KEY_HEADER, refuseSignedOutMachine, requestMachineKey } from "../machineGrants";
import { accountBlocked, BlockLookupUnavailable, isCloudBlockedForRequest } from "../cloud/blocks";
import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { readClerkUser } from "../cloud/email";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { logGithubApp } from "../logging";
import { readBoundedFormData } from "../sinkUtils";
import { matchTrustedWebClientOrigin, trustedWebClientOrigins } from "../trustedOrigin";
import {
  GITHUB_APP_MAX_BODY_BYTES,
  type GithubAppClientKind,
} from "../githubApp/contract";
import { overLimit } from "../githubApp/grants";
import { deleteToken, exchangeCode, readGithubUser, type GithubTokens } from "../githubApp/oauth";
import { confirmPage, connectedPage, failurePage, maskEmail } from "../githubApp/pages";
import { randomBase64Url, randomHex, seal, sha256Base64Url, unseal } from "../githubApp/seal";
import {
  isIosClientScheme,
  parseReturnTo,
  readBody,
  redirect,
  withRetryAfter,
  type WaitUntil,
} from "../githubApp/signInHelpers";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import {
  COPILOT_GITHUB_CONFIRM_TTL_MS,
  COPILOT_GITHUB_PATHS,
  COPILOT_GITHUB_SIGN_IN_ID_PATTERN,
  COPILOT_GITHUB_SIGN_IN_LIMIT_PER_10_MIN,
  COPILOT_GITHUB_SIGN_IN_TTL_MS,
  COPILOT_GITHUB_TOKEN_LIMIT_PER_HOUR,
  type CopilotGithubSignInReadResponse,
  type CopilotGithubSignInStartResponse,
  type CopilotGithubTokenResponse,
} from "./contract";
import {
  copilotGithubRuntime,
  copilotSignInAad,
  copilotSignInTokensAad,
  listCopilotGithubAccounts,
  removeCopilotAccount,
  reuseConnectedGithubAccount,
  saveCopilotAppGrant,
  serveCopilotGithubToken,
  setCopilotAccountWhere,
  setCopilotCloudDefault,
  type CopilotGithubEnv,
  type CopilotGithubRuntime,
} from "./grants";

export type { CopilotGithubEnv } from "./grants";

type CopilotSignInRow = {
  id: string;
  state_hash: string;
  user_id: string;
  code_verifier_sealed: string;
  client_kind: GithubAppClientKind;
  return_to: string | null;
  redirect_uri: string;
  status: "pending" | "exchanging" | "confirming" | "done" | "failed" | "expired";
  result_code: string | null;
  github_login: string | null;
  github_user_id: number | null;
  tokens_sealed: string | null;
  confirm_hash: string | null;
  created_at: number;
  expires_at: number;
};

const ALLOWED_REQUEST_HEADERS = new Set(["authorization", "content-type", "x-ade-correlation-id", MACHINE_KEY_HEADER]);

export function isCopilotGithubRequest(url: URL): boolean {
  return url.pathname === COPILOT_GITHUB_PATHS.root || url.pathname.startsWith(`${COPILOT_GITHUB_PATHS.root}/`);
}

function withCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-expose-headers", "retry-after");
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

type Route =
  | { kind: "accounts" }
  | { kind: "defaultCloud" }
  | { kind: "reuseGithub" }
  | { kind: "accountWhere"; githubUserId: number }
  | { kind: "accountDelete"; githubUserId: number }
  | { kind: "signIn" }
  | { kind: "signInRead"; id: string }
  | { kind: "token" }
  | { kind: "callback" };

function parsePositiveInt(raw: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function matchRoute(path: string, method: string): Route | null {
  if (path === COPILOT_GITHUB_PATHS.callback) return { kind: "callback" };
  if (path === COPILOT_GITHUB_PATHS.defaultCloud) return { kind: "defaultCloud" };
  if (path === COPILOT_GITHUB_PATHS.accounts) return { kind: "accounts" };
  if (path === COPILOT_GITHUB_PATHS.reuseGithub) return { kind: "reuseGithub" };
  if (path === COPILOT_GITHUB_PATHS.signIn) return { kind: "signIn" };
  if (path === COPILOT_GITHUB_PATHS.token) return { kind: "token" };
  if (path.startsWith(`${COPILOT_GITHUB_PATHS.signIn}/`)) {
    const id = path.slice(COPILOT_GITHUB_PATHS.signIn.length + 1);
    return id && !id.includes("/") ? { kind: "signInRead", id } : null;
  }
  if (path.startsWith(`${COPILOT_GITHUB_PATHS.accounts}/`)) {
    const rest = path.slice(COPILOT_GITHUB_PATHS.accounts.length + 1).split("/");
    const githubUserId = parsePositiveInt(rest[0] ?? "");
    if (!githubUserId) return null;
    if (rest.length === 2 && rest[1] === "where") return { kind: "accountWhere", githubUserId };
    if (rest.length === 1 && (method === "DELETE" || method === "OPTIONS")) return { kind: "accountDelete", githubUserId };
  }
  return null;
}

function methodsFor(route: Route): string[] {
  switch (route.kind) {
    case "accounts":
    case "signInRead":
      return ["GET"];
    case "defaultCloud":
    case "accountWhere":
      return ["PUT"];
    case "accountDelete":
      return ["DELETE"];
    case "callback":
      return ["GET", "POST"];
    default:
      return ["POST"];
  }
}

function extractIosScheme(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw.trim());
  const scheme = match?.[1]?.toLowerCase() ?? null;
  return scheme && isIosClientScheme(scheme) ? scheme : null;
}

function clientReturnUrl(row: CopilotSignInRow, status: string, extra: Record<string, string> = {}): string | null {
  if (row.client_kind === "web" && row.return_to) {
    const target = new URL(row.return_to);
    target.searchParams.set("copilotSignIn", row.id);
    target.searchParams.set("status", status);
    for (const [k, v] of Object.entries(extra)) target.searchParams.set(k, v);
    return target.toString();
  }
  if (row.client_kind === "ios") {
    const scheme = extractIosScheme(row.return_to) ?? "ade";
    const params = new URLSearchParams({ signInId: row.id, status, ...extra });
    return `${scheme}://github/copilot?${params.toString()}`;
  }
  return null;
}

async function finishCopilotSignIn(
  db: D1Database,
  row: CopilotSignInRow,
  status: "done" | "failed" | "expired",
  resultCode: string | null,
  extra: { githubLogin?: string | null; githubUserId?: number | null } = {},
): Promise<void> {
  await db.prepare(`
    update copilot_github_sign_ins
       set status = ?, result_code = ?, tokens_sealed = null, confirm_hash = null,
           github_login = coalesce(?, github_login), github_user_id = coalesce(?, github_user_id)
     where id = ?
  `).bind(status, resultCode, extra.githubLogin ?? null, extra.githubUserId ?? null, row.id).run();
}

async function startSignIn(
  request: Request,
  env: CopilotGithubEnv,
  userId: string,
): Promise<Response> {
  const rt = await copilotGithubRuntime(env);
  if (!rt) return fail("copilot_github_not_configured", "DAEX for Copilot sign-in is not configured on this server yet.", 503);
  const now = Date.now();
  const wait = await overLimit(rt.db, userId, "copilot_sign_in", COPILOT_GITHUB_SIGN_IN_LIMIT_PER_10_MIN, 10 * 60_000, now);
  if (wait) return withRetryAfter(fail("rate_limited", "Too many Copilot sign-ins. Wait a moment and try again.", 429), wait);
  const body = await readBody(request);
  if (!body || body === "too_large") return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const client = body.client;
  if (client !== "desktop" && client !== "web" && client !== "ios" && client !== "cli") {
    return fail("bad_request", "Missing or unknown client kind.", 400);
  }
  let returnTo: string | null = null;
  if (client === "web") {
    const parsed = parseReturnTo(body.returnTo, trustedWebClientOrigins(env));
    if (parsed === false || parsed === null) return fail("bad_request", "The return address is not allowed.", 400);
    returnTo = parsed;
  } else if (client === "ios" && typeof body.returnTo === "string" && body.returnTo.trim()) {
    const scheme = extractIosScheme(body.returnTo.trim());
    if (!scheme) return fail("bad_request", "The return address is not allowed.", 400);
    returnTo = `${scheme}://`;
  }
  const url = new URL(request.url);
  const redirectUri = `${url.origin}${COPILOT_GITHUB_PATHS.callback}`;
  const signInId = `gc_${randomHex(16)}`;
  const state = randomBase64Url(32);
  const stateHash = await sha256Hex(state);
  const verifier = randomBase64Url(32);
  const challenge = await sha256Base64Url(verifier);
  const verifierSealed = await seal(rt.key, verifier, copilotSignInAad(signInId, userId));
  const expiresAt = now + COPILOT_GITHUB_SIGN_IN_TTL_MS;

  await rt.db.prepare(`
    insert into copilot_github_sign_ins (
      id, state_hash, user_id, code_verifier_sealed, client_kind, return_to, redirect_uri,
      status, created_at, expires_at
    ) values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).bind(signInId, stateHash, userId, verifierSealed, client, returnTo, redirectUri, now, expiresAt).run();

  const authorize = new URL(`${rt.config.webBase}/login/oauth/authorize`);
  authorize.searchParams.set("client_id", rt.config.clientId);
  authorize.searchParams.set("redirect_uri", redirectUri);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");

  const payload: CopilotGithubSignInStartResponse = {
    signInId,
    authorizeUrl: authorize.toString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
  return json(payload);
}

async function readSignIn(env: CopilotGithubEnv, userId: string, signInId: string): Promise<Response> {
  if (!COPILOT_GITHUB_SIGN_IN_ID_PATTERN.test(signInId)) {
    return fail("not_found", "Sign-in not found.", 404);
  }
  const row = await env.DB.prepare(
    "select * from copilot_github_sign_ins where id = ? and user_id = ?",
  ).bind(signInId, userId).first<CopilotSignInRow>();
  if (!row) return fail("not_found", "Sign-in not found.", 404);
  const status = row.status === "pending" && row.expires_at <= Date.now() ? "expired" : row.status;
  const payload: CopilotGithubSignInReadResponse = {
    signInId: row.id,
    status,
    resultCode: row.result_code,
    githubLogin: row.github_login,
    githubUserId: row.github_user_id,
  };
  return json(payload);
}

async function completeCallbackSave(
  request: Request,
  env: CopilotGithubEnv,
  rt: CopilotGithubRuntime,
  row: CopilotSignInRow,
  user: { id: number; login: string },
  tokens: GithubTokens,
  adeAccount: string | null,
): Promise<Response> {
  const redirectStatus = row.status === "confirming" ? 303 : 302;
  // Recheck account/identity block status at completion so an account blocked
  // while Copilot OAuth was pending cannot save credentials or revoke prior tokens.
  let blocked = false;
  let lookupUnavailable = false;
  try {
    blocked = await isCloudBlockedForRequest(env as CopilotGithubEnv & CloudEnv, row.user_id, request);
  } catch (error) {
    if (error instanceof BlockLookupUnavailable) {
      reportCloudFailure("copilot_github.block_lookup_unavailable", { surface: "worker", component: "copilot-github" });
      lookupUnavailable = true;
    } else {
      throw error;
    }
  }
  if (blocked || lookupUnavailable) {
    await deleteToken(rt.config, tokens.accessToken);
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    const target = clientReturnUrl(row, "error");
    return target ? redirect(target, redirectStatus) : failurePage(blocked ? "refused" : "error");
  }
  const { previousAccessToken } = await saveCopilotAppGrant(rt, row.user_id, user, tokens);
  await finishCopilotSignIn(rt.db, row, "done", "ok", { githubLogin: user.login, githubUserId: user.id });
  if (previousAccessToken && previousAccessToken !== tokens.accessToken) {
    await deleteToken(rt.config, previousAccessToken);
  }
  const target = clientReturnUrl(row, "ok", { login: user.login });
  if (target) return redirect(target, redirectStatus);
  return connectedPage({ githubLogin: user.login, adeAccount }, null, false, "copilot");
}

async function handleCallbackGet(request: Request, env: CopilotGithubEnv, url: URL): Promise<Response> {
  const rt = await copilotGithubRuntime(env);
  if (!rt) return failurePage("not_configured");
  const state = url.searchParams.get("state") ?? "";
  if (!state || state.length > 128) return failurePage("used");
  const stateHash = await sha256Hex(state);
  const row = await rt.db.prepare("select * from copilot_github_sign_ins where state_hash = ?").bind(stateHash).first<CopilotSignInRow>();
  if (!row) return failurePage("used");
  const now = Date.now();
  if (row.status === "expired" || (row.status === "pending" && row.expires_at <= now)) {
    await finishCopilotSignIn(rt.db, row, "expired", null);
    const target = clientReturnUrl(row, "expired");
    return target ? redirect(target) : failurePage("expired");
  }
  const claim = await rt.db.prepare(
    "update copilot_github_sign_ins set status = 'exchanging' where id = ? and status = 'pending' and expires_at > ?",
  ).bind(row.id, now).run();
  if ((claim.meta?.changes ?? 0) !== 1) return failurePage("used");

  const githubError = url.searchParams.get("error");
  if (githubError) {
    const code = githubError === "access_denied" ? "denied" : "error";
    await finishCopilotSignIn(rt.db, row, "failed", code);
    const target = clientReturnUrl(row, code);
    return target ? redirect(target) : failurePage(code === "denied" ? "denied" : "refused");
  }
  const code = url.searchParams.get("code") ?? "";
  const redirectUri = `${url.origin}${COPILOT_GITHUB_PATHS.callback}`;
  if (!code || code.length > 256 || !constantTimeEqual(redirectUri, row.redirect_uri)) {
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    const target = clientReturnUrl(row, "error");
    return target ? redirect(target) : failurePage("refused");
  }
  let verifier: string;
  try {
    verifier = await unseal(rt.key, row.code_verifier_sealed, copilotSignInAad(row.id, row.user_id));
  } catch {
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    return failurePage("error");
  }
  const exchanged = await exchangeCode(rt.config, { code, redirectUri: row.redirect_uri, codeVerifier: verifier }, Date.now());
  if (!exchanged.ok) {
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    const target = clientReturnUrl(row, "error");
    return target ? redirect(target) : failurePage("error");
  }
  const userRes = await readGithubUser(rt.config, exchanged.tokens.accessToken);
  if (!userRes.ok) {
    await deleteToken(rt.config, exchanged.tokens.accessToken);
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    const target = clientReturnUrl(row, "error");
    return target ? redirect(target) : failurePage("error");
  }
  const clerk = await readClerkUser(env, row.user_id).catch(() => null);
  const adeAccount = clerk?.email ? maskEmail(clerk.email) : null;
  // Auto-confirm when Clerk already verified this exact GitHub user for the DAEX account.
  if (clerk?.githubAccount != null && clerk.githubAccount.id === userRes.user.id) {
    return completeCallbackSave(request, env, rt, row, userRes.user, exchanged.tokens, adeAccount);
  }
  const confirmSecret = randomBase64Url(24);
  const confirmHash = await sha256Hex(confirmSecret);
  const tokensSealed = await seal(rt.key, JSON.stringify(exchanged.tokens), copilotSignInTokensAad(row.id, row.user_id));
  const held = await rt.db.prepare(`
    update copilot_github_sign_ins
       set status = 'confirming', github_login = ?, github_user_id = ?,
           tokens_sealed = ?, confirm_hash = ?, expires_at = ?
     where id = ? and status = 'exchanging'
  `).bind(userRes.user.login, userRes.user.id, tokensSealed, confirmHash, Date.now() + COPILOT_GITHUB_CONFIRM_TTL_MS, row.id).run();

  if (held.meta.changes !== 1) {
    await deleteToken(rt.config, exchanged.tokens.accessToken);
    return failurePage("used");
  }
  const returnTarget = row.client_kind === "web" && row.return_to
    ? new URL(row.return_to).origin
    : row.client_kind === "ios"
      ? `${extractIosScheme(row.return_to) ?? "ade"}:`
      : null;

  return confirmPage({
    identity: { githubLogin: userRes.user.login, adeAccount },
    replacedLogin: null,
    action: COPILOT_GITHUB_PATHS.callback,
    use: "copilot",
    signInId: row.id,
    confirm: confirmSecret,
    returnTarget,
  });
}

async function handleCallbackPost(request: Request, env: CopilotGithubEnv): Promise<Response> {
  const rt = await copilotGithubRuntime(env);
  if (!rt) return failurePage("not_configured");
  const form = await readBoundedFormData(request, GITHUB_APP_MAX_BODY_BYTES);
  if (!form) return failurePage("error");
  const signInId = String(form.get("signIn") ?? "").trim();
  const confirm = String(form.get("confirm") ?? "").trim();
  const choice = String(form.get("choice") ?? "").trim();
  if (!COPILOT_GITHUB_SIGN_IN_ID_PATTERN.test(signInId) || !confirm) return failurePage("used");
  const row = await rt.db.prepare("select * from copilot_github_sign_ins where id = ?").bind(signInId).first<CopilotSignInRow>();
  if (!row || row.status !== "confirming" || !row.confirm_hash || !row.tokens_sealed || !row.github_user_id || !row.github_login) {
    return failurePage("used");
  }
  const hash = await sha256Hex(confirm);
  if (!constantTimeEqual(hash, row.confirm_hash)) return failurePage("used");
  // Claim once, including cancel and expiry. Only the winner may save or revoke.
  const claim = await rt.db.prepare(`
    update copilot_github_sign_ins set status = 'exchanging', confirm_hash = null
    where id = ? and status = 'confirming' and confirm_hash = ?
  `).bind(row.id, hash).run();
  if (claim.meta.changes !== 1) return failurePage("used");
  let tokens: GithubTokens;
  try {
    tokens = JSON.parse(await unseal(rt.key, row.tokens_sealed, copilotSignInTokensAad(row.id, row.user_id))) as GithubTokens;
  } catch {
    await finishCopilotSignIn(rt.db, row, "failed", "error");
    return failurePage("error");
  }
  const expired = row.expires_at <= Date.now();
  if (expired || choice !== "connect") {
    const code = expired ? "expired" : "denied";
    const revoked = await deleteToken(rt.config, tokens.accessToken);
    // Keep the sealed copy for the cleanup job if GitHub is unavailable.
    await rt.db.prepare(`
      update copilot_github_sign_ins set status = ?, result_code = ?, tokens_sealed = ?
      where id = ? and status = 'exchanging'
    `).bind(expired ? "expired" : "failed", expired ? null : "denied", revoked ? null : row.tokens_sealed, row.id).run();
    const target = clientReturnUrl(row, code);
    return target ? redirect(target, 303) : failurePage(code);
  }
  const clerk = await readClerkUser(env, row.user_id).catch(() => null);
  const adeAccount = clerk?.email ? maskEmail(clerk.email) : null;
  return completeCallbackSave(request, env, rt, row, { id: row.github_user_id, login: row.github_login }, tokens, adeAccount);
}

/** An enrolled computer cannot change its billing or scope identity in the request body. */
async function copilotTokenCaller(
  request: Request, db: D1Database, userId: string, body: Record<string, unknown>,
): Promise<{ machineKey?: string; isCloud: boolean } | null> {
  const headerKey = requestMachineKey(request);
  if (!headerKey) {
    if (request.headers.has(MACHINE_KEY_HEADER)) return null;
    return { machineKey: typeof body.machineKey === "string" ? body.machineKey.trim() || undefined : undefined, isCloud: body.isCloud === true };
  }
  if (body.machineKey !== undefined && body.machineKey !== headerKey) return null;
  const registered = async (sql: string) => {
    try {
      return Boolean(await db.prepare(sql).bind(userId, headerKey).first());
    } catch (error) {
      // Small test directories may omit a registry. Operational errors must propagate.
      if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return false;
      throw error;
    }
  };
  if (await registered("select 1 from cloud_computers where user_id = ? and machine_key = ? and deleted_at is null limit 1")) {
    return { machineKey: headerKey, isCloud: true };
  }
  if (body.isCloud === true && await registered("select 1 from machines where user_id = ? and machine_key = ? limit 1")) return null;
  return { machineKey: headerKey, isCloud: body.isCloud === true };
}

export async function handleCopilotGithubRequest(
  request: Request,
  env: CopilotGithubEnv,
  _waitUntil?: WaitUntil,
): Promise<Response> {
  const url = new URL(request.url);
  const route = matchRoute(url.pathname, request.method);
  if (!route) return fail("not_found", "That was not found.", 404);

  if (route.kind === "callback") {
    if (request.method === "GET") return handleCallbackGet(request, env, url);
    if (request.method === "POST") return handleCallbackPost(request, env);
    return fail("method_not_allowed", "Method not allowed.", 405);
  }

  const origin = request.headers.get("origin");
  const corsOrigin = origin ? matchTrustedWebClientOrigin(origin, env) : null;
  if (origin && !corsOrigin) return fail("forbidden", "Origin not allowed.", 403);
  const allowed = methodsFor(route);

  if (request.method === "OPTIONS") {
    const requested = request.headers.get("access-control-request-headers");
    if (requested) {
      const names = requested.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
      if (names.some((h) => !ALLOWED_REQUEST_HEADERS.has(h))) return fail("forbidden", "Header not allowed.", 403);
    }
    const headers = new Headers({
      "access-control-allow-methods": [...allowed, "OPTIONS"].join(", "),
      "access-control-allow-headers": [...ALLOWED_REQUEST_HEADERS].join(", "),
      "access-control-max-age": "86400",
    });
    const res = new Response(null, { status: 204, headers });
    return corsOrigin ? withCors(res, corsOrigin) : res;
  }

  if (!allowed.includes(request.method)) {
    const res = fail("method_not_allowed", "Method not allowed.", 405);
    return corsOrigin ? withCors(res, corsOrigin) : res;
  }

  const auth = await authenticate(request, env);
  if (!auth.ok) {
    const res = fail("unauthorized", "Sign in to DAEX first.", 401);
    return corsOrigin ? withCors(res, corsOrigin) : res;
  }
  const signedOut = await refuseSignedOutMachine(request, auth.userId, env, auth.tokenIssuedAtMs !== undefined ? { tokenIssuedAtMs: auth.tokenIssuedAtMs } : undefined);
  if (signedOut) return corsOrigin ? withCors(signedOut, corsOrigin) : signedOut;
  const userId = auth.userId;

  // Keep read-only account listing and self-disconnect open; block token minting, OAuth sign-ins, and mutations.
  if (route.kind !== "accounts" && route.kind !== "accountDelete") {
    try {
      if (await isCloudBlockedForRequest(env as CopilotGithubEnv & CloudEnv, userId, request)) {
        const res = accountBlocked();
        return corsOrigin ? withCors(res, corsOrigin) : res;
      }
    } catch (error) {
      if (error instanceof BlockLookupUnavailable) {
        reportCloudFailure("copilot_github.block_lookup_unavailable", { surface: "worker", component: "copilot-github" });
        const res = fail("unavailable", "DAEX can't check your account right now. Try again soon.", 503);
        return corsOrigin ? withCors(res, corsOrigin) : res;
      }
      throw error;
    }
  }

  let response: Response;
  try {
    if (route.kind === "accounts") {
      const machineKey = url.searchParams.get("machineKey")?.trim() || null;
      const isCloud = url.searchParams.get("isCloud") === "1";
      response = json(await listCopilotGithubAccounts(env, userId, { machineKey, isCloud }));
    } else if (route.kind === "defaultCloud") {
      const body = await readBody(request);
      const id = body && body !== "too_large" ? body.githubUserId : undefined;
      if (id !== null && (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)) {
        response = fail("bad_request", "Choose a Copilot GitHub account or clear the default.", 400);
      } else {
        const listed = await listCopilotGithubAccounts(env, userId, { isCloud: true });
        const account = listed.accounts.find((entry) => entry.githubUserId === id);
        if (id !== null && !account) {
          response = fail("not_found", "That Copilot GitHub account was not found.", 404);
        } else if (account && account.state !== "active") {
          response = fail("needs_reauth", "Sign in to this GitHub Copilot account again.", 409);
        } else if (account && !account.availableOnCloud) {
          response = fail("scope_excluded", "Enable this Copilot account on DAEX Cloud first.", 403);
        } else {
          await setCopilotCloudDefault(env.DB, userId, id);
          response = json({ ...listed, defaultCloudGithubUserId: id });
        }
      }
    } else if (route.kind === "reuseGithub") {
      const result = await reuseConnectedGithubAccount(env, userId);
      if (!result.ok) {
        response = fail(result.code, result.code === "not_connected"
          ? "Connect GitHub in Settings › Integrations first."
          : "Your GitHub connection needs to be signed in again.", 409);
      } else {
        response = json(await listCopilotGithubAccounts(env, userId));
      }
    } else if (route.kind === "signIn") {
      response = await startSignIn(request, env, userId);
    } else if (route.kind === "signInRead") {
      response = await readSignIn(env, userId, route.id);
    } else if (route.kind === "accountWhere") {
      const body = await readBody(request);
      if (!body || body === "too_large") {
        response = fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
      } else {
        const change = parseCopilotWhereChange(body);
        const result = change ? await setCopilotAccountWhere(env, userId, route.githubUserId, change) : "invalid";
        if (result === "invalid") {
          response = fail("bad_request", "Choose which computers can use this Copilot account.", 400);
        } else if (result === "conflict") {
          response = fail("conflict", "This account changed on another computer. Try again.", 409);
        } else {
          response = result
            ? json(await listCopilotGithubAccounts(env, userId))
            : fail("not_found", "That Copilot GitHub account was not found.", 404);
        }
      }
    } else if (route.kind === "accountDelete") {
      const result = await removeCopilotAccount(env, userId, route.githubUserId);
      response = result.removed
        ? json({ ...(await listCopilotGithubAccounts(env, userId)), revokedAtGitHub: result.revokedAtGitHub })
        : fail("not_found", "That Copilot GitHub account was not found.", 404);
    } else {
      // POST /github/copilot/token
      const now = Date.now();
      const wait = await overLimit(env.DB, userId, "copilot_token", COPILOT_GITHUB_TOKEN_LIMIT_PER_HOUR, 60 * 60_000, now);
      if (wait) {
        response = withRetryAfter(fail("rate_limited", "Too many Copilot token requests.", 429), wait);
      } else {
        const body = await readBody(request);
        if (!body || body === "too_large") {
          response = fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
        } else {
          const githubUserId = typeof body.githubUserId === "number" && Number.isSafeInteger(body.githubUserId) && body.githubUserId > 0
            ? body.githubUserId
            : undefined;
          const caller = await copilotTokenCaller(request, env.DB, userId, body);
          const rejectedSha256 = typeof body.rejectedSha256 === "string" && /^[0-9a-f]{64}$/i.test(body.rejectedSha256)
            ? body.rejectedSha256.toLowerCase()
            : undefined;
          const purpose = body.purpose === "existing_chat" ? "existing_chat" : "new_chat";
          const outcome = caller
            ? await serveCopilotGithubToken(env, userId, { githubUserId, ...caller, rejectedSha256, purpose }, now)
            : { kind: "scope_excluded" as const };
          if (outcome.kind === "token") {
            const payload: CopilotGithubTokenResponse = {
              accessToken: outcome.token.accessToken,
              expiresAt: new Date(outcome.token.expiresAt).toISOString(),
              useForSec: outcome.token.useForSec,
              githubLogin: outcome.token.githubLogin,
              githubUserId: outcome.token.githubUserId,
              source: outcome.token.source,
              generation: outcome.token.generation,
              ...(outcome.token.verified ? { verified: true } : {}),
              ...(outcome.token.degraded ? { degraded: true } : {}),
            };
            response = json(payload);
          } else if (outcome.kind === "not_connected") {
            response = fail("not_connected", "No GitHub Copilot account is connected.", 404);
          } else if (outcome.kind === "scope_excluded") {
            response = fail("scope_excluded", "This Copilot GitHub account is not enabled on this computer.", 403);
          } else if (outcome.kind === "needs_reauth") {
            response = fail("needs_reauth", "Sign in to this GitHub Copilot account again.", 401);
          } else if (outcome.kind === "not_configured") {
            response = fail("copilot_github_not_configured", "DAEX for Copilot is not configured on this server.", 503);
          } else if (outcome.kind === "renewing") {
            response = withRetryAfter(fail("renewing", "Refreshing your Copilot token. Try again in a moment.", 503), outcome.retryAfterSec);
          } else {
            response = withRetryAfter(fail("github_unavailable", "GitHub did not answer in time. Try again soon.", 503), outcome.retryAfterSec);
          }
        }
      }
    }
  } catch (error) {
    logGithubApp({ app: "copilot", event: "github_app.sign_in_failed", userId, kind: error instanceof Error ? error.name : "unknown" });
    throw error;
  }

  return corsOrigin ? withCors(response, corsOrigin) : response;
}

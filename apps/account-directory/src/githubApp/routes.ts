import { authenticate } from "../callerToken";
import { refuseSignedOutMachine } from "../machineGrants";
import { accountBlocked, BlockLookupUnavailable, isCloudBlockedForRequest } from "../cloud/blocks";
import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { readClerkUser, type ClerkUserFacts } from "../cloud/email";
import { logGithubApp } from "../logging";
import { reportOperationalFailure } from "../operationalFailures";
import { readBoundedFormData } from "../sinkUtils";
import { matchTrustedWebClientOrigin, trustedWebClientOrigins } from "../trustedOrigin";
import {
  GITHUB_APP_ADOPT_LIMIT_PER_HOUR,
  GITHUB_APP_CONFIRM_TTL_MS,
  GITHUB_APP_MAX_BODY_BYTES,
  GITHUB_APP_PATHS,
  GITHUB_APP_RETIRE_LIMIT_PER_HOUR,
  GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN,
  GITHUB_APP_SIGN_IN_TTL_MS,
  GITHUB_APP_TOKEN_LIMIT_PER_HOUR,
  UPSTREAM_GITHUB_CALLBACK_PATH,
  isGithubAppSetupAction,
  type GithubAppAdoptResponse,
  type GithubAppClientKind,
  type GithubAppConnectMode,
  type GithubAppDisconnectResponse,
  type GithubAppSignInReadResponse,
  type GithubAppSetupAction,
  type GithubAppSignInStartResponse,
  type GithubAppStatusResponse,
  type GithubAppTokenResponse,
} from "./contract";
import {
  deletePreviousToken,
  githubAppRuntime,
  loadGrant,
  logSignInApp,
  overLimit,
  removeGrant,
  saveGrant,
  serveToken,
  DAEX_GITHUB_APP,
  UPSTREAM_GITHUB_APP,
  type GithubAppEnv,
  type GithubAppRuntime,
  type GithubSignInApp,
} from "./grants";
import { recordGithubAccountCreated } from "../cloud/freePlanGithub";
import { reportCloudFailure, reportOutage, type CloudEnv } from "../cloud/store";
import { captureGithubAppConnect, captureUpstreamTask, type GithubAppConnectEvent } from "../cloud/analytics";
import { checkToken, countUserInstallations, deleteToken, exchangeCode, readGithubUser, refreshTokens, type GithubTokenResult, type GithubTokens, type GithubUser } from "./oauth";
import { finishAccountAuthCallback, handleAccountAuthRedeem, handleAccountAuthStart } from "./accountAuthRoutes";
import { confirmPage, connectedPage, failurePage, githubBusyRetryPage, installRequestedPage, installedPage, maskEmail, type FailureKind } from "./pages";
import { randomBase64Url, randomHex, seal, signInAad, signInTokensAad, unseal } from "./seal";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import {
  badRequest,
  buildAuthorizeUrl,
  clientReturn,
  failureResponse,
  finishSignIn,
  githubUnavailable,
  installCallbackOrigin,
  iosSchemeOf,
  isIosClientScheme,
  parseReturnTo,
  rateLimited,
  readBody,
  redirect,
  withRetryAfter,
  type SignInRow,
  type WaitUntil,
} from "./signInHelpers";

export type { GithubAppEnv } from "./grants";

/**
 * The ADE GitHub App sign-in that belongs to the account (README, "GitHub
 * App sign-in"; tables in migration 0031; shapes in `contract.ts`).
 *
 * Every bearer route reads only the caller's own grant (`user_id` in every
 * statement). The refresh token and the client secret never leave this
 * Worker: no response, log line or error carries either. Clients get the
 * access token only.
 */

const PREFIX = GITHUB_APP_PATHS.root;

export function isGithubAppRequest(url: URL): boolean {
  return url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`) || url.pathname === UPSTREAM_GITHUB_CALLBACK_PATH;
}

type Route =
  | { kind: "signIn" }
  | { kind: "signInRead"; id: string }
  | { kind: "authStart" }
  | { kind: "authRedeem" }
  | { kind: "token" }
  | { kind: "status" }
  | { kind: "grant" }
  | { kind: "adopt" }
  | { kind: "retire" }
  | { kind: "installed" };

function matchRoute(path: string): Route | null {
  switch (path) {
    case GITHUB_APP_PATHS.signIn: return { kind: "signIn" };
    case GITHUB_APP_PATHS.authStart: return { kind: "authStart" };
    case GITHUB_APP_PATHS.authRedeem: return { kind: "authRedeem" };
    case GITHUB_APP_PATHS.token: return { kind: "token" };
    case GITHUB_APP_PATHS.status: return { kind: "status" };
    case GITHUB_APP_PATHS.grant: return { kind: "grant" };
    case GITHUB_APP_PATHS.adopt: return { kind: "adopt" };
    case GITHUB_APP_PATHS.retire: return { kind: "retire" };
    case GITHUB_APP_PATHS.installed: return { kind: "installed" };
  }
  if (path.startsWith(`${GITHUB_APP_PATHS.signIn}/`)) {
    const id = path.slice(GITHUB_APP_PATHS.signIn.length + 1);
    return id && !id.includes("/") ? { kind: "signInRead", id } : null;
  }
  return null;
}

function methodsFor(route: Route): string[] {
  switch (route.kind) {
    case "signInRead":
    case "status":
    case "installed":
      return ["GET"];
    case "grant":
      return ["DELETE"];
    default:
      return ["POST"];
  }
}

/** GitHub's way back to either sign-in: a browser page, with no bearer and no CORS. It also takes the confirm form's POST. */
const callbackApp = (path: string): GithubSignInApp | null => [DAEX_GITHUB_APP, UPSTREAM_GITHUB_APP].find((app) => app.callbackPath === path) ?? null;

/** Machines only: a browser origin may never call these. */
const isMachineOnly = (route: Route | null): boolean => route?.kind === "adopt" || route?.kind === "retire";

const ALLOWED_REQUEST_HEADERS = new Set(["authorization", "content-type", "x-ade-correlation-id"]);

function withCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-expose-headers", "retry-after");
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const notFound = () => fail("not_found", "That was not found.", 404);
const notConfigured = () => fail("github_app_not_configured", "GitHub sign-in through DAEX is not set up on this server yet.", 503);

/**
 * CORS is the directory's rule: only the hosted web client's exact origin,
 * never `*`; a native caller sends no Origin. `adopt` and `retire` are for
 * machines only. A refused origin is answered before the token or D1 is
 * touched. The two pages take no CORS at all.
 */
export async function handleGithubAppRequest(request: Request, env: GithubAppEnv, waitUntil?: WaitUntil): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const app = callbackApp(path);
  if (app) {
    // Not HEAD: the GET spends the state and exchanges the code.
    if (request.method === "GET") return handleCallback(request, env, app, url, waitUntil);
    if (request.method === "POST") return handleConfirm(request, env, app, waitUntil);
    return notFound();
  }
  const route = matchRoute(path);
  if (route?.kind === "installed") return request.method === "GET" || request.method === "HEAD" ? installedPage() : notFound();

  const requestOrigin = request.headers.get("origin");
  const corsOrigin = route && !isMachineOnly(route)
    ? matchTrustedWebClientOrigin(requestOrigin, env)
    : null;

  if (request.method === "OPTIONS") {
    if (!route) return notFound();
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't call DAEX's GitHub sign-in.", 403);
    const methods = methodsFor(route);
    const wanted = request.headers.get("access-control-request-method")?.toUpperCase() ?? "";
    if (!methods.includes(wanted)) return fail("bad_request", "That method isn't allowed here.", 405);
    const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "")
      .split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
    if (requestedHeaders.some((header) => !ALLOWED_REQUEST_HEADERS.has(header))) {
      return fail("origin_not_allowed", "Those headers aren't allowed.", 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization, content-type, x-ade-correlation-id",
        "access-control-allow-methods": `${methods.join(", ")}, OPTIONS`,
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (requestOrigin && !corsOrigin) return fail("origin_not_allowed", "This origin can't call DAEX's GitHub sign-in.", 403);

  const response = await routeRequest(request, env, route, waitUntil);
  return corsOrigin ? withCors(response, corsOrigin) : response;
}

async function routeRequest(request: Request, env: GithubAppEnv, route: Route | null, waitUntil?: WaitUntil): Promise<Response> {
  if (!route || !methodsFor(route).includes(request.method)) return notFound();
  if (route.kind === "authStart" || route.kind === "authRedeem") {
    const rt = await githubAppRuntime(env);
    if (!rt || !env.CLERK_SECRET_KEY?.trim()) return notConfigured();
    const now = Date.now();
    return route.kind === "authStart"
      ? handleAccountAuthStart(request, env, rt, now)
      : handleAccountAuthRedeem(request, env, rt, now, waitUntil);
  }
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return caller.reason === "authentication unavailable"
      ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
      : fail("unauthorized", "Sign in to DAEX to connect GitHub.", 401);
  }
  // A computer removed from the account (its key in `X-ADE-Machine-Key`) is
  // signed out here too, and these routes hand out GitHub credentials, so they
  // want a token issued after the account's latest removal.
  const signedOut = await refuseSignedOutMachine(request, caller.userId, env, { tokenIssuedAtMs: caller.tokenIssuedAtMs });
  if (signedOut) return signedOut;
  // Keep status reads and self-disconnect open; block credential minting and OAuth flows for blocked accounts.
  if (route.kind !== "status" && route.kind !== "grant") {
    try {
      if (await isCloudBlockedForRequest(env as GithubAppEnv & CloudEnv, caller.userId, request)) {
        return accountBlocked();
      }
    } catch (error) {
      if (error instanceof BlockLookupUnavailable) {
        reportCloudFailure("github_app.block_lookup_unavailable", { surface: "worker", component: "github-app" });
        return fail("unavailable", "DAEX can't check your account right now. Try again soon.", 503);
      }
      throw error;
    }
  }
  const rt = await githubAppRuntime(env);
  if (!rt) return notConfigured();
  const userId = caller.userId;
  const now = Date.now();
  switch (route.kind) {
    case "signIn": return handleSignInStart(request, env, rt, userId, now, waitUntil);
    case "signInRead": return handleSignInRead(rt, userId, route.id, now);
    case "token": return handleToken(request, rt, userId, now);
    case "status": return handleStatus(rt, userId);
    case "grant": return handleDisconnect(rt, userId, now);
    case "adopt": return handleAdopt(request, rt, userId, now, waitUntil);
    case "retire": return handleRetire(request, rt, userId, now);
    default: return notFound();
  }
}

// ---------------------------------------------------------------------------
// Input

const CLIENT_KINDS = new Set<GithubAppClientKind>(["desktop", "web", "ios", "cli"]);
/** A GitHub token as GitHub prints it: no spaces, a sane length. */
const TOKEN_SHAPE = /^[A-Za-z0-9_.~+/=-]{20,512}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** ISO text or epoch ms, as the desktop record or a newer client sends it. */
function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sign-in

async function handleSignInStart(request: Request, env: GithubAppEnv, rt: GithubAppRuntime, userId: string, now: number, waitUntil?: WaitUntil): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const client = typeof body.client === "string" && CLIENT_KINDS.has(body.client as GithubAppClientKind) ? body.client as GithubAppClientKind : null;
  if (!client) return badRequest("Say which DAEX app is signing in: desktop, web, ios or cli.");
  let returnTo: string | null = null;
  if (client === "web") {
    const parsed = parseReturnTo(body.returnTo, trustedWebClientOrigins(env));
    if (parsed === false) return badRequest("The return address must be a page of the DAEX web app.");
    returnTo = parsed;
  }
  if (client === "ios") {
    // The phone's link scheme: the Beta app registers `ade-beta`, not `ade`. Strictly
    // these two; a phone that says nothing keeps `ade`. Kept in `return_to`, which a
    // phone's row never used, so no new column.
    if (body.clientScheme !== undefined && body.clientScheme !== null && !isIosClientScheme(body.clientScheme)) {
      return badRequest("The client scheme must be ade or ade-beta.");
    }
    returnTo = body.clientScheme === "ade-beta" ? "ade-beta" : null;
  }
  // No mode: a client from before the install flow, which keeps the sign-in it always had.
  const requested = body.mode === undefined || body.mode === null
    ? "authorize"
    : body.mode === "auto" || body.mode === "install" || body.mode === "authorize" ? body.mode : null;
  if (!requested) return badRequest("The mode must be auto, install or authorize.");
  const wait = await overLimit(rt.db, userId, "sign_in", GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN, 10 * 60_000, now);
  if (wait) return rateLimited(wait);
  // GitHub sends its install page back to the App's FIRST callback URL, not to
  // a `redirect_uri`. A Worker that names it (`GITHUB_APP_INSTALL_CALLBACK_ORIGIN`,
  // any of its hostnames: they share this database) expects the callback there;
  // a Worker that doesn't (a dev Worker sharing the App) only signs in.
  const pickAccount = body.pickAccount === true;
  const installCallback = installCallbackOrigin(env);
  const connectMode: GithubAppConnectMode = pickAccount || !installCallback || requested === "authorize"
    ? "oauth_reauth"
    : requested === "install" ? "install_and_auth" : await autoConnectMode(rt, userId, now);

  // The callback this sign-in expects: the install page's is the App's first callback URL.
  const callbackOrigin = connectMode === "install_and_auth" && installCallback ? installCallback : new URL(request.url).origin;
  const response: GithubAppSignInStartResponse = await openSignIn(rt, { userId, client, returnTo, connectMode, requested, pickAccount, callbackOrigin, now });
  captureGithubAppConnect(env, waitUntil, userId, { step: "started", client, connectMode }, response.signInId, now);
  return json(response, 201);
}

/** Writes a sign-in that waits for GitHub, and the GitHub page that starts it. */
export async function openSignIn(
  rt: GithubAppRuntime,
  { userId, client, returnTo, connectMode, requested, pickAccount = false, callbackOrigin, now }: {
    userId: string; client: GithubAppClientKind; returnTo: string | null; connectMode: GithubAppConnectMode; requested?: string; pickAccount?: boolean; callbackOrigin: string; now: number;
  },
): Promise<GithubAppSignInStartResponse> {
  const id = `${rt.app.idPrefix}${randomHex(16)}`;
  const state = randomBase64Url(32);
  // Sealed for every row (the column is required); only a sign-in sends its challenge and verifier.
  const verifier = randomBase64Url(32);
  const redirectUri = `${callbackOrigin}${rt.app.callbackPath}`;
  const expiresAt = now + GITHUB_APP_SIGN_IN_TTL_MS;
  await rt.db.prepare(`
    insert into ${rt.app.signIns} (id, state_hash, user_id, code_verifier_sealed, client_kind, return_to, redirect_uri, status, created_at, expires_at, connect_mode)
    values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `).bind(id, await sha256Hex(state), userId, await seal(rt.key, verifier, signInAad(id, userId)), client, returnTo, redirectUri, now, expiresAt, connectMode).run();

  const authorize = await buildAuthorizeUrl(rt, { connectMode, pickAccount, state, verifier, redirectUri });
  logSignInApp(rt, { event: "github_app.sign_in_started", userId, client, connectMode, requested });
  return { signInId: id, authorizeUrl: authorize.toString(), expiresAt, connectMode };
}

/**
 * `mode: auto`. A first connect installs: the sign-in alone gives a token
 * that sees no repository until the App is installed (the "connected, then
 * 404" trap). An account whose active grant reaches no installation installs
 * too. An account whose grant needs signing in again, or that GitHub can't be
 * asked about now, only signs in again: it was connected before, and a client
 * that then finds no repositories offers GitHub's install page itself.
 */
async function autoConnectMode(rt: GithubAppRuntime, userId: string, now: number): Promise<GithubAppConnectMode> {
  const grant = await loadGrant(rt, userId);
  if (!grant) return "install_and_auth";
  if (grant.state !== "active") return "oauth_reauth";
  const outcome = await serveToken(rt, userId, { rejectedSha256: null }, now).catch((error: unknown) => {
    logSignInApp(rt, { event: "github_app.auto_mode_unknown", userId, reason: error instanceof Error ? error.name : "unknown" });
    return null;
  });
  if (outcome?.kind !== "token") return "oauth_reauth";
  const installs = await countUserInstallations(rt.config, outcome.token.accessToken);
  return installs.ok && installs.count === 0 ? "install_and_auth" : "oauth_reauth";
}

/** `returned` and `connected` for a sign-in row: closed values only (`cloud/analytics.ts`). */
function captureConnectStep(
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  waitUntil: WaitUntil | undefined,
  row: SignInRow,
  step: "returned" | "connected",
  status?: GithubAppConnectEvent["status"],
): void {
  if (rt.app.name === "upstream") {
    if (step === "connected") captureUpstreamTask(env, waitUntil, row.user_id, "github_connected", row.id, Date.now());
    return;
  }
  // 1-step account_auth has a placeholder `anon:gs_*` user_id until redeem;
  // avoid creating unjoinable phantom PostHog person profiles.
  if (row.flow_kind === "account_auth") return;
  captureGithubAppConnect(env, waitUntil, row.user_id, {
    step,
    client: row.client_kind,
    connectMode: row.connect_mode,
    status,
    setupAction: row.setup_action,
  }, row.id, Date.now());
}

const parseSetupAction = (raw: string | null): GithubAppSetupAction | null => (isGithubAppSetupAction(raw) ? raw : null);

async function handleSignInRead(rt: GithubAppRuntime, userId: string, id: string, now: number): Promise<Response> {
  const read = await readSignIn(rt, userId, id, now);
  return read ? json(read) : notFound();
}

/** How the account's sign-in stands, or null for an id that is none of its own. */
export async function readSignIn(rt: GithubAppRuntime, userId: string, id: string, now: number): Promise<GithubAppSignInReadResponse | null> {
  if (!rt.app.idPattern.test(id)) return null;
  const row = await rt.db.prepare(`select * from ${rt.app.signIns} where id = ? and user_id = ?`).bind(id, userId).first<SignInRow>();
  if (!row) return null;
  let status: GithubAppSignInReadResponse["status"];
  if (row.status === "done" || row.status === "failed" || row.status === "expired") status = row.status;
  else if ((row.status === "pending" || row.status === "confirming") && row.expires_at <= now) status = "expired";
  else status = "pending";
  const resultCode: GithubAppSignInReadResponse["resultCode"] = row.result_code === "ok"
    || row.result_code === "denied"
    || row.result_code === "error"
    || row.result_code === "requested"
    ? row.result_code
    : row.result_code ? "error" : null;
  return { status, resultCode, githubLogin: row.github_login, setupAction: row.setup_action, connectMode: row.connect_mode };
}

/** The one place `clientReturn` sends the browser, for the confirm page's `form-action`. */
function returnTarget(row: SignInRow): string | null {
  if (row.client_kind === "ios") return `${iosSchemeOf(row)}:`;
  if (row.client_kind === "web" && row.return_to) return new URL(row.return_to).origin;
  return null;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Waits before each new `GET /user` with a token GitHub just issued. A 401 or
 * a failed request there is not a refusal: GitHub had answered the exchange a
 * moment before. Bounded well below the callback's own time.
 */
const USER_READ_RETRY_DELAYS_MS = [1_000, 2_500] as const;
/** One more exchange after a 5xx or a network failure: GitHub may never have used the code. */
const EXCHANGE_RETRY_DELAY_MS = 1_000;
/** The longest wait GitHub may ask for that is waited out inside the callback. */
const EXCHANGE_INLINE_WAIT_SEC = 5;
/** A wait GitHub didn't name. */
const EXCHANGE_DEFAULT_WAIT_SEC = 30;
/** GitHub's code works for 10 minutes: a longer wait ends the sign-in, since the code would not outlive it. */
const EXCHANGE_LONGEST_WAIT_SEC = 9 * 60;
/** Times one sign-in may be sent to the "try again" page. */
const EXCHANGE_PARK_LIMIT = 10;
/** Sign-ins sent there this close together count as one GitHub outage (`reportOutage`): there are far fewer sign-ins than model calls. */
const EXCHANGE_WAITS_WINDOW_MS = 60 * 60_000;

/** GitHub limited this Worker's requests (its address is shared by every Worker). It never looked at the code. */
const isExchangeLimited = (result: GithubTokenResult): result is Extract<GithubTokenResult, { kind: "transient" }> =>
  !result.ok && result.kind === "transient" && (result.status === 429 || (result.status === 403 && result.retryAfterSec != null));

/** GitHub's own pages (no state DAEX knows): a request waits on the owners, an install or update is done; anything else is unknown. */
function installElsewherePage(setupAction: GithubAppSetupAction | null): Response {
  if (setupAction === "request") return installRequestedPage();
  return setupAction ? installedPage() : failurePage("unknown");
}

/**
 * `GET /github/app/callback?code&state` (or `?error&state`). The state finds
 * the sign-in by its hash and is spent by one conditional update, so it works
 * once and only within the hour (a second time only when GitHub was too busy
 * to look at the code, `parkForRetry`). The code is exchanged with the client
 * secret and the PKCE verifier; the token's `GET /user` names the GitHub
 * user.
 *
 * After GitHub's install page (`connect_mode` `install_and_auth`) the query
 * also has `installation_id` and `setup_action`, and the code is exchanged
 * with no verifier (that page takes no PKCE). `installation_id` is never
 * trusted: anyone can edit it, and the token's own reads decide what DAEX
 * can see. `setup_action=request` with no code means an organization's
 * owners must approve the install: nothing connects, and the client says so.
 * An install DAEX did not start (no state, or an unknown one, from GitHub's
 * own pages) gets the "installed" page, and its code is never exchanged.
 *
 * The callback has no bearer, and the state only proves that someone started
 * this sign-in, not that this browser's person did: GitHub returns at once,
 * with no prompt, to a person who already authorized the App. So the grant is
 * not saved here. The tokens wait sealed on the sign-in row, and the page asks
 * the person to connect the named GitHub login to the named ADE account
 * (`handleConfirm` saves it).
 *
 * The one exception: the GitHub user who came back is the one Clerk verified
 * for this very DAEX account. Then a forwarded link proves nothing new (the
 * same person owns both sides), and the grant is saved at once. Never when
 * Clerk has no verified GitHub, can't be asked, or names another id, nor when
 * the account is connected to a different GitHub user now: that swap is asked.
 */
async function handleCallback(request: Request, env: GithubAppEnv, app: GithubSignInApp, url: URL, waitUntil?: WaitUntil): Promise<Response> {
  const rt = await githubAppRuntime(env, app);
  if (!rt) return failurePage("not_configured");
  const state = url.searchParams.get("state") ?? "";
  const setupAction = parseSetupAction(url.searchParams.get("setup_action"));
  if (!state || state.length > 128) {
    if (setupAction) logSignInApp(rt, { event: "github_app.installed_elsewhere", userId: "unknown", setupAction });
    return installElsewherePage(setupAction);
  }
  const stateHash = await sha256Hex(state);
  const row = await rt.db.prepare(`select * from ${rt.app.signIns} where state_hash = ?`).bind(stateHash).first<SignInRow>();
  if (!row) {
    logSignInApp(rt, { event: "github_app.sign_in_refused", userId: "unknown", code: "unknown_state", setupAction: setupAction ?? undefined });
    return installElsewherePage(setupAction);
  }
  const now = Date.now();
  if (row.status === "expired" || (row.status === "pending" && row.expires_at <= now)) {
    await finishSignIn(rt, row, "expired", null);
    logSignInApp(rt, { event: "github_app.sign_in_refused", userId: row.user_id, code: "expired_state", client: row.client_kind });
    captureConnectStep(env, rt, waitUntil, row, "returned", "expired");
    return failureResponse(row, "expired");
  }
  // One use: of two callbacks with the same state only one moves the row on.
  const claim = await rt.db.prepare(`
    update ${rt.app.signIns} set status = 'exchanging', setup_action = coalesce(?, setup_action) where id = ? and status = 'pending' and expires_at > ?
  `).bind(setupAction, row.id, now).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    logSignInApp(rt, { event: "github_app.sign_in_refused", userId: row.user_id, code: "state_reused", client: row.client_kind });
    return failurePage("used");
  }
  row.setup_action = setupAction ?? row.setup_action;
  const connectMode = row.connect_mode;

  const githubError = url.searchParams.get("error");
  if (githubError) {
    const resultCode = githubError === "access_denied" ? "denied" : "error";
    await finishSignIn(rt, row, "failed", resultCode);
    const oauthError = resultCode === "error" ? githubError.slice(0, 64) : undefined;
    if (resultCode === "denied") logSignInApp(rt, { event: "github_app.sign_in_cancelled", userId: row.user_id, client: row.client_kind, kind: "at_github", connectMode });
    else logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "github_error", oauthError, connectMode });
    captureConnectStep(env, rt, waitUntil, row, "returned", resultCode);
    return failureResponse(row, resultCode === "denied" ? "denied" : "refused", 302, oauthError ?? null);
  }
  const code = url.searchParams.get("code") ?? "";
  if (!code && setupAction === "request") {
    // An organization's owners must approve the install. Nothing to exchange;
    // the repositories show up once they approve.
    await finishSignIn(rt, row, "failed", "requested");
    logSignInApp(rt, { event: "github_app.install_requested", userId: row.user_id, client: row.client_kind, connectMode });
    captureConnectStep(env, rt, waitUntil, row, "returned", "requested");
    const location = clientReturn(row, "requested");
    return location ? redirect(location) : installRequestedPage();
  }
  // The callback GitHub sent the browser to must be the one the sign-in expects: the
  // origin that started it, or for an install the App's first callback URL.
  const redirectUri = `${url.origin}${rt.app.callbackPath}`;
  if (!code && setupAction === "update" && connectMode === "install_and_auth" && constantTimeEqual(redirectUri, row.redirect_uri)) {
    // A person who already installed the App clicked Save/Update on GitHub's install
    // page: GitHub redirects back with `installation_id` & `setup_action=update` and
    // omits `code`. Continue seamlessly on the same sign-in row via PKCE OAuth so
    // polling clients keep their `signInId` and `connect_mode = 'oauth_reauth'`
    // prevents any redirect loop. `installation_id` remains untrusted.
    let verifier: string;
    try {
      verifier = await unseal(rt.key, row.code_verifier_sealed, signInAad(row.id, row.user_id));
    } catch {
      await finishSignIn(rt, row, "failed", "error");
      captureConnectStep(env, rt, waitUntil, row, "returned", "error");
      logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "verifier_unreadable", connectMode, setupAction });
      return failureResponse(row, "error");
    }
    const nextState = randomBase64Url(32);
    const nextStateHash = await sha256Hex(nextState);
    const requeued = await rt.db.prepare(`
      update ${rt.app.signIns}
         set status = 'pending', connect_mode = 'oauth_reauth', state_hash = ?
       where id = ? and status = 'exchanging'
    `).bind(nextStateHash, row.id).run();
    if ((requeued.meta?.changes ?? 0) !== 1) {
      return failurePage("used");
    }
    const authorize = await buildAuthorizeUrl(rt, {
      connectMode: "oauth_reauth",
      state: nextState,
      verifier,
      redirectUri: row.redirect_uri,
    });
    logSignInApp(rt, { event: "github_app.sign_in_update_reauth", userId: row.user_id, client: row.client_kind, connectMode, setupAction });
    return redirect(authorize.toString());
  }
  // Sent again when the person retries: the event's id is the sign-in's, so it counts once.
  captureConnectStep(env, rt, waitUntil, row, "returned", code ? "ok" : "error");
  if (!code || code.length > 256 || !constantTimeEqual(redirectUri, row.redirect_uri)) {
    await finishSignIn(rt, row, "failed", "error");
    logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "bad_callback", connectMode, setupAction: setupAction ?? undefined });
    return failureResponse(row, "error");
  }

  // GitHub's install page takes no PKCE and picks the callback URL itself, so its code goes with neither.
  const installed = connectMode === "install_and_auth";
  let verifier: string | null = null;
  if (!installed) {
    try {
      verifier = await unseal(rt.key, row.code_verifier_sealed, signInAad(row.id, row.user_id));
    } catch {
      await finishSignIn(rt, row, "failed", "error");
      logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "verifier_unreadable", connectMode });
      return failureResponse(row, "error");
    }
  }
  const exchange = () => exchangeCode(rt.config, { code, redirectUri: installed ? null : row.redirect_uri, codeVerifier: verifier }, Date.now());
  let exchanged = await exchange();
  let exchangeAttempts = 1;
  if (!exchanged.ok && exchanged.kind === "transient") {
    const waitSec = isExchangeLimited(exchanged) ? exchanged.retryAfterSec : null;
    if (waitSec == null || waitSec <= EXCHANGE_INLINE_WAIT_SEC) {
      await pause(Math.max(EXCHANGE_RETRY_DELAY_MS, (waitSec ?? 0) * 1_000));
      exchanged = await exchange();
      exchangeAttempts += 1;
    }
  }
  if (isExchangeLimited(exchanged)) {
    // A park that can't be saved ends the sign-in like any other failure, never leaves it half claimed.
    const parked = await parkForRetry(rt, row, exchanged.retryAfterSec ?? EXCHANGE_DEFAULT_WAIT_SEC).catch(() => null);
    if (parked) {
      logSignInApp(rt, { event: "github_app.sign_in_waits_for_github", userId: row.user_id, client: row.client_kind, attempts: exchangeAttempts, status: exchanged.status, retryAfterSec: exchanged.retryAfterSec ?? undefined, connectMode });
      // Most people get through on "Try again". Many sign-ins waiting means GitHub limits them all, so each counts once.
      // The page is ready, so a count that can't be written never costs the person their sign-in.
      const waitedBefore = await overLimit(rt.db, row.id, "exchange_wait", 1, GITHUB_APP_SIGN_IN_TTL_MS, row.expires_at).catch(() => 1);
      if (!waitedBefore) await reportOutage(env, "github_app.sign_in_waits_for_github", { code: `http_${exchanged.status}`, provider: "github" }, Date.now(), { key: "github_sign_in_wait", windowMs: EXCHANGE_WAITS_WINDOW_MS, area: "github_app" });
      return parked;
    }
  }
  if (!exchanged.ok) {
    await finishSignIn(rt, row, "failed", "error");
    const oauthError = exchanged.kind === "refused" || exchanged.kind === "client_credentials" ? exchanged.oauthError : undefined;
    logSignInApp(rt, {
      event: "github_app.sign_in_failed",
      userId: row.user_id,
      client: row.client_kind,
      kind: exchanged.kind,
      oauthError,
      attempts: exchangeAttempts,
      status: exchanged.kind === "transient" ? exchanged.status : undefined,
      connectMode,
      setupAction: setupAction ?? undefined,
    });
    // A wrong client id or secret is this Worker's setting, not GitHub refusing the person.
    const kind: FailureKind = exchanged.kind === "refused" ? "refused" : exchanged.kind === "transient" ? "github_busy" : "error";
    return failureResponse(row, kind, 302, exchanged.kind === "refused" ? exchanged.oauthError : null);
  }
  let user = await readGithubUser(rt.config, exchanged.tokens.accessToken);
  let userAttempts = 1;
  for (const delayMs of USER_READ_RETRY_DELAYS_MS) {
    if (user.ok) break;
    await pause(delayMs);
    user = await readGithubUser(rt.config, exchanged.tokens.accessToken);
    userAttempts += 1;
  }
  if (!user.ok) {
    // A token we cannot name is not kept.
    const dropped = deleteToken(rt.config, exchanged.tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    await finishSignIn(rt, row, "failed", "error");
    logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: `user_${user.kind}`, attempts: userAttempts, connectMode });
    return failureResponse(row, "github_busy");
  }

  // The GitHub account's age, for the free plan's rules (`cloud/freePlanGithub.ts`). Best effort: a settle reads it later otherwise.
  await recordGithubAccountCreated(rt.db, user.user, Date.now()).catch((error: unknown) => {
    logSignInApp(rt, { event: "github_app.account_age_save_failed", userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
  });

  if (row.flow_kind === "account_auth") {
    return finishAccountAuthCallback(rt, row, user.user, exchanged.tokens, waitUntil);
  }

  const confirm = randomBase64Url(32);
  // Held sealed on the row before anything else is asked, so a request that dies leaves the token to the hourly sweep.
  const held = await rt.db.prepare(`
    update ${rt.app.signIns} set status = 'confirming', github_login = ?, github_user_id = ?, tokens_sealed = ?, confirm_hash = ?, expires_at = ?
    where id = ? and status = 'exchanging'
  `).bind(
    user.user.login,
    user.user.id,
    await seal(rt.key, JSON.stringify(exchanged.tokens), signInTokensAad(row.id, row.user_id)),
    await sha256Hex(confirm),
    Date.now() + GITHUB_APP_CONFIRM_TTL_MS,
    row.id,
  ).run();
  if ((held.meta?.changes ?? 0) !== 1) {
    const dropped = deleteToken(rt.config, exchanged.tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    return failurePage("used");
  }
  const account = await clerkUserOrNull(env, row.user_id);
  // Read after Clerk's answer, so another sign-in that finished meanwhile is seen.
  const previous = await loadGrant(rt, row.user_id);
  const replacesOther = previous != null && previous.github_user_id !== user.user.id;
  if (account?.githubAccount?.id === user.user.id && !replacesOther) {
    if (!await claimConfirm(rt, row.id)) return failurePage("used");
    return saveSignIn(request, env, rt, row, user.user, exchanged.tokens, { confirmedBy: "clerk_match", account, redirectStatus: 302 }, waitUntil);
  }
  return confirmPage({
    identity: { githubLogin: user.user.login, adeAccount: maskEmail(account?.emails[0]) },
    replacedLogin: replacesOther ? previous.github_login : null,
    action: rt.app.callbackPath,
    use: rt.app.name,
    signInId: row.id,
    confirm,
    returnTarget: returnTarget(row),
    approvalPending: setupAction === "request",
  });
}

/**
 * GitHub asked for a longer wait: the sign-in goes back to `pending`, so the
 * same address (its state and GitHub's unused code) finishes it once the
 * person tries again, and a polling client still reads `pending`. Null when a
 * retry can't work (the code or the sign-in would run out first, or too many
 * tries): the caller ends the sign-in. Tries are counted at the sign-in's own
 * end time, so a clock hour passing doesn't start the count over.
 */
async function parkForRetry(rt: GithubAppRuntime, row: SignInRow, retryAfterSec: number): Promise<Response | null> {
  if (retryAfterSec > EXCHANGE_LONGEST_WAIT_SEC || Date.now() + retryAfterSec * 1_000 >= row.expires_at) return null;
  if (await overLimit(rt.db, row.id, "exchange_retry", EXCHANGE_PARK_LIMIT, GITHUB_APP_SIGN_IN_TTL_MS, row.expires_at)) return null;
  const parked = await rt.db.prepare(`update ${rt.app.signIns} set status = 'pending' where id = ? and status = 'exchanging'`).bind(row.id).run();
  return (parked.meta?.changes ?? 0) === 1 ? githubBusyRetryPage(Math.max(1, retryAfterSec)) : null;
}

/** Ends a connect sign-in's wait for its confirm, once: its held tokens are the caller's to save or drop. */
async function claimConfirm(rt: GithubAppRuntime, signInId: string): Promise<boolean> {
  const claim = await rt.db.prepare(
    `update ${rt.app.signIns} set status = 'exchanging', confirm_hash = null where id = ? and status = 'confirming' and (flow_kind is null or flow_kind = 'connect')`,
  ).bind(signInId).run();
  return (claim.meta?.changes ?? 0) === 1;
}

/** The account's Clerk user, or null when Clerk can't say. Never proof of anything then: the confirm page asks. */
async function clerkUserOrNull(env: GithubAppEnv, userId: string): Promise<ClerkUserFacts | null> {
  return readClerkUser(env, userId).catch((error: unknown) => {
    logGithubApp({ event: "github_app.clerk_read_failed", userId, message: error instanceof Error ? error.name : "unknown" });
    return null;
  });
}

/**
 * `POST /github/app/callback`: the confirm page's answer. The one-time
 * confirm value is the proof that this browser saw the page, and is spent by
 * one conditional update. Connect saves the held tokens as the account's
 * grant; Cancel, or an answer after ten minutes, deletes the token at GitHub.
 */
async function handleConfirm(request: Request, env: GithubAppEnv, app: GithubSignInApp, waitUntil?: WaitUntil): Promise<Response> {
  const rt = await githubAppRuntime(env, app);
  if (!rt) return failurePage("not_configured");
  let form: FormData;
  try {
    // Bounded like every other GitHub App body: request.formData() would buffer
    // an anonymous public form body of any size before the token check.
    const parsed = await readBoundedFormData(request, GITHUB_APP_MAX_BODY_BYTES);
    if (!parsed) return failurePage("unknown");
    form = parsed;
  } catch {
    return failurePage("unknown");
  }
  const id = String(form.get("signIn") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  const choice = form.get("choice");
  if (!app.idPattern.test(id) || !confirm || confirm.length > 128 || (choice !== "connect" && choice !== "cancel")) {
    return failurePage("unknown");
  }
  const row = await rt.db.prepare(`select * from ${rt.app.signIns} where id = ?`).bind(id).first<SignInRow>();
  if (!row || row.flow_kind === "account_auth" || !row.confirm_hash || !constantTimeEqual(await sha256Hex(confirm), row.confirm_hash)) {
    return failurePage(row && row.flow_kind !== "account_auth" && row.status !== "confirming" && row.status !== "pending" ? "used" : "unknown");
  }
  const now = Date.now();
  if (!await claimConfirm(rt, row.id) || !row.tokens_sealed || row.github_user_id == null || !row.github_login) {
    return failurePage("used");
  }
  let tokens: GithubTokens;
  try {
    tokens = JSON.parse(await unseal(rt.key, row.tokens_sealed, signInTokensAad(row.id, row.user_id))) as GithubTokens;
  } catch {
    await finishSignIn(rt, row, "failed", "error");
    logSignInApp(rt, { event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "confirm_tokens_unreadable" });
    return failureResponse(row, "error", 303);
  }
  if (choice === "cancel" || row.expires_at <= now) {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    if (choice === "cancel") {
      await finishSignIn(rt, row, "failed", "denied");
      logSignInApp(rt, { event: "github_app.sign_in_cancelled", userId: row.user_id, client: row.client_kind, kind: "at_confirm", connectMode: row.connect_mode });
      return failureResponse(row, "denied", 303);
    }
    await finishSignIn(rt, row, "expired", null);
    logSignInApp(rt, { event: "github_app.sign_in_refused", userId: row.user_id, code: "expired_confirm", client: row.client_kind });
    return failureResponse(row, "expired", 303);
  }

  const user: GithubUser = { id: row.github_user_id, login: row.github_login };
  return saveSignIn(request, env, rt, row, user, tokens, { confirmedBy: "page", redirectStatus: 303 }, waitUntil);
}

/**
 * Saves a sign-in's held tokens as the account's grant, ends the row, and
 * sends the person back. The row is `exchanging`: its caller claimed it.
 */
async function saveSignIn(
  request: Request,
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  row: SignInRow,
  user: GithubUser,
  tokens: GithubTokens,
  /** `page`: the person pressed Connect. `clerk_match`: the GitHub user is the one Clerk verified for the account. */
  how: { confirmedBy: "page" | "clerk_match"; account?: ClerkUserFacts | null; redirectStatus: 302 | 303 },
  waitUntil?: WaitUntil,
): Promise<Response> {
  // Recheck account/identity block status at completion so an account blocked
  // while OAuth was in flight cannot save a new grant or replace an old one.
  let blocked = false;
  let lookupUnavailable = false;
  try {
    blocked = await isCloudBlockedForRequest(env as GithubAppEnv & CloudEnv, row.user_id, request);
  } catch (error) {
    if (error instanceof BlockLookupUnavailable) {
      reportCloudFailure("github_app.block_lookup_unavailable", { surface: "worker", component: "github-app" });
      lookupUnavailable = true;
    } else {
      throw error;
    }
  }
  if (blocked || lookupUnavailable) {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    await finishSignIn(rt, row, "failed", "error");
    logSignInApp(rt, {
      event: "github_app.sign_in_refused",
      userId: row.user_id,
      code: blocked ? "account_blocked" : "block_lookup_unavailable",
      client: row.client_kind,
      connectMode: row.connect_mode,
    });
    return failureResponse(row, blocked ? "refused" : "error", how.redirectStatus);
  }
  const { saved, previous } = await saveGrant(rt, row.user_id, user, tokens, "web_flow", Date.now());
  if (!saved) {
    await finishSignIn(rt, row, "failed", "error");
    reportOperationalFailure("github_app.grant_save_failed");
    return failureResponse(row, "error", how.redirectStatus);
  }
  // C13: one live chain per account. Delete the previous token at GitHub
  // (that one token, never the whole authorization).
  if (previous) {
    const cleanup = deletePreviousToken(rt, previous, saved.access_token_sha256);
    if (waitUntil) waitUntil(cleanup); else await cleanup;
  }
  await rt.db.prepare(`update ${rt.app.signIns} set status = 'done', result_code = 'ok', tokens_sealed = null where id = ? and status = 'exchanging'`)
    .bind(row.id).run();
  const replacedLogin = previous && previous.github_user_id !== user.id ? previous.github_login : null;
  logSignInApp(rt, {
    event: "github_app.sign_in_completed",
    userId: row.user_id,
    client: row.client_kind,
    generation: saved.generation,
    replaced: previous ? (replacedLogin ? "other_github_user" : "same_github_user") : "none",
    connectMode: row.connect_mode,
    setupAction: row.setup_action ?? undefined,
    confirmedBy: how.confirmedBy,
  });
  captureConnectStep(env, rt, waitUntil, row, "connected");

  const location = clientReturn(row, "ok");
  if (location) return redirect(location, how.redirectStatus);
  const account = how.account !== undefined ? how.account : await clerkUserOrNull(env, row.user_id);
  let freePlanNote: string | null = null;
  if (rt.app.name === "app") {
    const conflict = await rt.db.prepare(`
      select c.user_id as holder,
        (select a.free_card_unlocked_at from cloud_accounts a where a.user_id = ?2 limit 1) as card_unlocked_at,
        (select a.stripe_subscription_id from cloud_accounts a where a.user_id = ?2 limit 1) as stripe_subscription_id
      from cloud_free_github_claims c
      where c.github_user_id = ?1
        and c.user_id <> ?2
        and not exists (select 1 from cloud_free_github_claims own where own.user_id = ?2)
        and not exists (
          select 1 from cloud_accounts a
          where a.user_id = ?2
            and (
              (a.plan = 'paid' and coalesce(a.stripe_status, '') <> 'past_due')
              or a.comp_plan is not null
              or a.free_github_exempt = 1
              or (a.stripe_subscription_id is not null and coalesce(a.stripe_status, '') <> 'past_due')
            )
        )
      limit 1
    `).bind(user.id, row.user_id).first<{ holder: string; card_unlocked_at: number | null; stripe_subscription_id: string | null }>().catch((error: unknown) => {
      logSignInApp(rt, { event: "github_app.free_claim_check_failed", userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
      return null;
    });
    if (conflict) {
      freePlanNote = conflict.card_unlocked_at != null || conflict.stripe_subscription_id != null
        ? `Note: GitHub @${user.login} already unlocked a free plan on another DAEX account, so it won't unlock free cloud credits here. Switch to a different GitHub account in DAEX or pick a paid plan.`
        : `Note: GitHub @${user.login} already unlocked a free plan on another DAEX account, so it won't unlock free credits or DAEX Free Models here. Switch to a different GitHub account in DAEX or pick a paid plan.`;
    }
  }
  return connectedPage({ githubLogin: user.login, adeAccount: maskEmail(account?.emails[0]) }, replacedLogin, row.setup_action === "request", rt.app.name, freePlanNote);
}

// ---------------------------------------------------------------------------
// Token, status, disconnect

async function handleToken(request: Request, rt: GithubAppRuntime, userId: string, now: number): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  return body ? answerToken(rt, userId, body, now) : badRequest(UNREADABLE_REQUEST_MESSAGE);
}

export const githubNotConnected = () => fail("not_connected", "GitHub isn't connected to your DAEX account.", 404);

/** The grant's access token for the body of a token request (`GithubAppTokenRequest`). */
export async function answerToken(rt: GithubAppRuntime, userId: string, body: Record<string, unknown>, now: number): Promise<Response> {
  if (body.reason !== undefined && body.reason !== "expired" && body.reason !== "rejected") return badRequest("The reason must be expired or rejected.");
  let rejectedSha256: string | null = null;
  if (body.reason === "rejected") {
    if (typeof body.rejectedTokenSha256 !== "string" || !SHA256_HEX.test(body.rejectedTokenSha256)) {
      return badRequest("A rejected token needs its SHA-256 in lowercase hex.");
    }
    rejectedSha256 = body.rejectedTokenSha256;
  }
  const wait = await overLimit(rt.db, userId, rt.app.name === "upstream" ? "upstream_token" : "token", GITHUB_APP_TOKEN_LIMIT_PER_HOUR, 60 * 60_000, now);
  if (wait) return rateLimited(wait);

  const outcome = await serveToken(rt, userId, { rejectedSha256 }, now);
  switch (outcome.kind) {
    case "token": {
      logSignInApp(rt, { event: "github_app.token_served", userId, generation: outcome.token.generation, reason: outcome.reason });
      const response: GithubAppTokenResponse = outcome.token;
      return json(response);
    }
    case "not_connected":
      return githubNotConnected();
    case "needs_reauth":
      return fail("needs_reauth", "Your GitHub connection ended. Connect GitHub again.", 409, { reason: outcome.reason });
    case "renewing":
      return withRetryAfter(fail("renewing", "DAEX is renewing your GitHub sign-in. Try again in a moment.", 503), outcome.retryAfterSec);
    case "unavailable":
      return githubUnavailable(outcome.retryAfterSec);
  }
}

async function handleStatus(rt: GithubAppRuntime, userId: string): Promise<Response> {
  const row = await loadGrant(rt, userId);
  const response: GithubAppStatusResponse = row
    ? {
      connected: true,
      state: row.state,
      stateReason: row.state === "needs_reauth" ? row.state_reason : null,
      githubLogin: row.github_login,
      githubUserId: row.github_user_id,
      connectedAt: row.created_at,
      refreshExpiresAt: row.refresh_expires_at,
      origin: row.origin,
    }
    : { connected: false, state: null, stateReason: null, githubLogin: null, githubUserId: null, connectedAt: null, refreshExpiresAt: null, origin: null };
  return json(response);
}

export async function handleDisconnect(
  rt: GithubAppRuntime,
  userId: string,
  now = Date.now(),
  beforeRemove?: () => Promise<void>,
): Promise<Response> {
  const bucket = rt.app.name === "upstream" ? "upstream_disconnect" : "disconnect";
  const wait = await overLimit(rt.db, userId, bucket, 20, 60 * 60_000, now);
  if (wait) return rateLimited(wait);
  if (beforeRemove) await beforeRemove();
  const { existed, deletedAtGitHub } = await removeGrant(rt, userId);
  if (existed) logSignInApp(rt, { event: "github_app.disconnected", userId, deletedAtGitHub });
  const response: GithubAppDisconnectResponse = { ok: true, deletedAtGitHub, revokeAtGitHubUrl: rt.app.revokeUrl(rt.config.clientId) };
  return json(response);
}

// ---------------------------------------------------------------------------
// Adoption of a machine's device-flow token, and retiring a machine's token

/** Two minutes: the desktop's own "refresh before" margin. */
const ADOPT_FRESH_MARGIN_MS = 2 * 60_000;

async function handleAdopt(request: Request, rt: GithubAppRuntime, userId: string, now: number, waitUntil?: WaitUntil): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const accessToken = typeof body.accessToken === "string" && TOKEN_SHAPE.test(body.accessToken) ? body.accessToken : null;
  const refreshToken = typeof body.refreshToken === "string" && TOKEN_SHAPE.test(body.refreshToken) ? body.refreshToken : null;
  const expiresAt = parseTime(body.expiresAt);
  const refreshExpiresAt = parseTime(body.refreshTokenExpiresAt);
  if (!accessToken || !refreshToken || !expiresAt || !refreshExpiresAt) return badRequest("The GitHub sign-in record is incomplete.");
  if (refreshExpiresAt <= now) return fail("refresh_expired", "This GitHub sign-in has ended. Connect GitHub again.", 400);
  const wait = await overLimit(rt.db, userId, "adopt", GITHUB_APP_ADOPT_LIMIT_PER_HOUR, 60 * 60_000, now);
  if (wait) return rateLimited(wait);

  const existing = await loadGrant(rt, userId);
  if (existing?.state === "active") {
    // A retry of an adoption that was saved but whose answer was lost: the
    // account holds this very token. Say adopted, so the machine deletes its
    // copy instead of keeping a second holder of the same refresh chain.
    if (existing.access_token_sha256 && constantTimeEqual(await sha256Hex(accessToken), existing.access_token_sha256)) {
      logSignInApp(rt, { event: "github_app.adopted", userId, generation: existing.generation, repeated: true });
      const repeated: GithubAppAdoptResponse = { adopted: true, githubLogin: existing.github_login, generation: existing.generation };
      return json(repeated, 200);
    }
    return fail("already_connected", "Your DAEX account already has GitHub connected.", 409, { githubLogin: existing.github_login });
  }

  let tokens: GithubTokens = { accessToken, accessExpiresAt: expiresAt, refreshToken, refreshExpiresAt };
  let user: GithubUser | null = null;
  if (expiresAt - now > ADOPT_FRESH_MARGIN_MS) {
    // The live access token: GitHub says whether it is one of this App's.
    const check = await checkToken(rt.config, accessToken);
    if (check.kind === "transient") return githubUnavailable(60);
    if (check.kind === "invalid") return fail("not_this_app", "GitHub doesn't know this sign-in as one of the DAEX GitHub App's.", 400);
    user = check.user;
  } else {
    // The access token is spent or nearly so: one refresh proves the chain
    // is this App's (the client id is part of it) and gives a live token.
    // A device-flow refresh needs no client secret.
    const refreshed = await refreshTokens({ ...rt.config, clientSecret: null }, refreshToken, Date.now());
    if (!refreshed.ok) {
      if (refreshed.kind === "bad_refresh_token") return fail("refresh_expired", "This GitHub sign-in has ended. Connect GitHub again.", 400);
      if (refreshed.kind === "transient") return githubUnavailable(refreshed.retryAfterSec ?? 60);
      return fail("not_this_app", "GitHub doesn't know this sign-in as one of the DAEX GitHub App's.", 400);
    }
    tokens = { ...refreshed.tokens, refreshToken: refreshed.tokens.refreshToken ?? refreshToken, refreshExpiresAt: refreshed.tokens.refreshExpiresAt ?? refreshExpiresAt };
  }
  if (!user) {
    const read = await readGithubUser(rt.config, tokens.accessToken);
    if (!read.ok) return read.kind === "transient" ? githubUnavailable(60) : fail("not_this_app", "GitHub doesn't know this sign-in as one of the DAEX GitHub App's.", 400);
    user = read.user;
    await recordGithubAccountCreated(rt.db, user, Date.now()).catch((error: unknown) => {
      logSignInApp(rt, { event: "github_app.account_age_save_failed", userId, message: error instanceof Error ? error.message : "unknown" });
    });
  }

  const { saved, previous } = await saveGrant(rt, userId, user, tokens, "adopted_device_flow", Date.now(), { onlyIfNotActive: true });
  if (!saved) {
    // Another adopt or a sign-in won the race. If this request refreshed,
    // its new token is not the account's: delete it.
    if (tokens.accessToken !== accessToken) {
      const dropped = deleteToken(rt.config, tokens.accessToken);
      if (waitUntil) waitUntil(dropped); else await dropped;
    }
    return fail("already_connected", "Your DAEX account already has GitHub connected.", 409, { githubLogin: previous?.github_login ?? "" });
  }
  if (previous) {
    const cleanup = deletePreviousToken(rt, previous, saved.access_token_sha256);
    if (waitUntil) waitUntil(cleanup); else await cleanup;
  }
  logSignInApp(rt, { event: "github_app.adopted", userId, generation: saved.generation, refreshed: tokens.accessToken !== accessToken });
  const response: GithubAppAdoptResponse = { adopted: true, githubLogin: saved.github_login, generation: saved.generation };
  return json(response, 201);
}

async function handleRetire(request: Request, rt: GithubAppRuntime, userId: string, now: number): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const accessToken = typeof body.accessToken === "string" && TOKEN_SHAPE.test(body.accessToken) ? body.accessToken : null;
  if (!accessToken) return badRequest("The token to retire is missing.");
  const wait = await overLimit(rt.db, userId, "retire", GITHUB_APP_RETIRE_LIMIT_PER_HOUR, 60 * 60_000, now);
  if (wait) return rateLimited(wait);
  const grant = await loadGrant(rt, userId);
  if (grant && grant.access_token_sha256 === await sha256Hex(accessToken)) {
    return fail("live_token", "That token is the one your DAEX account uses. Disconnect GitHub instead.", 409);
  }
  if (!(await deleteToken(rt.config, accessToken))) return githubUnavailable(60);
  logSignInApp(rt, { event: "github_app.retired", userId });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

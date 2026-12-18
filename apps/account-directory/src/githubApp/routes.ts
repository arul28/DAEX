import { authenticate } from "../callerToken";
import { refuseSignedOutMachine } from "../machineGrants";
import { UNREADABLE_REQUEST_MESSAGE, fail, json } from "../cloud/http";
import { readClerkUser, type ClerkUserFacts } from "../cloud/email";
import { logGithubApp } from "../logging";
import { readBoundedBody, readBoundedFormData } from "../sinkUtils";
import { matchTrustedWebClientOrigin, trustedWebClientOrigins } from "../trustedOrigin";
import {
  GITHUB_APP_ADOPT_LIMIT_PER_HOUR,
  GITHUB_APP_AUTH_START_LIMIT_PER_10_MIN,
  GITHUB_APP_AUTH_TICKET_TTL_SEC,
  GITHUB_APP_CONFIRM_TTL_MS,
  GITHUB_APP_MAX_BODY_BYTES,
  GITHUB_APP_PATHS,
  GITHUB_APP_RETIRE_LIMIT_PER_HOUR,
  GITHUB_APP_REVOKE_URL,
  GITHUB_APP_SIGN_IN_ID_PATTERN,
  GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN,
  GITHUB_APP_SIGN_IN_TTL_MS,
  GITHUB_APP_TOKEN_LIMIT_PER_HOUR,
  isGithubAppSetupAction,
  type GithubAppAccountAuthRedeemResponse,
  type GithubAppAccountAuthStartResponse,
  type GithubAppAdoptResponse,
  type GithubAppClientKind,
  type GithubAppClientReturnStatus,
  type GithubAppConnectMode,
  type GithubAppDisconnectResponse,
  type GithubAppSignInReadResponse,
  type GithubAppSetupAction,
  type GithubAppSignInStartResponse,
  type GithubAppSignupMeta,
  type GithubAppStatusResponse,
  type GithubAppTokenResponse,
} from "./contract";
import {
  deletePreviousToken,
  githubAppRuntime,
  loadGrant,
  overLimit,
  removeGrant,
  saveGrant,
  serveToken,
  type GithubAppEnv,
  type GithubAppRuntime,
} from "./grants";
import { recordGithubAccountCreated } from "../cloud/freePlanGithub";
import { captureGithubAppConnect, type GithubAppConnectEvent } from "../cloud/analytics";
import { GITHUB_APP_INSTALL_PATH } from "../../../desktop/src/shared/github/githubAppIdentity";
import { checkToken, countUserInstallations, deleteToken, exchangeCode, readGithubUser, readGithubVerifiedEmails, refreshTokens, type GithubTokens, type GithubUser } from "./oauth";
import { mintClerkSignInTicket, resolveOrCreateClerkUserForGithub, sanitizeSignupMeta } from "./clerkAccountAuth";
import { confirmPage, connectedPage, failurePage, installRequestedPage, installedPage, maskEmail, type FailureKind } from "./pages";
import { constantTimeEqual, randomBase64Url, randomHex, seal, sha256Base64Url, sha256Hex, signInAad, signInTicketAad, signInTokensAad, unseal } from "./seal";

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
  return url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`);
}

type Route =
  | { kind: "signIn" }
  | { kind: "signInRead"; id: string }
  | { kind: "authStart" }
  | { kind: "authRedeem" }
  | { kind: "callback" }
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
    case GITHUB_APP_PATHS.callback: return { kind: "callback" };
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
    case "callback":
    case "status":
    case "installed":
      return ["GET"];
    case "grant":
      return ["DELETE"];
    default:
      return ["POST"];
  }
}

/** Browser pages: GitHub (or the person) navigates here, with no bearer and no CORS. The callback also takes the confirm form's POST. */
const isPage = (route: Route | null): boolean => route?.kind === "callback" || route?.kind === "installed";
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
const badRequest = (message: string) => fail("bad_request", message, 400);
const notConfigured = () => fail("github_app_not_configured", "GitHub sign-in through DAEX is not set up on this server yet.", 503);
const withRetryAfter = (response: Response, seconds: number): Response => {
  response.headers.set("retry-after", String(Math.max(1, Math.ceil(seconds))));
  return response;
};

type WaitUntil = (promise: Promise<unknown>) => void;

/**
 * CORS is the directory's rule: only the hosted web client's exact origin,
 * never `*`; a native caller sends no Origin. `adopt` and `retire` are for
 * machines only. A refused origin is answered before the token or D1 is
 * touched. The two pages take no CORS at all.
 */
export async function handleGithubAppRequest(request: Request, env: GithubAppEnv, waitUntil?: WaitUntil): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const route = matchRoute(path);

  if (route && isPage(route)) {
    if (route.kind === "installed") return request.method === "GET" || request.method === "HEAD" ? installedPage() : notFound();
    // Not HEAD: the GET spends the state and exchanges the code.
    if (request.method === "GET") return handleCallback(request, env, url, waitUntil);
    if (request.method === "POST") return handleConfirm(request, env, waitUntil);
    return notFound();
  }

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
      ? handleAccountAuthStart(request, env, rt, now, waitUntil)
      : handleAccountAuthRedeem(request, rt, now);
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
  const rt = await githubAppRuntime(env);
  if (!rt) return notConfigured();
  const userId = caller.userId;
  const now = Date.now();
  switch (route.kind) {
    case "signIn": return handleSignInStart(request, env, rt, userId, now, waitUntil);
    case "signInRead": return handleSignInRead(rt, userId, route.id, now);
    case "token": return handleToken(request, rt, userId, now);
    case "status": return handleStatus(rt, userId);
    case "grant": return handleDisconnect(rt, userId);
    case "adopt": return handleAdopt(request, rt, userId, now, waitUntil);
    case "retire": return handleRetire(request, rt, userId, now);
    default: return notFound();
  }
}

// ---------------------------------------------------------------------------
// Input

async function readBody(request: Request): Promise<Record<string, unknown> | "too_large" | null> {
  let read: Awaited<ReturnType<typeof readBoundedBody>>;
  try {
    read = await readBoundedBody(request, GITHUB_APP_MAX_BODY_BYTES);
  } catch {
    return null;
  }
  if (!read.ok) return "too_large";
  if (!read.text) return {};
  try {
    const value = JSON.parse(read.text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const CLIENT_KINDS = new Set<GithubAppClientKind>(["desktop", "web", "ios", "cli"]);
/** A GitHub token as GitHub prints it: no spaces, a sane length. */
const TOKEN_SHAPE = /^[A-Za-z0-9_.~+/=-]{20,512}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_RETURN_TO = 2048;

/** ISO text or epoch ms, as the desktop record or a newer client sends it. */
function parseTime(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** `returnTo` for the web: same origin as a trusted web client, an absolute https path, nothing else. */
function parseReturnTo(raw: unknown, allowedOrigins: readonly string[]): string | null | false {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > MAX_RETURN_TO || allowedOrigins.length === 0) return false;
  if (!allowedOrigins.some((origin) => raw.startsWith(`${origin}/`))) return false;
  try {
    const url = new URL(raw);
    if (!allowedOrigins.includes(url.origin) || url.username || url.password) return false;
    url.hash = "";
    url.searchParams.delete("githubSignIn");
    url.searchParams.delete("githubAuth");
    url.searchParams.delete("status");
    url.searchParams.delete("setup");
    return url.toString();
  } catch {
    return false;
  }
}

const rateLimited = (seconds: number) => withRetryAfter(fail("rate_limited", "Too many requests. Try again soon.", 429), seconds);
const githubUnavailable = (seconds: number) =>
  withRetryAfter(fail("github_unavailable", "GitHub isn't answering right now. Try again soon.", 503), seconds);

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
  const installCallback = installCallbackOrigin(env);
  const connectMode: GithubAppConnectMode = !installCallback || requested === "authorize"
    ? "oauth_reauth"
    : requested === "install" ? "install_and_auth" : await autoConnectMode(rt, userId, now);

  const id = `gs_${randomHex(16)}`;
  const state = randomBase64Url(32);
  // Sealed for every row (the column is required); only a sign-in sends its challenge and verifier.
  const verifier = randomBase64Url(32);
  // The callback this sign-in expects: the install page's is the App's first callback URL.
  const redirectUri = `${connectMode === "install_and_auth" && installCallback ? installCallback : new URL(request.url).origin}${GITHUB_APP_PATHS.callback}`;
  const expiresAt = now + GITHUB_APP_SIGN_IN_TTL_MS;
  await rt.db.prepare(`
    insert into github_app_sign_ins (id, state_hash, user_id, code_verifier_sealed, client_kind, return_to, redirect_uri, status, created_at, expires_at, connect_mode)
    values (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `).bind(id, await sha256Hex(state), userId, await seal(rt.key, verifier, signInAad(id, userId)), client, returnTo, redirectUri, now, expiresAt, connectMode).run();

  let authorize: URL;
  if (connectMode === "install_and_auth") {
    // One GitHub screen: pick repositories, install and authorize. GitHub
    // sends the person to the App's callback URL with `code`,
    // `installation_id`, `setup_action` and this `state`. No PKCE here.
    authorize = new URL(`${rt.config.webBase}${GITHUB_APP_INSTALL_PATH}`);
    authorize.searchParams.set("state", state);
  } else {
    authorize = new URL(`${rt.config.webBase}/login/oauth/authorize`);
    authorize.searchParams.set("client_id", rt.config.clientId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", await sha256Base64Url(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
  }
  logGithubApp({ event: "github_app.sign_in_started", userId, client, connectMode, requested });
  captureGithubAppConnect(env, waitUntil, userId, { step: "started", client, connectMode }, id, now);
  const response: GithubAppSignInStartResponse = { signInId: id, authorizeUrl: authorize.toString(), expiresAt, connectMode };
  return json(response, 201);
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
  const grant = await loadGrant(rt.db, userId);
  if (!grant) return "install_and_auth";
  if (grant.state !== "active") return "oauth_reauth";
  const outcome = await serveToken(rt, userId, { rejectedSha256: null }, now).catch((error: unknown) => {
    logGithubApp({ event: "github_app.auto_mode_unknown", userId, reason: error instanceof Error ? error.name : "unknown" });
    return null;
  });
  if (outcome?.kind !== "token") return "oauth_reauth";
  const installs = await countUserInstallations(rt.config, outcome.token.accessToken);
  return installs.ok && installs.count === 0 ? "install_and_auth" : "oauth_reauth";
}

/** The origin of the App's first callback URL (`GITHUB_APP_INSTALL_CALLBACK_ORIGIN`), where GitHub's install page returns; null when unset or not https. */
function installCallbackOrigin(env: GithubAppEnv): string | null {
  const configured = env.GITHUB_APP_INSTALL_CALLBACK_ORIGIN?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** `returned` and `connected` for a sign-in row: closed values only (`cloud/analytics.ts`). */
function captureConnectStep(
  env: GithubAppEnv,
  waitUntil: WaitUntil | undefined,
  row: SignInRow,
  step: "returned" | "connected",
  status?: GithubAppConnectEvent["status"],
): void {
  captureGithubAppConnect(env, waitUntil, row.user_id, {
    step,
    client: row.client_kind,
    connectMode: row.connect_mode,
    status,
    setupAction: row.setup_action,
  }, row.id, Date.now());
}

const parseSetupAction = (raw: string | null): GithubAppSetupAction | null => (isGithubAppSetupAction(raw) ? raw : null);

type SignInRow = {
  id: string;
  user_id: string;
  code_verifier_sealed: string;
  client_kind: GithubAppClientKind;
  return_to: string | null;
  redirect_uri: string;
  status: "pending" | "exchanging" | "confirming" | "done" | "failed" | "expired";
  result_code: "ok" | "denied" | "error" | "requested" | "no_verified_email" | null;
  github_login: string | null;
  github_user_id: number | null;
  tokens_sealed: string | null;
  confirm_hash: string | null;
  expires_at: number;
  connect_mode: GithubAppConnectMode;
  setup_action: GithubAppSetupAction | null;
  flow_kind?: "connect" | "account_auth" | null;
  redeem_secret_hash?: string | null;
  ticket_sealed?: string | null;
  is_new_account?: number | null;
  signup_meta_json?: string | null;
};

async function handleSignInRead(rt: GithubAppRuntime, userId: string, id: string, now: number): Promise<Response> {
  if (!GITHUB_APP_SIGN_IN_ID_PATTERN.test(id)) return notFound();
  const row = await rt.db.prepare("select * from github_app_sign_ins where id = ? and user_id = ?").bind(id, userId).first<SignInRow>();
  if (!row) return notFound();
  let status: GithubAppSignInReadResponse["status"];
  if (row.status === "done" || row.status === "failed" || row.status === "expired") status = row.status;
  else if ((row.status === "pending" || row.status === "confirming") && row.expires_at <= now) status = "expired";
  else status = "pending";
  const response: GithubAppSignInReadResponse = {
    status,
    resultCode: row.result_code === "no_verified_email" ? "error" : row.result_code,
    githubLogin: row.github_login,
    setupAction: row.setup_action,
    connectMode: row.connect_mode,
  };
  return json(response);
}

/** 303 after the confirm form's POST, so the client page loads with a GET. */
const redirect = (location: string, status: 302 | 303 = 302): Response => new Response(null, {
  status,
  headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
});

const IOS_CLIENT_SCHEMES = ["ade", "ade-beta"] as const;
type IosClientScheme = (typeof IOS_CLIENT_SCHEMES)[number];
const isIosClientScheme = (raw: unknown): raw is IosClientScheme => IOS_CLIENT_SCHEMES.includes(raw as IosClientScheme);
/** A phone row's `return_to` holds its link scheme (`ade-beta` for the Beta app); anything else is `ade`. */
const iosSchemeOf = (row: SignInRow): IosClientScheme => (row.return_to === "ade-beta" ? "ade-beta" : "ade");

/**
 * Where a phone or the web client goes after the callback. Null: show a page
 * (desktop, CLI). `setup`: GitHub's `setup_action`, after its install page.
 */
function clientReturn(
  row: SignInRow,
  status: GithubAppClientReturnStatus,
  setup: GithubAppSetupAction | null = row.setup_action,
): string | null {
  const isAccountAuth = row.flow_kind === "account_auth";
  if (row.client_kind === "ios") {
    const path = isAccountAuth ? "github/auth" : "github/connected";
    return `${iosSchemeOf(row)}://${path}?signIn=${encodeURIComponent(row.id)}&status=${status}${setup ? `&setup=${setup}` : ""}`;
  }
  if (row.client_kind === "web" && row.return_to) {
    const url = new URL(row.return_to);
    url.searchParams.set(isAccountAuth ? "githubAuth" : "githubSignIn", row.id);
    url.searchParams.set("status", status);
    if (setup) url.searchParams.set("setup", setup);
    return url.toString();
  }
  return null;
}

/** The one place `clientReturn` sends the browser, for the confirm page's `form-action`. */
function returnTarget(row: SignInRow): string | null {
  if (row.client_kind === "ios") return `${iosSchemeOf(row)}:`;
  if (row.client_kind === "web" && row.return_to) return new URL(row.return_to).origin;
  return null;
}

/** Ends a sign-in that did not save a grant, and drops the tokens it held. */
async function finishSignIn(
  rt: GithubAppRuntime,
  row: SignInRow,
  status: "failed" | "expired",
  resultCode: "denied" | "error" | "requested" | "no_verified_email" | null,
): Promise<void> {
  await rt.db.prepare(`
    update github_app_sign_ins set status = ?, result_code = ?, tokens_sealed = null, confirm_hash = null, ticket_sealed = null
    where id = ? and status in ('pending', 'exchanging', 'confirming')
  `).bind(status, resultCode, row.id).run();
}

function failureResponse(
  row: SignInRow | null,
  kind: FailureKind,
  redirectStatus: 302 | 303 = 302,
  githubCode: string | null = null,
): Response {
  if (row && (kind === "denied" || kind === "error" || kind === "refused" || kind === "github_busy" || kind === "expired")) {
    // Clients know one failure: `error`. The page says which.
    const location = clientReturn(row, kind === "refused" || kind === "github_busy" ? "error" : kind);
    if (location) return redirect(location, redirectStatus);
  }
  return failurePage(kind, githubCode);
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

/** GitHub's own pages (no state DAEX knows): a request waits on the owners, an install or update is done; anything else is unknown. */
function installElsewherePage(setupAction: GithubAppSetupAction | null): Response {
  if (setupAction === "request") return installRequestedPage();
  return setupAction ? installedPage() : failurePage("unknown");
}

/**
 * `GET /github/app/callback?code&state` (or `?error&state`). The state finds
 * the sign-in by its hash and is spent by one conditional update, so it works
 * once and only within the hour. The code is exchanged with the client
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
async function handleCallback(request: Request, env: GithubAppEnv, url: URL, waitUntil?: WaitUntil): Promise<Response> {
  const rt = await githubAppRuntime(env);
  if (!rt) return failurePage("not_configured");
  const state = url.searchParams.get("state") ?? "";
  const setupAction = parseSetupAction(url.searchParams.get("setup_action"));
  if (!state || state.length > 128) {
    if (setupAction) logGithubApp({ event: "github_app.installed_elsewhere", userId: "unknown", setupAction });
    return installElsewherePage(setupAction);
  }
  const stateHash = await sha256Hex(state);
  const row = await rt.db.prepare("select * from github_app_sign_ins where state_hash = ?").bind(stateHash).first<SignInRow>();
  if (!row) {
    logGithubApp({ event: "github_app.sign_in_refused", userId: "unknown", code: "unknown_state", setupAction: setupAction ?? undefined });
    return installElsewherePage(setupAction);
  }
  const now = Date.now();
  if (row.status === "expired" || (row.status === "pending" && row.expires_at <= now)) {
    await finishSignIn(rt, row, "expired", null);
    logGithubApp({ event: "github_app.sign_in_refused", userId: row.user_id, code: "expired_state", client: row.client_kind });
    captureConnectStep(env, waitUntil, row, "returned", "expired");
    return failureResponse(row, "expired");
  }
  // One use: of two callbacks with the same state only one moves the row on.
  const claim = await rt.db.prepare(`
    update github_app_sign_ins set status = 'exchanging', setup_action = ? where id = ? and status = 'pending' and expires_at > ?
  `).bind(setupAction, row.id, now).run();
  if ((claim.meta?.changes ?? 0) !== 1) {
    logGithubApp({ event: "github_app.sign_in_refused", userId: row.user_id, code: "state_reused", client: row.client_kind });
    return failurePage("used");
  }
  row.setup_action = setupAction;
  const connectMode = row.connect_mode;

  const githubError = url.searchParams.get("error");
  if (githubError) {
    const resultCode = githubError === "access_denied" ? "denied" : "error";
    await finishSignIn(rt, row, "failed", resultCode);
    const oauthError = resultCode === "error" ? githubError.slice(0, 64) : undefined;
    logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: resultCode === "denied" ? "denied" : "github_error", oauthError, connectMode });
    captureConnectStep(env, waitUntil, row, "returned", resultCode);
    return failureResponse(row, resultCode === "denied" ? "denied" : "refused", 302, oauthError ?? null);
  }
  const code = url.searchParams.get("code") ?? "";
  if (!code && setupAction === "request") {
    // An organization's owners must approve the install. Nothing to exchange;
    // the repositories show up once they approve.
    await finishSignIn(rt, row, "failed", "requested");
    logGithubApp({ event: "github_app.install_requested", userId: row.user_id, client: row.client_kind, connectMode });
    captureConnectStep(env, waitUntil, row, "returned", "requested");
    const location = clientReturn(row, "requested");
    return location ? redirect(location) : installRequestedPage();
  }
  // The callback GitHub sent the browser to must be the one the sign-in expects: the
  // origin that started it, or for an install the App's first callback URL.
  const redirectUri = `${url.origin}${GITHUB_APP_PATHS.callback}`;
  captureConnectStep(env, waitUntil, row, "returned", code ? "ok" : "error");
  if (!code || code.length > 256 || !constantTimeEqual(redirectUri, row.redirect_uri)) {
    await finishSignIn(rt, row, "failed", "error");
    logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "bad_callback", connectMode, setupAction: setupAction ?? undefined });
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
      logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "verifier_unreadable", connectMode });
      return failureResponse(row, "error");
    }
  }
  const exchange = () => exchangeCode(rt.config, { code, redirectUri: installed ? null : row.redirect_uri, codeVerifier: verifier }, Date.now());
  let exchanged = await exchange();
  let exchangeAttempts = 1;
  if (!exchanged.ok && exchanged.kind === "transient") {
    await pause(EXCHANGE_RETRY_DELAY_MS);
    exchanged = await exchange();
    exchangeAttempts += 1;
  }
  if (!exchanged.ok) {
    await finishSignIn(rt, row, "failed", "error");
    const oauthError = exchanged.kind === "refused" || exchanged.kind === "client_credentials" ? exchanged.oauthError : undefined;
    logGithubApp({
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
    logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: `user_${user.kind}`, attempts: userAttempts, connectMode });
    return failureResponse(row, "github_busy");
  }

  // The GitHub account's age, for the free plan's rules (`cloud/freePlanGithub.ts`). Best effort: a settle reads it later otherwise.
  await recordGithubAccountCreated(rt.db, user.user, Date.now()).catch((error: unknown) => {
    logGithubApp({ event: "github_app.account_age_save_failed", userId: row.user_id, message: error instanceof Error ? error.message : "unknown" });
  });

  if (row.flow_kind === "account_auth") {
    return finishAccountAuthCallback(env, rt, row, user.user, exchanged.tokens, waitUntil);
  }

  const confirm = randomBase64Url(32);
  // Held sealed on the row before anything else is asked, so a request that dies leaves the token to the hourly sweep.
  const held = await rt.db.prepare(`
    update github_app_sign_ins set status = 'confirming', github_login = ?, github_user_id = ?, tokens_sealed = ?, confirm_hash = ?, expires_at = ?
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
  const previous = await loadGrant(rt.db, row.user_id);
  const replacesOther = previous != null && previous.github_user_id !== user.user.id;
  if (account?.githubAccount?.id === user.user.id && !replacesOther) {
    if (!await claimConfirm(rt.db, row.id)) return failurePage("used");
    return saveSignIn(env, rt, row, user.user, exchanged.tokens, { confirmedBy: "clerk_match", account, redirectStatus: 302 }, waitUntil);
  }
  return confirmPage({
    identity: { githubLogin: user.user.login, adeAccount: maskEmail(account?.emails[0]) },
    replacedLogin: replacesOther ? previous.github_login : null,
    action: GITHUB_APP_PATHS.callback,
    signInId: row.id,
    confirm,
    returnTarget: returnTarget(row),
    approvalPending: setupAction === "request",
  });
}

/** Ends a sign-in's wait for its confirm, once: its held tokens are the caller's to save or drop. */
async function claimConfirm(db: D1Database, signInId: string): Promise<boolean> {
  const claim = await db.prepare("update github_app_sign_ins set status = 'exchanging', confirm_hash = null where id = ? and status = 'confirming'")
    .bind(signInId).run();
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
async function handleConfirm(request: Request, env: GithubAppEnv, waitUntil?: WaitUntil): Promise<Response> {
  const rt = await githubAppRuntime(env);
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
  if (!GITHUB_APP_SIGN_IN_ID_PATTERN.test(id) || !confirm || confirm.length > 128 || (choice !== "connect" && choice !== "cancel")) {
    return failurePage("unknown");
  }
  const row = await rt.db.prepare("select * from github_app_sign_ins where id = ?").bind(id).first<SignInRow>();
  if (!row?.confirm_hash || !constantTimeEqual(await sha256Hex(confirm), row.confirm_hash)) {
    return failurePage(row && row.status !== "confirming" && row.status !== "pending" ? "used" : "unknown");
  }
  const now = Date.now();
  if (!await claimConfirm(rt.db, row.id) || !row.tokens_sealed || row.github_user_id == null || !row.github_login) {
    return failurePage("used");
  }
  let tokens: GithubTokens;
  try {
    tokens = JSON.parse(await unseal(rt.key, row.tokens_sealed, signInTokensAad(row.id, row.user_id))) as GithubTokens;
  } catch {
    await finishSignIn(rt, row, "failed", "error");
    logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "confirm_tokens_unreadable" });
    return failureResponse(row, "error", 303);
  }
  if (choice === "cancel" || row.expires_at <= now) {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
    if (choice === "cancel") {
      await finishSignIn(rt, row, "failed", "denied");
      logGithubApp({ event: "github_app.sign_in_failed", userId: row.user_id, client: row.client_kind, kind: "cancelled_at_confirm" });
      return failureResponse(row, "denied", 303);
    }
    await finishSignIn(rt, row, "expired", null);
    logGithubApp({ event: "github_app.sign_in_refused", userId: row.user_id, code: "expired_confirm", client: row.client_kind });
    return failureResponse(row, "expired", 303);
  }

  const user: GithubUser = { id: row.github_user_id, login: row.github_login };
  return saveSignIn(env, rt, row, user, tokens, { confirmedBy: "page", redirectStatus: 303 }, waitUntil);
}

/**
 * Saves a sign-in's held tokens as the account's grant, ends the row, and
 * sends the person back. The row is `exchanging`: its caller claimed it.
 */
async function saveSignIn(
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  row: SignInRow,
  user: GithubUser,
  tokens: GithubTokens,
  /** `page`: the person pressed Connect. `clerk_match`: the GitHub user is the one Clerk verified for the account. */
  how: { confirmedBy: "page" | "clerk_match"; account?: ClerkUserFacts | null; redirectStatus: 302 | 303 },
  waitUntil?: WaitUntil,
): Promise<Response> {
  const { saved, previous } = await saveGrant(rt, row.user_id, user, tokens, "web_flow", Date.now());
  if (!saved) {
    await finishSignIn(rt, row, "failed", "error");
    return failureResponse(row, "error", how.redirectStatus);
  }
  // C13: one live chain per account. Delete the previous token at GitHub
  // (that one token, never the whole authorization).
  if (previous) {
    const cleanup = deletePreviousToken(rt, previous, saved.access_token_sha256);
    if (waitUntil) waitUntil(cleanup); else await cleanup;
  }
  await rt.db.prepare("update github_app_sign_ins set status = 'done', result_code = 'ok', tokens_sealed = null where id = ? and status = 'exchanging'")
    .bind(row.id).run();
  const replacedLogin = previous && previous.github_user_id !== user.id ? previous.github_login : null;
  logGithubApp({
    event: "github_app.sign_in_completed",
    userId: row.user_id,
    client: row.client_kind,
    generation: saved.generation,
    replaced: previous ? (replacedLogin ? "other_github_user" : "same_github_user") : "none",
    connectMode: row.connect_mode,
    setupAction: row.setup_action ?? undefined,
    confirmedBy: how.confirmedBy,
  });
  captureConnectStep(env, waitUntil, row, "connected");

  const location = clientReturn(row, "ok");
  if (location) return redirect(location, how.redirectStatus);
  const account = how.account !== undefined ? how.account : await clerkUserOrNull(env, row.user_id);
  return connectedPage({ githubLogin: user.login, adeAccount: maskEmail(account?.emails[0]) }, replacedLogin, row.setup_action === "request");
}

// ---------------------------------------------------------------------------
// Token, status, disconnect

async function handleToken(request: Request, rt: GithubAppRuntime, userId: string, now: number): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (body.reason !== undefined && body.reason !== "expired" && body.reason !== "rejected") return badRequest("The reason must be expired or rejected.");
  let rejectedSha256: string | null = null;
  if (body.reason === "rejected") {
    if (typeof body.rejectedTokenSha256 !== "string" || !SHA256_HEX.test(body.rejectedTokenSha256)) {
      return badRequest("A rejected token needs its SHA-256 in lowercase hex.");
    }
    rejectedSha256 = body.rejectedTokenSha256;
  }
  const wait = await overLimit(rt.db, userId, "token", GITHUB_APP_TOKEN_LIMIT_PER_HOUR, 60 * 60_000, now);
  if (wait) return rateLimited(wait);

  const outcome = await serveToken(rt, userId, { rejectedSha256 }, now);
  switch (outcome.kind) {
    case "token": {
      logGithubApp({ event: "github_app.token_served", userId, generation: outcome.token.generation, reason: outcome.reason });
      const response: GithubAppTokenResponse = outcome.token;
      return json(response);
    }
    case "not_connected":
      return fail("not_connected", "GitHub isn't connected to your DAEX account.", 404);
    case "needs_reauth":
      return fail("needs_reauth", "Your GitHub connection ended. Connect GitHub again.", 409, { reason: outcome.reason });
    case "renewing":
      return withRetryAfter(fail("renewing", "DAEX is renewing your GitHub sign-in. Try again in a moment.", 503), outcome.retryAfterSec);
    case "unavailable":
      return githubUnavailable(outcome.retryAfterSec);
  }
}

async function handleStatus(rt: GithubAppRuntime, userId: string): Promise<Response> {
  const row = await loadGrant(rt.db, userId);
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

async function handleDisconnect(rt: GithubAppRuntime, userId: string): Promise<Response> {
  const { existed, deletedAtGitHub } = await removeGrant(rt, userId);
  if (existed) logGithubApp({ event: "github_app.disconnected", userId, deletedAtGitHub });
  const response: GithubAppDisconnectResponse = { ok: true, deletedAtGitHub, revokeAtGitHubUrl: GITHUB_APP_REVOKE_URL };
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

  const existing = await loadGrant(rt.db, userId);
  if (existing?.state === "active") {
    // A retry of an adoption that was saved but whose answer was lost: the
    // account holds this very token. Say adopted, so the machine deletes its
    // copy instead of keeping a second holder of the same refresh chain.
    if (existing.access_token_sha256 && constantTimeEqual(await sha256Hex(accessToken), existing.access_token_sha256)) {
      logGithubApp({ event: "github_app.adopted", userId, generation: existing.generation, repeated: true });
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
      logGithubApp({ event: "github_app.account_age_save_failed", userId, message: error instanceof Error ? error.message : "unknown" });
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
  logGithubApp({ event: "github_app.adopted", userId, generation: saved.generation, refreshed: tokens.accessToken !== accessToken });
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
  const grant = await loadGrant(rt.db, userId);
  if (grant && grant.access_token_sha256 === await sha256Hex(accessToken)) {
    return fail("live_token", "That token is the one your DAEX account uses. Disconnect GitHub instead.", 409);
  }
  if (!(await deleteToken(rt.config, accessToken))) return githubUnavailable(60);
  logGithubApp({ event: "github_app.retired", userId });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

// ---------------------------------------------------------------------------
// One-step GitHub account sign-in (Install & Authorize -> Clerk ticket)

const REDEEM_SECRET_SHAPE = /^[A-Za-z0-9_-]{32,128}$/;

async function authRateKey(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip")?.trim()
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "unknown";
  return `ip:${(await sha256Hex(ip)).slice(0, 32)}`;
}

async function handleAccountAuthStart(
  request: Request,
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  now: number,
  waitUntil?: WaitUntil,
): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const client = typeof body.client === "string" && CLIENT_KINDS.has(body.client as GithubAppClientKind)
    ? body.client as GithubAppClientKind
    : null;
  if (!client) return badRequest("Say which DAEX app is signing in: desktop, web, ios or cli.");

  let returnTo: string | null = null;
  if (client === "web") {
    const parsed = parseReturnTo(body.returnTo, trustedWebClientOrigins(env));
    if (parsed === false) return badRequest("The return address must be a page of the DAEX web app.");
    returnTo = parsed;
  }
  if (client === "ios") {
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
  const placeholderUserId = `anon:${id}`;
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
    placeholderUserId,
    await seal(rt.key, verifier, signInAad(id, placeholderUserId)),
    client,
    returnTo,
    redirectUri,
    now,
    expiresAt,
    connectMode,
    await sha256Hex(redeemSecret),
    signupMeta ? JSON.stringify(signupMeta) : null,
  ).run();

  let authorize: URL;
  if (connectMode === "install_and_auth") {
    authorize = new URL(`${rt.config.webBase}${GITHUB_APP_INSTALL_PATH}`);
    authorize.searchParams.set("state", state);
  } else {
    authorize = new URL(`${rt.config.webBase}/login/oauth/authorize`);
    authorize.searchParams.set("client_id", rt.config.clientId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", await sha256Base64Url(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
  }

  logGithubApp({ event: "github_app.account_auth_started", userId: placeholderUserId, client, connectMode, requested });
  captureGithubAppConnect(env, waitUntil, placeholderUserId, { step: "started", client, connectMode }, id, now);
  const response: GithubAppAccountAuthStartResponse = {
    signInId: id,
    authorizeUrl: authorize.toString(),
    redeemSecret,
    expiresAt,
    connectMode,
  };
  return json(response, 201);
}

async function finishAccountAuthCallback(
  env: GithubAppEnv,
  rt: GithubAppRuntime,
  row: SignInRow,
  user: GithubUser,
  tokens: GithubTokens,
  waitUntil?: WaitUntil,
): Promise<Response> {
  const dropToken = async () => {
    const dropped = deleteToken(rt.config, tokens.accessToken);
    if (waitUntil) waitUntil(dropped); else await dropped;
  };

  let emailsRead = await readGithubVerifiedEmails(rt.config, tokens.accessToken);
  if (!emailsRead.ok && emailsRead.kind === "transient") {
    await pause(EXCHANGE_RETRY_DELAY_MS);
    emailsRead = await readGithubVerifiedEmails(rt.config, tokens.accessToken);
  }
  const verifiedEmails = emailsRead.ok ? emailsRead.emails : [];

  let signupMeta: GithubAppSignupMeta | null = null;
  if (row.signup_meta_json) {
    try {
      signupMeta = sanitizeSignupMeta(JSON.parse(row.signup_meta_json));
    } catch {
      signupMeta = null;
    }
  }

  const resolved = await resolveOrCreateClerkUserForGithub(env, rt.db, user, verifiedEmails, signupMeta);
  if (!resolved.ok) {
    await dropToken();
    const code = resolved.kind === "no_verified_email" ? "no_verified_email" : "error";
    await finishSignIn(rt, row, "failed", code);
    logGithubApp({
      event: "github_app.account_auth_failed",
      userId: row.user_id,
      client: row.client_kind,
      kind: resolved.kind,
      connectMode: row.connect_mode,
    });
    return failureResponse(row, resolved.kind === "transient" ? "github_busy" : "error");
  }

  const { userId, isNewAccount } = resolved;
  const { saved, previous } = await saveGrant(rt, userId, user, tokens, "web_flow", Date.now());
  if (!saved) {
    await dropToken();
    await finishSignIn(rt, row, "failed", "error");
    return failureResponse(row, "error");
  }
  if (previous) {
    const cleanup = deletePreviousToken(rt, previous, saved.access_token_sha256);
    if (waitUntil) waitUntil(cleanup); else await cleanup;
  }

  const ticket = await mintClerkSignInTicket(env, userId);
  if (!ticket) {
    await finishSignIn(rt, row, "failed", "error");
    logGithubApp({ event: "github_app.account_auth_failed", userId, client: row.client_kind, kind: "ticket_failed", connectMode: row.connect_mode });
    return failureResponse(row, "error");
  }

  const sealedTicket = await seal(rt.key, ticket, signInTicketAad(row.id));
  const ticketExpiresAt = Date.now() + GITHUB_APP_AUTH_TICKET_TTL_SEC * 1000;
  await rt.db.prepare(`
    update github_app_sign_ins
    set status = 'done', result_code = 'ok', user_id = ?, github_login = ?, github_user_id = ?,
        tokens_sealed = null, ticket_sealed = ?, is_new_account = ?, expires_at = ?
    where id = ? and status = 'exchanging'
  `).bind(userId, user.login, user.id, sealedTicket, isNewAccount ? 1 : 0, ticketExpiresAt, row.id).run();

  logGithubApp({
    event: "github_app.account_auth_completed",
    userId,
    client: row.client_kind,
    connectMode: row.connect_mode,
    setupAction: row.setup_action ?? undefined,
    isNewAccount,
  });
  captureGithubAppConnect(env, waitUntil, userId, {
    step: "connected",
    client: row.client_kind,
    connectMode: row.connect_mode,
    setupAction: row.setup_action,
  }, row.id, Date.now());

  const location = clientReturn(row, "ok");
  if (location) return redirect(location, 302);
  return connectedPage({ githubLogin: user.login, adeAccount: null }, null, row.setup_action === "request");
}

async function handleAccountAuthRedeem(request: Request, rt: GithubAppRuntime, now: number): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const id = typeof body.signInId === "string" ? body.signInId : "";
  const redeemSecret = typeof body.redeemSecret === "string" ? body.redeemSecret : "";
  if (!GITHUB_APP_SIGN_IN_ID_PATTERN.test(id) || !REDEEM_SECRET_SHAPE.test(redeemSecret)) {
    return notFound();
  }
  const row = await rt.db.prepare("select * from github_app_sign_ins where id = ? and flow_kind = 'account_auth'")
    .bind(id).first<SignInRow>();
  if (!row?.redeem_secret_hash || !constantTimeEqual(await sha256Hex(redeemSecret), row.redeem_secret_hash)) {
    return notFound();
  }
  if (row.status === "pending" || row.status === "exchanging") {
    if (row.expires_at <= now) {
      await finishSignIn(rt, row, "expired", null);
      const expired: GithubAppAccountAuthRedeemResponse = {
        status: "expired", resultCode: null, setupAction: row.setup_action, connectMode: row.connect_mode,
      };
      return json(expired);
    }
    const pending: GithubAppAccountAuthRedeemResponse = {
      status: "pending", resultCode: null, setupAction: row.setup_action, connectMode: row.connect_mode,
    };
    return json(pending);
  }
  if (row.status === "failed" || row.status === "expired") {
    const ended: GithubAppAccountAuthRedeemResponse = {
      status: row.status,
      resultCode: row.result_code,
      githubLogin: row.github_login,
      setupAction: row.setup_action,
      connectMode: row.connect_mode,
    };
    return json(ended);
  }
  if (!row.ticket_sealed || row.expires_at <= now) {
    const expired: GithubAppAccountAuthRedeemResponse = {
      status: "expired",
      resultCode: null,
      githubLogin: row.github_login,
      setupAction: row.setup_action,
      connectMode: row.connect_mode,
    };
    return json(expired);
  }

  // Strictly single-use: clear the sealed ticket atomically before returning it.
  const consumed = await rt.db.prepare(
    "update github_app_sign_ins set ticket_sealed = null where id = ? and ticket_sealed is not null",
  ).bind(row.id).run();
  if ((consumed.meta?.changes ?? 0) !== 1) {
    const spent: GithubAppAccountAuthRedeemResponse = {
      status: "expired", resultCode: null, githubLogin: row.github_login, setupAction: row.setup_action, connectMode: row.connect_mode,
    };
    return json(spent);
  }

  let ticket: string;
  try {
    ticket = await unseal(rt.key, row.ticket_sealed, signInTicketAad(row.id));
  } catch {
    const err: GithubAppAccountAuthRedeemResponse = {
      status: "failed", resultCode: "error", setupAction: row.setup_action, connectMode: row.connect_mode,
    };
    return json(err);
  }
  const done: GithubAppAccountAuthRedeemResponse = {
    status: "done",
    resultCode: "ok",
    ticket,
    githubLogin: row.github_login,
    isNewAccount: row.is_new_account === 1,
    setupAction: row.setup_action,
    connectMode: row.connect_mode,
  };
  return json(done);
}

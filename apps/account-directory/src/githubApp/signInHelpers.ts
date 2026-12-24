import { fail } from "../cloud/http";
import { readBoundedBody } from "../sinkUtils";
import { GITHUB_APP_INSTALL_PATH } from "../../../desktop/src/shared/github/githubAppIdentity";
import {
  GITHUB_APP_MAX_BODY_BYTES,
  type GithubAppClientKind,
  type GithubAppClientReturnStatus,
  type GithubAppConnectMode,
  type GithubAppSetupAction,
} from "./contract";
import type { GithubAppEnv, GithubAppRuntime } from "./grants";
import { failurePage, type FailureKind } from "./pages";
import { sha256Base64Url } from "./seal";

export type WaitUntil = (promise: Promise<unknown>) => void;

export const badRequest = (message: string) => fail("bad_request", message, 400);

export const withRetryAfter = (response: Response, seconds: number): Response => {
  response.headers.set("retry-after", String(Math.max(1, Math.ceil(seconds))));
  return response;
};

export const rateLimited = (seconds: number) =>
  withRetryAfter(fail("rate_limited", "Too many requests. Try again soon.", 429), seconds);

export const githubUnavailable = (seconds: number) =>
  withRetryAfter(fail("github_unavailable", "GitHub isn't answering right now. Try again soon.", 503), seconds);

const MAX_RETURN_TO = 2048;

export async function readBody(request: Request): Promise<Record<string, unknown> | "too_large" | null> {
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

/** `returnTo` for the web: same origin as a trusted web client, an absolute https path, nothing else. */
export function parseReturnTo(raw: unknown, allowedOrigins: readonly string[]): string | null | false {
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
    url.searchParams.delete("code");
    return url.toString();
  } catch {
    return false;
  }
}

export async function buildAuthorizeUrl(
  rt: GithubAppRuntime,
  args: { connectMode: GithubAppConnectMode; pickAccount?: boolean; state: string; verifier: string; redirectUri: string },
): Promise<URL> {
  if (args.connectMode === "install_and_auth") {
    // One GitHub screen: pick repositories, install and authorize. GitHub
    // sends the person to the App's callback URL with `code`,
    // `installation_id`, `setup_action` and this `state`. No PKCE here.
    const authorize = new URL(`${rt.config.webBase}${GITHUB_APP_INSTALL_PATH}`);
    authorize.searchParams.set("state", args.state);
    return authorize;
  }
  const authorize = new URL(`${rt.config.webBase}/login/oauth/authorize`);
  authorize.searchParams.set("client_id", rt.config.clientId);
  authorize.searchParams.set("redirect_uri", args.redirectUri);
  authorize.searchParams.set("state", args.state);
  authorize.searchParams.set("code_challenge", await sha256Base64Url(args.verifier));
  authorize.searchParams.set("code_challenge_method", "S256");
  if (args.pickAccount) authorize.searchParams.set("prompt", "select_account");
  if (rt.app.scope) authorize.searchParams.set("scope", rt.app.scope);
  return authorize;
}

/** The origin of the App's first callback URL (`GITHUB_APP_INSTALL_CALLBACK_ORIGIN`), where GitHub's install page returns; null when unset or not https. */
export function installCallbackOrigin(env: GithubAppEnv): string | null {
  const configured = env.GITHUB_APP_INSTALL_CALLBACK_ORIGIN?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export type SignInRow = {
  id: string;
  user_id: string;
  code_verifier_sealed: string;
  client_kind: GithubAppClientKind;
  return_to: string | null;
  redirect_uri: string;
  status: "pending" | "exchanging" | "confirming" | "done" | "failed" | "expired";
  result_code: "ok" | "denied" | "error" | "requested" | "no_verified_email" | "two_factor_required" | "account_locked" | null;
  github_login: string | null;
  github_user_id: number | null;
  tokens_sealed: string | null;
  confirm_hash: string | null;
  expires_at: number;
  connect_mode: GithubAppConnectMode;
  setup_action: GithubAppSetupAction | null;
  flow_kind?: "connect" | "account_auth" | null;
  redeem_secret_hash?: string | null;
  signup_meta_json?: string | null;
};

/** 303 after the confirm form's POST, so the client page loads with a GET. */
export const redirect = (location: string, status: 302 | 303 = 302): Response => new Response(null, {
  status,
  headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
});

const IOS_CLIENT_SCHEMES = ["ade", "ade-beta"] as const;
type IosClientScheme = (typeof IOS_CLIENT_SCHEMES)[number];
export const isIosClientScheme = (raw: unknown): raw is IosClientScheme => IOS_CLIENT_SCHEMES.includes(raw as IosClientScheme);
/** A phone row's `return_to` holds its link scheme (`ade-beta` for the Beta app); anything else is `ade`. */
export const iosSchemeOf = (row: SignInRow): IosClientScheme => (row.return_to === "ade-beta" ? "ade-beta" : "ade");

/**
 * Where a phone or the web client goes after the callback. Null: show a page
 * (desktop, CLI). `setup`: GitHub's `setup_action`, after its install page.
 * `callbackCode`: single-use code delivered only for `account_auth` proof-of-possession.
 */
export function clientReturn(
  row: SignInRow,
  status: GithubAppClientReturnStatus,
  setup: GithubAppSetupAction | null = row.setup_action,
  callbackCode?: string,
): string | null {
  const isAccountAuth = row.flow_kind === "account_auth";
  if (row.client_kind === "ios") {
    const path = isAccountAuth ? "github/auth" : "github/connected";
    return `${iosSchemeOf(row)}://${path}?signIn=${encodeURIComponent(row.id)}&status=${status}${setup ? `&setup=${setup}` : ""}${callbackCode ? `&code=${encodeURIComponent(callbackCode)}` : ""}`;
  }
  if (row.client_kind === "web" && row.return_to) {
    const url = new URL(row.return_to);
    url.searchParams.set(isAccountAuth ? "githubAuth" : "githubSignIn", row.id);
    url.searchParams.set("status", status);
    if (setup) url.searchParams.set("setup", setup);
    if (callbackCode) url.searchParams.set("code", callbackCode);
    return url.toString();
  }
  return null;
}

/** Ends a sign-in that did not save a grant, and drops the tokens it held. */
export async function finishSignIn(
  rt: GithubAppRuntime,
  row: SignInRow,
  status: "failed" | "expired",
  resultCode: "denied" | "error" | "requested" | "no_verified_email" | "two_factor_required" | "account_locked" | null,
): Promise<void> {
  // Keep `redeem_secret_hash` (a non-secret SHA-256 hash swept by cron) so
  // `handleAccountAuthRedeem` can still verify the caller and return `failed`/`expired`.
  await rt.db.prepare(`
    update ${rt.app.signIns} set status = ?, result_code = ?, tokens_sealed = null, confirm_hash = null
    where id = ? and status in ('pending', 'exchanging', 'confirming')
  `).bind(status, resultCode, row.id).run();
}

export function failureResponse(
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

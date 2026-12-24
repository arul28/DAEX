import { trustedHttpsOrigin } from "../trustedOrigin";

/**
 * The GitHub calls this Worker makes for the ADE GitHub App user token:
 * the web-flow code exchange, the refresh, `GET /user`, and the token check
 * and delete of the OAuth applications API.
 *
 * Every function returns a classified result and never throws for an HTTP
 * or network failure. No result, error or log line carries a token, a code,
 * a verifier, or the client secret.
 *
 * GitHub answers a refused token request with HTTP 200 and an `error` field
 * (the desktop reads it the same way: `githubAppUserAuth.ts`), so the body is
 * read before the status is trusted.
 */

export type GithubOAuthConfig = {
  clientId: string;
  /** Null for a refresh of a device-flow token, which GitHub takes with no secret. */
  clientSecret: string | null;
  webBase: string;
  apiBase: string;
};

export type GithubTokens = {
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken: string | null;
  refreshExpiresAt: number | null;
};

export type GithubTokenFailure =
  /** The refresh token is spent, revoked or expired. */
  | { kind: "bad_refresh_token" }
  /** The code, verifier or redirect was refused (a reused code, a PKCE mismatch). */
  | { kind: "refused"; oauthError: string }
  /** The client id or secret is wrong: a Worker setting, not the user's grant. */
  | { kind: "client_credentials"; oauthError: string }
  /** 429, 5xx, a network failure, a timeout, or a 200 with no token. */
  | { kind: "transient"; status: number; retryAfterSec: number | null };

export type GithubTokenResult = { ok: true; tokens: GithubTokens } | ({ ok: false } & GithubTokenFailure);

const USER_AGENT = "DAEX-account-directory";
const API_VERSION = "2022-11-28";
/** Below the 45 s lease, so a hung request never outlives the lease that guards it. */
export const GITHUB_REQUEST_TIMEOUT_MS = 20_000;
/** A token with no expiry (the App's "expire user tokens" setting off) is served as if it lived this long. */
export const NON_EXPIRING_ACCESS_AT = 8_640_000_000_000;

const DEFAULT_WEB_BASE = "https://github.com";
const DEFAULT_API_BASE = "https://api.github.com";

/** The two base URLs, or null when one is set to something this Worker will not trust. */
export function githubBases(env: { GITHUB_WEB_BASE_URL?: string; GITHUB_API_BASE_URL?: string }): { webBase: string; apiBase: string } | null {
  const webBase = env.GITHUB_WEB_BASE_URL?.trim() ? trustedHttpsOrigin(env.GITHUB_WEB_BASE_URL) : DEFAULT_WEB_BASE;
  const apiBase = env.GITHUB_API_BASE_URL?.trim() ? trustedHttpsOrigin(env.GITHUB_API_BASE_URL) : DEFAULT_API_BASE;
  return webBase && apiBase ? { webBase, apiBase } : null;
}

function retryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 3600);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.min(3600, Math.ceil((at - Date.now()) / 1000))) : null;
}

const readString = (payload: Record<string, unknown> | null, key: string): string | null =>
  typeof payload?.[key] === "string" && (payload[key] as string).trim() ? (payload[key] as string).trim() : null;

const readNumber = (payload: Record<string, unknown> | null, key: string): number | null => {
  const value = payload?.[key];
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const value = await response.json() as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const CLIENT_CREDENTIAL_ERRORS = new Set(["incorrect_client_credentials", "invalid_client"]);

async function postTokenForm(config: GithubOAuthConfig, form: Record<string, string>, now: number): Promise<GithubTokenResult> {
  let response: Response;
  try {
    response = await fetch(`${config.webBase}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "transient", status: 0, retryAfterSec: null };
  }
  if (response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, kind: "transient", status: response.status, retryAfterSec: retryAfterSeconds(response) };
  }
  const payload = await readJson(response);
  const oauthError = readString(payload, "error");
  if (oauthError === "bad_refresh_token") return { ok: false, kind: "bad_refresh_token" };
  if (oauthError && CLIENT_CREDENTIAL_ERRORS.has(oauthError)) return { ok: false, kind: "client_credentials", oauthError };
  if (oauthError) return { ok: false, kind: "refused", oauthError: oauthError.slice(0, 64) };
  const accessToken = readString(payload, "access_token");
  if (!response.ok || !accessToken) {
    return { ok: false, kind: "transient", status: response.ok ? 502 : response.status, retryAfterSec: retryAfterSeconds(response) };
  }
  const expiresIn = readNumber(payload, "expires_in");
  const refreshToken = readString(payload, "refresh_token");
  const refreshExpiresIn = readNumber(payload, "refresh_token_expires_in");
  return {
    ok: true,
    tokens: {
      accessToken,
      accessExpiresAt: expiresIn ? now + expiresIn * 1000 : NON_EXPIRING_ACCESS_AT,
      refreshToken,
      refreshExpiresAt: refreshToken && refreshExpiresIn ? now + refreshExpiresIn * 1000 : null,
    },
  };
}

/**
 * The web-flow code exchange (client secret, and the PKCE verifier when the
 * authorize request sent a challenge). A code from GitHub's install page
 * (`connect_mode` `install_and_auth`) comes with neither a challenge nor our
 * `redirect_uri` (GitHub picks the App's callback URL), so both are left out
 * for it: GitHub refuses a verifier it never saw a challenge for.
 */
export function exchangeCode(
  config: GithubOAuthConfig & { clientSecret: string },
  args: { code: string; redirectUri: string | null; codeVerifier: string | null },
  now: number,
): Promise<GithubTokenResult> {
  return postTokenForm(config, {
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code: args.code,
    ...(args.redirectUri ? { redirect_uri: args.redirectUri } : {}),
    ...(args.codeVerifier ? { code_verifier: args.codeVerifier } : {}),
  }, now);
}

export type GithubInstallationCountResult = { ok: true; count: number } | { ok: false };

/**
 * `GET /user/installations` with the App's user token: how many installations
 * of this App the person can reach (GitHub lists only this App's for its own
 * user tokens). One page of one: `total_count` is the answer.
 */
export async function countUserInstallations(config: GithubOAuthConfig, accessToken: string): Promise<GithubInstallationCountResult> {
  let response: Response;
  try {
    response = await fetch(`${config.apiBase}/user/installations?per_page=1`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false };
  }
  const payload = await readJson(response);
  const count = payload?.total_count;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? { ok: true, count } : { ok: false };
}

/** A refresh. `clientSecret: null` for a token that came from the device flow. */
export function refreshTokens(config: GithubOAuthConfig, refreshToken: string, now: number): Promise<GithubTokenResult> {
  return postTokenForm(config, {
    client_id: config.clientId,
    ...(config.clientSecret ? { client_secret: config.clientSecret } : {}),
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  }, now);
}

/** `createdAt`: when the GitHub account was made (ms), when GitHub's answer named it (`GET /user` does; the token check's user doesn't). */
export type GithubUser = {
  id: number;
  login: string;
  createdAt?: number | null;
  name?: string | null;
  email?: string | null;
};
export type GithubUserResult = { ok: true; user: GithubUser } | { ok: false; kind: "invalid_token" | "transient" };
/** Why a public read failed, for the log and Sentry: `code` is a closed code, `status` 0 when GitHub never answered. */
export type PublicGithubUserFailure = {
  kind: "not_found" | "transient";
  /** `rate_limited`, `http_<status>`, `timeout`, `unreachable`, `bad_answer` or `bad_id`. */
  code: string;
  status: number;
  /** GitHub's `x-ratelimit-remaining`, when it sent one. */
  rateLimitRemaining: number | null;
};
export type PublicGithubUserResult = { ok: true; user: GithubUser } | ({ ok: false } & PublicGithubUserFailure);

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

function parseUser(value: unknown): GithubUser | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = record.id;
  const login = record.login;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof login !== "string" || !LOGIN.test(login)) return null;
  const createdAt = typeof record.created_at === "string" ? Date.parse(record.created_at) : NaN;
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim().slice(0, 128) : null;
  const email = typeof record.email === "string" && record.email.trim() ? record.email.trim().toLowerCase().slice(0, 254) : null;
  return {
    id,
    login,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
  };
}

export type GithubVerifiedEmailsResult =
  | { ok: true; emails: string[] }
  | { ok: false; kind: "invalid_token" | "transient" };

const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * `GET /user/emails` with the App's user token: returns strictly verified email
 * addresses, primary first and non-noreply before GitHub noreply addresses.
 */
export async function readGithubVerifiedEmails(
  config: GithubOAuthConfig,
  accessToken: string,
): Promise<GithubVerifiedEmailsResult> {
  let response: Response;
  try {
    response = await fetch(`${config.apiBase}/user/emails`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "transient" };
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, kind: "invalid_token" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, kind: "transient" };
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return { ok: false, kind: "transient" };
  }
  if (!Array.isArray(raw)) return { ok: false, kind: "transient" };
  const verified: Array<{ email: string; primary: boolean; noreply: boolean }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.verified !== true || typeof record.email !== "string") continue;
    const email = record.email.trim().toLowerCase();
    if (!email || email.length > 254 || !SIMPLE_EMAIL.test(email) || seen.has(email)) continue;
    seen.add(email);
    verified.push({
      email,
      primary: record.primary === true,
      noreply: email.endsWith("@users.noreply.github.com"),
    });
  }
  verified.sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    if (a.noreply !== b.noreply) return a.noreply ? 1 : -1;
    return 0;
  });
  return { ok: true, emails: verified.map((entry) => entry.email) };
}

/** `GET /user` with the user token: the GitHub id and login it belongs to. */
export async function readGithubUser(config: GithubOAuthConfig, accessToken: string): Promise<GithubUserResult> {
  let response: Response;
  try {
    response = await fetch(`${config.apiBase}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "transient" };
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, kind: "invalid_token" };
  }
  const user = response.ok ? parseUser(await readJson(response)) : null;
  if (!response.ok) await response.body?.cancel().catch(() => {});
  return user ? { ok: true, user } : { ok: false, kind: "transient" };
}

function rateLimitRemainingOf(response: Response): number | null {
  const raw = response.headers.get("x-ratelimit-remaining")?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : null;
}

/**
 * `GET /user/{id}` without any user OAuth token: public GitHub profile lookup
 * by numeric user id, used to verify `id` and read `created_at` for a
 * Clerk-verified GitHub identity when no GitHub App grant exists yet.
 *
 * Sent with no credentials, so it shares the Worker's egress IP with everyone
 * else's 60 requests an hour. The App's client id and secret are not sent to
 * lift that: GitHub documents them for public data only for OAuth Apps, and
 * this is a GitHub App.
 */
export async function readPublicGithubUser(
  config: Pick<GithubOAuthConfig, "apiBase">,
  githubUserId: number,
): Promise<PublicGithubUserResult> {
  if (!Number.isSafeInteger(githubUserId) || githubUserId <= 0) {
    return { ok: false, kind: "not_found", code: "bad_id", status: 0, rateLimitRemaining: null };
  }
  let response: Response;
  try {
    response = await fetch(`${config.apiBase}/user/${githubUserId}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const code = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable";
    return { ok: false, kind: "transient", code, status: 0, rateLimitRemaining: null };
  }
  const { status } = response;
  const rateLimitRemaining = rateLimitRemainingOf(response);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    // GitHub's primary limit is a 403 with none left; its secondary limits are a 429, or a 403 with `retry-after`.
    const rateLimited = status === 429 || (status === 403 && (rateLimitRemaining === 0 || response.headers.has("retry-after")));
    return {
      ok: false,
      kind: status === 404 ? "not_found" : "transient",
      code: rateLimited ? "rate_limited" : `http_${status}`,
      status,
      rateLimitRemaining,
    };
  }
  const user = parseUser(await readJson(response));
  if (!user || user.id !== githubUserId) return { ok: false, kind: "transient", code: "bad_answer", status, rateLimitRemaining };
  return { ok: true, user };
}

function basicAuth(config: GithubOAuthConfig & { clientSecret: string }): string {
  return `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`;
}

export type GithubTokenCheck =
  | { kind: "valid"; user: GithubUser | null }
  | { kind: "invalid" }
  | { kind: "transient" };

/**
 * `POST /applications/{client_id}/token`: is this token one of this App's,
 * and still valid? 404 (and 422) mean no.
 */
export async function checkToken(config: GithubOAuthConfig & { clientSecret: string }, accessToken: string): Promise<GithubTokenCheck> {
  let response: Response;
  try {
    response = await fetch(`${config.apiBase}/applications/${encodeURIComponent(config.clientId)}/token`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: basicAuth(config),
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { kind: "transient" };
  }
  if (response.status === 404 || response.status === 422) {
    await response.body?.cancel().catch(() => {});
    return { kind: "invalid" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { kind: "transient" };
  }
  const payload = await readJson(response);
  return { kind: "valid", user: parseUser(payload?.user) };
}

/**
 * `DELETE /applications/{client_id}/token`: deletes one token, never the
 * whole authorization (other ADE accounts and old machines keep theirs).
 * True when GitHub confirmed it or no longer knows the token.
 */
export async function deleteToken(config: GithubOAuthConfig & { clientSecret: string }, accessToken: string): Promise<boolean> {
  try {
    const response = await fetch(`${config.apiBase}/applications/${encodeURIComponent(config.clientId)}/token`, {
      method: "DELETE",
      headers: {
        accept: "application/vnd.github+json",
        authorization: basicAuth(config),
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    return response.status === 204 || response.status === 404 || response.status === 422;
  } catch {
    return false;
  }
}

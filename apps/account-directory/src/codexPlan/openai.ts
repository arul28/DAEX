/**
 * ChatGPT's sign-in server as Codex uses it: the device code flow, the token
 * exchange, renewal and revocation. Every answer is a result; nothing here
 * throws or logs, so no token can reach a log.
 */
const ISSUER = "https://auth.openai.com";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TIMEOUT_MS = 12_000;
/** A device code is good for 15 minutes. */
export const DEVICE_CODE_TTL_MS = 15 * 60_000;
export const DEVICE_PAGE_URL = `${ISSUER}/codex/device`;

export type CodexLogin = {
  idToken: string;
  accessToken: string;
  refreshToken: string;
  chatgptAccountId: string;
  chatgptUserId: string | null;
  email: string | null;
  plan: string | null;
  accessExpiresAt: number;
};

/** `refused`: OpenAI said no for good. `unavailable`: no usable answer; try again later. */
type Failure = { ok: false; kind: "refused" | "unavailable"; status: number };

async function post(path: string, body: Record<string, string>, form = false): Promise<{ status: number; body: Record<string, unknown> | null }> {
  try {
    const response = await fetch(`${ISSUER}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
      // A redirect would carry the login to another address.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A block or error page, not an answer.
    }
    return { status: response.status, body: parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null };
  } catch {
    return { status: 0, body: null };
  }
}

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

function claimsOf(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (char) => char.charCodeAt(0))));
    return claims && typeof claims === "object" ? claims as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const authClaims = (claims: Record<string, unknown>): Record<string, unknown> =>
  (claims["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;

/** The tokens of an answer, with the parts it left out taken from the login before it. */
function loginOf(body: Record<string, unknown> | null, now: number, before?: CodexLogin): CodexLogin | null {
  const accessToken = textOf(body?.access_token);
  const idToken = textOf(body?.id_token) ?? before?.idToken;
  const refreshToken = textOf(body?.refresh_token) ?? before?.refreshToken;
  if (!accessToken || !idToken || !refreshToken) return null;
  const id = claimsOf(idToken);
  const auth = authClaims(id);
  const access = claimsOf(accessToken);
  const chatgptAccountId = textOf(auth.chatgpt_account_id) ?? textOf(authClaims(access).chatgpt_account_id) ?? before?.chatgptAccountId;
  if (!chatgptAccountId) return null;
  const expiresIn = typeof body?.expires_in === "number" && body.expires_in > 0 ? body.expires_in * 1000 : 60 * 60_000;
  return {
    idToken, accessToken, refreshToken, chatgptAccountId,
    chatgptUserId: textOf(auth.chatgpt_user_id) ?? textOf(auth.user_id) ?? before?.chatgptUserId ?? null,
    email: textOf(id.email) ?? textOf((id["https://api.openai.com/profile"] as { email?: unknown } | undefined)?.email) ?? before?.email ?? null,
    plan: textOf(auth.chatgpt_plan_type) ?? before?.plan ?? null,
    accessExpiresAt: typeof access.exp === "number" ? access.exp * 1000 : now + expiresIn,
  };
}

export async function startDeviceCode(): Promise<
  { ok: true; deviceAuthId: string; userCode: string; intervalSec: number } | Failure
> {
  const answer = await post("/api/accounts/deviceauth/usercode", { client_id: CLIENT_ID });
  const deviceAuthId = textOf(answer.body?.device_auth_id);
  const userCode = textOf(answer.body?.user_code) ?? textOf(answer.body?.usercode);
  if (answer.status !== 200 || !deviceAuthId || !userCode) return { ok: false, kind: answer.status === 404 ? "refused" : "unavailable", status: answer.status };
  const interval = Number(answer.body?.interval);
  return { ok: true, deviceAuthId, userCode, intervalSec: interval >= 1 && interval <= 60 ? Math.ceil(interval) : 5 };
}

/** `waiting`: the person has not finished on ChatGPT's page yet. */
export async function readDeviceCode(deviceAuthId: string, userCode: string): Promise<
  { ok: true; code: string; verifier: string } | { ok: false; kind: "waiting" | "unavailable"; status: number }
> {
  const answer = await post("/api/accounts/deviceauth/token", { device_auth_id: deviceAuthId, user_code: userCode });
  const code = textOf(answer.body?.authorization_code);
  const verifier = textOf(answer.body?.code_verifier);
  if (answer.status === 200 && code && verifier) return { ok: true, code, verifier };
  // 403 and 404 are this endpoint's "not yet".
  return { ok: false, kind: answer.status === 403 || answer.status === 404 ? "waiting" : "unavailable", status: answer.status };
}

export async function exchangeDeviceCode(code: string, verifier: string, now: number): Promise<{ ok: true; login: CodexLogin } | Failure> {
  const answer = await post("/oauth/token", {
    grant_type: "authorization_code", code, redirect_uri: `${ISSUER}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier: verifier,
  }, true);
  const login = answer.status === 200 ? loginOf(answer.body, now) : null;
  if (login) return { ok: true, login };
  return { ok: false, kind: answer.body && answer.status >= 200 && answer.status < 500 && answer.status !== 429 ? "refused" : "unavailable", status: answer.status };
}

/** Uses the refresh token up: what comes back must be saved before anything else asks. */
export async function renewLogin(login: CodexLogin, now: number): Promise<{ ok: true; login: CodexLogin } | Failure> {
  const answer = await post("/oauth/token", { client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: login.refreshToken });
  const next = answer.status === 200 ? loginOf(answer.body, now, login) : null;
  if (next) return { ok: true, login: next };
  // Only OpenAI's own JSON refusal ends a login. A block page with the same status does not.
  const refused = answer.body !== null && (answer.status === 401 || answer.status === 400);
  return { ok: false, kind: refused ? "refused" : "unavailable", status: answer.status };
}

/** Best effort: signs this login out at ChatGPT (RFC 7009 form-encoded revocation). */
export async function revokeLogin(login: CodexLogin): Promise<boolean> {
  const answer = await post("/oauth/revoke", { client_id: CLIENT_ID, token: login.refreshToken, token_type_hint: "refresh_token" }, true);
  return answer.status >= 200 && answer.status < 300;
}

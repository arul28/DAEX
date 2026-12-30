/**
 * Live quota for Kimi, Cursor, Copilot, and Grok: credentials,
 * requests, and polling. The response parsers are in `providerQuotaParsers.ts`.
 *
 * The request shapes follow the public CodexBar provider notes. ADE does not
 * copy that app, does not import browser cookies, and does not log credentials.
 * A provider with no local credential returns `not_signed_in` before any
 * network call, so an unsigned install never becomes an error chip.
 */
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import path from "node:path";
import { access, readFile } from "node:fs/promises";
import type {
  UsageProvider,
  UsageProviderErrorKind,
  UsageSnapshot,
  UsageWindow,
} from "../../../shared/types";
import { boundedAgentReason } from "../../../shared/chatErrorPresentation";
import { getApiKey } from "../ai/apiKeyStore";
import { parseCopilotLoggedInUsers } from "../ai/authDetector";
import { getMachineMainLogger } from "../logging/machineLogger";
import { readCopilotCurrentAuth } from "../chat/copilotSdkPool";
import { openReadOnlyDatabase } from "../projects/readOnlySqlite";
import { resolveKimiCodeLogin } from "../shared/kimiCodeLogin";
import { COPILOT_TOKEN_ENV_KEYS, copilotConfigHome, grokConfigHome } from "../shared/providerConfigHomes";
import { withCopilotCarriedEnv } from "../providerLogins/providerLoginCopilotEnv";
import { asRecord, finiteNumberOrNull, sha256Hex, toOptionalString } from "../shared/utils";
import { runGhAuthTokenCommand } from "../github/ghCliAuth";
import {
  parseCopilotIdentity,
  parseCopilotQuota,
  parseCursorUsageSummary,
  parseFactorySessionCredits,
  parseGrokCredits,
  parseKimiIdentity,
  parseKimiUsage,
  stringField,
} from "./providerQuotaParsers";
import type { UsageProviderPollContext, UsageProviderPollResult } from "./usageProviderStrategies";

const HTTP_TIMEOUT_MS = 4_000;
const GH_TOKEN_TTL_MS = 15 * 60_000;
const RUNTIME_AUTH_TTL_MS = 15 * 60_000;
/** The Copilot runtime's last account answer; `auth: null` after a failed read, so automatic polls do not start a runtime each time. */
let copilotRuntimeAuthCache: { at: number; auth: unknown; signIn: string } | null = null;
/** How old that answer may be once a Copilot chat turn has spent credits since. */
const RUNTIME_AUTH_SPENT_TTL_MS = 5 * 60_000;
let copilotCreditsSpentAt = 0;

/** A Copilot chat turn ended here: the meter reads the account again sooner. */
export function noteCopilotCreditsSpent(): void {
  copilotCreditsSpentAt = Date.now();
}

const CURSOR_USAGE_URL = "https://cursor.com/api/usage-summary";
const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";
const COPILOT_USER_URL = "https://api.github.com/user";
const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const FACTORY_SESSIONS_URL = "https://api.factory.ai/api/v0/sessions";

type QuotaFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type ExtraQuotaIo = {
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  fetchImpl?: QuotaFetch;
  readText?: (filePath: string) => Promise<string | null>;
  readCursorSession?: (dbPath: string) => Promise<{ token: string | null; unreadable: boolean }>;
  readGhToken?: (force: boolean) => Promise<string | null>;
  readFactoryApiKey?: () => string | null;
  readCursorApiKey?: () => string | null;
  /** The Copilot runtime's `account.getCurrentAuth` answer; throws when the runtime cannot answer. */
  readCopilotRuntimeAuth?: (env: NodeJS.ProcessEnv, baseDirectory: string) => Promise<unknown>;
  /** Optional DAEX Copilot OAuth / stored PAT token resolver (injectable for hermetic tests). */
  resolveCopilotAccountToken?: (env: NodeJS.ProcessEnv) => Promise<{ token: string; login?: string | null } | null>;
};

type ResolvedIo = {
  nowMs: number;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  platform: NodeJS.Platform;
  fetchImpl: QuotaFetch;
  readText: (filePath: string) => Promise<string | null>;
  readCursorSession: (dbPath: string) => Promise<{ token: string | null; unreadable: boolean }>;
  readGhToken: (force: boolean) => Promise<string | null>;
  readFactoryApiKey: () => string | null;
  readCursorApiKey: () => string | null;
  readCopilotRuntimeAuth: (env: NodeJS.ProcessEnv, baseDirectory: string) => Promise<unknown>;
  resolveCopilotAccountToken: (env: NodeJS.ProcessEnv) => Promise<{ token: string; login?: string | null } | null>;
};

async function defaultResolveCopilotAccountToken(
  env: NodeJS.ProcessEnv,
): Promise<{ token: string; login?: string | null } | null> {
  try {
    const { resolveCopilotSessionAuth } = await import("../ai/copilotAccountAuth");
    const auth = await resolveCopilotSessionAuth({ env });
    if (auth.kind === "oauth") {
      const { accessToken } = await auth.acquireToken();
      return { token: accessToken, login: auth.login };
    }
    if (auth.kind === "pat") {
      return { token: auth.token, login: null };
    }
  } catch {
    getMachineMainLogger().warn("copilot.quota_account_lookup_failed");
  }
  return null;
}

function resolveIo(io: ExtraQuotaIo = {}): ResolvedIo {
  return {
    nowMs: io.nowMs ?? Date.now(),
    env: io.env ?? process.env,
    homeDir: io.homeDir ?? homedir(),
    platform: io.platform ?? process.platform,
    fetchImpl: io.fetchImpl ?? ((input, init) => fetch(input, init)),
    readText: io.readText ?? readTextFile,
    readCursorSession: io.readCursorSession ?? readCursorSessionToken,
    readGhToken: io.readGhToken ?? readCachedGhAuthToken,
    readFactoryApiKey: io.readFactoryApiKey ?? (() => readStoredApiKey("droid")),
    readCursorApiKey: io.readCursorApiKey ?? (() => readStoredApiKey("cursor")),
    readCopilotRuntimeAuth: io.readCopilotRuntimeAuth ?? ((env, baseDirectory) => readCopilotCurrentAuth({ env, baseDirectory })),
    resolveCopilotAccountToken: io.resolveCopilotAccountToken ?? (io.fetchImpl ? async () => null : defaultResolveCopilotAccountToken),
  };
}

function notSignedIn(): UsageProviderPollResult {
  return { disposition: "not_signed_in", windows: [], errors: [] };
}

type IdentityProvider = "kimi" | "copilot";
type QuotaIdentity = { email: string | null };

/**
 * The last identity each provider's identity call returned, and a fingerprint
 * of the credential it was read with. The account id is `<provider>:<email>`
 * only while that call answers; one failed call used to stamp the windows
 * `<provider>:local`, a different account to the burn-rate history, which then
 * restarted its samples and lost the turn join for its whole retention window.
 *
 * The remembered email is reused only for the same credential. A different
 * credential may be a different account, and stamping it with the old email
 * would file one account's quota under another. Kimi rotates its access token
 * on refresh, so a refresh that lands on a failed `/me` reads as unknown for
 * that one poll — never as the wrong account. The fingerprint is a truncated
 * SHA-256, in memory only, never logged, and forgotten on sign-out.
 */
const lastQuotaIdentity = new Map<IdentityProvider, { fingerprint: string; identity: QuotaIdentity }>();

function signedOut(provider: IdentityProvider): UsageProviderPollResult {
  lastQuotaIdentity.delete(provider);
  return notSignedIn();
}

async function quotaIdentity(
  provider: IdentityProvider,
  credential: string,
  request: Promise<HttpJson>,
  parse: (body: unknown) => QuotaIdentity,
): Promise<QuotaIdentity> {
  const fingerprint = sha256Hex(credential).slice(0, 16);
  const response = await request;
  if (!response.ok) {
    const remembered = lastQuotaIdentity.get(provider);
    return remembered?.fingerprint === fingerprint ? remembered.identity : { email: null };
  }
  const identity = { email: parse(response.body).email };
  lastQuotaIdentity.set(provider, { fingerprint, identity });
  return identity;
}

/** Test seam: forget every remembered identity. */
export function resetQuotaIdentityCacheForTests(): void {
  lastQuotaIdentity.clear();
  copilotRuntimeAuthCache = null;
  copilotCreditsSpentAt = 0;
}

function expiryMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value !== "string" || !value.trim()) return null;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber > 1e9) return asNumber > 1e12 ? asNumber : asNumber * 1000;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function appDataDir(io: ResolvedIo): string {
  const configured = io.env.APPDATA?.trim();
  return configured && configured.length > 0
    ? configured
    : path.join(io.homeDir, "AppData", "Roaming");
}

function xdgConfigDir(io: ResolvedIo): string {
  const configured = io.env.XDG_CONFIG_HOME?.trim();
  return configured && configured.length > 0 ? configured : path.join(io.homeDir, ".config");
}

export function cursorStateDbPath(io: Pick<ResolvedIo, "homeDir" | "platform" | "env">): string {
  if (io.platform === "darwin") {
    return path.join(io.homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (io.platform === "win32") {
    return path.join(appDataDir(io as ResolvedIo), "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return path.join(xdgConfigDir(io as ResolvedIo), "Cursor", "User", "globalStorage", "state.vscdb");
}

export function copilotHostsPath(io: Pick<ResolvedIo, "homeDir" | "platform" | "env">): string {
  if (io.platform === "win32") return path.join(appDataDir(io as ResolvedIo), "github-copilot", "hosts.json");
  return path.join(xdgConfigDir(io as ResolvedIo), "github-copilot", "hosts.json");
}

function sqliteText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.replace(/\0/g, "").trim();
    return text.length > 0 ? text : null;
  }
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString("utf8").replace(/\0/g, "").trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

function jwtPayload(token: string): { exp?: unknown; sub?: unknown } | null {
  const jwt = token.includes("::") ? token.slice(token.lastIndexOf("::") + 2) : token;
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown; sub?: unknown };
  } catch {
    return null;
  }
}

function jwtExpiryMs(token: string): number | null {
  const exp = finiteNumberOrNull(jwtPayload(token)?.exp);
  return exp == null ? null : exp * 1000;
}

/**
 * `cursor.com` rejects the bare access token as `WorkosCursorSessionToken`.
 * The cookie value is `userId::accessToken`. The user id is the JWT `sub`
 * after the last `|` (`github|12345678` → `12345678`). A token that already
 * contains `::` is already in that shape.
 */
export function cursorSessionCookie(token: string): string {
  const trimmed = token.trim();
  if (!trimmed || trimmed.includes("::")) return trimmed;
  const sub = jwtPayload(trimmed)?.sub;
  if (typeof sub !== "string" || !sub.trim()) return trimmed;
  const userId = sub.includes("|") ? sub.slice(sub.lastIndexOf("|") + 1) : sub.trim();
  if (!userId || userId.includes(".")) return trimmed;
  return `${userId}::${trimmed}`;
}

export function usableSessionToken(token: string | null, nowMs: number): string | null {
  if (!token) return null;
  const exp = jwtExpiryMs(token);
  if (exp != null && exp <= nowMs + 60_000) return null;
  return token;
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export async function readCursorSessionToken(dbPath: string): Promise<{ token: string | null; unreadable: boolean }> {
  try {
    await access(dbPath);
  } catch {
    return { token: null, unreadable: false };
  }
  let db: DatabaseSync | null = null;
  try {
    // Loads `node:sqlite` only now, when a Cursor session file is actually there.
    db = openReadOnlyDatabase(dbPath);
    const row = db.prepare("select value from ItemTable where key = ?").get("cursorAuth/accessToken") as { value?: unknown } | undefined;
    return { token: sqliteText(row?.value ?? null), unreadable: false };
  } catch {
    return { token: null, unreadable: true };
  } finally {
    db?.close();
  }
}

function rejectedGrokToken(token: string): boolean {
  if (token.startsWith("xai-")) return true;
  if (/^cookie\s*:/i.test(token)) return true;
  if (token.includes("=") && !token.includes(".")) return true;
  return false;
}

export function readGrokBearer(auth: unknown, nowMs: number, envToken?: string | null): {
  token: string;
  email: string | null;
} | null {
  const root = asRecord(auth);
  const entries: Array<Record<string, unknown>> = [];
  if (root) {
    if (typeof root.key === "string") entries.push(root);
    const ranked = Object.entries(root)
      .filter(([, value]) => asRecord(value)?.key)
      .sort(([left], [right]) => Number(right.includes("auth.x.ai")) - Number(left.includes("auth.x.ai")));
    for (const [, value] of ranked) {
      const entry = asRecord(value);
      if (entry) entries.push(entry);
    }
  }
  for (const entry of entries) {
    const token = stringField(entry, "key");
    if (!token || rejectedGrokToken(token)) continue;
    const expires = expiryMs(entry.expires_at ?? entry.expiresAt);
    if (expires != null && expires <= nowMs + 60_000) continue;
    return { token, email: stringField(entry, "email") };
  }
  const pasted = envToken?.trim() ?? "";
  if (!pasted || rejectedGrokToken(pasted)) return null;
  return { token: pasted, email: null };
}

export function readCopilotTokenFromHosts(raw: string): string | null {
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return null;
    for (const value of Object.values(parsed)) {
      const token = stringField(asRecord(value), "oauth_token", "oauthToken");
      if (token) return token;
    }
    return null;
  } catch {
    return null;
  }
}

export function readKimiAccessToken(auth: unknown, nowMs: number): string | null {
  const root = asRecord(auth);
  const credentials = asRecord(root?.tokens) ?? root;
  if (!credentials) return null;
  const token = stringField(credentials, "access_token");
  if (!token) return null;
  const expires = expiryMs(credentials.expires_at ?? credentials.expiresAt);
  if (expires != null && expires <= nowMs + 60_000) return null;
  return token;
}

function readStoredApiKey(provider: "droid" | "cursor"): string | null {
  try {
    return getApiKey(provider)?.trim() || null;
  } catch {
    return null;
  }
}

function factoryApiKey(io: ResolvedIo): string | null {
  const key = io.readFactoryApiKey()?.trim() || envToken(io.env, "FACTORY_API_KEY");
  return key?.startsWith("fk-") ? key : null;
}

type HttpJson =
  | { ok: true; body: unknown }
  | { ok: false; errorKind: UsageProviderErrorKind; detail: string; message?: string; status?: number };

/** The reason a provider gave for refusing, when its 403 body names one. */
async function refusalMessage(response: Response): Promise<string | undefined> {
  try {
    const body = asRecord(await response.json());
    const message = toOptionalString(body?.message)
      ?? toOptionalString(asRecord(body?.error)?.message)
      ?? toOptionalString(body?.error)
      ?? toOptionalString(body?.detail);
    return message ? boundedAgentReason(message) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchJson(
  fetchImpl: QuotaFetch,
  url: string,
  headers: Record<string, string>,
): Promise<HttpJson> {
  try {
    const response = await fetchImpl(url, {
      headers,
      credentials: "omit",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (response.status === 401) return { ok: false, errorKind: "auth", detail: "401", status: 401 };
    if (response.status === 403) {
      const message = await refusalMessage(response);
      return { ok: false, errorKind: "auth", detail: "403", status: 403, ...(message ? { message } : {}) };
    }
    if (response.status === 429) return { ok: false, errorKind: "rate_limited", detail: "429", status: 429 };
    if (!response.ok) return { ok: false, errorKind: "unavailable", detail: String(response.status), status: response.status };
    try {
      return { ok: true, body: await response.json() };
    } catch {
      return { ok: false, errorKind: "invalid_response", detail: "unreadable" };
    }
  } catch (error) {
    const name = error && typeof error === "object" && "name" in error ? String(error.name) : "";
    const timeout = name === "TimeoutError" || name === "AbortError";
    return { ok: false, errorKind: timeout ? "timeout" : "network", detail: timeout ? "timeout" : "network" };
  }
}

function httpFailure(provider: UsageProvider, failure: Extract<HttpJson, { ok: false }>): UsageProviderPollResult {
  return {
    windows: [],
    errors: [`${provider}: usage request failed (${failure.detail})${failure.message ? `: ${failure.message}` : ""}`],
    errorKind: failure.errorKind,
    source: "http",
  };
}

function freshResult(
  provider: UsageProvider,
  windows: UsageWindow[],
  facts: { email?: string | null; plan?: string | null },
  emptyDetail: string,
): UsageProviderPollResult {
  if (windows.length === 0) {
    return {
      windows: [],
      errors: [`${provider}: ${emptyDetail}`],
      errorKind: "invalid_response",
      source: "http",
    };
  }
  return {
    windows,
    errors: [],
    source: "http",
    ...(facts.email ? { accountEmail: facts.email } : {}),
    ...(facts.plan ? { accountPlan: facts.plan } : {}),
  };
}

export async function pollCursorQuota(
  context: UsageProviderPollContext = { reason: "automatic" },
  io: ExtraQuotaIo = {},
): Promise<UsageProviderPollResult> {
  const resolved = resolveIo(io);
  const dbPath = cursorStateDbPath(resolved);
  let session: { token: string | null; unreadable: boolean };
  try {
    session = await resolved.readCursorSession(dbPath);
  } catch {
    session = { token: null, unreadable: true };
  }
  const token = usableSessionToken(session.token, resolved.nowMs);
  if (!token) {
    if (!session.unreadable && resolved.readCursorApiKey()) {
      // Signed in through ADE: chats work, but the limits endpoint only takes
      // the Cursor app's session. "Not signed in" would be wrong.
      return {
        windows: [],
        errors: ["cursor: limits are only readable after signing in to the Cursor app"],
        errorKind: "auth",
        authMessage: "Sign in to the Cursor app to see Cursor limits",
        source: "http",
      };
    }
    if (!session.unreadable) return notSignedIn();
    const hadWindows = context.previousSnapshot?.windows.some((window) => window.provider === "cursor") ?? false;
    if (!hadWindows) return notSignedIn();
    return {
      windows: [],
      errors: ["cursor: local session unreadable"],
      errorKind: "unavailable",
      source: "http",
    };
  }
  const response = await fetchJson(resolved.fetchImpl, CURSOR_USAGE_URL, {
    Accept: "application/json",
    Cookie: `WorkosCursorSessionToken=${encodeURIComponent(cursorSessionCookie(token))}`,
  });
  if (!response.ok) return httpFailure("cursor", response);
  const parsed = parseCursorUsageSummary(response.body, resolved.nowMs);
  return freshResult("cursor", parsed.windows, { email: parsed.email, plan: parsed.plan }, "usage response had no plan percentage");
}

function envToken(env: NodeJS.ProcessEnv, ...names: string[]): string | null {
  for (const name of names) {
    const value = toOptionalString(env[name]);
    if (value) return value;
  }
  return null;
}

export async function pollKimiQuota(
  _context: UsageProviderPollContext = { reason: "automatic" },
  io: ExtraQuotaIo = {},
): Promise<UsageProviderPollResult> {
  const resolved = resolveIo(io);
  // The slot and API base Kimi Code itself would use: `config.toml`'s managed
  // login first (a `--region global` login lives in its own scoped file), then
  // the default `kimi-code.json` with the region marker.
  const login = resolveKimiCodeLogin({ env: resolved.env, homeDir: resolved.homeDir });
  const raw = login ? await resolved.readText(login.credentialPath) : null;
  let auth: unknown = null;
  if (raw) {
    try {
      auth = JSON.parse(raw);
    } catch {
      auth = null;
    }
  }
  const token = readKimiAccessToken(auth, resolved.nowMs);
  if (!login || !token) return signedOut("kimi");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  const response = await fetchJson(resolved.fetchImpl, `${login.baseUrl}/usages`, headers);
  if (!response.ok) return httpFailure("kimi", response);
  const identity = await quotaIdentity(
    "kimi",
    token,
    fetchJson(resolved.fetchImpl, `${login.baseUrl}/me`, headers),
    parseKimiIdentity,
  );
  const windows = parseKimiUsage(response.body, resolved.nowMs, identity.email);
  return freshResult("kimi", windows, { email: identity.email }, "usage response had no recognized windows");
}

/**
 * Copilot's meter is the account its chats use, so it asks the pinned Copilot
 * runtime first (`account.getCurrentAuth`): it signs in as Copilot does, with
 * an env or carried token, else Copilot's own saved login, else the GitHub
 * CLI's. Reading a token here instead names the wrong account whenever the
 * GitHub CLI and `copilot login` are different people. The runtime's
 * `copilotUser` is GitHub's Copilot user record (plan, quota, reset date).
 * Asked at most once per RUNTIME_AUTH_TTL_MS (RUNTIME_AUTH_SPENT_TTL_MS after a
 * Copilot turn here) unless the person refreshes, a failed read included. Only
 * when the runtime cannot answer (not downloaded yet, failed) is a token read.
 */
async function pollCopilotQuotaFromRuntime(
  context: UsageProviderPollContext,
  resolved: ResolvedIo,
  copilotHome: string,
  config: string,
): Promise<UsageProviderPollResult | null> {
  // An env or carried token (a cloud computer's, changed in memory) wins over the saved login.
  const token = envToken(withCopilotCarriedEnv(resolved.env), ...COPILOT_TOKEN_ENV_KEYS);
  // A `copilot login` or logout rewrites config.json, and a token can change: the saved answer is then another account's.
  const signIn = `${token ? sha256Hex(token).slice(0, 16) : "-"}\n${config}`;
  const cached = copilotRuntimeAuthCache;
  const ttlMs = cached?.auth != null && copilotCreditsSpentAt > cached.at ? RUNTIME_AUTH_SPENT_TTL_MS : RUNTIME_AUTH_TTL_MS;
  let auth: unknown;
  if (cached && cached.signIn === signIn && context.reason !== "user" && resolved.nowMs - cached.at < ttlMs) {
    auth = cached.auth;
  } else {
    try {
      auth = await resolved.readCopilotRuntimeAuth(resolved.env, copilotHome);
    } catch (error) {
      console.warn("[usage] copilot runtime account read failed:", error instanceof Error ? error.message : String(error));
      auth = null;
    }
    copilotRuntimeAuthCache = { at: resolved.nowMs, auth, signIn };
  }
  if (auth == null) return null;
  const authInfo = asRecord(asRecord(auth)?.authInfo);
  // The runtime answered and nobody is signed in: Copilot's chats cannot run either.
  if (!authInfo) return signedOut("copilot");
  const user = asRecord(authInfo.copilotUser);
  // The GitHub login Copilot signs in as names the account on the card (the
  // runtime's record carries no email).
  const login = toOptionalString(authInfo.login) ?? toOptionalString(user?.login) ?? null;
  if (!user) {
    // A saved `copilot login` with no Copilot record: a token read could be
    // another account (the GitHub CLI's). An env, token or GitHub CLI sign-in
    // is the one the token read below uses, so that read stands in.
    return authInfo.type === "user" && login ? freshResult("copilot", [], { email: login }, `Copilot sent no account record for ${login}`) : null;
  }
  const parsed = parseCopilotQuota(user, resolved.nowMs, login);
  return freshResult("copilot", parsed.windows, { email: login, plan: parsed.plan }, "Copilot's account record had no premium quota");
}

export async function pollCopilotQuota(
  context: UsageProviderPollContext = { reason: "automatic" },
  io: ExtraQuotaIo = {},
): Promise<UsageProviderPollResult> {
  const resolved = resolveIo(io);
  // Check DAEX's managed Copilot OAuth / eligible PAT first: when active, it
  // owns Copilot sessions ahead of local `copilot login` / `gh auth`.
  const accountAuth = await resolved.resolveCopilotAccountToken(resolved.env);
  if (accountAuth?.token) {
    const response = await fetchJson(resolved.fetchImpl, COPILOT_USAGE_URL, {
      Authorization: `Bearer ${accountAuth.token}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.2",
      "Editor-Plugin-Version": "copilot-chat/0.26.7",
      "User-Agent": "GitHubCopilotChat/0.26.7",
      "X-Github-Api-Version": "2025-04-01",
    });
    if (!response.ok) return httpFailure("copilot", response);
    const login = accountAuth.login?.trim() || (
      await quotaIdentity(
        "copilot",
        accountAuth.token,
        fetchJson(resolved.fetchImpl, COPILOT_USER_URL, {
          Authorization: `Bearer ${accountAuth.token}`,
          Accept: "application/json",
          "X-Github-Api-Version": "2025-04-01",
        }),
        (body) => {
          const { login: parsedLogin, email } = parseCopilotIdentity(body);
          return { email: parsedLogin ?? email };
        },
      )
    ).email;
    const parsed = parseCopilotQuota(response.body, resolved.nowMs, login);
    return freshResult("copilot", parsed.windows, { email: login, plan: parsed.plan }, "usage response had no premium quota");
  }
  const copilotHome = copilotConfigHome({ env: resolved.env, homeDir: resolved.homeDir });
  const copilotConfig = await resolved.readText(path.join(copilotHome, "config.json"));
  // With no `copilot login` saved, the runtime signs in with the same env
  // token or GitHub CLI login the token read below uses: no runtime start.
  const savedLogin = copilotConfig != null && parseCopilotLoggedInUsers(copilotConfig).length > 0;
  const fromRuntime = savedLogin ? await pollCopilotQuotaFromRuntime(context, resolved, copilotHome, copilotConfig) : null;
  if (fromRuntime) return fromRuntime;
  // On a cloud computer the account's Copilot token is in the launch helper, not in process.env.
  let token = envToken(withCopilotCarriedEnv(resolved.env), ...COPILOT_TOKEN_ENV_KEYS);
  if (!token) {
    const hosts = await resolved.readText(copilotHostsPath(resolved));
    token = hosts ? readCopilotTokenFromHosts(hosts) : null;
  }
  let tokenFromGh = false;
  if (!token) {
    const ghConfig = await resolved.readText(ghHostsPath(resolved));
    if (copilotConfig == null && ghConfig == null) return signedOut("copilot");
    token = await resolved.readGhToken(context.reason === "user");
    tokenFromGh = Boolean(token);
  }
  if (!token) return signedOut("copilot");
  const fetchCopilotUsage = (authToken: string) =>
    fetchJson(resolved.fetchImpl, COPILOT_USAGE_URL, {
      Authorization: `token ${authToken}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.2",
      "Editor-Plugin-Version": "copilot-chat/0.26.7",
      "User-Agent": "GitHubCopilotChat/0.26.7",
      "X-Github-Api-Version": "2025-04-01",
    });
  let response = await fetchCopilotUsage(token);
  if (!response.ok && response.status === 401 && tokenFromGh && context.reason !== "user") {
    const refreshed = await resolved.readGhToken(true);
    if (refreshed && refreshed !== token) {
      token = refreshed;
      response = await fetchCopilotUsage(token);
    }
  }
  if (!response.ok) return httpFailure("copilot", response);
  const identity = await quotaIdentity(
    "copilot",
    token,
    fetchJson(resolved.fetchImpl, COPILOT_USER_URL, {
      Authorization: `token ${token}`,
      Accept: "application/json",
      "X-Github-Api-Version": "2025-04-01",
    }),
    // Always normalize Copilot quota identity to GitHub login when available,
    // matching runtime `account.getCurrentAuth`, so peer quota pooling never
    // double-counts the same GitHub account across OAuth/CLI and PAT machines.
    (body) => {
      const { login, email } = parseCopilotIdentity(body);
      return { email: login ?? email };
    },
  );
  const parsed = parseCopilotQuota(response.body, resolved.nowMs, identity.email);
  return freshResult("copilot", parsed.windows, { email: identity.email, plan: parsed.plan }, "usage response had no premium quota");
}

/**
 * Whether the last snapshot still has a current reading of this same login. A
 * failed reading, one past its reset or with no reset time, or one whose
 * account is not proved to be this login's is not kept while nothing asks xAI:
 * it could only get older or name the wrong person.
 */
function holdsGrokReading(snapshot: UsageSnapshot | undefined, email: string | null, nowMs: number): boolean {
  const status = snapshot?.providerStatus?.grok;
  if (!snapshot || status?.state !== "ok") return false;
  const previousEmail = status.accountEmail?.trim().toLowerCase();
  const currentEmail = email?.trim().toLowerCase();
  if (!currentEmail || previousEmail !== currentEmail) return false;
  const windows = snapshot.windows.filter((window) => window.provider === "grok");
  return windows.length > 0 && windows.every((window) => Date.parse(window.resetsAt) > nowMs);
}

export async function pollGrokQuota(
  context: UsageProviderPollContext = { reason: "automatic" },
  io: ExtraQuotaIo = {},
): Promise<UsageProviderPollResult> {
  const resolved = resolveIo(io);
  const authPath = path.join(grokConfigHome({ env: resolved.env, homeDir: resolved.homeDir }), "auth.json");
  const raw = await resolved.readText(authPath);
  let parsed: unknown = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  const bearer = readGrokBearer(parsed, resolved.nowMs, resolved.env.GROK_OAUTH_TOKEN);
  if (!bearer) return notSignedIn();
  if (context.localOnly) {
    return holdsGrokReading(context.previousSnapshot, bearer.email, resolved.nowMs)
      ? { disposition: "preserve_previous", windows: [], errors: [] }
      : notSignedIn();
  }
  const response = await fetchJson(resolved.fetchImpl, GROK_BILLING_URL, {
    Authorization: `Bearer ${bearer.token}`,
    "x-xai-token-auth": "xai-grok-cli",
    Accept: "application/json",
  });
  if (!response.ok) return httpFailure("grok", response);
  const credits = parseGrokCredits(response.body, resolved.nowMs, bearer.email);
  return freshResult("grok", credits.windows, { email: bearer.email, plan: credits.plan }, "billing response had no usage percent");
}

/**
 * The usage tracker has no explicit DAEX Console connection selection.
 * Clear stale Zen/Go windows without consulting native credentials or ambient keys.
 */
export async function pollOpenCodeQuota(
  _context: UsageProviderPollContext = { reason: "automatic" },
  _io: ExtraQuotaIo = {},
): Promise<UsageProviderPollResult> {
  return notSignedIn();
}

/** Returns one completed Droid session's provider-recorded Factory credits. */
export async function fetchFactorySessionCredits(
  sessionId: string,
  io: ExtraQuotaIo = {},
): Promise<number | null> {
  const resolved = resolveIo(io);
  const key = factoryApiKey(resolved);
  const id = sessionId.trim();
  if (!key || !id) return null;
  const response = await fetchJson(
    resolved.fetchImpl,
    `${FACTORY_SESSIONS_URL}/${encodeURIComponent(id)}`,
    {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    },
  );
  return response.ok ? parseFactorySessionCredits(response.body) : null;
}

let ghTokenCache: { at: number; token: string | null; expiresAtMs: number | null } | null = null;

async function readCachedGhAuthToken(force: boolean): Promise<string | null> {
  const now = Date.now();
  const expired = ghTokenCache?.expiresAtMs != null && now >= ghTokenCache.expiresAtMs - 60_000;
  if (!force && ghTokenCache && !expired && now - ghTokenCache.at < GH_TOKEN_TTL_MS) return ghTokenCache.token;
  const result = await spawnGhAuthToken();
  ghTokenCache = { at: Date.now(), token: result.token, expiresAtMs: result.expiresAtMs };
  return result.token;
}

function ghHostsPath(io: Pick<ResolvedIo, "env" | "homeDir" | "platform">): string {
  const configured = io.env.GH_CONFIG_DIR?.trim();
  if (configured) return path.join(configured, "hosts.yml");
  const xdg = io.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "gh", "hosts.yml");
  const appData = io.env.APPDATA?.trim();
  if (io.platform === "win32" && appData) return path.join(appData, "GitHub CLI", "hosts.yml");
  return path.join(io.homeDir, ".config", "gh", "hosts.yml");
}

async function spawnGhAuthToken(): Promise<{ token: string | null; expiresAtMs: number | null }> {
  // Reaped: when the keychain hangs, gh exits after ~3 s and its `security`
  // helper is reaped on exit. Polite SIGTERM on timeout past gh's 60 s refresh
  // lock wait ensures `gh` v2.108+ is never SIGKILL'd mid-refresh.
  // Always github.com: without --hostname, gh picks GH_HOST, so a person
  // signed in to a GitHub Enterprise host would hand ADE that host's token.
  const outcome = await runGhAuthTokenCommand({
    maxBuffer: 64 * 1024,
  });
  if (!outcome.token) return { token: null, expiresAtMs: null };
  return { token: outcome.token, expiresAtMs: outcome.meta.expiresAtMs };
}

/**
 * Browser sign-in for a registry MCP server, done once by ADE for every agent.
 *
 * A remote MCP server that wants a sign-in answers an unauthenticated request
 * with `401` and a `WWW-Authenticate: Bearer resource_metadata=...` header (the
 * MCP authorization spec). Provider CLIs each run that flow themselves, into
 * their own credential stores, so a server signed in for Claude is still
 * signed out for Codex. ADE runs it here instead and keeps the token in the
 * account vault; the launch path hands it to every provider as an
 * `Authorization` header (`mcpRegistryToCallerServers`).
 *
 * The flow, all of it standard OAuth 2.1 for a public client:
 *
 * 1. Discover: the server's protected-resource metadata names its
 *    authorization server; that server's metadata names its endpoints.
 * 2. Register ADE with dynamic client registration, for this sign-in's
 *    loopback redirect.
 * 3. Open the browser on the authorize URL (PKCE S256, `state`, `resource`),
 *    and wait on `127.0.0.1:<random port>/callback`.
 * 4. Exchange the code for a token.
 *
 * The browser and the loopback listener must be on the same computer, so this
 * runs in the desktop's main process, never on a remote brain. The token goes
 * to the account vault, which every computer of the account reads.
 */

import http from "node:http";
import { randomUUID } from "node:crypto";

import type { McpOAuthToken } from "../../../shared/mcpRegistry";
import { createPkcePair } from "../shared/utils";
import { BRAND } from "../../../shared/brand";

const CALLBACK_PATH = "/callback";
const LOOPBACK_HOST = "127.0.0.1";
/** How long a sign-in waits for the browser. The IPC call that runs one outlasts it (`ipcTimeouts.ts`). */
export const MCP_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

export type McpFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** What a server needs before an agent can use it, as far as an unauthenticated request can tell. */
export type McpAuthProbe =
  | { kind: "open" }
  | { kind: "sign-in"; resourceMetadataUrl: string | null; scope: string | null }
  | { kind: "unknown"; message: string };

type AuthServerMetadata = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  scopes: string[];
};

export type McpOAuthOutcome =
  | { ok: true; token: McpOAuthToken }
  | { ok: false; cancelled?: boolean; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

/**
 * Every request in a sign-in: bounded in time, stopped with the sign-in it
 * belongs to, and never following a redirect. A redirect on a token request
 * would carry the code and verifier to wherever the server pointed.
 */
function request(init: RequestInit, signal: AbortSignal | undefined): RequestInit {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Whether ADE may send a sign-in request to a URL the server's metadata named.
 * The metadata is the server's word, so it is held to HTTPS with no embedded
 * credentials. Plain HTTP is allowed only for a server the user runs on this
 * computer, and then only to this computer: that is what a local dev server
 * looks like, and it cannot point ADE at the rest of the network.
 */
/** True when `raw` names `mcpUrl` itself or a path above it on the same origin. */
function isResourceForServer(raw: string, mcpUrl: URL): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password || url.origin !== mcpUrl.origin) return false;
  const base = url.pathname.replace(/\/+$/, "");
  const path = mcpUrl.pathname.replace(/\/+$/, "");
  return base === "" || path === base || path.startsWith(`${base}/`);
}

export function isAllowedMcpAuthEndpoint(raw: string, mcpUrl: URL): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHost(url.hostname)
    && mcpUrl.protocol === "http:" && isLoopbackHost(mcpUrl.hostname);
}

/** One parameter of a `WWW-Authenticate: Bearer a="b", c="d"` header. */
export function bearerChallengeParam(header: string | null, name: string): string | null {
  if (!header || !/^\s*bearer\b/i.test(header)) return null;
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"([^"]*)"|([^\\s,]+))`, "i").exec(header);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

const PROBE_PROTOCOL_VERSION = "2025-06-18";

function signInFrom(response: Response): McpAuthProbe {
  const challenge = response.headers.get("www-authenticate");
  return {
    kind: "sign-in",
    resourceMetadataUrl: bearerChallengeParam(challenge, "resource_metadata"),
    scope: bearerChallengeParam(challenge, "scope"),
  };
}

/**
 * Asks the server, with no credentials, whether it wants a sign-in. An MCP
 * `initialize` is the request every client sends first, so a server that
 * gates on auth usually answers it with its challenge. Some let `initialize`
 * through and gate the next request, so a server that answered it is also
 * sent `tools/list` (with its session id), the request every agent sends next.
 */
export async function probeMcpAuth(url: string, fetchImpl: McpFetch = fetch, signal?: AbortSignal): Promise<McpAuthProbe> {
  // The user's own URL, with no credentials on it: following its redirect
  // (a trailing slash, http to https) is safe, and refusing it would read
  // as "unreachable".
  // After `initialize`, every request names the protocol version; the session
  // id only when the server gave one (a stateless server gives none).
  const post = async (body: Record<string, unknown>, followUp: { sessionId: string | null } | null): Promise<Response> => await fetchImpl(url, { ...request({
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(followUp ? { "mcp-protocol-version": PROBE_PROTOCOL_VERSION } : {}),
      ...(followUp?.sessionId ? { "mcp-session-id": followUp.sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  }, signal), redirect: "follow" });
  let response: Response;
  try {
    response = await post({
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROBE_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "DAEX", version: "1" } },
    }, null);
  } catch (error) {
    return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
  }
  // The body is not needed, and an unread SSE stream would hold the socket.
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 401) return signInFrom(response);
  if (response.status >= 500) return { kind: "unknown", message: `The server answered ${response.status}.` };
  if (!response.ok) {
    // The MCP SDK's own fallback: a 4xx on the POST may be an older SSE-only
    // server, which challenges on its event-stream GET instead.
    try {
      const stream = await fetchImpl(url, { ...request({ method: "GET", headers: { accept: "text/event-stream" } }, signal), redirect: "follow" });
      void stream.body?.cancel().catch(() => undefined);
      if (stream.status === 401) return signInFrom(stream);
    } catch {
      // No stream either: a wrong URL, which asks for nothing.
    }
    return { kind: "open" };
  }
  const followUp = { sessionId: response.headers.get("mcp-session-id") };
  try {
    const initialized = await post({ method: "notifications/initialized" }, followUp);
    void initialized.body?.cancel().catch(() => undefined);
    const listed = await post({ id: 2, method: "tools/list" }, followUp);
    void listed.body?.cancel().catch(() => undefined);
    if (listed.status === 401) return signInFrom(listed);
  } catch {
    // The server answered `initialize` without asking for a sign-in; a
    // follow-up that does not get through is not a sign-in either.
  }
  return { kind: "open" };
}

async function getJson(url: string, fetchImpl: McpFetch, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchImpl(url, request({ headers: { accept: "application/json" } }, signal));
    if (!response.ok) return null;
    const body: unknown = await response.json();
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

/** RFC 8414 / RFC 9728 well-known URLs: the suffix goes between the origin and the path. */
function wellKnown(base: URL, suffix: string): string[] {
  const path = base.pathname.replace(/\/+$/, "");
  return path && path !== "/" ? [`${base.origin}/.well-known/${suffix}${path}`, `${base.origin}/.well-known/${suffix}`] : [`${base.origin}/.well-known/${suffix}`];
}

/** Said when a server neither asked for a sign-in nor publishes one it offers. */
const MCP_NO_SIGN_IN_OFFERED = "did not ask for a sign-in. Agents can use it as it is.";

/**
 * RFC 9728 protected-resource metadata for an MCP server: at the URL its
 * challenge named, else at the well-known URLs. The first answer that names
 * an authorization server wins; one that names none is kept only when
 * nothing better answers.
 */
export async function readProtectedResourceMetadata(
  mcpUrl: URL,
  fetchImpl: McpFetch,
  signal: AbortSignal,
  metadataUrl: string | null = null,
): Promise<Record<string, unknown> | null> {
  let fallback: Record<string, unknown> | null = null;
  for (const candidate of metadataUrl ? [metadataUrl] : wellKnown(mcpUrl, "oauth-protected-resource")) {
    const body = await getJson(candidate, fetchImpl, signal);
    if (!body) continue;
    if (Array.isArray(body.authorization_servers) && str(body.authorization_servers[0])) return body;
    fallback ??= body;
  }
  return fallback;
}

/**
 * Does this server publish a sign-in for itself: RFC 9728 metadata naming an
 * authorization server, for this server's own URL (metadata for another
 * resource on the host is not its sign-in, and the sign-in would refuse it)?
 */
export async function publishedSignIn(mcpUrl: URL, fetchImpl: McpFetch, signal: AbortSignal): Promise<boolean> {
  const signIn = metadataSignIn(await readProtectedResourceMetadata(mcpUrl, fetchImpl, signal), mcpUrl);
  return signIn.issuer != null && signIn.forThisServer;
}

/**
 * What protected-resource metadata says about signing in to this server: the
 * authorization server it names (null for none), the resource it is for, and
 * whether that resource is this server. The check that offers Sign in and the
 * sign-in itself read it the same way.
 */
function metadataSignIn(metadata: Record<string, unknown> | null, mcpUrl: URL): { issuer: string | null; resource: string; forThisServer: boolean } {
  const issuer = Array.isArray(metadata?.authorization_servers) ? str(metadata.authorization_servers[0]) : null;
  const resource = str(metadata?.resource) ?? mcpUrl.toString();
  return { issuer, resource, forThisServer: isResourceForServer(resource, mcpUrl) };
}

async function discoverAuthServer(
  mcpUrl: URL,
  probe: Exclude<McpAuthProbe, { kind: "unknown" }>,
  fetchImpl: McpFetch,
  signal: AbortSignal,
): Promise<{ metadata: AuthServerMetadata; resource: string } | string | null> {
  const refused = `The server pointed its sign-in at an address ${BRAND.NAME} won't send it to.`;
  const challenge = probe.kind === "sign-in" ? probe : { resourceMetadataUrl: null, scope: null };
  if (challenge.resourceMetadataUrl && !isAllowedMcpAuthEndpoint(challenge.resourceMetadataUrl, mcpUrl)) return refused;
  const resourceMetadata = await readProtectedResourceMetadata(mcpUrl, fetchImpl, signal, challenge.resourceMetadataUrl);
  const published = metadataSignIn(resourceMetadata, mcpUrl);
  // A server that let an anonymous client in offers a sign-in only through its
  // published metadata; without it there is nothing to sign in to, and the
  // spec's fixed-path guesses below would point at the wrong place.
  if (probe.kind === "open" && !published.issuer) return null;
  const issuer = published.issuer ?? mcpUrl.origin;
  const resource = published.resource;
  // RFC 9728: the metadata must describe this server. A token minted for
  // another resource would otherwise be handed to this one.
  if (!published.forThisServer) return "The server's sign-in settings name a different server.";
  if (!isAllowedMcpAuthEndpoint(issuer, mcpUrl)) return refused;
  const issuerUrl = new URL(issuer);
  let raw: Record<string, unknown> | null = null;
  for (const candidate of [...wellKnown(issuerUrl, "oauth-authorization-server"), ...wellKnown(issuerUrl, "openid-configuration")]) {
    raw = await getJson(candidate, fetchImpl, signal);
    if (raw) break;
  }
  const scopes = [
    ...(challenge.scope ? challenge.scope.split(/\s+/) : []),
    ...(Array.isArray(resourceMetadata?.scopes_supported) && !challenge.scope
      ? resourceMetadata.scopes_supported.filter((entry): entry is string => typeof entry === "string")
      : []),
  ].filter(Boolean);
  if (!raw) {
    // Servers from before authorization-server metadata: the spec's fixed paths on the issuer.
    return {
      resource,
      metadata: {
        authorizationEndpoint: `${issuerUrl.origin}/authorize`,
        tokenEndpoint: `${issuerUrl.origin}/token`,
        registrationEndpoint: `${issuerUrl.origin}/register`,
        scopes,
      },
    };
  }
  const authorizationEndpoint = str(raw.authorization_endpoint);
  const tokenEndpoint = str(raw.token_endpoint);
  const registrationEndpoint = str(raw.registration_endpoint);
  if (!authorizationEndpoint || !tokenEndpoint) return "The server's sign-in settings are incomplete.";
  if ([authorizationEndpoint, tokenEndpoint, registrationEndpoint].some((endpoint) => endpoint && !isAllowedMcpAuthEndpoint(endpoint, mcpUrl))) {
    return refused;
  }
  const methods = Array.isArray(raw.code_challenge_methods_supported) ? raw.code_challenge_methods_supported : null;
  if (methods && !methods.includes("S256")) return `The server's sign-in does not support the secure browser flow ${BRAND.NAME} uses.`;
  return {
    resource,
    metadata: { authorizationEndpoint, tokenEndpoint, registrationEndpoint, scopes },
  };
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: McpFetch,
  signal: AbortSignal,
): Promise<{ clientId: string; clientSecret: string | null } | string> {
  try {
    const response = await fetchImpl(registrationEndpoint, request({
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "DAEX",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }, signal));
    const body: unknown = await response.json().catch(() => null);
    const clientId = isRecord(body) ? str(body.client_id) : null;
    if (!response.ok || !clientId) return `The server would not register ${BRAND.NAME} (${response.status}).`;
    return { clientId, clientSecret: isRecord(body) ? str(body.client_secret) : null };
  } catch (error) {
    return `The server would not register ${BRAND.NAME}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** A token endpoint's answer as the record the vault keeps. */
async function requestToken(
  tokenEndpoint: string,
  params: Record<string, string>,
  base: Omit<McpOAuthToken, "accessToken" | "refreshToken" | "expiresAt" | "scope">,
  previousRefreshToken: string | null,
  fetchImpl: McpFetch,
  signal?: AbortSignal,
): Promise<McpOAuthToken | string> {
  try {
    const response = await fetchImpl(tokenEndpoint, request({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(params).toString(),
    }, signal));
    const body: unknown = await response.json().catch(() => null);
    const accessToken = isRecord(body) ? str(body.access_token) : null;
    if (!response.ok || !accessToken || !isRecord(body)) {
      const reason = isRecord(body) ? str(body.error_description) ?? str(body.error) : null;
      return `The server did not give ${BRAND.NAME} a token${reason ? `: ${reason}` : ` (${response.status})`}.`;
    }
    const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : null;
    return {
      ...base,
      accessToken,
      refreshToken: str(body.refresh_token) ?? previousRefreshToken,
      expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
      scope: str(body.scope),
    };
  } catch (error) {
    return `The server did not give ${BRAND.NAME} a token: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** A new access token from a saved refresh token, or a sentence when the server would not give one. */
export async function refreshMcpOAuthToken(token: McpOAuthToken, fetchImpl: McpFetch = fetch): Promise<McpOAuthToken | string> {
  if (!token.refreshToken) return "This sign-in can't be renewed.";
  const { accessToken: _a, refreshToken: _r, expiresAt: _e, scope: _s, ...base } = token;
  return await requestToken(token.tokenEndpoint, {
    grant_type: "refresh_token",
    refresh_token: token.refreshToken,
    client_id: token.clientId,
    ...(token.clientSecret ? { client_secret: token.clientSecret } : {}),
    resource: token.resource,
  }, base, token.refreshToken, fetchImpl);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CALLBACK_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
} as const;

function page(title: string, body: string): string {
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${safeTitle}</title></head>`
    + `<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:32px;line-height:1.5">`
    + `<h2 style="margin:0 0 8px">${safeTitle}</h2><p style="margin:0;color:#555">${safeBody}</p></body></html>`;
}

const CANCELLED: McpOAuthOutcome = { ok: false, cancelled: true, message: "Sign-in was cancelled." };

/**
 * One sign-in at a time per server. Starting a second one for the same server
 * cancels the first, and a cancelled one stops wherever it is, its token
 * exchange included, so a browser tab left open from an earlier try cannot
 * complete into the vault after a newer one or after Cancel.
 */
export function createMcpOAuthSignIns(options: {
  openUrl: (url: string) => Promise<void>;
  fetch?: McpFetch;
  timeoutMs?: number;
}) {
  const fetchImpl = options.fetch ?? fetch;
  const active = new Map<string, AbortController>();

  const cancel = (serverName: string): boolean => {
    const attempt = active.get(serverName);
    if (!attempt) return false;
    active.delete(serverName);
    attempt.abort();
    return true;
  };

  const run = async (server: { name: string; url: string }, mcpUrl: URL, signal: AbortSignal): Promise<McpOAuthOutcome> => {
    const probe = await probeMcpAuth(server.url, fetchImpl, signal);
    if (signal.aborted) return CANCELLED;
    if (probe.kind === "unknown") return { ok: false, message: `${BRAND.NAME} could not reach ${server.name}: ${probe.message}` };
    // An open server can still offer a sign-in (some of its tools need one):
    // it says so in its protected-resource metadata, read from the well-known URL.
    const discovered = await discoverAuthServer(mcpUrl, probe, fetchImpl, signal);
    if (signal.aborted) return CANCELLED;
    if (discovered == null) return { ok: false, message: `${server.name} ${MCP_NO_SIGN_IN_OFFERED}` };
    if (typeof discovered === "string") return { ok: false, message: discovered };
    const { metadata, resource } = discovered;
    const registrationEndpoint = metadata.registrationEndpoint;
    if (!registrationEndpoint) {
      return { ok: false, message: `${server.name} does not let apps register themselves for a sign-in, so ${BRAND.NAME} can't sign in to it. Add its API key as a header instead.` };
    }

    return await new Promise<McpOAuthOutcome>((resolve) => {
      const state = randomUUID();
      const pkce = createPkcePair();
      let redirectUri = "";
      let client: { clientId: string; clientSecret: string | null } | null = null;
      // The browser has come back once. A code is single-use, so a second
      // callback is refused even while the first one's exchange runs.
      let callbackClaimed = false;
      let done = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (outcome: McpOAuthOutcome) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        httpServer.close();
        httpServer.closeAllConnections();
        resolve(signal.aborted ? CANCELLED : outcome);
      };
      const onAbort = () => finish(CANCELLED);

      const httpServer = http.createServer((req, res) => {
        const requestUrl = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
        if (requestUrl.pathname !== CALLBACK_PATH) {
          res.writeHead(404).end();
          return;
        }
        if (requestUrl.searchParams.get("state") !== state || callbackClaimed || done || !client) {
          res.writeHead(400, CALLBACK_HTML_HEADERS)
            .end(page("This sign-in is no longer active", `Go back to ${BRAND.NAME} and press Sign in again.`));
          return;
        }
        callbackClaimed = true;
        const error = requestUrl.searchParams.get("error");
        const code = requestUrl.searchParams.get("code");
        if (error || !code) {
          res.writeHead(400, CALLBACK_HTML_HEADERS)
            .end(page("Sign-in was not completed", `You can close this tab and go back to ${BRAND.NAME}.`));
          finish({ ok: false, message: requestUrl.searchParams.get("error_description") ?? (error ? `The server said: ${error}` : "The server sent no code.") });
          return;
        }
        const claimed = client;
        void requestToken(metadata.tokenEndpoint, {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: claimed.clientId,
          ...(claimed.clientSecret ? { client_secret: claimed.clientSecret } : {}),
          code_verifier: pkce.verifier,
          resource,
        }, {
          v: 1,
          url: server.url,
          clientId: claimed.clientId,
          clientSecret: claimed.clientSecret,
          tokenEndpoint: metadata.tokenEndpoint,
          resource,
        }, null, fetchImpl, signal).then((token) => {
          // Cancelled while the exchange ran: the token is dropped, not saved.
          const ok = typeof token !== "string" && !signal.aborted;
          res.writeHead(ok ? 200 : 502, CALLBACK_HTML_HEADERS).end(ok
            ? page(`Signed in to ${server.name}`, `Every ${BRAND.NAME} agent can use it now. You can close this tab.`)
            : page("Sign-in did not finish", `Go back to ${BRAND.NAME} to see why.`));
          finish(typeof token === "string" ? { ok: false, message: token } : { ok: true, token });
        });
      });

      signal.addEventListener("abort", onAbort);
      httpServer.once("error", (error) => finish({ ok: false, message: `${BRAND.NAME} could not wait for the browser: ${error.message}` }));
      httpServer.listen(0, LOOPBACK_HOST, () => {
        // Cancelled before the port was bound: close() then had nothing to close.
        if (done) {
          httpServer.close();
          return;
        }
        void (async () => {
          const address = httpServer.address();
          if (!address || typeof address === "string") {
            finish({ ok: false, message: `${BRAND.NAME} could not wait for the browser.` });
            return;
          }
          redirectUri = `http://${LOOPBACK_HOST}:${address.port}${CALLBACK_PATH}`;
          const registered = await registerClient(registrationEndpoint, redirectUri, fetchImpl, signal);
          if (done) return;
          if (typeof registered === "string") {
            finish({ ok: false, message: registered });
            return;
          }
          client = registered;
          const authorize = new URL(metadata.authorizationEndpoint);
          authorize.searchParams.set("response_type", "code");
          authorize.searchParams.set("client_id", registered.clientId);
          authorize.searchParams.set("redirect_uri", redirectUri);
          authorize.searchParams.set("code_challenge", pkce.challenge);
          authorize.searchParams.set("code_challenge_method", "S256");
          authorize.searchParams.set("state", state);
          authorize.searchParams.set("resource", resource);
          if (metadata.scopes.length) authorize.searchParams.set("scope", metadata.scopes.join(" "));
          timer = setTimeout(
            () => finish({ ok: false, message: "The browser sign-in was not finished in time. Press Sign in to try again." }),
            options.timeoutMs ?? MCP_SIGN_IN_TIMEOUT_MS,
          );
          try {
            await options.openUrl(authorize.toString());
          } catch (error) {
            finish({ ok: false, message: `${BRAND.NAME} could not open your browser: ${error instanceof Error ? error.message : String(error)}` });
          }
        })();
      });
    });
  };

  const signIn = async (server: { name: string; url: string }): Promise<McpOAuthOutcome> => {
    let mcpUrl: URL;
    try {
      mcpUrl = new URL(server.url);
    } catch {
      return { ok: false, message: "That server's URL can't be read." };
    }
    // Registered before the first await, so Cancel and a newer sign-in reach
    // this one from its very first request.
    cancel(server.name);
    const attempt = new AbortController();
    active.set(server.name, attempt);
    try {
      const outcome = await run(server, mcpUrl, attempt.signal);
      return attempt.signal.aborted ? CANCELLED : outcome;
    } finally {
      if (active.get(server.name) === attempt) active.delete(server.name);
    }
  };

  return {
    signIn,
    cancel,
    dispose: () => {
      for (const name of [...active.keys()]) cancel(name);
    },
  };
}

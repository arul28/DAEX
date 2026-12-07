/**
 * A real handshake with a remote MCP server: `initialize`, then `tools/list`,
 * the two requests every agent sends first. This is what lets Settings say
 * "Connected" only for a server an agent can actually use.
 *
 * The transport is the official MCP SDK's own, with its documented
 * backwards-compatibility rule: Streamable HTTP first, and the older SSE
 * transport only when the server does not take Streamable HTTP (a 4xx on the
 * first POST, such as 404 or 405). The answer names the transport that
 * worked, so a server saved as SSE that really speaks HTTP (or the reverse)
 * can be corrected.
 *
 * A 401 at any step is a sign-in, not a failure. A server that lets an
 * anonymous client in but marks some tools as needing OAuth (MCP
 * `securitySchemes`), or publishes OAuth protected-resource metadata, offers an
 * optional sign-in: it works as it is, and signing in unlocks more.
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import type { McpRegistryTransport } from "../../../shared/mcpRegistry";
import { BRAND } from "../../../shared/brand";
import { isResourceForServer, type McpFetch } from "./mcpOAuth";

type RemoteTransport = Exclude<McpRegistryTransport, "stdio">;

export type McpConnectionCheck =
  | {
      state: "connected";
      transport: RemoteTransport;
      toolCount: number;
      /** The server works without a sign-in but offers one (some tools need it). */
      signInOffered: boolean;
    }
  | { state: "needs-sign-in"; transport: RemoteTransport }
  | { state: "failed"; message: string };

type ClientSdk = {
  Client: typeof import("@modelcontextprotocol/sdk/client/index.js").Client;
  StreamableHTTPClientTransport: typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js").StreamableHTTPClientTransport;
  SSEClientTransport: typeof import("@modelcontextprotocol/sdk/client/sse.js").SSEClientTransport;
};

const DEFAULT_TIMEOUT_MS = 12_000;
/** A server with more tools than this many pages is still "connected"; the count is then a floor. */
const MAX_TOOL_PAGES = 5;

let cachedSdk: Promise<ClientSdk> | null = null;

function isModuleNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function loadClientSdk(): Promise<ClientSdk> {
  if (!cachedSdk) {
    cachedSdk = Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
      import("@modelcontextprotocol/sdk/client/sse.js"),
    ])
      .catch((error) => {
        // Packaged Electron resolves external packages through CJS `require`,
        // which ESM `import()` ignores (same fallback as localHttpMcpServer.ts).
        if (!isModuleNotFoundError(error)) throw error;
        const req = createRequire(typeof __filename === "string" ? __filename : fileURLToPath(import.meta.url));
        return [
          req("@modelcontextprotocol/sdk/client/index.js") as typeof import("@modelcontextprotocol/sdk/client/index.js"),
          req("@modelcontextprotocol/sdk/client/streamableHttp.js") as typeof import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
          req("@modelcontextprotocol/sdk/client/sse.js") as typeof import("@modelcontextprotocol/sdk/client/sse.js"),
        ] as const;
      })
      .then(([clientMod, httpMod, sseMod]) => ({
        Client: clientMod.Client,
        StreamableHTTPClientTransport: httpMod.StreamableHTTPClientTransport,
        SSEClientTransport: sseMod.SSEClientTransport,
      }))
      .catch((error) => {
        cachedSdk = null;
        throw error;
      });
  }
  return cachedSdk;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The HTTP status an SDK transport error carries (`StreamableHTTPError.code`, `SseError.code`), if any. */
function httpStatusOf(error: unknown): number | null {
  const code = isRecord(error) ? error.code : (error as { code?: unknown } | null)?.code;
  if (typeof code === "number" && code >= 100 && code < 600) return code;
  const message = error instanceof Error ? error.message : String(error ?? "");
  const match = /\b(?:status code|HTTP)\s*\(?(\d{3})\)?/i.exec(message);
  return match ? Number(match[1]) : null;
}

/** Does any tool say it needs an OAuth sign-in (MCP `securitySchemes`, top level or in `_meta`)? */
function toolsOfferSignIn(tools: readonly unknown[]): boolean {
  const oauth = (schemes: unknown) => Array.isArray(schemes)
    && schemes.some((scheme) => isRecord(scheme) && typeof scheme.type === "string" && scheme.type.toLowerCase() === "oauth2");
  return tools.some((tool) => isRecord(tool) && (oauth(tool.securitySchemes) || (isRecord(tool._meta) && oauth(tool._meta.securitySchemes))));
}

/** RFC 9728 protected-resource metadata for this URL, published by a server that offers OAuth. */
async function publishesOAuthMetadata(url: URL, fetchImpl: McpFetch, signal: AbortSignal): Promise<boolean> {
  const path = url.pathname.replace(/\/+$/, "");
  const candidates = path && path !== "/"
    ? [`${url.origin}/.well-known/oauth-protected-resource${path}`, `${url.origin}/.well-known/oauth-protected-resource`]
    : [`${url.origin}/.well-known/oauth-protected-resource`];
  for (const candidate of candidates) {
    try {
      const response = await fetchImpl(candidate, { headers: { accept: "application/json" }, redirect: "error", signal });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        continue;
      }
      const body: unknown = await response.json().catch(() => null);
      // Metadata for another resource on the same host is not this server's
      // sign-in (and the sign-in itself would refuse it).
      if (
        isRecord(body)
        && Array.isArray(body.authorization_servers) && body.authorization_servers.length > 0
        && isResourceForServer(typeof body.resource === "string" ? body.resource : url.toString(), url)
      ) return true;
    } catch {
      // Not published, or not reachable: no optional sign-in to offer.
    }
  }
  return false;
}

/** One sentence a person can act on, from what a failed handshake threw. */
function plainReason(error: unknown, status: number | null): string {
  if (status === 403) return "The server refused the request (403). Check its URL and any key you gave it.";
  if (status === 404) return "Nothing answers at that URL (404). Check the address.";
  if (status === 405) return "That URL doesn't take MCP requests (405). Check the address.";
  if (status != null && status >= 500) return `The server had a problem (${status}). Try again later.`;
  if (status != null) return `The server answered ${status}.`;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) return "That address can't be found. Check the URL.";
  if (/ECONNREFUSED/i.test(message)) return "Nothing is listening at that address.";
  if (/abort|timed? ?out|ETIMEDOUT/i.test(message)) return "The server didn't answer in time.";
  if (/certificate|self[- ]signed|SSL|TLS/i.test(message)) return "The server's security certificate isn't valid.";
  if (/Unexpected content type|not valid JSON|Unexpected token/i.test(message)) return "That URL answered, but not like an MCP server.";
  const short = message.split("\n")[0]?.trim() ?? "";
  return short ? `${BRAND.NAME} couldn't connect: ${short.slice(0, 160)}` : `${BRAND.NAME} couldn't connect.`;
}

type Attempt =
  | { ok: true; tools: unknown[] }
  | { ok: false; status: number | null; error: unknown };

async function attempt(
  sdk: ClientSdk,
  transportKind: RemoteTransport,
  url: URL,
  headers: Record<string, string>,
  fetchImpl: McpFetch,
  timeoutMs: number,
): Promise<Attempt> {
  const client = new sdk.Client({ name: BRAND.NAME, version: "1" }, { capabilities: {} });
  const sdkFetch = async (target: string | URL, init?: RequestInit) => await fetchImpl(String(target), init);
  const transport = transportKind === "http"
    ? new sdk.StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: sdkFetch })
    : new sdk.SSEClientTransport(url, { requestInit: { headers }, fetch: sdkFetch });
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
  });
  try {
    const tools = await Promise.race([
      (async () => {
        await client.connect(transport);
        const all: unknown[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
          const result = await client.listTools(cursor ? { cursor } : undefined);
          all.push(...(Array.isArray(result.tools) ? result.tools : []));
          cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
          if (!cursor) break;
        }
        return all;
      })(),
      timeout,
    ]);
    return { ok: true, tools };
  } catch (error) {
    return { ok: false, status: httpStatusOf(error), error };
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
}

/**
 * Connects to a remote server the way an agent would and lists its tools.
 * `headers` are the ones an agent gets (the person's own headers and DAEX's
 * `Authorization: Bearer` sign-in); `authenticated` says whether any of them
 * signs in, so a server that works anonymously can still offer a sign-in.
 */
export async function checkMcpConnection(args: {
  url: string;
  headers?: Record<string, string>;
  authenticated?: boolean;
  fetch?: McpFetch;
  timeoutMs?: number;
}): Promise<McpConnectionCheck> {
  let url: URL;
  try {
    url = new URL(args.url);
  } catch {
    return { state: "failed", message: "That URL can't be read." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { state: "failed", message: "The URL must start with http:// or https://." };
  let sdk: ClientSdk;
  try {
    sdk = await loadClientSdk();
  } catch (error) {
    return { state: "failed", message: `${BRAND.NAME} couldn't load its MCP client: ${error instanceof Error ? error.message : String(error)}` };
  }
  const fetchImpl = args.fetch ?? fetch;
  const headers = args.headers ?? {};
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const connected = async (transport: RemoteTransport, tools: unknown[]): Promise<McpConnectionCheck> => {
    let signInOffered = false;
    if (!args.authenticated) {
      signInOffered = toolsOfferSignIn(tools)
        || await publishesOAuthMetadata(url, fetchImpl, AbortSignal.timeout(Math.min(timeoutMs, 5_000)));
    }
    return { state: "connected", transport, toolCount: tools.length, signInOffered };
  };

  const http = await attempt(sdk, "http", url, headers, fetchImpl, timeoutMs);
  if (http.ok) return await connected("http", http.tools);
  if (http.status === 401) return { state: "needs-sign-in", transport: "http" };
  // The SDK's fallback rule: a 4xx on the Streamable HTTP POST means the
  // server may be an older SSE one. Anything else (no answer, a 5xx) would
  // fail the same way over SSE, so the first reason stands.
  const mayBeSse = http.status != null && http.status >= 400 && http.status < 500 && http.status !== 403;
  if (!mayBeSse) return { state: "failed", message: plainReason(http.error, http.status) };
  const sse = await attempt(sdk, "sse", url, headers, fetchImpl, timeoutMs);
  if (sse.ok) return await connected("sse", sse.tools);
  if (sse.status === 401) return { state: "needs-sign-in", transport: "sse" };
  return { state: "failed", message: plainReason(http.error, http.status) };
}

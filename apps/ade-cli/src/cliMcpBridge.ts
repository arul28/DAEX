/**
 * Stdio <-> Streamable HTTP / Legacy SSE JSON-RPC 2.0 MCP bridge
 * (`daex mcp stdio-bridge`).
 *
 * Two modes, both keeping bearer tokens and headers off argv and off disk:
 *
 * 1. **Loopback env mode** (`daex mcp stdio-bridge`): used for DAEX's own
 *    per-session loopback HTTP MCP leases (such as `daex-cto`) on stdio-only
 *    ACP agents (such as Antigravity). Configuration travels exclusively via
 *    environment variables:
 *      - `DAEX_MCP_BRIDGE_URL` / `ADE_MCP_BRIDGE_URL`: loopback http(s) URL
 *      - `DAEX_MCP_BRIDGE_HEADERS_JSON` / `ADE_MCP_BRIDGE_HEADERS_JSON`:
 *        optional JSON object of extra HTTP headers
 *
 * 2. **Registry server mode** (`daex mcp stdio-bridge registry <name>` or
 *    `--server <name>`): bridges any enabled remote (`http` or `sse`) server
 *    from DAEX's MCP registry over stdio. The bridge reads the server's saved
 *    URL from the machine's cached MCP registry and its headers / OAuth Bearer
 *    token directly from the local encrypted account vault at runtime (reloading
 *    whenever either cache file changes on disk) — never accepting arbitrary
 *    URLs or credentials on argv and never writing secrets to workspace files.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { ACCOUNT_SCOPE_ALL, accountRepoScopeKey } from "../../desktop/src/shared/accountSettingsScope";
import {
  MCP_SECRET_VAULT_KIND,
  isValidMcpRegistryName,
  mcpRegistryToCallerServers,
  type McpLaunchScope,
} from "../../desktop/src/shared/mcpRegistry";
import { readCachedMcpRegistry } from "../../desktop/src/main/services/mcp/mcpRegistryCache";
import { readGitOriginUrl } from "../../desktop/src/main/services/projects/recentProjectSummary";
import { isPathInside, pathsEqual } from "../../desktop/src/main/services/shared/pathCompare";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { getMachineAccountStores } from "./services/account/machineAccountStores";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DELETE_TIMEOUT_MS = 2_000;
const EOF_DRAIN_TIMEOUT_MS = 3_000;
const SSE_ENDPOINT_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SAME_ORIGIN_REDIRECTS = 3;
const HEADER_CONTROL_CHARS = /[\r\n\u0000]/;

const NOOP_LOGGER = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

class BridgePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgePolicyError";
  }
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function parseLoopbackMcpBridgeUrl(rawUrl: string | undefined): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing ADE_MCP_BRIDGE_URL environment variable for daex mcp stdio-bridge.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid ADE_MCP_BRIDGE_URL for daex mcp stdio-bridge.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" for daex mcp stdio-bridge.`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing non-loopback host "${parsed.hostname}" for daex mcp stdio-bridge.`);
  }
  return parsed;
}

export function parseRemoteMcpBridgeUrl(rawUrl: string | undefined): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing remote URL for daex mcp stdio-bridge.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid remote URL for daex mcp stdio-bridge.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" for daex mcp stdio-bridge.`);
  }
  return parsed;
}

export function parseMcpBridgeHeaders(rawJson: string | undefined): Record<string, string> {
  const trimmed = (rawJson ?? "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Invalid ADE_MCP_BRIDGE_HEADERS_JSON for daex mcp stdio-bridge.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ADE_MCP_BRIDGE_HEADERS_JSON must be a JSON object.");
  }
  const headers: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key || typeof value !== "string") continue;
    if (HEADER_CONTROL_CHARS.test(key) || HEADER_CONTROL_CHARS.test(value)) {
      throw new Error("Invalid control character in ADE_MCP_BRIDGE_HEADERS_JSON.");
    }
    headers[key] = value;
  }
  return headers;
}

function sanitizeHeaders(raw: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!key || typeof value !== "string") continue;
    if (HEADER_CONTROL_CHARS.test(key) || HEADER_CONTROL_CHARS.test(value)) continue;
    headers[key] = value;
  }
  return headers;
}

type ParsedSseEvent = { event: string; data: string };

function parseSseEventBlock(rawBlock: string): ParsedSseEvent | null {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of rawBlock.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      const value = line.slice(6).trim();
      if (value) eventName = value;
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return null;
  return { event: eventName, data: dataLines.join("\n") };
}

/**
 * Incremental SSE event-block parser that safely handles `\r\n` split across
 * chunk boundaries so CRLF servers never emit false event boundaries.
 */
function createSseChunkParser(onEvent: (event: ParsedSseEvent) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  let pendingCr = false;

  const drainBlocks = () => {
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const rawBlock = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const parsed = parseSseEventBlock(rawBlock);
      if (parsed) onEvent(parsed);
      boundary = buffer.indexOf("\n\n");
    }
  };

  return {
    push(chunk: string) {
      if (!chunk) return;
      let text = chunk;
      if (pendingCr) {
        pendingCr = false;
        // Previous chunk ended with `\r`: collapse a leading `\n` into one `\n`.
        if (text.startsWith("\n")) {
          buffer += "\n";
          text = text.slice(1);
        } else {
          buffer += "\n";
        }
      }
      if (text.endsWith("\r")) {
        pendingCr = true;
        text = text.slice(0, -1);
      }
      if (text) {
        buffer += text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      }
      drainBlocks();
    },
    flush() {
      if (pendingCr) {
        pendingCr = false;
        buffer += "\n";
      }
      if (buffer.trim()) {
        const parsed = parseSseEventBlock(buffer);
        buffer = "";
        if (parsed) onEvent(parsed);
      } else {
        buffer = "";
      }
    },
  };
}

function isAllowedRedirectTarget(current: URL, next: URL): boolean {
  if (next.origin === current.origin) return true;
  // Allow same-host http -> https upgrade; refuse cross-host and https -> http downgrades.
  return (
    current.protocol === "http:"
    && next.protocol === "https:"
    && current.hostname.toLowerCase() === next.hostname.toLowerCase()
    && (!current.port || current.port === "80")
    && (!next.port || next.port === "443")
  );
}

/**
 * Fetch wrapper that refuses cross-origin and protocol-downgrade redirects so
 * Authorization headers and API keys are never forwarded to another host.
 * Allows same-origin redirects and same-host http -> https upgrades, and
 * follows HTTP 303 by switching to GET with no body.
 */
async function safeSameOriginFetch(
  fetchImpl: typeof fetch,
  targetUrl: string,
  init: RequestInit,
  allowSameOriginRedirects: boolean,
): Promise<Response> {
  if (!allowSameOriginRedirects) {
    return await fetchImpl(targetUrl, { ...init, redirect: "error" });
  }
  let current = new URL(targetUrl);
  let currentInit: RequestInit = { ...init, redirect: "manual" };
  for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop += 1) {
    const response = await fetchImpl(current.toString(), currentInit);
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location")?.trim();
    if (!location) return response;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error("MCP server returned an invalid redirect location.");
    }
    if (!isAllowedRedirectTarget(current, next)) {
      throw new Error(`Refusing cross-origin redirect from ${current.origin} to ${next.origin}.`);
    }
    if (hop === MAX_SAME_ORIGIN_REDIRECTS) {
      throw new Error("MCP server exceeded maximum same-origin redirects.");
    }
    if (response.status === 303 && currentInit.method && currentInit.method.toUpperCase() !== "GET" && currentInit.method.toUpperCase() !== "HEAD") {
      const headers = new Headers(currentInit.headers);
      headers.delete("content-type");
      currentInit = { ...currentInit, method: "GET", body: undefined, headers, redirect: "manual" };
    }
    current = next;
  }
  throw new Error("MCP server exceeded maximum same-origin redirects.");
}

function statMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

/**
 * Verify that an explicit `--project` / `DAEX_MCP_BRIDGE_PROJECT_ROOT` matches
 * the current working directory (cwd is inside projectRoot or shares its git
 * remote), preventing a committed repo config from spoofing another project.
 */
function verifyBridgeProjectRoot(requestedRoot: string | null, cwd: string): string | null {
  const trimmed = requestedRoot?.trim() || null;
  if (!trimmed) return cwd;
  const resolvedRequested = path.resolve(trimmed);
  const resolvedCwd = path.resolve(cwd);
  if (pathsEqual(resolvedCwd, resolvedRequested) || isPathInside(resolvedCwd, resolvedRequested)) {
    return resolvedRequested;
  }
  const cwdRepo = accountRepoScopeKey(readGitOriginUrl(resolvedCwd));
  const requestedRepo = accountRepoScopeKey(readGitOriginUrl(resolvedRequested));
  if (cwdRepo && requestedRepo && cwdRepo.toLowerCase() === requestedRepo.toLowerCase()) {
    return resolvedRequested;
  }
  // Lane worktree outside the main checkout can have a `.git` file pointing at it.
  try {
    const gitFile = fs.readFileSync(path.join(resolvedCwd, ".git"), "utf8");
    const gitdir = gitFile.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (gitdir) {
      const worktreesDir = path.dirname(path.resolve(resolvedCwd, gitdir));
      if (path.basename(worktreesDir).toLowerCase() === "worktrees") {
        const mainCheckout = path.resolve(path.dirname(path.dirname(worktreesDir)));
        if (pathsEqual(mainCheckout, resolvedRequested)) return resolvedRequested;
      }
    }
  } catch {
    // Not a git worktree file.
  }
  return resolvedCwd;
}

export type ResolvedRegistryBridgeTarget = {
  transport: "http" | "sse";
  url: URL;
  headers: Record<string, string>;
};

export function resolveRegistryBridgeServer(args: {
  serverName: string;
  adeHome: string;
  projectRoot?: string | null;
  readSecret: (vaultKey: string) => string | null;
  now?: number;
}): ResolvedRegistryBridgeTarget {
  const name = args.serverName.trim();
  if (!isValidMcpRegistryName(name)) {
    throw new BridgePolicyError(`Invalid MCP registry server name "${args.serverName}".`);
  }
  const context = readCachedMcpRegistry(args.adeHome, args.projectRoot?.trim() || null);
  const cached = context.cached;
  if (!cached) {
    throw new Error(`No cached MCP registry found on this machine for "${name}".`);
  }
  const server = cached.servers.find((entry) => entry.name === name);
  if (!server) {
    throw new BridgePolicyError(`MCP registry server "${name}" was not found on this machine.`);
  }
  if (server.transport !== "http" && server.transport !== "sse") {
    throw new BridgePolicyError(`MCP registry server "${name}" is not a remote HTTP/SSE server.`);
  }
  const scope: McpLaunchScope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: context.projectKeys ?? [],
  };
  const resolved = mcpRegistryToCallerServers(
    [server],
    cached.off,
    args.readSecret,
    args.now ?? Date.now(),
    scope,
  );
  const withheld = resolved.withheld.find((entry) => entry.server === name);
  if (withheld) {
    throw new BridgePolicyError(
      withheld.reason === "sign_in_expired"
        ? `Sign-in for MCP server "${name}" expired. Sign in again in Settings > Integrations.`
        : `MCP server "${name}" needs sign-in in Settings > Integrations.`,
    );
  }
  const config = resolved.servers?.[name];
  if (!config || config.type === "stdio") {
    throw new BridgePolicyError(`MCP registry server "${name}" is disabled for this computer or project.`);
  }
  return {
    transport: config.type,
    url: parseRemoteMcpBridgeUrl(config.url),
    headers: sanitizeHeaders(config.headers ?? {}),
  };
}

export type RunMcpStdioBridgeOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
  /** Loopback URL mode (existing `daex-cto` lease path). */
  url?: string;
  headers?: Record<string, string>;
  /** Registry server mode (`daex mcp stdio-bridge registry <name>`). */
  serverName?: string;
  projectRoot?: string | null;
  adeHome?: string;
  /** Test seam for reading vault keys in registry mode. */
  readSecret?: (vaultKey: string) => string | null;
  /** Override transport for direct testing without a registry file. */
  transport?: "http" | "sse";
  /** Allow non-loopback URL when explicitly provided by registry mode or tests. */
  allowRemoteUrl?: boolean;
};

function requestIdKey(id: unknown): string | null {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number") return `n:${id}`;
  return null;
}

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return await response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP server response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

export async function runMcpStdioBridge(options: RunMcpStdioBridgeOptions = {}): Promise<void> {
  const registryServerName = (
    options.serverName?.trim()
    || process.env.DAEX_MCP_BRIDGE_SERVER?.trim()
    || process.env.ADE_MCP_BRIDGE_SERVER?.trim()
    || ""
  ).trim();

  let resolveTarget: (forceRefresh?: boolean) => ResolvedRegistryBridgeTarget;
  let allowSameOriginRedirects = false;
  const isRegistryMode = Boolean(registryServerName);

  if (registryServerName) {
    const adeHome = options.adeHome?.trim() || resolveMachineAdeLayout().adeDir;
    const requestedProjectRoot = options.projectRoot !== undefined
      ? options.projectRoot
      : (process.env.DAEX_MCP_BRIDGE_PROJECT_ROOT?.trim()
        || process.env.ADE_MCP_BRIDGE_PROJECT_ROOT?.trim()
        || null);
    const projectRoot = options.readSecret
      ? (requestedProjectRoot?.trim() || process.cwd())
      : verifyBridgeProjectRoot(requestedProjectRoot, process.cwd());

    const settingsPath = path.join(adeHome, "account-settings.json");
    const vaultPath = path.join(adeHome, "account-vault.json.enc");

    let customReadSecret = options.readSecret;
    let vaultStore: ReturnType<typeof getMachineAccountStores>["vault"] | null = null;
    if (!customReadSecret) {
      vaultStore = getMachineAccountStores(NOOP_LOGGER, { adeDir: adeHome }).vault;
      customReadSecret = (vaultKey: string) => vaultStore!.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, vaultKey);
    }
    const secretReader = customReadSecret;

    let lastSettingsMtime = statMtimeMs(settingsPath);
    let lastVaultMtime = statMtimeMs(vaultPath);
    let cachedTarget = resolveRegistryBridgeServer({
      serverName: registryServerName,
      adeHome,
      projectRoot,
      readSecret: secretReader,
    });
    allowSameOriginRedirects = true;

    resolveTarget = (forceRefresh = false) => {
      const nextSettingsMtime = statMtimeMs(settingsPath);
      const nextVaultMtime = statMtimeMs(vaultPath);
      const filesChanged = nextSettingsMtime !== lastSettingsMtime || nextVaultMtime !== lastVaultMtime;
      if (!forceRefresh && !filesChanged && !options.readSecret) {
        return cachedTarget;
      }
      if (vaultStore && (forceRefresh || nextVaultMtime !== lastVaultMtime)) {
        vaultStore.reloadFromDisk();
      }
      try {
        const next = resolveRegistryBridgeServer({
          serverName: registryServerName,
          adeHome,
          projectRoot,
          readSecret: secretReader,
        });
        lastSettingsMtime = nextSettingsMtime;
        lastVaultMtime = nextVaultMtime;
        cachedTarget = next;
        return next;
      } catch (error) {
        // Policy refusals (disabled, excluded, deleted, sign-in expired/withheld)
        // must take effect immediately and never fall back to a stale token.
        if (error instanceof BridgePolicyError) throw error;
        // Transient mid-write read/parse error on cache files: keep the last good target.
        return cachedTarget;
      }
    };
  } else {
    const rawUrl = options.url ?? (process.env.DAEX_MCP_BRIDGE_URL?.trim() || process.env.ADE_MCP_BRIDGE_URL?.trim());
    const url = options.allowRemoteUrl
      ? parseRemoteMcpBridgeUrl(rawUrl)
      : parseLoopbackMcpBridgeUrl(rawUrl);
    const staticHeaders = options.headers ?? parseMcpBridgeHeaders(
      process.env.DAEX_MCP_BRIDGE_HEADERS_JSON?.trim() || process.env.ADE_MCP_BRIDGE_HEADERS_JSON?.trim(),
    );
    const transport = options.transport ?? "http";
    allowSameOriginRedirects = Boolean(options.allowRemoteUrl);
    resolveTarget = () => ({ transport, url, headers: staticHeaders });
  }

  const initialTarget = resolveTarget();
  let activeTransport: "http" | "sse" = initialTarget.transport;

  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let mcpSessionId: string | null = null;
  let lastInitializeMsg: Record<string, unknown> | null = null;
  let didSendInitialized = false;
  let outputBroken = false;
  const onOutputError = (err: NodeJS.ErrnoException): void => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      outputBroken = true;
    }
  };
  output.on("error", onOutputError);

  const writeLine = (payload: unknown): void => {
    if (outputBroken || !output.writable) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch {
      outputBroken = true;
    }
  };

  const logStderr = (detail: string): void => {
    try {
      if (stderr.writable) stderr.write(`[daex mcp stdio-bridge] ${detail}\n`);
    } catch {
      // Never crash on broken stderr.
    }
  };

  const buildHeaders = (target: ResolvedRegistryBridgeTarget, mode: "http" | "sse-get" | "sse-post"): Record<string, string> => {
    const normalized = new Headers();
    for (const [k, v] of Object.entries(target.headers)) {
      normalized.set(k, v);
    }
    if (mode === "http") {
      normalized.set("Content-Type", "application/json");
      normalized.set("Accept", "application/json, text/event-stream");
      if (mcpSessionId) normalized.set("Mcp-Session-Id", mcpSessionId);
    } else if (mode === "sse-get") {
      normalized.set("Accept", "text/event-stream");
    } else {
      normalized.set("Content-Type", "application/json");
    }
    const out: Record<string, string> = {};
    normalized.forEach((value, key) => {
      // Preserve conventional casing for callers/mocks inspecting plain objects.
      if (key === "content-type") out["Content-Type"] = value;
      else if (key === "accept") out.Accept = value;
      else if (key === "mcp-session-id") out["Mcp-Session-Id"] = value;
      else if (key === "authorization") out.Authorization = value;
      else out[key] = value;
    });
    return out;
  };

  const shutdownController = new AbortController();

  const createRequestSignal = (): { signal: AbortSignal; cleanup: () => void } => {
    const controller = new AbortController();
    const onShutdown = () => controller.abort();
    if (shutdownController.signal.aborted) {
      controller.abort();
    } else {
      shutdownController.signal.addEventListener("abort", onShutdown, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new Error("MCP request timed out.")), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        shutdownController.signal.removeEventListener("abort", onShutdown);
      },
    };
  };

  // Pending request IDs waiting on async legacy-SSE responses so drops/timeouts fail fast.
  const pendingSseRequests = new Map<string, { id: unknown; timer: ReturnType<typeof setTimeout> }>();

  const settleSseRequestId = (id: unknown): void => {
    const key = requestIdKey(id);
    if (!key) return;
    const entry = pendingSseRequests.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingSseRequests.delete(key);
  };

  const failAllPendingSseRequests = (reason: string): void => {
    for (const [key, entry] of [...pendingSseRequests.entries()]) {
      clearTimeout(entry.timer);
      pendingSseRequests.delete(key);
      writeLine({
        jsonrpc: "2.0",
        id: entry.id,
        error: { code: -32000, message: reason },
      });
    }
  };

  const emitResponseBody = (parsed: unknown, fallbackId: unknown): void => {
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object") {
          if ("id" in item) settleSseRequestId((item as { id?: unknown }).id);
          writeLine(item);
        }
      }
      return;
    }
    if (parsed && typeof parsed === "object") {
      if ("jsonrpc" in parsed) {
        if ("id" in parsed) settleSseRequestId((parsed as { id?: unknown }).id);
        writeLine(parsed);
      } else if (fallbackId !== undefined) {
        settleSseRequestId(fallbackId);
        writeLine({ jsonrpc: "2.0", id: fallbackId, result: parsed });
      }
    }
  };

  const streamSseHttpResponse = async (response: Response, fallbackId: unknown): Promise<void> => {
    if (!response.body) {
      const bodyText = await response.text();
      if (!bodyText.trim()) return;
      const parser = createSseChunkParser((event) => {
        const trimmed = event.data.trim();
        if (!trimmed || trimmed === "[DONE]") return;
        try {
          emitResponseBody(JSON.parse(trimmed), fallbackId);
        } catch {
          // Ignore non-JSON SSE keepalives.
        }
      });
      parser.push(bodyText);
      parser.flush();
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    const parser = createSseChunkParser((event) => {
      const trimmed = event.data.trim();
      if (!trimmed || trimmed === "[DONE]") return;
      try {
        emitResponseBody(JSON.parse(trimmed), fallbackId);
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    });
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`MCP SSE response exceeded ${Math.round(MAX_RESPONSE_BODY_BYTES / (1024 * 1024))} MiB limit.`);
        }
        parser.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) parser.push(tail);
      parser.flush();
    } finally {
      reader.releaseLock();
    }
  };

  // ---------------------------------------------------------------------------
  // Legacy SSE transport (MCP 2024-11-05): GET stream -> endpoint -> POST
  // ---------------------------------------------------------------------------
  let sseEndpointPromise: Promise<URL> | null = null;
  let sseStreamAbort: AbortController | null = null;
  let ssePumpPromise: Promise<void> | null = null;

  const ensureSseEndpoint = (): Promise<URL> => {
    if (sseEndpointPromise) return sseEndpointPromise;
    const target = resolveTarget();
    const localAbort = new AbortController();
    sseStreamAbort = localAbort;
    const signal = localAbort.signal;

    const promise = new Promise<URL>((resolveEndpoint, rejectEndpoint) => {
      let settled = false;
      const finishError = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (sseEndpointPromise === promise) sseEndpointPromise = null;
          rejectEndpoint(err);
        }
      };
      const finishUrl = (endpointUrl: URL) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolveEndpoint(endpointUrl);
        }
      };
      const timer = setTimeout(() => {
        localAbort.abort();
        finishError(new Error("Timed out waiting for SSE endpoint event from MCP server."));
      }, SSE_ENDPOINT_TIMEOUT_MS);
      timer.unref?.();

      ssePumpPromise = (async () => {
        try {
          const response = await safeSameOriginFetch(
            fetchImpl,
            target.url.toString(),
            {
              method: "GET",
              headers: buildHeaders(target, "sse-get"),
              signal,
            },
            allowSameOriginRedirects,
          );
          if (!response.ok) {
            const text = (await response.text().catch(() => "")).trim();
            const detail = text ? `HTTP ${response.status}: ${text.slice(0, 400)}` : `HTTP ${response.status}`;
            finishError(new Error(detail));
            return;
          }
          if (!response.body) {
            finishError(new Error("MCP SSE stream returned an empty response body."));
            return;
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parser = createSseChunkParser((parsed) => {
            if (parsed.event === "endpoint") {
              const rawEndpoint = parsed.data.trim();
              let endpointUrl: URL;
              try {
                endpointUrl = new URL(rawEndpoint, target.url);
              } catch {
                finishError(new Error("MCP SSE server sent an invalid endpoint URL."));
                localAbort.abort();
                return;
              }
              if (!isAllowedRedirectTarget(target.url, endpointUrl)) {
                finishError(new Error(`Refusing cross-origin SSE endpoint ${endpointUrl.origin} (expected ${target.url.origin}).`));
                localAbort.abort();
                return;
              }
              finishUrl(endpointUrl);
            } else {
              const trimmed = parsed.data.trim();
              if (trimmed && trimmed !== "[DONE]") {
                try {
                  emitResponseBody(JSON.parse(trimmed), undefined);
                } catch {
                  // Ignore non-JSON SSE comments / keepalives.
                }
              }
            }
          });

          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              parser.push(decoder.decode(value, { stream: true }));
            }
            const tail = decoder.decode();
            if (tail) parser.push(tail);
            parser.flush();
          } finally {
            reader.releaseLock();
          }

          if (!settled) {
            finishError(new Error("MCP SSE stream closed before sending an endpoint."));
          } else {
            // Stream dropped after setup (e.g. LB idle timeout): clear endpoint
            // so the next request reconnects cleanly, and fail pending IDs fast.
            if (sseEndpointPromise === promise) sseEndpointPromise = null;
            if (!signal.aborted && !shutdownController.signal.aborted) {
              failAllPendingSseRequests("MCP SSE stream closed before a response arrived.");
            }
          }
        } catch (error) {
          if (sseEndpointPromise === promise) sseEndpointPromise = null;
          if (!signal.aborted) {
            const err = error instanceof Error ? error : new Error(String(error));
            finishError(err);
            if (settled) {
              logStderr(`SSE stream error: ${err.message}`);
              failAllPendingSseRequests(`MCP SSE stream error: ${err.message}`);
            }
          } else {
            finishError(new Error("MCP SSE stream aborted."));
          }
        }
      })();
    });

    sseEndpointPromise = promise;
    return promise;
  };

  const trackSsePendingRequest = (id: unknown): void => {
    const key = requestIdKey(id);
    if (!key) return;
    settleSseRequestId(id);
    const timer = setTimeout(() => {
      if (!pendingSseRequests.delete(key)) return;
      writeLine({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "MCP SSE request timed out waiting for server response." },
      });
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();
    pendingSseRequests.set(key, { id, timer });
  };

  const forwardOverSse = async (msg: Record<string, unknown>, retriedAuth = false): Promise<void> => {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const endpointUrl = await ensureSseEndpoint();
    const target = resolveTarget();
    if (id !== undefined) trackSsePendingRequest(id);
    const req = createRequestSignal();
    let response: Response;
    try {
      response = await safeSameOriginFetch(
        fetchImpl,
        endpointUrl.toString(),
        {
          method: "POST",
          headers: buildHeaders(target, "sse-post"),
          body: JSON.stringify(msg),
          signal: req.signal,
        },
        allowSameOriginRedirects,
      );
    } catch (error) {
      settleSseRequestId(id);
      throw error;
    } finally {
      req.cleanup();
    }
    if (response.status === 401 && isRegistryMode && !retriedAuth) {
      const refreshed = resolveTarget(true);
      if (refreshed.headers.Authorization !== target.headers.Authorization) {
        settleSseRequestId(id);
        await forwardOverSse(msg, true);
        return;
      }
    }
    if (!response.ok) {
      settleSseRequestId(id);
      const text = (await response.text().catch(() => "")).trim();
      const detail = text ? `HTTP ${response.status}: ${text.slice(0, 400)}` : `HTTP ${response.status}`;
      if (id !== undefined) {
        writeLine({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
      } else {
        logStderr(`notification ${method || "unknown"} failed: ${detail}`);
      }
      return;
    }
    // Some SSE servers also reply directly on the POST body; if so, forward it.
    if (response.status === 202 || response.status === 204) return;
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const bodyText = await readResponseTextCapped(response, MAX_RESPONSE_BODY_BYTES);
    if (!bodyText.trim()) return;
    if (contentType.includes("application/json")) {
      emitResponseBody(JSON.parse(bodyText), id);
    }
  };

  const sendHttpPost = async (
    msg: Record<string, unknown>,
    target: ResolvedRegistryBridgeTarget,
  ): Promise<Response> => {
    const req = createRequestSignal();
    try {
      return await safeSameOriginFetch(
        fetchImpl,
        target.url.toString(),
        {
          method: "POST",
          headers: buildHeaders(target, "http"),
          body: JSON.stringify(msg),
          signal: req.signal,
        },
        allowSameOriginRedirects,
      );
    } finally {
      req.cleanup();
    }
  };

  const reinitializeHttpSession = async (target: ResolvedRegistryBridgeTarget): Promise<boolean> => {
    if (!lastInitializeMsg) return false;
    mcpSessionId = null;
    const initResp = await sendHttpPost(lastInitializeMsg, target);
    const nextSessionId = initResp.headers.get("mcp-session-id")?.trim();
    if (!initResp.ok) return false;
    if (nextSessionId) mcpSessionId = nextSessionId;
    await initResp.text().catch(() => "");
    if (didSendInitialized) {
      const notifResp = await sendHttpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, target).catch(() => null);
      await notifResp?.text().catch(() => "");
    }
    return true;
  };

  const forwardOverHttp = async (
    msg: Record<string, unknown>,
    attemptState: { retriedAuth?: boolean; retriedSession?: boolean } = {},
  ): Promise<void> => {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    let target = resolveTarget();
    let response = await sendHttpPost(msg, target);
    const responseSessionId = response.headers.get("mcp-session-id")?.trim();
    if (responseSessionId) {
      mcpSessionId = responseSessionId;
    }
    // On 401 in registry mode, force-reload the vault once to pick up a
    // freshly renewed OAuth token and retry once if the Authorization changed.
    if (response.status === 401 && isRegistryMode && !attemptState.retriedAuth) {
      const refreshed = resolveTarget(true);
      if (refreshed.headers.Authorization !== target.headers.Authorization) {
        await forwardOverHttp(msg, { ...attemptState, retriedAuth: true });
        return;
      }
    }
    // Streamable HTTP spec: 404 when a `Mcp-Session-Id` was sent means the
    // server restarted or expired the session — re-initialize and retry once.
    if (
      response.status === 404
      && mcpSessionId
      && method !== "initialize"
      && !attemptState.retriedSession
      && lastInitializeMsg
    ) {
      target = resolveTarget();
      const reinitialized = await reinitializeHttpSession(target);
      if (reinitialized) {
        await forwardOverHttp(msg, { ...attemptState, retriedSession: true });
        return;
      }
    }
    // MCP SDK backwards-compatibility rule: if Streamable HTTP `initialize`
    // gets a 4xx (not 401/403), fall back to legacy SSE automatically.
    if (
      !response.ok
      && method === "initialize"
      && response.status >= 400
      && response.status < 500
      && response.status !== 401
      && response.status !== 403
      && allowSameOriginRedirects
    ) {
      activeTransport = "sse";
      await forwardOverSse(msg);
      return;
    }
    if (!response.ok) {
      const text = (await response.text().catch(() => "")).trim();
      const detail = text ? `HTTP ${response.status}: ${text.slice(0, 400)}` : `HTTP ${response.status}`;
      if (id !== undefined) {
        writeLine({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
      } else {
        logStderr(`notification ${method || "unknown"} failed: ${detail}`);
      }
      return;
    }
    if (response.status === 202 || response.status === 204) {
      return;
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      await streamSseHttpResponse(response, id);
      return;
    }
    const bodyText = await readResponseTextCapped(response, MAX_RESPONSE_BODY_BYTES);
    if (!bodyText.trim()) return;
    const parsed = JSON.parse(bodyText) as unknown;
    emitResponseBody(parsed, id);
  };

  const forwardMessage = async (msg: Record<string, unknown>): Promise<void> => {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (method === "ping" && id !== undefined) {
      writeLine({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "initialize") lastInitializeMsg = msg;
    if (method === "notifications/initialized") didSendInitialized = true;

    try {
      if (activeTransport === "sse") {
        await forwardOverSse(msg);
        return;
      }
      await forwardOverHttp(msg);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (id !== undefined) {
        writeLine({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `MCP stdio bridge error: ${message}`,
          },
        });
      } else if (!shutdownController.signal.aborted) {
        logStderr(`notification ${method || "unknown"} error: ${message}`);
      }
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
      const record = msg as Record<string, unknown>;
      const task = forwardMessage(record).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
      // Keep the MCP handshake ordered: capture `Mcp-Session-Id` on initialize
      // and ensure `notifications/initialized` lands before subsequent calls.
      if (record.method === "initialize" || record.method === "notifications/initialized") {
        await task;
      }
    }

    if (inFlight.size > 0) {
      const drainTimer = setTimeout(() => shutdownController.abort(), EOF_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
      try {
        await Promise.allSettled([...inFlight]);
      } finally {
        clearTimeout(drainTimer);
      }
    }

    for (const entry of pendingSseRequests.values()) clearTimeout(entry.timer);
    pendingSseRequests.clear();

    const activeSseAbort = sseStreamAbort as AbortController | null;
    const activeSsePump = ssePumpPromise as Promise<void> | null;
    if (activeSseAbort) {
      activeSseAbort.abort();
      if (activeSsePump) await activeSsePump.catch(() => undefined);
    }

    if (mcpSessionId && activeTransport === "http") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
      timer.unref?.();
      try {
        const target = resolveTarget();
        const delHeaders = buildHeaders(target, "http");
        delete delHeaders["Content-Type"];
        delete delHeaders.Accept;
        await safeSameOriginFetch(
          fetchImpl,
          target.url.toString(),
          {
            method: "DELETE",
            headers: delHeaders,
            signal: controller.signal,
          },
          allowSameOriginRedirects,
        );
      } catch {
        // Best-effort session teardown on EOF.
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    output.off("error", onOutputError);
  }
}

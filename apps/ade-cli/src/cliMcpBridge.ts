/**
 * Stdio <-> Streamable HTTP / Legacy SSE JSON-RPC 2.0 MCP bridge
 * (`daex mcp stdio-bridge`).
 *
 * Two modes, both keeping bearer tokens and headers off argv and off disk:
 *
 * 1. **Loopback env mode** (`daex mcp stdio-bridge`): used for DAEX's own
 *    per-session loopback HTTP MCP leases (such as `daex-cto`) on stdio-only
 *    ACP agents (such as Antigravity).
 *
 * 2. **Registry server mode** (`daex mcp stdio-bridge registry <name>` or
 *    `--server <name>`): bridges any enabled remote (`http` or `sse`) server
 *    from DAEX's MCP registry over stdio. Reads the server URL and credentials
 *    live from the local encrypted cache/vault at runtime, reloading when cache
 *    files change on disk.
 */

import readline from "node:readline";

import {
  MAX_RESPONSE_BODY_BYTES,
  authorizationHeaderValue,
  httpErrorDetail,
  isAllowedRedirectTarget,
  parseLoopbackMcpBridgeUrl,
  parseMcpBridgeHeaders,
  pumpSseResponse,
  readResponseTextCapped,
  safeSameOriginFetch,
  type ParsedSseEvent,
} from "./cliMcpBridgeHttp";
import {
  createRegistryTargetResolver,
  createStaticTargetResolver,
  resolveRegistryBridgeServer,
  type McpBridgeTargetResolver,
  type ResolvedMcpBridgeTarget,
} from "./cliMcpBridgeRegistryTarget";

export { parseLoopbackMcpBridgeUrl, parseMcpBridgeHeaders } from "./cliMcpBridgeHttp";
export {
  BridgePolicyError,
  createRegistryTargetResolver,
  createStaticTargetResolver,
  resolveRegistryBridgeServer,
  type McpBridgeTargetResolver,
  type ResolvedMcpBridgeTarget,
} from "./cliMcpBridgeRegistryTarget";

const DELETE_TIMEOUT_MS = 2_000;
const EOF_DRAIN_TIMEOUT_MS = 3_000;
const SSE_ENDPOINT_TIMEOUT_MS = 15_000;
/** 5-minute ceiling accommodates slow remote tool calls (e.g. media generation) while still bounding hung connections. */
const REQUEST_TIMEOUT_MS = 300_000;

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
  /** Optional custom target resolver (used by tests to inject targets without changing production paths). */
  targetResolver?: McpBridgeTargetResolver;
};

function requestIdKey(id: unknown): string | null {
  if (typeof id === "string") return `s:${id}`;
  if (typeof id === "number") return `n:${id}`;
  return null;
}

export async function runMcpStdioBridge(options: RunMcpStdioBridgeOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const logStderr = (detail: string): void => {
    try {
      if (stderr.writable) stderr.write(`[daex mcp stdio-bridge] ${detail}\n`);
    } catch {
      // Never crash on broken stderr.
    }
  };

  const registryServerName = (
    options.serverName?.trim()
    || process.env.DAEX_MCP_BRIDGE_SERVER?.trim()
    || process.env.ADE_MCP_BRIDGE_SERVER?.trim()
    || ""
  ).trim();

  const resolver: McpBridgeTargetResolver = options.targetResolver
    ?? (registryServerName
      ? createRegistryTargetResolver({
        serverName: registryServerName,
        adeHome: options.adeHome,
        projectRoot: options.projectRoot,
        logWarning: logStderr,
      })
      : createStaticTargetResolver({
        url: parseLoopbackMcpBridgeUrl(
          options.url ?? (process.env.DAEX_MCP_BRIDGE_URL?.trim() || process.env.ADE_MCP_BRIDGE_URL?.trim()),
        ),
        headers: options.headers ?? parseMcpBridgeHeaders(
          process.env.DAEX_MCP_BRIDGE_HEADERS_JSON?.trim() || process.env.ADE_MCP_BRIDGE_HEADERS_JSON?.trim(),
        ),
      }));

  const initialTarget = resolver.resolve();
  let activeTransport: "http" | "sse" = initialTarget.transport;

  let mcpSessionId: string | null = null;
  let httpSessionTargetUrl: string | null = null;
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

  const buildHeaders = (target: ResolvedMcpBridgeTarget, mode: "http" | "sse-get" | "sse-post"): Record<string, string> => {
    const normalized = new Headers();
    for (const [k, v] of Object.entries(target.headers)) normalized.set(k, v);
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
      if (key === "content-type") out["Content-Type"] = value;
      else if (key === "accept") out.Accept = value;
      else if (key === "mcp-session-id") out["Mcp-Session-Id"] = value;
      else if (key === "authorization") out.Authorization = value;
      else out[key] = value;
    });
    return out;
  };

  const shutdownController = new AbortController();

  const createRequestSignal = (): { signal: AbortSignal; resetIdleTimeout: () => void; cleanup: () => void } => {
    const controller = new AbortController();
    const onShutdown = () => controller.abort();
    if (shutdownController.signal.aborted) {
      controller.abort();
    } else {
      shutdownController.signal.addEventListener("abort", onShutdown, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const armTimer = (message: string) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error(message)), REQUEST_TIMEOUT_MS);
      timer.unref?.();
    };
    armTimer("MCP request timed out.");
    return {
      signal: controller.signal,
      resetIdleTimeout: () => {
        if (!controller.signal.aborted) {
          armTimer("MCP streaming response timed out waiting for data.");
        }
      },
      cleanup: () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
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

  const jsonRpcSseHandler = (fallbackId: unknown) => (event: ParsedSseEvent): void => {
    const trimmed = event.data.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    try {
      emitResponseBody(JSON.parse(trimmed), fallbackId);
    } catch {
      // Ignore non-JSON SSE keepalives.
    }
  };

  /**
   * Returns true when a force-reload of the registry vault produces a different
   * Authorization header (case-insensitive), without waiting on an error body.
   */
  const hasRenewedAuth = (
    previousTarget: ResolvedMcpBridgeTarget,
    retriedAuth: boolean,
  ): boolean => {
    if (!resolver.registryBacked || retriedAuth) return false;
    const refreshed = resolver.resolve(true);
    return authorizationHeaderValue(refreshed.headers) !== authorizationHeaderValue(previousTarget.headers);
  };

  // ---------------------------------------------------------------------------
  // Legacy SSE transport (MCP 2024-11-05): GET stream -> endpoint -> POST
  // ---------------------------------------------------------------------------
  let sseEndpointPromise: Promise<URL> | null = null;
  let sseTargetUrl: string | null = null;
  let sseStreamAbort: AbortController | null = null;
  let ssePumpPromise: Promise<void> | null = null;

  const resetSseConnection = (reason?: string): void => {
    const prevAbort = sseStreamAbort;
    sseEndpointPromise = null;
    sseTargetUrl = null;
    sseStreamAbort = null;
    ssePumpPromise = null;
    prevAbort?.abort();
    if (reason) failAllPendingSseRequests(reason);
  };

  const ensureSseEndpoint = (target: ResolvedMcpBridgeTarget): Promise<URL> => {
    if (shutdownController.signal.aborted) return Promise.reject(new Error("MCP bridge closed"));
    const targetUrlStr = target.url.toString();
    if (sseEndpointPromise && sseTargetUrl === targetUrlStr) return sseEndpointPromise;
    if (sseEndpointPromise && sseTargetUrl !== targetUrlStr) {
      resetSseConnection("MCP server URL changed; reconnecting SSE stream.");
    }
    const localAbort = new AbortController();
    sseStreamAbort = localAbort;
    sseTargetUrl = targetUrlStr;
    const signal = localAbort.signal;

    const promise = new Promise<URL>((resolveEndpoint, rejectEndpoint) => {
      let settled = false;
      const finishError = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (sseEndpointPromise === promise) {
            sseEndpointPromise = null;
            sseTargetUrl = null;
          }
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
            targetUrlStr,
            { method: "GET", headers: buildHeaders(target, "sse-get"), signal },
            resolver.remote,
          );
          if (!response.ok) {
            finishError(new Error(await httpErrorDetail(response)));
            return;
          }
          if (!response.body) {
            finishError(new Error("MCP SSE stream returned an empty response body."));
            return;
          }
          const emitJsonRpc = jsonRpcSseHandler(undefined);
          await pumpSseResponse(response, (parsed) => {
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
              emitJsonRpc(parsed);
            }
          }, null);

          if (!settled) {
            finishError(new Error("MCP SSE stream closed before sending an endpoint."));
          } else {
            if (sseEndpointPromise === promise) {
              sseEndpointPromise = null;
              sseTargetUrl = null;
            }
            if (!signal.aborted && !shutdownController.signal.aborted) {
              failAllPendingSseRequests("MCP SSE stream closed before a response arrived.");
            }
          }
        } catch (error) {
          if (sseEndpointPromise === promise) {
            sseEndpointPromise = null;
            sseTargetUrl = null;
          }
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
    const target = resolver.resolve();
    const endpointUrl = await ensureSseEndpoint(target);
    if (!isAllowedRedirectTarget(target.url, endpointUrl)) {
      resetSseConnection("MCP SSE endpoint origin no longer matches server URL.");
      throw new Error(`Refusing cross-origin SSE POST to ${endpointUrl.origin} (expected ${target.url.origin}).`);
    }
    if (id !== undefined) trackSsePendingRequest(id);
    const req = createRequestSignal();
    let shouldRetryAuth = false;
    try {
      const response = await safeSameOriginFetch(
        fetchImpl,
        endpointUrl.toString(),
        {
          method: "POST",
          headers: buildHeaders(target, "sse-post"),
          body: JSON.stringify(msg),
          signal: req.signal,
        },
        resolver.remote,
      );
      if (response.status === 401 && hasRenewedAuth(target, retriedAuth)) {
        await response.body?.cancel().catch(() => undefined);
        shouldRetryAuth = true;
      } else if (!response.ok) {
        settleSseRequestId(id);
        const detail = await httpErrorDetail(response);
        if (id !== undefined) {
          writeLine({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
        } else {
          logStderr(`notification ${method || "unknown"} failed: ${detail}`);
        }
        return;
      } else if (response.status === 202 || response.status === 204) {
        await response.body?.cancel().catch(() => undefined);
        return;
      } else {
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const bodyText = await readResponseTextCapped(response, MAX_RESPONSE_BODY_BYTES);
        if (!bodyText.trim()) return;
        if (contentType.includes("application/json")) {
          emitResponseBody(JSON.parse(bodyText), id);
        }
        return;
      }
    } catch (error) {
      settleSseRequestId(id);
      throw error;
    } finally {
      req.cleanup();
    }

    if (shouldRetryAuth) {
      // Settle the retrying request before resetting the shared SSE stream, so
      // any OTHER accepted pending calls fail explicitly instead of hanging.
      settleSseRequestId(id);
      resetSseConnection("MCP SSE connection reset after credential refresh; please retry.");
      await forwardOverSse(msg, true);
    }
  };

  const sendHttpPost = async (
    msg: Record<string, unknown>,
    target: ResolvedMcpBridgeTarget,
    signal: AbortSignal,
  ): Promise<Response> => await safeSameOriginFetch(
    fetchImpl,
    target.url.toString(),
    {
      method: "POST",
      headers: buildHeaders(target, "http"),
      body: JSON.stringify(msg),
      signal,
    },
    resolver.remote,
  );

  const reinitializeHttpSession = async (target: ResolvedMcpBridgeTarget): Promise<boolean> => {
    if (!lastInitializeMsg) return false;
    mcpSessionId = null;
    httpSessionTargetUrl = null;
    let candidateSessionId: string | null = null;
    const initReq = createRequestSignal();
    try {
      const initResp = await sendHttpPost(lastInitializeMsg, target, initReq.signal);
      candidateSessionId = initResp.headers.get("mcp-session-id")?.trim() || null;
      if (!initResp.ok) {
        await initResp.body?.cancel().catch(() => undefined);
        return false;
      }
      const contentType = (initResp.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        let sawError = false;
        await pumpSseResponse(initResp, (event) => {
          const trimmed = event.data.trim();
          if (!trimmed || trimmed === "[DONE]") return;
          try {
            const parsed = JSON.parse(trimmed) as { error?: unknown };
            if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
              sawError = true;
            }
          } catch {
            // Ignore non-JSON keepalives.
          }
        }, MAX_RESPONSE_BODY_BYTES);
        if (sawError) return false;
      } else {
        const bodyText = await readResponseTextCapped(initResp, MAX_RESPONSE_BODY_BYTES);
        if (bodyText.trim()) {
          const parsed = JSON.parse(bodyText) as { error?: unknown };
          if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
            return false;
          }
        }
      }
    } catch (error) {
      logStderr(`re-initialize failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      initReq.cleanup();
    }

    if (didSendInitialized) {
      // Send notifications/initialized with the candidate session id, without
      // publishing the session until the server accepts it.
      const prevSessionId = mcpSessionId;
      mcpSessionId = candidateSessionId;
      const notifReq = createRequestSignal();
      try {
        const notifResp = await sendHttpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, target, notifReq.signal);
        await notifResp.body?.cancel().catch(() => undefined);
        if (!notifResp.ok) {
          mcpSessionId = prevSessionId;
          logStderr(`re-initialize notifications/initialized returned HTTP ${notifResp.status}`);
          return false;
        }
      } catch (error) {
        mcpSessionId = prevSessionId;
        logStderr(`re-initialize notifications/initialized failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      } finally {
        notifReq.cleanup();
      }
    }

    if (candidateSessionId) {
      mcpSessionId = candidateSessionId;
      httpSessionTargetUrl = target.url.toString();
    }
    return true;
  };

  const forwardOverHttp = async (
    msg: Record<string, unknown>,
    attemptState: { retriedAuth?: boolean; retriedSession?: boolean } = {},
  ): Promise<void> => {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const target = resolver.resolve();
    const targetUrlStr = target.url.toString();
    if (mcpSessionId && httpSessionTargetUrl && httpSessionTargetUrl !== targetUrlStr) {
      mcpSessionId = null;
      httpSessionTargetUrl = null;
    }

    const req = createRequestSignal();
    let action: "done" | "retry-auth" | "retry-session" | "fallback-sse" = "done";
    try {
      const response = await sendHttpPost(msg, target, req.signal);
      const responseSessionId = response.headers.get("mcp-session-id")?.trim();
      if (responseSessionId) {
        mcpSessionId = responseSessionId;
        httpSessionTargetUrl = targetUrlStr;
      }

      // Check for a renewed vault token BEFORE reading any 401 response body
      // so a slow/stalled 401 error body cannot delay auth recovery.
      if (response.status === 401 && hasRenewedAuth(target, Boolean(attemptState.retriedAuth))) {
        await response.body?.cancel().catch(() => undefined);
        action = "retry-auth";
      } else if (
        response.status === 404
        && mcpSessionId
        && method !== "initialize"
        && !attemptState.retriedSession
        && lastInitializeMsg
      ) {
        await response.body?.cancel().catch(() => undefined);
        action = "retry-session";
      } else if (
        !response.ok
        && method === "initialize"
        && response.status >= 400
        && response.status < 500
        && response.status !== 401
        && response.status !== 403
        && resolver.remote
      ) {
        await response.body?.cancel().catch(() => undefined);
        action = "fallback-sse";
      } else if (!response.ok) {
        const detail = await httpErrorDetail(response);
        if (id !== undefined) {
          writeLine({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
        } else {
          logStderr(`notification ${method || "unknown"} failed: ${detail}`);
        }
      } else if (response.status === 202 || response.status === 204) {
        await response.body?.cancel().catch(() => undefined);
      } else {
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (contentType.includes("text/event-stream")) {
          // Keep the bounded handshake deadline for `initialize`; for tool
          // streams, reset an idle deadline on each received chunk so active
          // long-running tool calls complete while silent streams still abort.
          const onActivity = method === "initialize" ? undefined : req.resetIdleTimeout;
          await pumpSseResponse(response, jsonRpcSseHandler(id), MAX_RESPONSE_BODY_BYTES, onActivity);
        } else {
          const bodyText = await readResponseTextCapped(response, MAX_RESPONSE_BODY_BYTES);
          if (bodyText.trim()) {
            emitResponseBody(JSON.parse(bodyText) as unknown, id);
          }
        }
      }
    } finally {
      req.cleanup();
    }

    if (action === "retry-auth") {
      await forwardOverHttp(msg, { ...attemptState, retriedAuth: true });
      return;
    }
    if (action === "retry-session") {
      const refreshedTarget = resolver.resolve();
      if (await reinitializeHttpSession(refreshedTarget)) {
        await forwardOverHttp(msg, { ...attemptState, retriedSession: true });
        return;
      }
      const detail = "HTTP 404 (session expired)";
      if (id !== undefined) {
        writeLine({ jsonrpc: "2.0", id, error: { code: -32000, message: detail } });
      } else {
        logStderr(`notification ${method || "unknown"} failed: ${detail}`);
      }
      return;
    }
    if (action === "fallback-sse") {
      activeTransport = "sse";
      await forwardOverSse(msg);
    }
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
          error: { code: -32000, message: `MCP stdio bridge error: ${message}` },
        });
      } else if (!shutdownController.signal.aborted) {
        logStderr(`notification ${method || "unknown"} error: ${message}`);
      }
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();
  // A Brain-hosted bridge can lose its duplex socket while readline is
  // waiting for input or awaiting initialize. A close need not emit EOF.
  const onDisconnect = () => {
    shutdownController.abort();
    sseStreamAbort?.abort();
    rl.close();
  };
  const duplex = Object.is(input, output);
  if (duplex) input.once("close", onDisconnect);

  try {
    for await (const rawLine of rl) {
      if (shutdownController.signal.aborted) break;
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
  } finally {
    if (duplex) input.off("close", onDisconnect);
    onDisconnect();
    await Promise.allSettled([...inFlight]);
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
        const target = resolver.resolve();
        // Skip DELETE if the registry URL moved to a different endpoint so the
        // old Mcp-Session-Id is never sent to a new server.
        if (!httpSessionTargetUrl || target.url.toString() === httpSessionTargetUrl) {
          const delHeaders = buildHeaders(target, "http");
          delete delHeaders["Content-Type"];
          delete delHeaders.Accept;
          await safeSameOriginFetch(
            fetchImpl,
            target.url.toString(),
            { method: "DELETE", headers: delHeaders, signal: controller.signal },
            resolver.remote,
          );
        }
      } catch {
        // Best-effort session teardown on EOF.
      } finally {
        clearTimeout(timer);
      }
    }
    // Buffered responses can still hit EPIPE while session teardown awaits DELETE.
    output.off("error", onOutputError);
  }
}

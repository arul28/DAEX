import {
  EXPO_TUNNEL_TOKEN_PATTERN,
  generateConnectionId,
  logTunnel,
  readBytesCapped,
} from "./relayShared";
import { constantTimeEqual } from "../../worker-common/src/crypto";

/**
 * Ephemeral HTTPS/WSS Metro preview proxy on a machine Durable Object.
 *
 * Security & lifecycle invariants:
 * - Active tokens are persisted in the control socket's hibernatable attachment
 *   (max 16 tokens, hydrated on DO wake) so Durable Object hibernation never
 *   invalidates live previews.
 * - Closing a token immediately fails every in-flight HTTP request for that
 *   token and returns the revoked token so the DO closes any active WebSocket
 *   pipes bound to it.
 * - Concurrency slots are reserved synchronously BEFORE awaiting request bodies
 *   so concurrent POST requests cannot bypass `EXPO_MAX_IN_FLIGHT`.
 * - `accept-encoding` is NOT forwarded upstream so Metro always serves
 *   uncompressed bytes whose `content-length` matches cleanly.
 * - Client stream cancellation sends `{ t: "expo_http_cancel", rid }` to the
 *   brain so abandoned large bundle transfers stop immediately.
 */

export const EXPO_MAX_IN_FLIGHT = 32;
export const EXPO_MAX_ACTIVE_TOKENS = 16;
const EXPO_MAX_REQUEST_BYTES = 512 * 1024;
const EXPO_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const EXPO_MAX_AGGREGATE_BUFFERED_BYTES = 64 * 1024 * 1024;
const EXPO_RESPONSE_TIMEOUT_MS = 120_000;
const EXPO_MAX_PATH_CHARS = 4_096;

const EXPO_METHODS = new Set(["GET", "HEAD", "POST", "OPTIONS"]);

// Deliberately omits `accept-encoding`: upstream always requests `identity` so
// compressed bytes never pass through without a matching `content-encoding`.
const EXPO_FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "expo-platform",
  "expo-runtime-version",
  "expo-protocol-version",
  "expo-api-version",
  "expo-sfv-version",
  "expo-expect-signature",
  "if-none-match",
  "if-modified-since",
  "range",
  "user-agent",
];

const EXPO_RETURNED_RESPONSE_HEADERS = new Set([
  "content-type",
  "content-length",
  "cache-control",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-range",
  "vary",
  "expo-protocol-version",
  "expo-sfv-version",
  "expo-manifest-filters",
  "expo-server-defined-headers",
  "x-content-type-options",
]);

const textDecoder = new TextDecoder();

type PendingExpoHttp = {
  control: WebSocket;
  token: string;
  resolveHead: (response: Response) => void;
  headResolved: boolean;
  cancelBodyRead: (() => void) | null;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  bytesReceived: number;
  queue: Uint8Array[];
  queuedBytes: number;
  ended: boolean;
  pullWaiting: boolean;
  timer: ReturnType<typeof setTimeout>;
};

export type ExpoMetroForwarding = {
  tokens: Map<string, { control: WebSocket; openedAt: number }>;
  pending: Map<string, PendingExpoHttp>;
  aggregateBytes: number;
};

export function createExpoMetroForwarding(): ExpoMetroForwarding {
  return {
    tokens: new Map(),
    pending: new Map(),
    aggregateBytes: 0,
  };
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Restores active tokens saved on a hibernated control socket attachment on DO wake. */
export function hydrateExpoTokensFromAttachment(
  fwd: ExpoMetroForwarding,
  control: WebSocket,
  savedTokens: readonly string[] | undefined,
): void {
  if (!savedTokens || savedTokens.length === 0) return;
  for (const raw of savedTokens) {
    const token = raw.trim().toLowerCase();
    if (EXPO_TUNNEL_TOKEN_PATTERN.test(token) && !fwd.tokens.has(token) && fwd.tokens.size < EXPO_MAX_ACTIVE_TOKENS) {
      fwd.tokens.set(token, { control, openedAt: Date.now() });
    }
  }
}

/** Returns the bounded token list for persisting into the control socket's attachment. */
export function expoTokensForControl(fwd: ExpoMetroForwarding, control: WebSocket): string[] {
  const out: string[] = [];
  for (const [token, entry] of fwd.tokens) {
    if (entry.control === control) out.push(token);
  }
  return out;
}

/**
 * Handles `{ t: "expo_tunnel", action: "open" | "close", token }` from the host control socket.
 * Returns `{ changed, revokedToken, activeTokens }` so the DO can persist attachment state
 * and immediately close any open WebSocket pipes for a revoked token.
 */
export function handleExpoTunnelControl(
  fwd: ExpoMetroForwarding,
  control: WebSocket,
  parsed: Record<string, unknown>,
): { changed: boolean; revokedToken: string | null; activeTokens: string[] } {
  const action = parsed.action;
  const token = typeof parsed.token === "string" ? parsed.token.trim().toLowerCase() : "";
  if (!EXPO_TUNNEL_TOKEN_PATTERN.test(token)) {
    return { changed: false, revokedToken: null, activeTokens: expoTokensForControl(fwd, control) };
  }
  if (action === "open") {
    let evictedToken: string | null = null;
    if (!fwd.tokens.has(token) && fwd.tokens.size >= EXPO_MAX_ACTIVE_TOKENS) {
      const oldest = fwd.tokens.keys().next().value as string | undefined;
      if (oldest) {
        fwd.tokens.delete(oldest);
        failExpoForToken(fwd, oldest, "Expo preview tunnel evicted.");
        evictedToken = oldest;
      }
    }
    fwd.tokens.set(token, { control, openedAt: Date.now() });
    logTunnel("expo_tunnel_open", { activeTokens: fwd.tokens.size });
    return { changed: true, revokedToken: evictedToken, activeTokens: expoTokensForControl(fwd, control) };
  }
  if (action === "close") {
    const existing = fwd.tokens.get(token);
    if (existing && existing.control === control) {
      fwd.tokens.delete(token);
      failExpoForToken(fwd, token, "Expo preview tunnel closed.");
      logTunnel("expo_tunnel_close", { activeTokens: fwd.tokens.size });
      return { changed: true, revokedToken: token, activeTokens: expoTokensForControl(fwd, control) };
    }
  }
  return { changed: false, revokedToken: null, activeTokens: expoTokensForControl(fwd, control) };
}

/** Constant-time check that `token` is currently active on `control`. */
export function isExpoTunnelTokenActive(
  fwd: ExpoMetroForwarding,
  control: WebSocket | null,
  token: string,
): boolean {
  if (!control || !EXPO_TUNNEL_TOKEN_PATTERN.test(token)) return false;
  const normalized = token.toLowerCase();
  let matched = false;
  for (const [candidate, entry] of fwd.tokens) {
    if (entry.control === control && constantTimeEqual(candidate, normalized)) {
      matched = true;
    }
  }
  return matched;
}

function dropQueuedBytes(fwd: ExpoMetroForwarding, pending: PendingExpoHttp): void {
  if (pending.queuedBytes > 0) {
    fwd.aggregateBytes = Math.max(0, fwd.aggregateBytes - pending.queuedBytes);
    pending.queuedBytes = 0;
  }
  pending.queue.length = 0;
}

function releasePending(fwd: ExpoMetroForwarding, rid: string): PendingExpoHttp | null {
  const pending = fwd.pending.get(rid);
  if (!pending) return null;
  fwd.pending.delete(rid);
  clearTimeout(pending.timer);
  pending.cancelBodyRead?.();
  pending.cancelBodyRead = null;
  return pending;
}

function sendCancelFrame(control: WebSocket, rid: string): void {
  try {
    control.send(JSON.stringify({ t: "expo_http_cancel", rid }));
  } catch {
    // Control socket already closed.
  }
}

function settleError(fwd: ExpoMetroForwarding, rid: string, status: number, message: string, notifyHost = false): void {
  const pending = releasePending(fwd, rid);
  if (!pending) return;
  dropQueuedBytes(fwd, pending);
  if (notifyHost) sendCancelFrame(pending.control, rid);
  if (!pending.headResolved) {
    pending.headResolved = true;
    pending.resolveHead(new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } }));
  } else if (pending.controller) {
    try {
      pending.controller.error(new Error(message));
    } catch {
      // Stream already closed.
    }
    pending.controller = null;
  }
}

function settleEnd(fwd: ExpoMetroForwarding, rid: string): void {
  const pending = releasePending(fwd, rid);
  if (!pending) return;
  pending.ended = true;
  if (!pending.headResolved) {
    dropQueuedBytes(fwd, pending);
    pending.headResolved = true;
    pending.resolveHead(new Response(null, { status: 204 }));
  } else if (pending.controller && pending.queue.length === 0) {
    // Only close immediately when all queued bytes have already been pulled by the reader;
    // otherwise keep `fwd.aggregateBytes` accounted until `pull()` drains or `cancel()` drops them.
    try {
      pending.controller.close();
    } catch {
      // Stream already closed.
    }
    pending.controller = null;
  }
}

/** Fails all in-flight HTTP requests scoped to one revoked token. */
export function failExpoForToken(fwd: ExpoMetroForwarding, token: string, reason = "Expo preview tunnel closed."): void {
  const normalized = token.toLowerCase();
  for (const [rid, pending] of [...fwd.pending.entries()]) {
    if (pending.token === normalized) {
      settleError(fwd, rid, 410, reason, true);
    }
  }
}

/** Forwards an Expo Metro HTTP request over the host's control socket. */
export async function forwardExpoHttp(
  fwd: ExpoMetroForwarding,
  request: Request,
  token: string,
  path: string,
  control: WebSocket | null,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
        "access-control-allow-headers": EXPO_FORWARDED_REQUEST_HEADERS.join(", "),
      },
    });
  }
  if (!EXPO_METHODS.has(request.method)) {
    return new Response("method not allowed", { status: 405 });
  }
  if (path.length > EXPO_MAX_PATH_CHARS || !path.startsWith("/") || path.startsWith("//")) {
    return new Response("invalid path", { status: 400 });
  }
  if (!control) {
    return new Response("Expo preview host offline", { status: 503 });
  }
  const normalizedToken = token.toLowerCase();
  if (!isExpoTunnelTokenActive(fwd, control, normalizedToken)) {
    return new Response("Expo preview tunnel not found or expired", { status: 404 });
  }
  // Reserve concurrency slot synchronously BEFORE any await so concurrent POSTs cannot bypass EXPO_MAX_IN_FLIGHT.
  if (fwd.pending.size >= EXPO_MAX_IN_FLIGHT) {
    return new Response("Too many concurrent Expo preview requests", { status: 429, headers: { "retry-after": "2" } });
  }

  const rid = generateConnectionId();
  let resolveHeadFn!: (response: Response) => void;
  const responsePromise = new Promise<Response>((resolve) => {
    resolveHeadFn = resolve;
  });
  const timer = setTimeout(() => {
    settleError(fwd, rid, 504, "Expo Metro server timed out.", true);
  }, EXPO_RESPONSE_TIMEOUT_MS);

  const entry: PendingExpoHttp = {
    control,
    token: normalizedToken,
    resolveHead: resolveHeadFn,
    headResolved: false,
    cancelBodyRead: null,
    controller: null,
    bytesReceived: 0,
    queue: [],
    queuedBytes: 0,
    ended: false,
    pullWaiting: false,
    timer,
  };
  fwd.pending.set(rid, entry);

  let body: string | null = null;
  if (request.method === "POST" && request.body) {
    let cancelRead!: () => void;
    const cancelled = new Promise<"cancelled">((resolve) => {
      cancelRead = () => resolve("cancelled");
    });
    entry.cancelBodyRead = () => {
      cancelRead();
      void request.body?.cancel().catch(() => undefined);
    };
    const outcome = await Promise.race([
      readBytesCapped(request.body, EXPO_MAX_REQUEST_BYTES).then(
        (bytes) => ({ kind: "ok" as const, bytes }),
        () => ({ kind: "err" as const }),
      ),
      cancelled.then(() => ({ kind: "cancelled" as const })),
    ]);
    entry.cancelBodyRead = null;
    if (outcome.kind === "cancelled" || !fwd.pending.has(rid)) return responsePromise;
    if (outcome.kind === "err" || outcome.bytes === null) {
      settleError(fwd, rid, 413, "Request too large");
      return responsePromise;
    }
    body = textDecoder.decode(outcome.bytes);
    // Revalidate active token after awaiting the request body.
    if (!isExpoTunnelTokenActive(fwd, control, normalizedToken)) {
      settleError(fwd, rid, 404, "Expo preview tunnel closed.");
      return responsePromise;
    }
  }

  const headers: Record<string, string> = {};
  for (const name of EXPO_FORWARDED_REQUEST_HEADERS) {
    const val = request.headers.get(name);
    if (val !== null && val.length <= 4_096) headers[name] = val;
  }

  try {
    control.send(JSON.stringify({
      t: "expo_http",
      rid,
      token: normalizedToken,
      method: request.method,
      path,
      headers,
      body,
    }));
  } catch {
    settleError(fwd, rid, 503, "Expo preview host disconnected.");
  }

  return responsePromise;
}

/** Handles `expo_http_head`, `expo_http_chunk`, `expo_http_end`, `expo_http_err` from the brain. */
export function answerExpoHttp(
  fwd: ExpoMetroForwarding,
  control: WebSocket,
  parsed: Record<string, unknown>,
): void {
  const rid = typeof parsed.rid === "string" ? parsed.rid : "";
  if (!rid) return;
  const pending = fwd.pending.get(rid);
  if (!pending || pending.control !== control) return;

  const t = parsed.t;
  if (t === "expo_http_err") {
    const status = typeof parsed.status === "number" && parsed.status >= 400 && parsed.status <= 599 ? parsed.status : 502;
    const message = typeof parsed.message === "string" && parsed.message ? parsed.message.slice(0, 500) : "Expo Metro upstream error.";
    settleError(fwd, rid, status, message);
    return;
  }

  if (t === "expo_http_head") {
    if (pending.headResolved) return;
    const status = typeof parsed.status === "number" && Number.isInteger(parsed.status) && parsed.status >= 200 && parsed.status <= 599
      ? parsed.status
      : 502;
    const headers = new Headers();
    if (parsed.headers && typeof parsed.headers === "object" && !Array.isArray(parsed.headers)) {
      for (const [key, value] of Object.entries(parsed.headers as Record<string, unknown>)) {
        const name = key.toLowerCase();
        if (typeof value !== "string" || /[\r\n]/.test(value)) continue;
        if (EXPO_RETURNED_RESPONSE_HEADERS.has(name) || name.startsWith("expo-")) {
          headers.set(name, value);
        }
      }
    }
    const emptyStatus = status === 204 || status === 304;
    if (emptyStatus || parsed.empty === true) {
      pending.headResolved = true;
      releasePending(fwd, rid);
      pending.resolveHead(new Response(null, { status, headers }));
      return;
    }
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          pending.controller = controller;
        },
        pull(controller) {
          const next = pending.queue.shift();
          if (next) {
            pending.queuedBytes = Math.max(0, pending.queuedBytes - next.byteLength);
            fwd.aggregateBytes = Math.max(0, fwd.aggregateBytes - next.byteLength);
            controller.enqueue(next);
            if (pending.ended && pending.queue.length === 0) {
              try {
                controller.close();
              } catch {
                // Already closed.
              }
              pending.controller = null;
            }
            return;
          }
          if (pending.ended) {
            try {
              controller.close();
            } catch {
              // Already closed.
            }
            pending.controller = null;
            return;
          }
          pending.pullWaiting = true;
        },
        cancel() {
          dropQueuedBytes(fwd, pending);
          pending.controller = null;
          pending.pullWaiting = false;
          const cancelled = releasePending(fwd, rid);
          if (cancelled) sendCancelFrame(cancelled.control, rid);
        },
      },
      { highWaterMark: 0 },
    );
    pending.headResolved = true;
    pending.resolveHead(new Response(stream, { status, headers }));
    return;
  }

  if (t === "expo_http_chunk") {
    if (!pending.headResolved || !pending.controller) return;
    const data = typeof parsed.data === "string" ? parsed.data : "";
    if (!data) return;
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Bytes(data);
    } catch {
      settleError(fwd, rid, 502, "Malformed Expo preview chunk.", true);
      return;
    }
    pending.bytesReceived += bytes.byteLength;
    if (
      pending.bytesReceived > EXPO_MAX_RESPONSE_BYTES
      || fwd.aggregateBytes + bytes.byteLength > EXPO_MAX_AGGREGATE_BUFFERED_BYTES
    ) {
      settleError(fwd, rid, 502, "Expo preview response exceeded size limit.", true);
      return;
    }
    if (pending.pullWaiting && pending.queue.length === 0) {
      pending.pullWaiting = false;
      try {
        pending.controller.enqueue(bytes);
      } catch {
        dropQueuedBytes(fwd, pending);
        pending.controller = null;
        const cancelled = releasePending(fwd, rid);
        if (cancelled) sendCancelFrame(cancelled.control, rid);
      }
      return;
    }
    pending.queue.push(bytes);
    pending.queuedBytes += bytes.byteLength;
    fwd.aggregateBytes += bytes.byteLength;
    return;
  }

  if (t === "expo_http_end") {
    settleEnd(fwd, rid);
  }
}

/** Revokes all ephemeral tokens and fails in-flight requests owned by a closed control socket. */
export function failExpoForControl(fwd: ExpoMetroForwarding, control: WebSocket): void {
  for (const [token, entry] of fwd.tokens) {
    if (entry.control === control) fwd.tokens.delete(token);
  }
  for (const [rid, pending] of [...fwd.pending.entries()]) {
    if (pending.control === control) {
      settleError(fwd, rid, 503, "Expo preview host disconnected.");
    }
  }
}

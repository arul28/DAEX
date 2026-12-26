import {
  createPrivateKey,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { SYNC_RPC_PROJECT_LIST } from "../../../shared/types/sync";
import { markExpected } from "../../../shared/expectedError";
import { WebSocket, type RawData } from "ws";
import {
  PAIRED_RUNTIME_RPC_OVER_BUDGET_CODE,
  PAIRED_RUNTIME_RPC_OVER_BUDGET_REASON,
  PAIRED_RUNTIME_SUPERSEDED_CLOSE_CODE,
  PAIRED_RUNTIME_SUPERSEDED_CLOSE_REASON,
  type DesktopPairedMachineCredentials,
  type PairedRuntimeHelloOkPayload,
} from "../../../shared/types/pairedRuntime";
import type {
  SyncEnvelope,
  SyncHelloErrorPayload,
  SyncHelloPayload,
} from "../../../shared/types/sync";
import {
  buildSyncDpopChallenge,
  sha256Hex,
} from "../../../../../ade-cli/src/services/sync/syncDpop";
import {
  createSyncEnvelopeChunkAssembler,
  decodeStrictBase64,
  encodeSyncEnvelopeFrames,
  normalizeChannelId,
  reassembleSyncEnvelopeFrame,
  resolveOutboundSyncCompression,
  RPC_DATA_CHUNK_BYTES,
  SYNC_BINARY_ENVELOPES_CAPABILITY,
  SYNC_CHUNKED_ENVELOPES_CAPABILITY,
  SYNC_RUNTIME_ONLY_CAPABILITY,
  wsDataToText,
  type ParsedSyncEnvelope,
} from "../sync/syncProtocol";
import type { RuntimeRpcTransport, RuntimeRpcTransportCloseInfo } from "./runtimeRpcClient";
import {
  PairedRuntimeHelloRejectedError,
  PairedRuntimeHostMismatchError,
  PairedRuntimeRelayAuthRequiredError,
  PairedRuntimeRpcOverBudgetError,
} from "./pairedRuntimeErrors";

/** The close reason a host sends its peers when it hands them to its next sync host. */
const SYNC_HOST_CHANGED_REASON = "Sync host changed.";

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;

export type SyncEnvelopeConnection = {
  readonly endpoint: string;
  send(type: SyncEnvelope["type"], payload: unknown, requestId?: string | null): void;
  onEnvelope(callback: (envelope: ParsedSyncEnvelope) => void): () => void;
  onError(callback: (error: Error) => void): () => void;
  onClose(callback: (info?: SyncConnectionCloseInfo) => void): () => void;
  bufferedAmount(): number;
  close(code?: number, reason?: string): void;
};

/** The WebSocket close frame, as the peer (or this side) sent it. */
export type SyncConnectionCloseInfo = {
  code: number | null;
  reason: string | null;
  /** True when this computer asked for the close. */
  local: boolean;
};

/** The host's "a newer connection from this device replaced you" close. */
export function isSupersededClose(info: SyncConnectionCloseInfo | null | undefined): boolean {
  return Boolean(
    info
    && !info.local
    && info.code === PAIRED_RUNTIME_SUPERSEDED_CLOSE_CODE
    && info.reason === PAIRED_RUNTIME_SUPERSEDED_CLOSE_REASON,
  );
}

/** "closed by the other machine (1006)" and the like, for an error message. */
export function describeSyncConnectionClose(info: SyncConnectionCloseInfo | null | undefined): string | null {
  if (!info) return null;
  const who = info.local ? "closed by this computer" : "closed by the other machine or the network";
  const code = info.code != null ? ` (${info.code}${info.reason ? `: ${info.reason}` : ""})` : info.reason ? ` (${info.reason})` : "";
  return `${who}${code}`;
}

export type AuthenticatedSyncConnection = SyncEnvelopeConnection & {
  readonly hello: PairedRuntimeHelloOkPayload;
  readonly credentials: DesktopPairedMachineCredentials;
};

export type OpenSyncEnvelopeConnectionOptions = {
  endpoint: string;
  /** Safe operation identifier appended only to Relay URLs as `cid`. */
  correlationId?: string;
  /**
   * Optional wait budget (ms) for a waking host on a Relay `/connect/` URL.
   * Appends `ready=2&waitMs=<ms>` and waits for the relay's `{t:"ready",v:2}`
   * frame (a relay that does not know ready-v2 gets a second, plain socket).
   */
  relayWaitForHostMs?: number;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
  createWebSocket?: (endpoint: string) => WebSocket;
  /** Called once the socket is open, before any hello: the connect's first phase. */
  onSocketOpen?: () => void;
};

const CORRELATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const MAX_RELAY_WAIT_FOR_HOST_MS = 25_000;
/**
 * How long a `ready=2` socket waits for the relay's first frame before a plain
 * one is dialed. The relay answers in one round trip; this leaves room for a
 * far relay and a lost packet. The same as the iPhone.
 */
const RELAY_ACCEPTED_NEGOTIATION_MS = 2_000;
/**
 * When dialing an already-running host (`relayWaitMs === 0`) through the Relay,
 * a healthy brain opens its pipe and confirms `{t:"ready",v:2}` well within a
 * second. Waiting a full 10s stalls reconnects behind a half-open zombie
 * control socket; failing at 4.5s frees the dial to retry/failover faster
 * without adding any Cloudflare DO heartbeats or alarms.
 */
export const RELAY_READY_TIMEOUT_MS = 4_500;
const RELAY_PREWARM_THROTTLE_MS = 3_000;
const RELAY_PREWARM_TIMEOUT_MS = 3_000;
const lastRelayPrewarmAt = new Map<string, number>();

export function deriveRelayPrewarmUrl(endpoint: string | null | undefined): string | null {
  const trimmed = endpoint?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol === "wss:") url.protocol = "https:";
  else if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = /^\/connect\/([0-9a-f]{32,64})\/?$/i.exec(url.pathname);
  if (!match) return null;
  url.pathname = `/prewarm/${match[1]}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Fire-and-forget read-only `HEAD /prewarm/<machineKey>` so a hibernated
 * Cloudflare Tunnel Durable Object wakes in parallel with cloud wake/auth
 * checks instead of adding cold-DO latency onto the WebSocket dial.
 */
export function prewarmRelayEndpoint(
  endpoint: string | null | undefined,
  fetchImpl?: typeof fetch,
): boolean {
  if (!fetchImpl && process.env.VITEST === "true") return false;
  const prewarmUrl = deriveRelayPrewarmUrl(endpoint);
  if (!prewarmUrl) return false;
  const now = Date.now();
  const last = lastRelayPrewarmAt.get(prewarmUrl);
  if (last != null && now - last < RELAY_PREWARM_THROTTLE_MS) return false;
  if (lastRelayPrewarmAt.size >= 64) {
    const oldestKey = lastRelayPrewarmAt.keys().next().value;
    if (oldestKey !== undefined) lastRelayPrewarmAt.delete(oldestKey);
  }
  lastRelayPrewarmAt.set(prewarmUrl, now);
  const runner = fetchImpl ?? globalThis.fetch;
  if (typeof runner !== "function") return false;
  void Promise.resolve(
    runner(prewarmUrl, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(RELAY_PREWARM_TIMEOUT_MS),
    }),
  )
    .then((res) => res?.body?.cancel?.().catch(() => {}))
    .catch(() => {});
  return true;
}

export function withSyncRelayCorrelationId(endpoint: string, correlationId?: string): string {
  const normalized = correlationId?.trim() ?? "";
  if (!normalized) return endpoint;
  if (!CORRELATION_ID_PATTERN.test(normalized)) {
    throw new Error("Sync connection correlationId must be a canonical UUID v4.");
  }
  const url = new URL(endpoint);
  url.searchParams.set("cid", normalized.toLowerCase());
  return url.toString();
}

export function withSyncRelayWaitForHost(
  endpoint: string,
  waitMs?: number,
): { endpoint: string; waitMs: number; relayReady: boolean } {
  const url = new URL(endpoint);
  if (!url.pathname.startsWith("/connect/")) {
    return { endpoint, waitMs: 0, relayReady: false };
  }
  // Always negotiate ready=2 on Relay /connect/ URLs (matching webclient's
  // relayReady.ts) so tunnelDo skips its legacy pre-pipe buffer and extra DO
  // storage write; add waitMs when waiting for a waking host.
  url.searchParams.set("ready", "2");
  const clamped = waitMs != null && Number.isFinite(waitMs) && waitMs > 0
    ? Math.min(MAX_RELAY_WAIT_FOR_HOST_MS, Math.trunc(waitMs))
    : 0;
  if (clamped > 0) {
    url.searchParams.set("waitMs", String(clamped));
  }
  return { endpoint: url.toString(), waitMs: clamped, relayReady: true };
}

export type OpenPairedSyncConnectionOptions = OpenSyncEnvelopeConnectionOptions & {
  credentials: DesktopPairedMachineCredentials;
  authTimeoutMs?: number;
  appVersion?: string;
  /** Ephemeral Clerk access token used only for this ADE Relay hello. */
  relayAccountToken?: string | null;
  /** `"probe"`: a connection test (see SyncPeerMetadata.connectionPurpose). */
  purpose?: "probe";
  /**
   * Shared identity across concurrent Happy Eyeballs route candidates in one
   * connect race so a slower losing route cannot evict the winner on the host.
   */
  connectionAttempt?: {
    id: string;
    startedAtMs: number;
  };
};

export type OpenSyncRuntimeTransportOptions = Omit<
  OpenPairedSyncConnectionOptions,
  "endpoint"
> & {
  endpoint?: string;
  channelId?: string;
};

export type SyncRuntimeTransport = RuntimeRpcTransport & {
  readonly channelId: string;
  readonly connection: AuthenticatedSyncConnection;
};

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Sync connection cancelled.");
}

function normalizeTimeout(value: number | undefined, fallback: number): number {
  const timeout = Number(value ?? fallback);
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Sync connection timeout must be a finite positive number.");
  }
  return Math.min(2_147_483_647, Math.ceil(timeout));
}

export function normalizeSyncEndpoint(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("A sync WebSocket endpoint is required.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid sync endpoint: ${trimmed}`);
  }
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("Sync endpoints must use ws:// or wss://.");
  }
  if (url.username || url.password) {
    throw new Error("Sync endpoints must not contain embedded credentials.");
  }
  url.hash = "";
  return url.toString();
}

function websocketCloseReason(value: string): string {
  let reason = value;
  while (Buffer.byteLength(reason, "utf8") > 123) {
    reason = reason.slice(0, -1);
  }
  return reason;
}

function channelId(value: string | undefined): string {
  const normalized = value?.trim() || randomUUID();
  if (!normalizeChannelId(normalized)) {
    throw new Error("Sync runtime channelId is invalid.");
  }
  return normalized;
}

function emitCallbacks<T>(callbacks: Set<(value: T) => void>, value: T): void {
  for (const callback of [...callbacks]) {
    try {
      callback(value);
    } catch {
      // A consumer callback must not break delivery to the other consumers.
    }
  }
}

type InternalSyncEnvelopeConnection = SyncEnvelopeConnection & {
  setNegotiatedCompression: (codec: "deflate" | null) => void;
  setNegotiatedBinaryFrames: (enabled: boolean) => void;
};

function createConnection(
  endpoint: string,
  ws: WebSocket,
): InternalSyncEnvelopeConnection {
  const envelopeCallbacks = new Set<(envelope: ParsedSyncEnvelope) => void>();
  const errorCallbacks = new Set<(error: Error) => void>();
  const closeCallbacks = new Set<(info?: SyncConnectionCloseInfo) => void>();
  const chunkAssembler = createSyncEnvelopeChunkAssembler();
  let negotiatedCompression: "deflate" | null = null;
  let negotiatedBinaryFrames = false;
  let closeEmitted = false;
  let closeInfo: SyncConnectionCloseInfo | null = null;
  // Set before `ws.close` so the close event that follows is attributed to
  // this computer rather than to the peer.
  let localClose: { code: number; reason: string } | null = null;

  const emitError = (error: unknown): void => {
    emitCallbacks(errorCallbacks, asError(error));
  };
  const emitClose = (code?: number | null, reason?: string | null): void => {
    if (closeEmitted) return;
    closeEmitted = true;
    closeInfo = {
      code: code ?? localClose?.code ?? null,
      reason: (reason && reason.trim()) || localClose?.reason || null,
      local: localClose != null,
    };
    chunkAssembler.reset();
    for (const callback of [...closeCallbacks]) {
      try {
        callback(closeInfo);
      } catch {
        // Continue notifying the remaining consumers.
      }
    }
  };
  const acceptFrame = (data: RawData): void => {
    let envelope: ParsedSyncEnvelope | null;
    try {
      envelope = reassembleSyncEnvelopeFrame(data, chunkAssembler);
      if (!envelope) return;
    } catch (error) {
      emitError(error);
      try {
        ws.close(1003, "Invalid sync envelope");
      } catch {
        // The socket may already be closing.
      }
      return;
    }
    emitCallbacks(envelopeCallbacks, envelope);
  };

  ws.on("message", (data: RawData) => acceptFrame(data));
  ws.on("error", emitError);
  ws.on("close", (code: number, reason: Buffer) => emitClose(code, reason?.toString("utf8") ?? null));

  return {
    endpoint,
    setNegotiatedCompression(codec) {
      negotiatedCompression = codec;
    },
    setNegotiatedBinaryFrames(enabled) {
      negotiatedBinaryFrames = enabled;
    },
    send(type, payload, requestId) {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error("Sync WebSocket is not open.");
      }
      // Skip application-level gzip/deflate when permessage-deflate already
      // compresses the WebSocket stream (LAN/Tailnet) to avoid double-compressing.
      // When the host advertises inbound binary frame support, compressed
      // outbound envelopes ride raw ADE1 binary frames (avoiding base64 bloat).
      const frames = encodeSyncEnvelopeFrames({
        type,
        payload,
        requestId,
        binaryFrames: negotiatedBinaryFrames,
        ...resolveOutboundSyncCompression(ws.extensions, negotiatedCompression),
      });
      for (const frame of frames) {
        ws.send(frame);
      }
    },
    onEnvelope(callback) {
      envelopeCallbacks.add(callback);
      return () => envelopeCallbacks.delete(callback);
    },
    onError(callback) {
      errorCallbacks.add(callback);
      return () => errorCallbacks.delete(callback);
    },
    onClose(callback) {
      if (closeEmitted) {
        queueMicrotask(() => callback(closeInfo ?? undefined));
        return () => {};
      }
      closeCallbacks.add(callback);
      return () => closeCallbacks.delete(callback);
    },
    bufferedAmount: () => ws.bufferedAmount,
    close(code = 1000, reason = "Sync connection closed.") {
      localClose ??= { code, reason };
      if (ws.readyState === WebSocket.CLOSED) {
        emitClose();
        return;
      }
      try {
        ws.close(code, websocketCloseReason(reason));
      } catch (error) {
        emitError(error);
        emitClose();
      }
    },
  };
}

/** The relay never answered `ready=2`: it predates ready-v2. */
class RelayReadyNegotiationTimeoutError extends Error {}

/**
 * Opens `ws` and, when `relayReady` is true (Relay `/connect/` URLs),
 * completes the relay's ready-v2 handshake (`{t:"accepted",v:2}` →
 * `{t:"ready",v:2}`) on the same listener lifecycle so frames coalesced into
 * the HTTP 101 `head` buffer (emitted on `process.nextTick` before Promise
 * microtasks) are never dropped.
 */
async function openAndWaitRelay(
  ws: WebSocket,
  timeoutMs: number,
  relayWaitMs: number,
  relayReady: boolean,
  signal?: AbortSignal,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let opened = ws.readyState === WebSocket.OPEN;
    let accepted = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let acceptedTimer: ReturnType<typeof setTimeout> | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (acceptedTimer) clearTimeout(acceptedTimer);
      if (readyTimer) clearTimeout(readyTimer);
      ws.off("open", onOpen);
      ws.off("message", onMessage);
      ws.off("error", onError);
      ws.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const closeQuietly = (reason: string) => {
      try {
        // Closing a CONNECTING socket emits an async 'error' event after cleanup()
        // removes onError; swallow it so it cannot crash the process.
        ws.on("error", () => {});
        ws.close(1000, reason);
      } catch {
        // already closing
      }
    };
    const startAcceptedWindow = () => {
      if (accepted || acceptedTimer || settled) return;
      acceptedTimer = setTimeout(() => {
        // Never a hello on this socket: a relay that is only slow to answer
        // closes a `ready=2` socket that speaks before "ready" (4510).
        finish(() => {
          closeQuietly("Relay ready negotiation timed out.");
          reject(new RelayReadyNegotiationTimeoutError("The relay did not answer the ready handshake."));
        });
      }, RELAY_ACCEPTED_NEGOTIATION_MS);
      acceptedTimer.unref?.();
    };
    const onMessage = (data: RawData) => {
      if (!relayReady) return;
      let parsed: { t?: unknown; v?: unknown } | null = null;
      try {
        parsed = JSON.parse(wsDataToText(data)) as { t?: unknown; v?: unknown };
      } catch {
        return;
      }
      if (!accepted && parsed?.t === "accepted" && parsed?.v === 2) {
        accepted = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (acceptedTimer) {
          clearTimeout(acceptedTimer);
          acceptedTimer = null;
        }
        const readyTimeoutMs = relayWaitMs > 0
          ? relayWaitMs + timeoutMs
          : Math.min(timeoutMs, RELAY_READY_TIMEOUT_MS);
        readyTimer = setTimeout(() => {
          finish(() => {
            closeQuietly("Relay ready timed out.");
            reject(new Error(`Timed out waiting for relay readiness after ${readyTimeoutMs}ms.`));
          });
        }, readyTimeoutMs);
        readyTimer.unref?.();
        return;
      }
      if (parsed?.t === "ready" && parsed?.v === 2) {
        finish(resolve);
      }
    };
    const onOpen = () => {
      if (settled) return;
      opened = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (!relayReady) {
        finish(resolve);
        return;
      }
      startAcceptedWindow();
    };
    const onError = (error: Error) => {
      finish(() => {
        closeQuietly("Sync connection failed.");
        reject(new Error(`Failed to connect to sync endpoint: ${error.message}`));
      });
    };
    const onClose = (code?: number, reason?: Buffer) => {
      finish(() => reject(Object.assign(
        new Error(
          opened
            ? "Sync endpoint closed before the relay was ready."
            : "Sync endpoint closed before the connection opened.",
        ),
        { closeCode: typeof code === "number" ? code : null, closeReason: reason?.toString("utf8") || null },
      )));
    };
    const onAbort = () => {
      finish(() => {
        closeQuietly("Sync connection cancelled.");
        reject(signal ? abortError(signal) : new Error("Sync connection cancelled."));
      });
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      onClose();
      return;
    }
    if (relayReady) {
      ws.on("message", onMessage);
    }
    ws.once("error", onError);
    ws.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });

    if (opened) {
      if (!relayReady) {
        finish(resolve);
        return;
      }
      startAcceptedWindow();
      return;
    }

    connectTimer = setTimeout(() => {
      finish(() => {
        closeQuietly("Sync connection timed out.");
        reject(new Error(`Timed out connecting to sync endpoint after ${timeoutMs}ms.`));
      });
    }, timeoutMs);
    connectTimer.unref?.();
    ws.once("open", onOpen);
  });
}

async function openInternalSyncEnvelopeConnection(
  options: OpenSyncEnvelopeConnectionOptions,
): Promise<InternalSyncEnvelopeConnection> {
  const endpoint = normalizeSyncEndpoint(options.endpoint);
  const timeoutMs = normalizeTimeout(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
  const open = async (target: string, relayWaitMs: number, relayReady: boolean): Promise<WebSocket> => {
    const socketEndpoint = withSyncRelayCorrelationId(target, options.correlationId);
    if (options.signal?.aborted) throw abortError(options.signal);
    const ws = options.createWebSocket?.(socketEndpoint) ?? new WebSocket(socketEndpoint);
    if (options.signal?.aborted) {
      try {
        ws.on("error", () => {});
        ws.close(1000, "Sync connection cancelled.");
      } catch {
        // already closing
      }
      throw abortError(options.signal);
    }
    if (ws.readyState !== WebSocket.OPEN || relayReady) {
      await openAndWaitRelay(ws, timeoutMs, relayWaitMs, relayReady, options.signal);
    }
    return ws;
  };
  const negotiated = withSyncRelayWaitForHost(endpoint, options.relayWaitForHostMs);
  const ws = await open(negotiated.endpoint, negotiated.waitMs, negotiated.relayReady).catch((error: unknown) => {
    if (error instanceof RelayReadyNegotiationTimeoutError) return open(endpoint, 0, false);
    throw error;
  });
  const connection = createConnection(endpoint, ws);
  options.onSocketOpen?.();
  return connection;
}

export async function openSyncEnvelopeConnection(
  options: OpenSyncEnvelopeConnectionOptions,
): Promise<InternalSyncEnvelopeConnection> {
  return await openInternalSyncEnvelopeConnection(options);
}

export function createDesktopSyncDpopProof(
  credentials: Pick<
    DesktopPairedMachineCredentials,
    "deviceId" | "secret" | "dpopPrivateKey" | "dpopPublicKey"
  >,
) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(18).toString("base64url");
  const challenge = buildSyncDpopChallenge({
    deviceId: credentials.deviceId,
    secretSha256Hex: sha256Hex(credentials.secret),
    timestamp,
    nonce,
  });
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(credentials.dpopPrivateKey, "base64"),
      format: "der",
      type: "pkcs8",
    });
  } catch (error) {
    throw new Error(`Stored desktop pairing key is invalid: ${asError(error).message}`);
  }
  return {
    publicKey: credentials.dpopPublicKey,
    timestamp,
    nonce,
    signature: sign("sha256", Buffer.from(challenge, "utf8"), privateKey).toString("base64"),
  };
}

export function buildDesktopPairedHello(
  credentials: DesktopPairedMachineCredentials,
  options: {
    appVersion?: string;
    relayAccountToken?: string | null;
    purpose?: "probe";
    connectionAttempt?: {
      id: string;
      startedAtMs: number;
    };
  } = {},
): SyncHelloPayload {
  const { appVersion, relayAccountToken, purpose, connectionAttempt } = options;
  return {
    peer: {
      deviceId: credentials.deviceId,
      deviceName: credentials.deviceName,
      platform: process.platform === "darwin"
        ? "macOS"
        : process.platform === "win32"
          ? "windows"
          : process.platform === "linux"
            ? "linux"
            : "unknown",
      deviceType: "desktop",
      siteId: credentials.siteId,
      dbVersion: 0,
      capabilities: [
        SYNC_CHUNKED_ENVELOPES_CAPABILITY,
        SYNC_BINARY_ENVELOPES_CAPABILITY,
        SYNC_RUNTIME_ONLY_CAPABILITY,
        SYNC_RPC_PROJECT_LIST,
      ],
      ...(appVersion?.trim() ? { appVersion: appVersion.trim() } : {}),
      ...(purpose ? { connectionPurpose: purpose } : {}),
      ...(connectionAttempt ? { connectionAttempt } : {}),
    },
    compression: ["deflate"],
    auth: {
      kind: "paired",
      deviceId: credentials.deviceId,
      secret: credentials.secret,
      dpop: createDesktopSyncDpopProof(credentials),
      ...(relayAccountToken?.trim()
        ? { relayAccountToken: relayAccountToken.trim() }
        : {}),
    },
  };
}

export async function waitForSyncEnvelope(
  connection: SyncEnvelopeConnection,
  predicate: (envelope: ParsedSyncEnvelope) => boolean,
  timeoutMs = DEFAULT_AUTH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ParsedSyncEnvelope> {
  const normalizedTimeout = normalizeTimeout(timeoutMs, DEFAULT_AUTH_TIMEOUT_MS);
  return await new Promise<ParsedSyncEnvelope>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Sync response wait cancelled."));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let removeEnvelope = () => {};
    let removeError = () => {};
    let removeClose = () => {};
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeEnvelope();
      removeError();
      removeClose();
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = () => finish(() => reject(
      signal?.reason instanceof Error ? signal.reason : new Error("Sync response wait cancelled."),
    ));
    timer = setTimeout(() => {
      finish(() => reject(new Error(`Timed out waiting for sync response after ${normalizedTimeout}ms.`)));
    }, normalizedTimeout);
    timer.unref?.();
    removeEnvelope = connection.onEnvelope((envelope) => {
      if (predicate(envelope)) finish(() => resolve(envelope));
    });
    removeError = connection.onError((error) => finish(() => reject(error)));
    removeClose = connection.onClose((info) => {
      // The close code says who closed and why (the relay's 4501 is "that
      // machine is not connected"); keep it for structural classification.
      finish(() => reject(Object.assign(
        new Error("Sync connection closed before the expected response arrived."),
        { closeCode: info?.code ?? null, closeReason: info?.reason ?? null },
      )));
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The host tells us why it refused in `code`. Keep that code on the thrown
 * error so callers classify structurally — the message is prose for a human and
 * changes whenever the copy does.
 */
/** The machine a hello_error names as the one that refused, if it names one. */
function helloErrorHost(payload: unknown): { deviceId: string; name?: string } | null {
  const host = (payload as Partial<SyncHelloErrorPayload> | null)?.host;
  const deviceId = typeof host?.deviceId === "string" ? host.deviceId.trim() : "";
  if (!deviceId) return null;
  const name = typeof host?.name === "string" ? host.name.trim() : "";
  return { deviceId, ...(name ? { name } : {}) };
}

function helloError(payload: unknown): Error {
  const value = payload as Partial<SyncHelloErrorPayload> | null;
  const message = typeof value?.message === "string" && value.message.trim()
    ? value.message.trim()
    : "Sync authentication failed.";
  if (value?.code === "relay_account_required") {
    return new PairedRuntimeRelayAuthRequiredError(message);
  }
  const rejectingHost = helloErrorHost(payload);
  return new PairedRuntimeHelloRejectedError(
    message,
    typeof value?.code === "string" ? value.code : null,
    rejectingHost,
  );
}

// Process-local, one-shot handoff. Never persist a socket or retain the
// account token. Only the exact saved pairing may claim it.
const adoptedRelays = new Map<string, () => InternalSyncEnvelopeConnection>();
function adoptionKey(endpoint: string, credentials: DesktopPairedMachineCredentials): string {
  return JSON.stringify([normalizeSyncEndpoint(endpoint), credentials.hostIdentity.deviceId, credentials.deviceId,
    credentials.accountOwnerUserId, credentials.dpopPublicKey, sha256Hex(credentials.secret)]);
}

export function parkAdoptedRelay(
  connection: InternalSyncEnvelopeConnection,
  credentials: DesktopPairedMachineCredentials,
  signal?: AbortSignal,
): void {
  const key = adoptionKey(connection.endpoint, credentials);
  adoptedRelays.get(key)?.().close();
  const take = () => {
    adoptedRelays.delete(key);
    clearTimeout(timer);
    signal?.removeEventListener("abort", discard);
    removeClose();
    removeError();
    return connection;
  };
  const discard = () => {
    if (adoptedRelays.get(key) === take) take().close();
  };
  const removeClose = connection.onClose(discard);
  const removeError = connection.onError(discard);
  const timer = setTimeout(discard, 5_000);
  timer.unref?.();
  adoptedRelays.set(key, take);
  signal?.addEventListener("abort", discard, { once: true });
  if (signal?.aborted) discard();
}

export async function openPairedSyncConnection(
  options: OpenPairedSyncConnectionOptions,
): Promise<AuthenticatedSyncConnection> {
  if (options.signal?.aborted) throw abortError(options.signal);
  const take = !options.purpose && options.relayAccountToken
    ? adoptedRelays.get(adoptionKey(options.endpoint, options.credentials))
    : undefined;
  const connection = take ? take() : await openInternalSyncEnvelopeConnection(options);
  const requestId = `hello-${randomUUID()}`;
  let response: Promise<ParsedSyncEnvelope> | null = null;
  try {
    if (take) options.onSocketOpen?.();
    const helloPayload = buildDesktopPairedHello(options.credentials, {
      appVersion: options.appVersion,
      relayAccountToken: options.relayAccountToken,
      purpose: options.purpose,
      connectionAttempt: options.connectionAttempt,
    });
    response = waitForSyncEnvelope(
      connection,
      (envelope) => envelope.requestId === requestId
        && (envelope.type === "hello_ok" || envelope.type === "hello_error"),
      options.authTimeoutMs,
      options.signal,
    );
    connection.send(
      "hello",
      helloPayload,
      requestId,
    );
    const envelope = await response;
    const expectedHostId = options.credentials.hostIdentity.deviceId.trim();
    if (envelope.type === "hello_error") {
      // A host names itself in hello_error. When that is not the paired host,
      // a different machine now answers at this address, and its rejection
      // (any code, a relay sign-in request included) says nothing about this
      // pairing. A host too old to name itself keeps the old reading: its
      // rejection is taken as the paired host's.
      const rejectingHostId = helloErrorHost(envelope.payload)?.deviceId ?? null;
      if (rejectingHostId && rejectingHostId !== expectedHostId) {
        throw new PairedRuntimeHostMismatchError(expectedHostId, rejectingHostId);
      }
      throw helloError(envelope.payload);
    }
    const hello = envelope.payload as PairedRuntimeHelloOkPayload;
    const actualHostId = hello?.brain?.deviceId?.trim();
    if (!actualHostId || actualHostId !== expectedHostId) {
      throw new PairedRuntimeHostMismatchError(expectedHostId, actualHostId ?? "");
    }
    const negotiatedCodec = hello.compression?.codec === "deflate" ? "deflate" : null;
    connection.setNegotiatedCompression(negotiatedCodec);
    connection.setNegotiatedBinaryFrames(hello.features?.binaryEnvelopes === true);
    return Object.assign(connection, {
      hello,
      credentials: options.credentials,
    });
  } catch (error) {
    void response?.catch(() => {});
    connection.close(1000, "Sync authentication failed.");
    throw error;
  }
}

/** The host refused one reply as too large for its send budget. */
function isRpcOverBudgetClose(code: unknown, reason: string): boolean {
  return code === PAIRED_RUNTIME_RPC_OVER_BUDGET_CODE || reason === PAIRED_RUNTIME_RPC_OVER_BUDGET_REASON;
}

export async function openSyncRuntimeTransport(
  options: OpenSyncRuntimeTransportOptions,
): Promise<SyncRuntimeTransport> {
  const endpoint = options.endpoint?.trim() || options.credentials.endpoints[0]?.trim();
  if (!endpoint) throw new Error("The paired machine has no sync endpoint.");
  const connection = await openPairedSyncConnection({ ...options, endpoint });
  if (connection.hello.features?.rpcChannel !== true) {
    connection.close(1000, "Runtime RPC is unavailable.");
    throw new Error("The paired machine does not advertise runtime RPC support.");
  }

  const id = channelId(options.channelId);
  const dataCallbacks = new Set<(chunk: Buffer) => void>();
  const errorCallbacks = new Set<(error: Error) => void>();
  const closeCallbacks = new Set<(info?: RuntimeRpcTransportCloseInfo) => void>();
  let closed = false;
  let closeNotified = false;
  // Built once by the first close, and handed to every callback after it.
  let closeInfo: RuntimeRpcTransportCloseInfo | undefined;
  let removeEnvelope = () => {};
  let removeError = () => {};
  let removeClose = () => {};

  const notifyClose = (detail?: string | null, superseded = false, closeCode: number | null = null): void => {
    if (closeNotified) return;
    closeNotified = true;
    closeInfo = detail || superseded || closeCode != null
      ? {
          ...(detail ? { detail } : {}),
          ...(superseded ? { superseded: true } : {}),
          ...(closeCode != null ? { closeCode } : {}),
        }
      : undefined;
    for (const callback of [...closeCallbacks]) {
      try {
        callback(closeInfo);
      } catch {
        // Continue notifying the remaining transport consumers.
      }
    }
  };
  const cleanup = (): void => {
    removeEnvelope();
    removeError();
    removeClose();
    removeEnvelope = () => {};
    removeError = () => {};
    removeClose = () => {};
  };
  const fail = (error: Error, closeConnection: boolean): void => {
    if (closed) return;
    closed = true;
    cleanup();
    emitCallbacks(errorCallbacks, error);
    notifyClose();
    if (closeConnection) connection.close(1000, "Runtime RPC channel closed.");
  };

  removeEnvelope = connection.onEnvelope((envelope) => {
    if (envelope.type !== "rpc_data" && envelope.type !== "rpc_close") return;
    const payload = envelope.payload as {
      channelId?: unknown;
      data?: unknown;
      reason?: unknown;
      code?: unknown;
    };
    if (payload.channelId !== id) return;
    if (envelope.type === "rpc_close") {
      const reason = typeof payload.reason === "string" && payload.reason.trim()
        ? payload.reason.trim()
        : "Runtime RPC channel closed.";
      fail(
        isRpcOverBudgetClose(payload.code, reason)
          ? new PairedRuntimeRpcOverBudgetError(reason)
          // The host handed its peers to its next sync host (a project
          // closed, the brain restarting); the pool reconnects on its own.
          : reason === SYNC_HOST_CHANGED_REASON
            ? markExpected(new Error(reason), "network")
            : new Error(reason),
        true,
      );
      return;
    }
    const bytes = decodeStrictBase64(payload.data);
    if (!bytes) {
      fail(new Error("Runtime RPC channel received invalid base64 data."), false);
      connection.close(1003, "Invalid runtime RPC data.");
      return;
    }
    emitCallbacks(dataCallbacks, bytes);
  });
  removeError = connection.onError((error) => fail(error, true));
  removeClose = connection.onClose((info) => {
    if (closed) return;
    closed = true;
    cleanup();
    notifyClose(describeSyncConnectionClose(info), isSupersededClose(info), info?.local ? null : info?.code ?? null);
  });

  const transport: SyncRuntimeTransport = {
    channelId: id,
    connection,
    onData(callback) {
      dataCallbacks.add(callback);
    },
    onError(callback) {
      errorCallbacks.add(callback);
    },
    onClose(callback) {
      if (closeNotified) queueMicrotask(() => callback(closeInfo));
      else closeCallbacks.add(callback);
    },
    write(data) {
      if (closed) throw new Error("Runtime RPC channel is closed.");
      const bytes = Buffer.from(data, "utf8");
      for (let offset = 0; offset < bytes.byteLength; offset += RPC_DATA_CHUNK_BYTES) {
        connection.send("rpc_data", {
          channelId: id,
          data: bytes.subarray(
            offset,
            Math.min(bytes.byteLength, offset + RPC_DATA_CHUNK_BYTES),
          ).toString("base64"),
        });
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        connection.send("rpc_close", { channelId: id, reason: "Desktop RPC client closed." });
      } catch {
        // Closing the WebSocket below is sufficient when the frame cannot send.
      }
      cleanup();
      const localClose = { code: 1000, reason: "Desktop RPC client closed.", local: true };
      connection.close(localClose.code, localClose.reason);
      notifyClose(describeSyncConnectionClose(localClose));
    },
  };

  try {
    connection.send("rpc_open", { channelId: id });
    return transport;
  } catch (error) {
    transport.close();
    throw error;
  }
}

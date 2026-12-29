import type {
  SyncBrainStatusPayload,
  SyncFeatureFlags,
  SyncHostHealth,
  SyncChangesetBatchPayload,
  SyncEnvelope,
  SyncDpopProof,
  SyncHeartbeatPayload,
  SyncHelloOkPayload,
  SyncHelloPayload,
  SyncHelloErrorPayload,
  SyncInvalidationBatchPayload,
  SyncPeerMetadata,
  SyncProjectCatalogChunkPayload,
  SyncProjectCatalogPayload,
  SyncProjectHostChangedPayload,
  SyncRelayAuthorizationLease,
  SyncRelayReauthorizePayload,
  SyncRelayReauthorizeResultPayload,
  SyncRemoteCommandDescriptor,
} from "../../../shared/types/sync";
import {
  SYNC_CHUNKED_ENVELOPES_CAPABILITY,
  SYNC_COMMAND_ROUTING_GROUPS_CAPABILITY,
  SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
  SYNC_INVALIDATION_BATCH_MAX_TABLES,
  SYNC_INVALIDATION_TABLE_MAX_BYTES,
  SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
  SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY,
  SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY,
} from "../../../shared/types/sync";
import { resolveAccountHelloPairing } from "../../../shared/accountDirectory";
import { AdeExpectedError, markExpected } from "../../../shared/expectedError";
import {
  browserEndpointRequiresRelayAccess,
  browserDialCandidateRouteKind,
  type BrowserDialCandidate,
} from "./endpoints";
import { environmentPairing, type WebClientEnvironmentRecord, type WebClientPairing } from "./envStore";
import { signDpopProof, signRelayReauthorizationProof } from "./dpop";
import { randomHex } from "./ids";
import {
  RELAY_READY_NEGOTIATION_WINDOW_MS,
  browserConnectionCorrelationId,
  relayTransportFrame,
  withRelayCorrelationId,
  withRelayReadyNegotiation,
} from "./relayReady";
import {
  availableBrowserSyncApplicationCompressionCodecs,
  createEnvelopeChunkAssembler,
  createProjectCatalogChunkAssembler,
  decodeEnvelopeTextSyncOrAsync,
  encodeEnvelopeText,
  encodeEnvelopeFrames,
  parseEnvelopeChunkPayload,
  tryEncodeEnvelopeSync,
  type EncodeEnvelopeInput,
} from "./wireProtocol";
import { BRAND } from "../../../shared/brand";

const SOCKET_OPEN = 1;
const DEFAULT_TRANSPORT_OPEN_TIMEOUT_MS = 8_000;
/**
 * How long a speculative direct route gets to open when the route that worked
 * last time comes after it in the dial order. Direct routes are tried before
 * ADE Relay so a browser that gains one starts to use it; capping speculative
 * direct open lifetimes bounds background dial sockets during Happy Eyeballs
 * (and single-candidate dials) when a direct host is unreachable.
 */
const SPECULATIVE_TRANSPORT_OPEN_TIMEOUT_MS = 3_000;
/**
 * Staggered Happy Eyeballs delay before launching the next route candidate
 * (e.g., ADE Relay behind a direct LAN/Tailscale candidate) when the primary
 * candidate has not completed `hello_ok` yet. Healthy direct routes finish well
 * under 300 ms without ever dialing Relay; off-LAN browsers fall over to Relay
 * in <1 s instead of waiting out the full 3–8 s direct open timeout.
 */
const HAPPY_EYEBALLS_STAGGER_MS = 300;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const DEFAULT_AUTHENTICATED_HELLO_TIMEOUT_MS = 12_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const INBOUND_STALE_MS = 75_000;
const INBOUND_STALE_CHECK_INTERVAL_MS = 15_000;
/**
 * The page came back in front: an offline computer keeps its backoff after a
 * shorter absence than this so rapid tab glances never stampede dead dials.
 */
const RETURN_QUIET_MS = 10_000;
/**
 * A live socket that has been quiet for at least this long when the tab returns
 * to the foreground is probed immediately so dead TCP links recover in seconds.
 */
const RETURN_CONNECTED_PROBE_QUIET_MS = 3_000;
/**
 * How long a tested link has to answer after returning to the foreground. A
 * live computer answers a ping ahead of its other work (typically < 300 ms).
 */
const RETURN_PING_TIMEOUT_MS = 3_500;
/** Minimum hidden duration before a live socket triggers foreground resync. */
const FOREGROUND_RESYNC_MIN_HIDDEN_MS = 3_000;
/** Coalesce back-to-back visibilitychange + focus + pageshow browser events. */
const RETURN_EVENT_COALESCE_MS = 250;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
export const BACKOFF_STABLE_CONNECTED_MS = 10_000;
const MAX_CONSECUTIVE_AUTH_FAILURES = 5;
const VISIBILITY_RECONNECT_DEBOUNCE_MS = 1_000;
const BACKGROUND_VISIBILITY_STAGGER_MAX_MS = 120;
const RELAY_REAUTH_RESULT_TIMEOUT_MS = 4_000;
const RELAY_REAUTH_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const RELAY_REAUTH_MIN_SUCCESS_INTERVAL_MS = 30_000;
const RELAY_REAUTH_EXPIRY_SAFETY_MS = 5_000;
// Browser background throttling can delay a timer well past its nominal fire
// time. Start before the host's refresh deadline and do not depend on the tab
// becoming visible again: otherwise a healthy Relay socket is guaranteed to
// reconnect whenever the tab stays hidden across account-token expiry.
const RELAY_REAUTH_CLIENT_SAFETY_LEAD_MS = 90_000;
export { RELAY_READY_NEGOTIATION_WINDOW_MS } from "./relayReady";
// Keep this as table-shaped names so the web adapter's existing invalidation
// scheduler maps one accepted hello to every UI domain it owns.
const FULL_INVALIDATION_TABLES = [
  "lanes",
  "sessions",
  "agent_chats",
  "pull_requests",
  "files",
  "github",
  "rebase",
] as const;
export const INVALIDATION_ONLY_V1_HOST_UPDATE_MESSAGE =
  `Update ${BRAND.NAME} on this computer via Settings → Check for updates, then retry.`;

function invalidationTables(payload: SyncInvalidationBatchPayload): Set<string> {
  if (!payload || typeof payload !== "object") return new Set(FULL_INVALIDATION_TABLES);
  if (payload.fullRefresh === true) return new Set(FULL_INVALIDATION_TABLES);
  if (payload.fullRefresh !== false || !Array.isArray(payload.tables)) {
    return new Set(FULL_INVALIDATION_TABLES);
  }
  if (
    !Number.isSafeInteger(payload.fromDbVersion)
    || payload.fromDbVersion < 0
    || !Number.isSafeInteger(payload.toDbVersion)
    || payload.toDbVersion <= payload.fromDbVersion
    || payload.tables.length === 0
    || payload.tables.length > SYNC_INVALIDATION_BATCH_MAX_TABLES
  ) {
    return new Set(FULL_INVALIDATION_TABLES);
  }
  const tables = new Set<string>();
  for (const table of payload.tables) {
    if (
      typeof table !== "string"
      || !table
      || table.trim() !== table
      || table.includes("\0")
      || textEncoder.encode(table).byteLength > SYNC_INVALIDATION_TABLE_MAX_BYTES
    ) {
      return new Set(FULL_INVALIDATION_TABLES);
    }
    tables.add(table);
  }
  return tables;
}

export type WebSocketLike = {
  readonly readyState: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

export type WebSocketFactory = (url: string) => WebSocketLike;

export type SyncConnectionState =
  | "idle"
  | "connecting"
  | "connected"
  | "restoring"
  | "reconnecting"
  | "disconnected"
  | "auth_failed"
  | "error";

export type SyncConnectionStatus = {
  state: SyncConnectionState;
  endpoint: string | null;
  envId: string | null;
  hostDeviceId: string | null;
  hostName: string | null;
  connectedAt: string | null;
  lastSeenAt: string | null;
  error: string | null;
};

export type SyncConnectionEvents = {
  statusChanged: SyncConnectionStatus;
  envelope: SyncEnvelope;
  helloOk: SyncHelloOkPayload;
  authFailed: { payload: SyncHelloErrorPayload; attributedToPairing: boolean };
  pairingRejected: { envId: string } & WebClientPairing;
  tablesChanged: Set<string>;
  projectCatalog: SyncProjectCatalogPayload;
  projectHostChanged: { payload: SyncProjectHostChangedPayload; requestId: string | null };
  foregroundResumed: { hiddenMs: number; online: boolean };
  brainStatus: SyncBrainStatusPayload;
  hostHealth: SyncHostHealth;
  close: { code: number; reason: string };
  error: Error;
};

/**
 * Normalize `features.commandRouting` across legacy flat `actions`, compact
 * `actionGroups` (`commandRoutingGroupsV1`), and `actionsUnchanged` on in-place
 * project switches so downstream callers always see populated `actions`.
 */
export function normalizeCommandRoutingFeatures(
  features: SyncFeatureFlags,
  previousActions?: readonly SyncRemoteCommandDescriptor[],
): SyncFeatureFlags {
  const routing = features.commandRouting;
  if (!routing) return features;
  if (routing.actionsUnchanged === true && previousActions && previousActions.length > 0) {
    return {
      ...features,
      commandRouting: {
        ...routing,
        actions: [...previousActions],
        supportedActions: routing.supportedActions?.length
          ? routing.supportedActions
          : previousActions.map((entry) => entry.action),
      },
    };
  }
  if (Array.isArray(routing.actionGroups) && routing.actionGroups.length > 0 && (!routing.actions || routing.actions.length === 0)) {
    const expanded: SyncRemoteCommandDescriptor[] = [];
    for (const group of routing.actionGroups) {
      if (!group || !Array.isArray(group.actions)) continue;
      const scope = group.scope ?? "project";
      for (const action of group.actions) {
        if (typeof action !== "string" || !action) continue;
        expanded.push({ action, scope, policy: group.policy });
      }
    }
    return {
      ...features,
      commandRouting: {
        ...routing,
        actions: expanded,
        supportedActions: expanded.map((entry) => entry.action),
      },
    };
  }
  return features;
}

type PreparedPairedHelloAuth = Promise<{
  dpop: SyncDpopProof | null;
  relayAccountToken: string;
}>;

type RelayRefreshAttempt = {
  generation: number;
  requestId: string;
  payload: SyncRelayReauthorizePayload;
  responseTimer: ReturnType<typeof setTimeout> | null;
};

class StaleSocketAttemptError extends AdeExpectedError {
  constructor() {
    super("Sync connection attempt was superseded.", "network");
    this.name = "StaleSocketAttemptError";
  }
}

class RelayReadyNegotiationTimeoutError extends Error {
  constructor() {
    super("The Relay did not confirm ready-v2 support in time.");
    this.name = "RelayReadyNegotiationTimeoutError";
  }
}

class RetryWithoutConnectionAttemptError extends Error {
  constructor(readonly payload: SyncHelloErrorPayload) {
    super(payload.message || "Retrying sync handshake without connectionAttempt metadata.");
    this.name = "RetryWithoutConnectionAttemptError";
  }
}

export type AccountPairAndConnectArgs = {
  endpoints: BrowserDialCandidate[];
  peer: SyncPeerMetadata;
  accountToken: string;
  relayAccountTokenProvider?: () => Promise<string>;
  createDpop: () => Promise<SyncDpopProof>;
  expectedHostDeviceId: string;
  existingPairing: { deviceId: string; secret: string } | null;
  buildEnvironment: (
    helloOk: SyncHelloOkPayload,
    endpoint: string,
    pairing: { deviceId: string; secret: string },
  ) => WebClientEnvironmentRecord;
};

type ListenerMap = {
  [K in keyof SyncConnectionEvents]: Set<(payload: SyncConnectionEvents[K]) => void>;
};

export class SyncConnectionError extends Error {
  constructor(message: string, readonly code: string, readonly payload?: SyncHelloErrorPayload) {
    super(message);
  }
}

function protocolVersionMismatchMessage(
  payload: Extract<SyncHelloErrorPayload, { code: "protocol_version_mismatch" }>,
): string {
  if (payload.updateTarget === "host") {
    return `Update ${BRAND.NAME} on your computer to connect to this browser.`;
  }
  return `Update ${BRAND.NAME} in this browser to connect to your computer.`;
}

function hostAcceptedInvalidationOnlyV1(payload: SyncHelloOkPayload): boolean {
  return payload.features?.invalidationOnlyV1?.enabled === true
    && payload.features?.compactInvalidationV1?.enabled === true;
}

function createDefaultSocket(url: string): WebSocketLike {
  return new WebSocket(url);
}

function visible(documentRef: Document | null): boolean {
  return !documentRef || documentRef.visibilityState !== "hidden";
}

function dataToText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return textDecoder.decode(data);
  if (ArrayBuffer.isView(data)) return textDecoder.decode(data);
  return String(data);
}

function nowIso(): string {
  return new Date().toISOString();
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && "then" in value && typeof (value as Promise<T>).then === "function";
}

function dialUrlForCandidate(
  candidate: BrowserDialCandidate,
  throughRelay: boolean,
  correlationId: string,
  useRelayReadyV2: boolean,
): string {
  const relayEndpoint = throughRelay
    ? withRelayCorrelationId(candidate.url, correlationId)
    : candidate.url;
  return useRelayReadyV2 ? withRelayReadyNegotiation(relayEndpoint) : relayEndpoint;
}

function reassembleEnvelopeChunk(
  envelope: SyncEnvelope,
  assembler: ReturnType<typeof createEnvelopeChunkAssembler>,
  onNested: (inner: SyncEnvelope) => void | Promise<void>,
): void | Promise<void> {
  const chunk = parseEnvelopeChunkPayload(envelope.payload);
  if (!chunk) throw new Error("Invalid envelope_chunk payload.");
  const reassembled = assembler.add(chunk);
  if (!reassembled) return;
  const nested = decodeEnvelopeTextSyncOrAsync(reassembled);
  if (isPromiseLike(nested)) {
    return nested.then((inner) => {
      if (inner.type === "envelope_chunk") {
        throw new Error("Nested envelope_chunk frames are not allowed.");
      }
      return onNested(inner);
    });
  }
  if (nested.type === "envelope_chunk") {
    throw new Error("Nested envelope_chunk frames are not allowed.");
  }
  return onNested(nested);
}

/**
 * Synchronous fast-path / FIFO-ordered async queue for inbound WebSocket frames.
 * Plain uncompressed JSON frames decode and dispatch synchronously when idle;
 * compressed or chunked async frames attach rejection handlers immediately so
 * an early rejection never surfaces as an unhandled promise rejection.
 */
function createInboundFrameQueue(options: {
  isActive: () => boolean;
  onEnvelope: (envelope: SyncEnvelope) => void | Promise<void>;
  onError: (error: Error) => void;
}): (rawData: unknown) => void {
  const backlog: unknown[] = [];
  let backlogHead = 0;
  let drainingAsync = false;

  const reportError = (error: unknown): void => {
    if (!options.isActive()) return;
    options.onError(error instanceof Error ? error : new Error(String(error)));
  };

  const processFrame = (rawData: unknown): Promise<unknown> | null => {
    try {
      const decoded = decodeEnvelopeTextSyncOrAsync(dataToText(rawData));
      if (isPromiseLike(decoded)) {
        return decoded.then((env) => {
          if (!options.isActive()) return;
          return options.onEnvelope(env);
        });
      }
      const result = options.onEnvelope(decoded);
      if (result && isPromiseLike(result)) {
        return result;
      }
      return null;
    } catch (error) {
      reportError(error);
      return null;
    }
  };

  const drain = (): void => {
    while (backlogHead < backlog.length) {
      if (!options.isActive()) {
        backlog.length = 0;
        backlogHead = 0;
        drainingAsync = false;
        return;
      }
      const rawData = backlog[backlogHead];
      backlog[backlogHead] = undefined;
      backlogHead += 1;
      if (backlogHead >= 64 && backlogHead * 2 >= backlog.length) {
        backlog.splice(0, backlogHead);
        backlogHead = 0;
      }
      const asyncWork = processFrame(rawData);
      if (asyncWork) {
        waitAsync(asyncWork);
        return;
      }
    }
    backlog.length = 0;
    backlogHead = 0;
    drainingAsync = false;
  };

  const waitAsync = (work: Promise<unknown>): void => {
    drainingAsync = true;
    // Attach rejection handling synchronously so an immediately-rejected
    // Promise never surfaces as an unhandledRejection.
    void work.then(
      () => {
        drain();
      },
      (error: unknown) => {
        reportError(error);
        drain();
      },
    );
  };

  return (rawData: unknown) => {
    if (!options.isActive()) return;
    if (drainingAsync) {
      backlog.push(rawData);
      return;
    }
    const asyncWork = processFrame(rawData);
    if (asyncWork) {
      waitAsync(asyncWork);
    }
  };
}

export class SyncConnection {
  private ws: WebSocketLike | null = null;
  private environment: WebClientEnvironmentRecord | null = null;
  private endpoints: BrowserDialCandidate[] = [];
  private shouldReconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private inboundStaleTimer: ReturnType<typeof setInterval> | null = null;
  private returnPing: { heardAtMs: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private networkChangedWhileHidden = false;
  private hiddenAtMs = 0;
  private lastReturnHandledAtMs = 0;
  private pendingForegroundResync: { hiddenMs: number; online: boolean } | null = null;
  /** Retained per-host command descriptors so `actionsUnchanged: true` never loses them across reconnects. */
  private lastKnownCommandActions: { hostDeviceId: string; actions: SyncRemoteCommandDescriptor[] } | null = null;
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private backoffMs = BACKOFF_MIN_MS;
  private backoffResetTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAttemptCancel: (() => void) | null = null;
  /** The route of this connection's last successful dial. */
  private lastConnectedEndpoint: string | null = null;
  private consecutiveAuthFailures = 0;
  private lastDialStartedAtMs = 0;
  private lastConnectionAttemptStartedAtMs = 0;
  private lastInboundAtMs: number | null = null;
  private intentionalClose = false;
  private backgroundReconnect = false;
  private latestHello: SyncHelloOkPayload | null = null;
  private relayAccountTokenProvider: (() => Promise<string>) | null = null;
  private connectionGeneration = 0;
  private operationGeneration = 0;
  private relayRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private relayRefreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private relayRefreshAttempt: RelayRefreshAttempt | null = null;
  private relayRefreshPreparation: Promise<void> | null = null;
  private relayRefreshRetryCount = 0;
  private relayRefreshDueAtMs: number | null = null;
  private relayLastRefreshStartedAtMs: number | null = null;
  private relayAuthorizationTerminalError: string | null = null;
  private outboundSendQueue: Promise<void> = Promise.resolve();
  private outboundSendPending = 0;
  private readonly envelopeChunks = createEnvelopeChunkAssembler();
  private readonly listeners: ListenerMap = {
    statusChanged: new Set(),
    envelope: new Set(),
    helloOk: new Set(),
    authFailed: new Set(),
    pairingRejected: new Set(),
    tablesChanged: new Set(),
    projectCatalog: new Set(),
    projectHostChanged: new Set(),
    foregroundResumed: new Set(),
    brainStatus: new Set(),
    hostHealth: new Set(),
    close: new Set(),
    error: new Set(),
  };
  private readonly catalogChunks = createProjectCatalogChunkAssembler();
  private status: SyncConnectionStatus = {
    state: "idle",
    endpoint: null,
    envId: null,
    hostDeviceId: null,
    hostName: null,
    connectedAt: null,
    lastSeenAt: null,
    error: null,
  };
  private readonly socketFactory: WebSocketFactory;
  private readonly transportOpenTimeoutMs: number;
  private readonly authenticatedHelloTimeoutMs: number;
  private readonly documentRef: Document | null;
  private readonly networkRef: EventTarget | null;
  private readonly relayReauthorizationSigner: typeof signRelayReauthorizationProof;

  constructor(options: {
    socketFactory?: WebSocketFactory;
    transportOpenTimeoutMs?: number;
    authenticatedHelloTimeoutMs?: number;
    document?: Document | null;
    /** Where the browser's `online` event is heard. */
    network?: EventTarget | null;
    relayReauthorizationSigner?: typeof signRelayReauthorizationProof;
  } = {}) {
    this.socketFactory = options.socketFactory ?? createDefaultSocket;
    this.transportOpenTimeoutMs = Math.max(
      250,
      Math.floor(options.transportOpenTimeoutMs ?? DEFAULT_TRANSPORT_OPEN_TIMEOUT_MS),
    );
    this.authenticatedHelloTimeoutMs = Math.max(
      250,
      Math.floor(options.authenticatedHelloTimeoutMs ?? DEFAULT_AUTHENTICATED_HELLO_TIMEOUT_MS),
    );
    this.documentRef = options.document ?? (typeof document === "undefined" ? null : document);
    this.relayReauthorizationSigner = options.relayReauthorizationSigner
      ?? signRelayReauthorizationProof;
    this.documentRef?.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.networkRef = options.network ?? (typeof window === "undefined" ? null : window);
    this.networkRef?.addEventListener?.("online", this.handleOnline);
    this.networkRef?.addEventListener?.("focus", this.handleWindowFocus);
    this.networkRef?.addEventListener?.("pageshow", this.handlePageShow);
    this.networkRef?.addEventListener?.("pagehide", this.handlePageHide);
  }

  on<K extends keyof SyncConnectionEvents>(event: K, listener: (payload: SyncConnectionEvents[K]) => void): () => void {
    this.listeners[event].add(listener as never);
    return () => this.listeners[event].delete(listener as never);
  }

  getStatus(): SyncConnectionStatus {
    return {
      ...this.status,
      lastSeenAt: this.lastInboundAtMs !== null
        ? new Date(this.lastInboundAtMs).toISOString()
        : this.status.lastSeenAt,
    };
  }

  private snapshotLastInboundIntoStatus(): void {
    if (this.lastInboundAtMs !== null) {
      this.status.lastSeenAt = new Date(this.lastInboundAtMs).toISOString();
      this.lastInboundAtMs = null;
    }
  }

  private nextConnectionAttempt(): NonNullable<SyncPeerMetadata["connectionAttempt"]> {
    const startedAtMs = Math.max(Date.now(), this.lastConnectionAttemptStartedAtMs + 1);
    this.lastConnectionAttemptStartedAtMs = startedAtMs;
    return {
      id: randomHex(8),
      startedAtMs,
    };
  }

  /** False once a refusal or a disconnect stopped the dialing. */
  willReconnect(): boolean {
    return this.shouldReconnect;
  }

  /** Moves on every `disconnect()`, which `connect()` also runs. A dropped link that dials again keeps it. */
  getOperationGeneration(): number {
    return this.operationGeneration;
  }

  getHelloOk(): SyncHelloOkPayload | null {
    return this.latestHello;
  }

  isConnected(): boolean {
    return this.ws?.readyState === SOCKET_OPEN && this.status.state === "connected";
  }

  async connect(
    environment: WebClientEnvironmentRecord,
    endpoints: BrowserDialCandidate[],
    relayAccountTokenProvider?: () => Promise<string>,
  ): Promise<void> {
    this.disconnect({ reconnect: false, code: 1000, reason: "Reconnect" });
    this.relayAccountTokenProvider = relayAccountTokenProvider ?? null;
    this.environment = environment;
    this.endpoints = endpoints;
    this.shouldReconnect = true;
    this.consecutiveAuthFailures = 0;
    await this.connectWithCandidates(environment, endpoints);
  }

  async pairWithAccount(args: AccountPairAndConnectArgs): Promise<{ environment: WebClientEnvironmentRecord; helloOk: SyncHelloOkPayload; endpoint: string }> {
    this.disconnect({ reconnect: false, code: 1000, reason: "Account pairing" });
    const operationGeneration = this.operationGeneration;
    this.relayAccountTokenProvider = args.relayAccountTokenProvider ?? (() => Promise.resolve(args.accountToken));
    this.endpoints = args.endpoints;
    this.consecutiveAuthFailures = 0;
    const dialable = args.endpoints.filter((candidate) => candidate.dialable);
    if (dialable.length === 0) throw new Error("That machine has no secure account connection route.");
    const correlationId = browserConnectionCorrelationId();
    let lastError: Error | null = null;
    for (const candidate of dialable) {
      try {
        const dpop = await args.createDpop();
        if (operationGeneration !== this.operationGeneration) throw new StaleSocketAttemptError();
        const result = await this.pairWithAccountOnEndpoint(candidate, args, dpop, correlationId);
        if (operationGeneration !== this.operationGeneration) throw new StaleSocketAttemptError();
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (
          lastError instanceof StaleSocketAttemptError
          || operationGeneration !== this.operationGeneration
        ) throw new StaleSocketAttemptError();
        this.cleanupSocket();
        if (this.isTerminalConnectionError(lastError)) throw lastError;
      }
    }
    throw lastError ?? new Error(`Failed to connect to the ${BRAND.NAME} account machine.`);
  }

  send(input: EncodeEnvelopeInput): void {
    if (!this.ws || this.ws.readyState !== SOCKET_OPEN) {
      throw markExpected(new Error("Sync socket is not connected."), "network");
    }
    const socket = this.ws;
    const generation = this.connectionGeneration;
    const negotiated = this.latestHello?.compression?.codec === "deflate"
      ? {
          codec: "deflate" as const,
          thresholdBytes: Math.max(
            1,
            Math.floor(this.latestHello.compression.thresholdBytes),
          ),
        }
      : null;
    const maxFrameBytes = this.latestHello?.features.chunkedEnvelopes?.enabled === true
      ? Math.max(1_025, Math.floor(this.latestHello.features.chunkedEnvelopes.maxFrameBytes))
      : null;
    let triedSyncFastPath = false;
    if (this.outboundSendPending === 0) {
      triedSyncFastPath = true;
      try {
        const syncFrame = tryEncodeEnvelopeSync(input, {
          compression: negotiated,
          maxFrameBytes,
        });
        if (syncFrame !== null) {
          socket.send(syncFrame);
          return;
        }
      } catch (error) {
        if (!this.isCurrentSocket(socket, generation)) return;
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
    this.outboundSendPending += 1;
    this.outboundSendQueue = this.outboundSendQueue
      .then(async () => {
        const frames = await encodeEnvelopeFrames(input, {
          compression: negotiated,
          maxFrameBytes,
          skipSyncFastPath: triedSyncFastPath,
        });
        if (!this.isCurrentSocket(socket, generation) || socket.readyState !== SOCKET_OPEN) return;
        for (const frame of frames) socket.send(frame);
      })
      .catch((error) => {
        if (!this.isCurrentSocket(socket, generation)) return;
        this.emit("error", error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => {
        if (this.connectionGeneration === generation && this.outboundSendPending > 0) {
          this.outboundSendPending -= 1;
        }
      });
  }

  disconnect(options: { reconnect?: boolean; code?: number; reason?: string } = {}): void {
    this.operationGeneration += 1;
    this.pendingAttemptCancel?.();
    this.pendingAttemptCancel = null;
    this.connectionGeneration += 1;
    this.outboundSendPending = 0;
    this.snapshotLastInboundIntoStatus();
    this.shouldReconnect = options.reconnect ?? false;
    this.relayAccountTokenProvider = null;
    this.relayAuthorizationTerminalError = null;
    this.intentionalClose = true;
    this.stopTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const socket = this.ws;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(options.code ?? 1000, options.reason ?? "Client disconnect");
      } catch {
        // ignore
      }
    }
    this.ws = null;
    this.latestHello = null;
    this.envelopeChunks.reset();
    this.setStatus({
      state: "disconnected",
      endpoint: null,
      connectedAt: null,
      error: null,
    });
    this.intentionalClose = false;
  }

  /**
   * Drops the live socket immediately after a `host_health.goingAway` notice
   * without clearing the relay token provider, so the browser fails pending
   * reads in 1 RTT. It dials again on its own, so it is back after the wake,
   * unless `reconnect` is false: nothing answers at a resting cloud computer,
   * and its wake is somebody else's to notice (`WebMachineSessionManager`).
   */
  dropForHostGoingAway(displayReason: string, options: { reconnect: boolean } = { reconnect: true }): void {
    const socket = this.ws;
    if (!socket) return;
    if (!options.reconnect) this.shouldReconnect = false;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      // Fixed short ASCII reason (RFC 6455 requires <= 123 UTF-8 bytes).
      socket.close(1000, "host_going_away");
    } catch {
      // ignore
    }
    this.handleClose({ code: 1000, reason: displayReason } as CloseEvent, false, socket, this.connectionGeneration);
  }

  dispose(): void {
    this.disconnect({ reconnect: false, code: 1000, reason: "Disposed" });
    this.documentRef?.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.networkRef?.removeEventListener?.("online", this.handleOnline);
    this.networkRef?.removeEventListener?.("focus", this.handleWindowFocus);
    this.networkRef?.removeEventListener?.("pageshow", this.handlePageShow);
    this.networkRef?.removeEventListener?.("pagehide", this.handlePageHide);
    for (const listeners of Object.values(this.listeners)) listeners.clear();
  }

  /**
   * Immediately verify a connected socket (sending a fast heartbeat ping if
   * quiet) or reconnect a disconnected/backing-off socket without waiting out
   * background timers.
   */
  probeOrReconnectNow(options: { forceProbe?: boolean } = {}): void {
    this.handleReturn(options.forceProbe ? 0 : RETURN_CONNECTED_PROBE_QUIET_MS, {
      online: options.forceProbe === true,
      skipCoalesce: true,
    });
  }

  private async connectWithCandidates(environment: WebClientEnvironmentRecord, endpoints: BrowserDialCandidate[]): Promise<void> {
    this.lastDialStartedAtMs = Date.now();
    const dialable = endpoints.filter((candidate) => candidate.dialable);
    if (dialable.length === 0) throw new Error("No dialable sync endpoint is available.");
    this.setStatus({
      state: this.status.state === "connected" ? "reconnecting" : "connecting",
      envId: environment.envId,
      hostDeviceId: environment.hostDeviceId,
      hostName: environment.machineName,
      error: null,
    });
    const correlationId = browserConnectionCorrelationId();
    // Only attach `connectionAttempt` arbitration metadata when multiple routes
    // actually race (Happy Eyeballs). Single-route dials omit it so a skewed
    // browser clock cannot trigger an `invalid_hello` rejection on keyless
    // direct pairings.
    const connectionAttempt = dialable.length > 1 ? this.nextConnectionAttempt() : undefined;
    // The route this connection last used, when it has one: the stored record
    // can still name an older route.
    const lastGood = dialable.some((candidate) => candidate.url === this.lastConnectedEndpoint)
      ? this.lastConnectedEndpoint
      : environment.lastGoodEndpoint;
    const lastGoodIndex = dialable.findIndex((candidate) => candidate.url === lastGood);

    const openTimeoutFor = (candidate: BrowserDialCandidate, index: number): number => {
      // Only a direct route is a guess. ADE Relay can take longer than that to
      // open, and it is the live route a project switch dials first.
      const speculative = index < lastGoodIndex && browserDialCandidateRouteKind(candidate) !== "relay";
      return speculative
        ? Math.min(this.transportOpenTimeoutMs, SPECULATIVE_TRANSPORT_OPEN_TIMEOUT_MS)
        : this.transportOpenTimeoutMs;
    };

    let lastError: Error | null = null;
    try {
      await this.raceConnectCandidates(
        environment,
        dialable,
        correlationId,
        openTimeoutFor,
        connectionAttempt,
      );
      return;
    } catch (error) {
      if (error instanceof RetryWithoutConnectionAttemptError) {
        // The host rejected `hello` while `connectionAttempt` was present (for
        // example, a browser clock skewed beyond the host's timestamp window).
        // Fall back to serial dialing without `connectionAttempt` so late
        // routes cannot replace each other and valid pairings stay intact.
        for (let index = 0; index < dialable.length; index += 1) {
          const candidate = dialable[index]!;
          try {
            await this.raceConnectCandidates(
              environment,
              [candidate],
              correlationId,
              () => openTimeoutFor(candidate, index),
              undefined,
            );
            return;
          } catch (serialError) {
            lastError = serialError instanceof Error ? serialError : new Error(String(serialError));
            if (lastError instanceof StaleSocketAttemptError) throw lastError;
            this.cleanupSocket();
            if (this.isTerminalConnectionError(lastError)) break;
          }
        }
      } else {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (lastError instanceof StaleSocketAttemptError) throw lastError;
        this.cleanupSocket();
      }
    }
    const message = lastError?.message ?? `Failed to connect to ${BRAND.NAME} machine.`;
    if (this.isTerminalConnectionError(lastError)) {
      this.emit("error", lastError);
      throw lastError;
    }
    this.setStatus({ state: "error", error: message, endpoint: null, connectedAt: null });
    this.emit("error", lastError ?? new Error(message));
    if (this.shouldReconnect) this.scheduleReconnect();
    throw lastError ?? new Error(message);
  }

  /**
   * Staggered Happy Eyeballs dialing across multiple candidates: starts the
   * primary (direct) candidate immediately and launches subsequent candidates
   * (e.g. ADE Relay) after `HAPPY_EYEBALLS_STAGGER_MS` (or immediately on an
   * earlier non-terminal failure). The first candidate to complete `hello_ok`
   * claims `this.ws` and cancels/closes all losing attempts cleanly.
   */
  private async raceConnectCandidates(
    environment: WebClientEnvironmentRecord,
    dialable: BrowserDialCandidate[],
    correlationId: string,
    openTimeoutFor: (candidate: BrowserDialCandidate, index: number) => number,
    connectionAttempt: NonNullable<SyncPeerMetadata["connectionAttempt"]> | undefined,
  ): Promise<void> {
    const operationGeneration = this.operationGeneration;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let nextIndex = 0;
      let completedCount = 0;
      let lastError: Error | null = null;
      let deferredRelayAccountError: SyncConnectionError | null = null;
      let staggerTimer: ReturnType<typeof setTimeout> | null = null;
      const inFlight = new Set<{ cancel: (reason: string) => void; throughRelay: boolean }>();

      const clearStagger = () => {
        if (staggerTimer !== null) {
          clearTimeout(staggerTimer);
          staggerTimer = null;
        }
      };

      const cancelAll = (reason: string, except?: { cancel: (reason: string) => void }) => {
        clearStagger();
        for (const handle of [...inFlight]) {
          if (handle === except) continue;
          inFlight.delete(handle);
          handle.cancel(reason);
        }
      };

      const cancelRace = () => {
        if (settled) return;
        settled = true;
        cancelAll("Connection attempt superseded");
        if (this.pendingAttemptCancel === cancelRace) this.pendingAttemptCancel = null;
        reject(new StaleSocketAttemptError());
      };
      this.pendingAttemptCancel = cancelRace;

      const hasViableDirectCandidate = (excluding?: { cancel: (reason: string) => void }) => {
        for (const handle of inFlight) {
          if (handle !== excluding && !handle.throughRelay) return true;
        }
        for (let i = nextIndex; i < dialable.length; i += 1) {
          if (!browserEndpointRequiresRelayAccess(dialable[i]!)) return true;
        }
        return false;
      };

      const scheduleNextStagger = () => {
        clearStagger();
        if (settled || nextIndex >= dialable.length) return;
        staggerTimer = setTimeout(() => {
          staggerTimer = null;
          launchNext();
        }, HAPPY_EYEBALLS_STAGGER_MS);
      };

      const launchNext = () => {
        if (settled || operationGeneration !== this.operationGeneration) return;
        if (nextIndex >= dialable.length) return;
        const index = nextIndex;
        nextIndex += 1;
        const candidate = dialable[index]!;
        const openTimeoutMs = openTimeoutFor(candidate, index);
        if (index === 0) {
          this.status.endpoint = candidate.url;
          this.emit("statusChanged", this.getStatus());
          if (settled || operationGeneration !== this.operationGeneration) {
            cancelRace();
            return;
          }
        }
        const handle = this.createRaceCandidate(
          environment,
          candidate,
          correlationId,
          openTimeoutMs,
          connectionAttempt,
          operationGeneration,
          {
            hasOtherCandidates: () => inFlight.size > 1 || nextIndex < dialable.length,
            hasViableDirect: () => hasViableDirectCandidate(handle),
            onWin: (socket, payload, bindLiveHandlers) => {
              if (
                settled
                || operationGeneration !== this.operationGeneration
                || this.pendingAttemptCancel !== cancelRace
              ) {
                return false;
              }
              settled = true;
              inFlight.delete(handle);
              cancelAll("Lost Happy Eyeballs race", handle);
              this.pendingAttemptCancel = null;
              if (this.reconnectTimer) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
              }
              const generation = ++this.connectionGeneration;
              this.outboundSendPending = 0;
              this.ws = socket;
              this.lastInboundAtMs = Date.now();
              this.envelopeChunks.reset();
              bindLiveHandlers(generation);
              try {
                if (!this.finishConnected(socket, environment, candidate.url, payload, generation)) {
                  reject(new StaleSocketAttemptError());
                  return false;
                }
              } catch (error) {
                if (this.isCurrentSocket(socket, generation)) {
                  this.cleanupSocket();
                }
                reject(error instanceof Error ? error : new Error(String(error)));
                return false;
              }
              resolve();
              return true;
            },
            onFail: (error) => {
              inFlight.delete(handle);
              if (settled) return;
              if (operationGeneration !== this.operationGeneration || error instanceof StaleSocketAttemptError) {
                cancelRace();
                return;
              }
              if (error instanceof RetryWithoutConnectionAttemptError) {
                settled = true;
                cancelAll("Retrying without connectionAttempt metadata");
                if (this.pendingAttemptCancel === cancelRace) this.pendingAttemptCancel = null;
                reject(error);
                return;
              }
              // Keep `relay_account_required` scoped to the Relay candidate
              // while a direct route is still viable; only fail terminally if
              // no direct route succeeds.
              if (
                handle.throughRelay
                && error instanceof SyncConnectionError
                && error.code === "relay_account_required"
                && hasViableDirectCandidate()
              ) {
                deferredRelayAccountError = error;
                lastError = error;
              } else {
                lastError = error;
                if (this.isTerminalConnectionError(error)) {
                  settled = true;
                  cancelAll("Terminal connection error");
                  if (this.pendingAttemptCancel === cancelRace) this.pendingAttemptCancel = null;
                  reject(error);
                  return;
                }
              }
              completedCount += 1;
              if (completedCount >= dialable.length) {
                settled = true;
                clearStagger();
                if (this.pendingAttemptCancel === cancelRace) this.pendingAttemptCancel = null;
                if (deferredRelayAccountError) {
                  this.shouldReconnect = false;
                  this.setStatus({ state: "error", error: deferredRelayAccountError.message });
                  reject(deferredRelayAccountError);
                  return;
                }
                reject(lastError ?? new Error(`Failed to connect to ${BRAND.NAME} machine.`));
                return;
              }
              if (nextIndex < dialable.length) {
                // Failed before stagger expired: immediately dial the next route.
                clearStagger();
                launchNext();
              }
            },
          },
        );
        inFlight.add(handle);
        scheduleNextStagger();
        handle.start();
      };

      launchNext();
    });
  }

  private createRaceCandidate(
    environment: WebClientEnvironmentRecord,
    candidate: BrowserDialCandidate,
    correlationId: string,
    openTimeoutMs: number,
    connectionAttempt: NonNullable<SyncPeerMetadata["connectionAttempt"]> | undefined,
    operationGeneration: number,
    callbacks: {
      hasOtherCandidates: () => boolean;
      hasViableDirect: () => boolean;
      onWin: (
        socket: WebSocketLike,
        payload: SyncHelloOkPayload,
        bindLiveHandlers: (generation: number) => void,
      ) => boolean;
      onFail: (error: Error) => void;
    },
  ): { cancel: (reason: string) => void; start: () => void; throughRelay: boolean } {
    const throughRelay = browserEndpointRequiresRelayAccess(candidate);
    let cancelled = false;
    let currentCancel: ((reason: string) => void) | null = null;

    const runAttempt = (useRelayReadyV2: boolean) => {
      if (cancelled || operationGeneration !== this.operationGeneration) return;
      const endpoint = candidate.url;
      let socket: WebSocketLike;
      let preparedAuth: PreparedPairedHelloAuth | null;
      try {
        preparedAuth = this.preparePairedHelloAuth(environment, throughRelay);
        // Authentication preparation starts with the dial. Observe an early
        // rejection until onopen awaits the same promise so it cannot be reported
        // as unhandled while the transport is still opening.
        void preparedAuth.catch(() => undefined);
        const dialUrl = dialUrlForCandidate(candidate, throughRelay, correlationId, useRelayReadyV2);
        socket = this.socketFactory(dialUrl);
      } catch (error) {
        if (!cancelled) {
          callbacks.onFail(error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }

      let attemptSettled = false;
      let won = false;
      let liveGeneration = -1;
      let helloTimeout: ReturnType<typeof setTimeout> | null = null;
      let relayNegotiationTimeout: ReturnType<typeof setTimeout> | null = null;
      let helloStarted = false;
      let relayAccepted = false;
      const localChunks = createEnvelopeChunkAssembler();

      const clearDeadlines = () => {
        clearTimeout(openTimeout);
        if (helloTimeout) clearTimeout(helloTimeout);
        if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
        helloTimeout = null;
        relayNegotiationTimeout = null;
      };

      const detachHandlers = () => {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        localChunks.reset();
        preparedAuth = null;
      };

      const closeSocketQuietly = (reason: string) => {
        detachHandlers();
        try {
          socket.close(4000, reason);
        } catch {
          // Ignore close failures while abandoning a failed or losing candidate.
        }
      };

      const failAttempt = (error: Error, closeReason?: string, alreadyClosed = false) => {
        if (attemptSettled) return;
        attemptSettled = true;
        clearDeadlines();
        if (alreadyClosed) {
          detachHandlers();
        } else {
          // Always close non-closed failed candidates so an abandoned handshake
          // socket cannot stay open and occupy the host's connectionAttempt slot.
          closeSocketQuietly(closeReason ?? "Connection attempt failed");
        }
        if (throughRelay && useRelayReadyV2 && error instanceof RelayReadyNegotiationTimeoutError && !cancelled) {
          runAttempt(false);
          return;
        }
        callbacks.onFail(error);
      };

      currentCancel = (reason: string) => {
        if (attemptSettled || won) return;
        attemptSettled = true;
        clearDeadlines();
        closeSocketQuietly(reason);
      };

      const openTimeout = setTimeout(() => {
        failAttempt(markExpected(new Error(`Timed out opening ${endpoint}.`), "network"), "Transport open timeout");
      }, openTimeoutMs);

      const startHello = () => {
        if (attemptSettled || cancelled || helloStarted || !preparedAuth || operationGeneration !== this.operationGeneration) return;
        helloStarted = true;
        if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
        relayNegotiationTimeout = null;
        const authPromise = preparedAuth;
        void this.sendHelloForSocket(
          socket,
          () => !attemptSettled && !cancelled && operationGeneration === this.operationGeneration,
          environment,
          authPromise,
          connectionAttempt,
        ).catch((error) => {
          if (attemptSettled || cancelled) return;
          failAttempt(error instanceof Error ? error : new Error(String(error)), "Hello preparation failed");
        });
      };

      const handleDecoded = (envelope: SyncEnvelope): void | Promise<void> => {
        if (won) {
          return this.handleDecodedEnvelope(envelope, socket, liveGeneration, {});
        }
        if (attemptSettled || cancelled || operationGeneration !== this.operationGeneration) return;
        if (envelope.type === "envelope_chunk") {
          return reassembleEnvelopeChunk(envelope, localChunks, (inner) => handleDecoded(inner));
        }
        if (envelope.type === "hello_ok") {
          const payload = envelope.payload as SyncHelloOkPayload;
          if (payload.brain?.deviceId?.trim() !== environment.hostDeviceId) {
            failAttempt(new Error("Connected machine identity did not match the stored pairing."), "Identity mismatch");
            return;
          }
          const compatibilityError = this.requireInvalidationOnlyV1(payload);
          if (compatibilityError) {
            failAttempt(compatibilityError, `Incompatible ${BRAND.NAME} host`);
            return;
          }
          clearDeadlines();
          localChunks.reset();
          preparedAuth = null;
          const accepted = callbacks.onWin(socket, payload, (generation) => {
            won = true;
            attemptSettled = true;
            liveGeneration = generation;
          });
          if (!accepted) {
            closeSocketQuietly("Connection attempt superseded");
            return;
          }
          if (!this.isCurrentSocket(socket, liveGeneration)) return;
          this.routeEnvelope(envelope, socket, liveGeneration);
          if (!this.isCurrentSocket(socket, liveGeneration)) return;
          if (this.isConnected()) {
            this.beginRelayAuthorizationRefreshIfDue(liveGeneration);
          }
          return;
        }
        if (envelope.type === "hello_error") {
          const payload = envelope.payload as SyncHelloErrorPayload;
          if (connectionAttempt && payload.code === "invalid_hello") {
            failAttempt(new RetryWithoutConnectionAttemptError(payload), "Retry without connectionAttempt");
            return;
          }
          const deferRelayAccountRequired =
            throughRelay
            && payload.code === "relay_account_required"
            && callbacks.hasViableDirect();
          const error = this.handleAuthFailure(environment, payload, {
            suppressNonTerminalErrorStatus: callbacks.hasOtherCandidates(),
            deferRelayAccountRequired,
          });
          failAttempt(error, "Authentication rejected");
          if (error.code === "attributed_auth_failed") {
            this.emit("pairingRejected", { envId: environment.envId, ...environmentPairing(environment) });
          }
        }
      };

      const processInboundFrame = createInboundFrameQueue({
        isActive: () => (won
          ? this.isCurrentSocket(socket, liveGeneration)
          : (!attemptSettled && !cancelled && operationGeneration === this.operationGeneration)),
        onEnvelope: handleDecoded,
        onError: (error) => {
          if (!won) failAttempt(error, "Invalid sync frame");
        },
      });

      socket.onopen = () => {
        if (attemptSettled || cancelled || operationGeneration !== this.operationGeneration) return;
        clearTimeout(openTimeout);
        helloTimeout = setTimeout(() => {
          // The machine behind the relay did not answer (asleep, offline, or
          // on a slow link); the client retries. ADE-WEB-C.
          failAttempt(markExpected(new Error(`Timed out authenticating with ${endpoint}.`), "network"), "Authenticated hello timeout");
        }, this.authenticatedHelloTimeoutMs);
        if (!useRelayReadyV2) {
          startHello();
          return;
        }
        relayNegotiationTimeout = setTimeout(() => {
          relayNegotiationTimeout = null;
          // Never send ADE data on a socket that requested ready-v2: a delayed
          // accepted frame would make the Worker reject that data as pre-ready.
          // Retry the same route on a fresh, explicitly legacy socket instead.
          failAttempt(new RelayReadyNegotiationTimeoutError(), "Relay readiness negotiation timeout");
        }, RELAY_READY_NEGOTIATION_WINDOW_MS);
      };

      socket.onmessage = (event) => {
        if (!won && !attemptSettled && !cancelled && operationGeneration === this.operationGeneration) {
          if (throughRelay && !helloStarted) {
            const transport = relayTransportFrame(event.data);
            if (transport) {
              if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
              relayNegotiationTimeout = null;
              if (transport.t === "accepted") {
                relayAccepted = true;
              } else if (relayAccepted) {
                startHello();
              }
              return;
            }
          }
        }
        processInboundFrame(event.data);
      };

      socket.onerror = () => {
        if (won || attemptSettled || cancelled) return;
        failAttempt(markExpected(new Error(`WebSocket failed for ${endpoint}.`), "network"), "WebSocket error");
      };

      socket.onclose = (event) => {
        if (won) {
          if (!this.isCurrentSocket(socket, liveGeneration)) return;
          this.handleClose(event, false, socket, liveGeneration);
          return;
        }
        if (attemptSettled || cancelled) return;
        failAttempt(markExpected(this.errorForClose(event), "network"), undefined, true);
      };
    };

    return {
      cancel: (reason: string) => {
        cancelled = true;
        currentCancel?.(reason);
      },
      start: () => runAttempt(throughRelay),
      throughRelay,
    };
  }

  private async pairWithAccountOnEndpoint(
    candidate: BrowserDialCandidate,
    args: AccountPairAndConnectArgs,
    dpop: SyncDpopProof,
    correlationId: string,
  ): Promise<{ environment: WebClientEnvironmentRecord; helloOk: SyncHelloOkPayload; endpoint: string }> {
    const throughRelay = browserEndpointRequiresRelayAccess(candidate);
    try {
      return await this.pairWithAccountOnEndpointAttempt(candidate, args, dpop, throughRelay, correlationId);
    } catch (error) {
      if (!throughRelay || !(error instanceof RelayReadyNegotiationTimeoutError)) throw error;
      return this.pairWithAccountOnEndpointAttempt(candidate, args, dpop, false, correlationId);
    }
  }

  private async pairWithAccountOnEndpointAttempt(
    candidate: BrowserDialCandidate,
    args: AccountPairAndConnectArgs,
    dpop: SyncDpopProof,
    useRelayReadyV2: boolean,
    correlationId: string,
  ): Promise<{ environment: WebClientEnvironmentRecord; helloOk: SyncHelloOkPayload; endpoint: string }> {
    const generation = ++this.connectionGeneration;
    this.outboundSendPending = 0;
    const endpoint = candidate.url;
    const throughRelay = browserEndpointRequiresRelayAccess(candidate);
    const socket = this.socketFactory(
      dialUrlForCandidate(candidate, throughRelay, correlationId, useRelayReadyV2),
    );
    this.ws = socket;
    this.shouldReconnect = false;
    this.setStatus({ state: "connecting", endpoint, error: null });
    if (!this.isCurrentSocket(socket, generation)) throw new StaleSocketAttemptError();
    let settled = false;
    return await new Promise((resolve, reject) => {
      let helloTimeout: ReturnType<typeof setTimeout> | null = null;
      let relayNegotiationTimeout: ReturnType<typeof setTimeout> | null = null;
      let helloStarted = false;
      let relayAccepted = false;
      let cancelAttempt: () => void = () => {};
      const clearDeadlines = () => {
        clearTimeout(openTimeout);
        if (helloTimeout) clearTimeout(helloTimeout);
        if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
      };
      const startHello = () => {
        if (settled || helloStarted || !this.isCurrentSocket(socket, generation)) return;
        helloStarted = true;
        if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
        relayNegotiationTimeout = null;
        const payload: SyncHelloPayload = {
          peer: {
            ...args.peer,
            capabilities: [
              ...(args.peer.capabilities ?? []).filter(
                (capability) => (
                  capability !== SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY
                  && capability !== SYNC_INVALIDATION_ONLY_V1_CAPABILITY
                  && capability !== SYNC_COMPACT_INVALIDATION_V1_CAPABILITY
                  && capability !== SYNC_CHUNKED_ENVELOPES_CAPABILITY
                  && capability !== SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY
                  && capability !== SYNC_COMMAND_ROUTING_GROUPS_CAPABILITY
                ),
              ),
              SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY,
              SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
              SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
              SYNC_CHUNKED_ENVELOPES_CAPABILITY,
              SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY,
              SYNC_COMMAND_ROUTING_GROUPS_CAPABILITY,
            ],
          },
          compression: availableBrowserSyncApplicationCompressionCodecs(),
          auth: {
            kind: "account",
            deviceId: args.peer.deviceId,
            accountToken: args.accountToken,
            dpop,
            // The secret this browser already holds: the host keeps it rather
            // than staging a new one on every connect.
            ...(args.existingPairing?.deviceId === args.peer.deviceId && args.existingPairing.secret
              ? { pairedSecret: args.existingPairing.secret }
              : {}),
          },
        };
        socket.send(encodeEnvelopeText({ type: "hello", requestId: "account-hello", payload }));
      };
      const fail = (error: Error, closeReason?: string) => {
        if (settled) return;
        settled = true;
        clearDeadlines();
        if (this.pendingAttemptCancel === cancelAttempt) this.pendingAttemptCancel = null;
        if (closeReason) {
          socket.onclose = null;
          try {
            socket.close(4000, closeReason);
          } catch {
            // Ignore close failures after a deadline.
          }
        }
        reject(error);
      };
      cancelAttempt = () => fail(new StaleSocketAttemptError(), "Connection attempt superseded");
      this.pendingAttemptCancel = cancelAttempt;
      const openTimeout = setTimeout(() => {
        fail(markExpected(new Error("Timed out opening the account machine connection."), "network"), "Account transport open timeout");
      }, this.transportOpenTimeoutMs);

      socket.onopen = () => {
        if (settled || !this.isCurrentSocket(socket, generation)) return;
        clearTimeout(openTimeout);
        helloTimeout = setTimeout(() => {
          fail(markExpected(new Error("Timed out authenticating with the account machine."), "network"), "Account hello timeout");
        }, this.authenticatedHelloTimeoutMs);
        if (!useRelayReadyV2) {
          startHello();
          return;
        }
        relayNegotiationTimeout = setTimeout(() => {
          relayNegotiationTimeout = null;
          fail(new RelayReadyNegotiationTimeoutError(), "Relay readiness negotiation timeout");
        }, RELAY_READY_NEGOTIATION_WINDOW_MS);
      };
      const accountCallbacks = {
        onHelloOk: (payload: SyncHelloOkPayload) => {
          if (settled || !this.isCurrentSocket(socket, generation)) return;
          const hostDeviceId = payload.brain?.deviceId?.trim();
          const pairing = resolveAccountHelloPairing({
            accountPairing: payload.accountPairing,
            existingPairing: args.existingPairing,
            expectedDeviceId: args.peer.deviceId,
          });
          if (
            hostDeviceId !== args.expectedHostDeviceId
            || !pairing
          ) {
            fail(new Error("Account machine identity did not match the verified directory record."));
            return;
          }
          const compatibilityError = this.requireInvalidationOnlyV1(payload);
          if (compatibilityError) {
            fail(compatibilityError, `Incompatible ${BRAND.NAME} host`);
            return;
          }
          let environment: WebClientEnvironmentRecord;
          try {
            environment = args.buildEnvironment(payload, endpoint, pairing);
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          if (!this.finishConnected(socket, environment, endpoint, payload, generation)) {
            fail(new StaleSocketAttemptError(), "Connection attempt superseded");
            return;
          }
          settled = true;
          clearDeadlines();
          if (this.pendingAttemptCancel === cancelAttempt) this.pendingAttemptCancel = null;
          this.shouldReconnect = true;
          resolve({ environment, helloOk: payload, endpoint });
        },
        onHelloError: (payload: SyncHelloErrorPayload) => {
          if (settled || !this.isCurrentSocket(socket, generation)) return;
          fail(payload.code === "protocol_version_mismatch"
            ? new SyncConnectionError(
                protocolVersionMismatchMessage(payload),
                payload.code,
                payload,
              )
            : new Error(payload.message || "Account authentication was rejected."));
        },
      };

      const processInboundFrame = createInboundFrameQueue({
        isActive: () => this.isCurrentSocket(socket, generation),
        onEnvelope: (env) => this.handleDecodedEnvelope(env, socket, generation, accountCallbacks),
        onError: (error) => {
          if (!settled) fail(error, "Invalid sync frame");
        },
      });

      socket.onmessage = (event) => {
        if (!this.isCurrentSocket(socket, generation)) return;
        if (throughRelay && !helloStarted) {
          const transport = relayTransportFrame(event.data);
          if (transport) {
            if (relayNegotiationTimeout) clearTimeout(relayNegotiationTimeout);
            relayNegotiationTimeout = null;
            if (transport.t === "accepted") {
              relayAccepted = true;
            } else if (relayAccepted) {
              startHello();
            }
            return;
          }
        }
        processInboundFrame(event.data);
      };
      socket.onerror = () => {
        if (!this.isCurrentSocket(socket, generation)) return;
        fail(new Error("The secure machine connection failed."));
      };
      socket.onclose = (event) => {
        if (!this.isCurrentSocket(socket, generation)) return;
        if (!settled) {
          fail(markExpected(this.errorForClose(event), "network"));
          return;
        }
        this.handleClose(event, false, socket, generation);
      };
    });
  }

  private preparePairedHelloAuth(
    environment: WebClientEnvironmentRecord,
    throughRelay: boolean,
  ): PreparedPairedHelloAuth {
    const dpop = environment.dpopPublicKeyX963
      ? signDpopProof({
          privateKey: environment.dpopKeys.privateKey,
          publicKeyX963Base64: environment.dpopPublicKeyX963,
          deviceId: environment.pairedDeviceId,
          secret: environment.secret,
        })
      : Promise.resolve(null);
    const relayAccountToken = this.getRelayAccountToken(throughRelay);
    return Promise.all([dpop, relayAccountToken]).then(([preparedDpop, preparedRelayAccountToken]) => ({
      dpop: preparedDpop,
      relayAccountToken: preparedRelayAccountToken,
    }));
  }

  private async sendHelloForSocket(
    socket: WebSocketLike,
    isStillActive: () => boolean,
    environment: WebClientEnvironmentRecord,
    preparedAuth: PreparedPairedHelloAuth,
    connectionAttempt: NonNullable<SyncPeerMetadata["connectionAttempt"]> | undefined,
  ): Promise<void> {
    const { dpop, relayAccountToken } = await preparedAuth;
    if (!isStillActive() || socket.readyState !== SOCKET_OPEN) return;
    const payload: SyncHelloPayload = {
      peer: {
        deviceId: environment.localDeviceId,
        deviceName: environment.localDeviceName,
        platform: platformFromNavigator(),
        deviceType: "browser" as SyncPeerMetadata["deviceType"],
        siteId: environment.siteId,
        dbVersion: 0,
        ...(connectionAttempt ? { connectionAttempt } : {}),
        capabilities: [
          SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY,
          SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
          SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
          SYNC_CHUNKED_ENVELOPES_CAPABILITY,
          SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY,
          SYNC_COMMAND_ROUTING_GROUPS_CAPABILITY,
        ],
      },
      compression: availableBrowserSyncApplicationCompressionCodecs(),
      auth: {
        kind: "paired",
        deviceId: environment.pairedDeviceId,
        secret: environment.secret,
        ...(dpop ? { dpop } : {}),
        ...(relayAccountToken ? { relayAccountToken } : {}),
      },
    };
    socket.send(encodeEnvelopeText({ type: "hello", requestId: "hello", payload }));
  }

  private async getRelayAccountToken(throughRelay: boolean): Promise<string> {
    if (!throughRelay) return "";
    const token = await this.relayAccountTokenProvider?.() ?? "";
    if (!token.trim()) throw new Error(`Sign in again to connect through ${BRAND.NAME} Relay.`);
    return token;
  }

  private handleDecodedEnvelope(
    envelope: SyncEnvelope,
    socket: WebSocketLike,
    generation: number,
    callbacks: {
      onHelloOk?: (payload: SyncHelloOkPayload) => void;
      onHelloError?: (payload: SyncHelloErrorPayload) => void;
    } = {},
  ): void | Promise<void> {
    if (!this.isCurrentSocket(socket, generation)) return;
    // Update inbound liveness timestamp without emitting `statusChanged` on
    // every frame (otherwise streaming frames trigger full-app React re-renders
    // and federated snapshot rebuilds at 60-200 Hz). `getStatus()` derives
    // `lastSeenAt` lazily from `lastInboundAtMs`.
    this.lastInboundAtMs = Date.now();
    if (this.pendingForegroundResync && this.isConnected() && visible(this.documentRef)) {
      const pending = this.pendingForegroundResync;
      this.pendingForegroundResync = null;
      this.emit("foregroundResumed", pending);
      if (!this.isCurrentSocket(socket, generation)) return;
    }
    if (envelope.type === "envelope_chunk") {
      return reassembleEnvelopeChunk(envelope, this.envelopeChunks, (inner) => {
        if (!this.isCurrentSocket(socket, generation)) return;
        this.dispatchDecodedEnvelope(inner, socket, generation, callbacks);
      });
    }
    this.dispatchDecodedEnvelope(envelope, socket, generation, callbacks);
  }

  private dispatchDecodedEnvelope(
    envelope: SyncEnvelope,
    socket: WebSocketLike,
    generation: number,
    callbacks: {
      onHelloOk?: (payload: SyncHelloOkPayload) => void;
      onHelloError?: (payload: SyncHelloErrorPayload) => void;
    },
  ): void {
    if (envelope.type === "hello_ok") {
      callbacks.onHelloOk?.(envelope.payload as SyncHelloOkPayload);
    } else if (envelope.type === "hello_error") {
      callbacks.onHelloError?.(envelope.payload as SyncHelloErrorPayload);
    }
    if (!this.isCurrentSocket(socket, generation)) return;
    this.routeEnvelope(envelope, socket, generation);
    if (!this.isCurrentSocket(socket, generation)) return;
    if (this.isConnected()) {
      if (!this.heartbeatTimer) this.scheduleHeartbeatFallback();
      this.beginRelayAuthorizationRefreshIfDue(generation);
    }
  }

  private routeEnvelope(envelope: SyncEnvelope, socket: WebSocketLike, generation: number): void {
    this.emit("envelope", envelope);
    if (!this.isCurrentSocket(socket, generation)) return;
    switch (envelope.type) {
      case "heartbeat": {
        const payload = envelope.payload as SyncHeartbeatPayload;
        if (payload.kind === "ping") {
          if (!this.isCurrentSocket(socket, generation)) return;
          this.send({
            type: "heartbeat",
            requestId: envelope.requestId ?? null,
            payload: {
              kind: "pong",
              sentAt: payload.sentAt ?? nowIso(),
              dbVersion: 0,
            } satisfies SyncHeartbeatPayload,
          });
        }
        break;
      }
      case "changeset_batch": {
        const payload = envelope.payload as SyncChangesetBatchPayload;
        const tables = new Set(payload.changes.map((change) => change.table).filter(Boolean));
        if (tables.size > 0) this.emit("tablesChanged", tables);
        break;
      }
      case "invalidation_batch": {
        const tables = invalidationTables(envelope.payload as SyncInvalidationBatchPayload);
        if (tables.size > 0) this.emit("tablesChanged", tables);
        break;
      }
      case "brain_status":
        this.emit("brainStatus", envelope.payload as SyncBrainStatusPayload);
        break;
      case "host_health":
        this.emit("hostHealth", envelope.payload as SyncHostHealth);
        break;
      case "project_catalog":
        this.emit("projectCatalog", envelope.payload as SyncProjectCatalogPayload);
        break;
      case "project_catalog_chunk": {
        const catalog = this.catalogChunks.add(envelope.payload as SyncProjectCatalogChunkPayload);
        if (catalog) this.emit("projectCatalog", catalog);
        break;
      }
      case "project_host_changed": {
        const payload = envelope.payload as SyncProjectHostChangedPayload;
        this.emit("projectHostChanged", {
          payload,
          requestId: envelope.requestId ?? null,
        });
        break;
      }
      case "relay_reauthorize_result":
        this.handleRelayReauthorizeResult(
          envelope.payload as SyncRelayReauthorizeResultPayload,
          envelope.requestId ?? null,
        );
        break;
      default:
        break;
    }
  }

  private finishConnected(
    socket: WebSocketLike,
    environment: WebClientEnvironmentRecord,
    endpoint: string,
    helloOk: SyncHelloOkPayload,
    generation: number,
  ): boolean {
    if (!this.isCurrentSocket(socket, generation)) return false;
    this.environment = environment;
    this.lastConnectedEndpoint = endpoint;
    const winningCandidate = this.endpoints.find(
      (candidate) => candidate.url === endpoint,
    );
    if (winningCandidate) {
      const winningKind = browserDialCandidateRouteKind(winningCandidate);
      this.endpoints = this.endpoints
        .map((candidate, order) => ({
          candidate,
          order,
          winning: candidate.url === endpoint,
        }))
        .sort((left, right) => {
          const leftKind = browserDialCandidateRouteKind(left.candidate);
          const rightKind = browserDialCandidateRouteKind(right.candidate);
          const rank = { lan: 0, tailnet: 1, relay: 2 } as const;
          return rank[leftKind] - rank[rightKind]
            || (
              leftKind === winningKind && rightKind === winningKind
                ? Number(right.winning) - Number(left.winning)
                : 0
            )
            || left.order - right.order;
        })
        .map(({ candidate }) => candidate);
    }
    const priorActions = this.latestHello?.features?.commandRouting?.actions?.length
      ? this.latestHello.features.commandRouting.actions
      : this.lastKnownCommandActions?.hostDeviceId === environment.hostDeviceId
        ? this.lastKnownCommandActions.actions
        : undefined;
    const normalizedHelloOk: SyncHelloOkPayload = {
      ...helloOk,
      features: normalizeCommandRoutingFeatures(helloOk.features, priorActions),
    };
    const resolvedActions = normalizedHelloOk.features?.commandRouting?.actions ?? [];
    if (resolvedActions.length > 0 && environment.hostDeviceId) {
      this.lastKnownCommandActions = {
        hostDeviceId: environment.hostDeviceId,
        actions: resolvedActions,
      };
    }
    this.latestHello = normalizedHelloOk;
    this.consecutiveAuthFailures = 0;
    this.relayAuthorizationTerminalError = null;
    this.setStatus({
      state: "connected",
      endpoint,
      envId: environment.envId,
      hostDeviceId: environment.hostDeviceId,
      hostName: environment.machineName,
      connectedAt: nowIso(),
      error: null,
    });
    if (!this.isCurrentSocket(socket, generation)) return false;
    this.startHeartbeat(normalizedHelloOk.heartbeatIntervalMs);
    this.startInboundStaleWatchdog();
    this.scheduleStableBackoffReset(generation);
    this.scheduleRelayAuthorizationRefresh(generation, normalizedHelloOk.relayAuthorization ?? null, true);
    this.emit("helloOk", normalizedHelloOk);
    if (!this.isCurrentSocket(socket, generation)) return false;
    this.emit("tablesChanged", new Set(FULL_INVALIDATION_TABLES));
    if (!this.isCurrentSocket(socket, generation)) return false;
    if (normalizedHelloOk.projects) {
      this.emit("projectCatalog", { projects: normalizedHelloOk.projects });
      if (!this.isCurrentSocket(socket, generation)) return false;
    }
    return true;
  }

  private scheduleRelayAuthorizationRefresh(
    generation: number,
    lease: SyncRelayAuthorizationLease | null,
    resetRetries: boolean,
  ): void {
    if (this.relayRefreshTimer) clearTimeout(this.relayRefreshTimer);
    this.relayRefreshTimer = null;
    this.relayRefreshDueAtMs = null;
    if (resetRetries) this.relayRefreshRetryCount = 0;
    if (!lease || generation !== this.connectionGeneration) return;
    const desiredRefreshAtMs = Math.max(
      Date.now(),
      lease.refreshAfter - RELAY_REAUTH_CLIENT_SAFETY_LEAD_MS,
    );
    const pacedRefreshAtMs = Math.max(
      desiredRefreshAtMs,
      this.relayLastRefreshStartedAtMs == null
        ? 0
        : this.relayLastRefreshStartedAtMs + RELAY_REAUTH_MIN_SUCCESS_INTERVAL_MS,
    );
    // A verifier may legitimately return a lease with only ~30 seconds left.
    // Pace repeated successes when there is room, but never let that pacing
    // push the next proof beyond the current lease's latest safe refresh time.
    const latestSafeRefreshAtMs = Math.max(
      Date.now(),
      lease.expiresAt - RELAY_REAUTH_EXPIRY_SAFETY_MS,
    );
    const refreshAtMs = Math.min(pacedRefreshAtMs, latestSafeRefreshAtMs);
    this.relayRefreshDueAtMs = refreshAtMs;
    const delayMs = Math.max(
      0,
      refreshAtMs - Date.now(),
    );
    this.relayRefreshTimer = setTimeout(() => {
      this.relayRefreshTimer = null;
      this.beginRelayAuthorizationRefresh(generation);
    }, delayMs);
  }

  private beginRelayAuthorizationRefresh(generation: number): void {
    if (
      generation !== this.connectionGeneration
      || !this.isConnected()
      || this.relayRefreshAttempt
      || this.relayRefreshPreparation
    ) {
      return;
    }
    const environment = this.environment;
    const lease = this.latestHello?.relayAuthorization ?? null;
    const provider = this.relayAccountTokenProvider;
    if (!environment || !lease || !provider) return;
    this.relayRefreshDueAtMs = null;

    const preparation = (async () => {
      try {
        const relayAccountToken = await provider();
        if (!relayAccountToken.trim()) throw new Error(`Sign in again to continue through ${BRAND.NAME} Relay.`);
        const proof = await this.relayReauthorizationSigner({
          privateKey: environment.dpopKeys.privateKey,
          deviceId: environment.pairedDeviceId,
          relayAccountToken,
          challenge: lease.challenge,
        });
        if (generation !== this.connectionGeneration || !this.isConnected()) return;
        const attempt: RelayRefreshAttempt = {
          generation,
          requestId: `relay-reauth-${generation}-${randomHex(8)}`,
          payload: {
            deviceId: environment.pairedDeviceId,
            relayAccountToken,
            proof,
          },
          responseTimer: null,
        };
        this.relayRefreshAttempt = attempt;
        this.relayLastRefreshStartedAtMs = Date.now();
        this.sendRelayAuthorizationAttempt(attempt);
      } catch {
        this.scheduleRelayAuthorizationRetry(generation, false);
      }
    })();
    this.relayRefreshPreparation = preparation;
    void preparation.finally(() => {
      if (this.relayRefreshPreparation === preparation) this.relayRefreshPreparation = null;
    });
  }

  private beginRelayAuthorizationRefreshIfDue(generation: number): void {
    if (this.relayRefreshDueAtMs == null || Date.now() < this.relayRefreshDueAtMs) return;
    this.beginRelayAuthorizationRefresh(generation);
  }

  private sendRelayAuthorizationAttempt(attempt: RelayRefreshAttempt): void {
    if (
      this.relayRefreshAttempt !== attempt
      || attempt.generation !== this.connectionGeneration
      || !this.isConnected()
    ) {
      return;
    }
    if (attempt.responseTimer) clearTimeout(attempt.responseTimer);
    try {
      this.send({
        type: "relay_reauthorize",
        requestId: attempt.requestId,
        payload: attempt.payload,
      });
    } catch {
      this.scheduleRelayAuthorizationRetry(attempt.generation, true);
      return;
    }
    attempt.responseTimer = setTimeout(() => {
      attempt.responseTimer = null;
      if (this.relayRefreshAttempt !== attempt) return;
      this.scheduleRelayAuthorizationRetry(attempt.generation, true);
    }, RELAY_REAUTH_RESULT_TIMEOUT_MS);
  }

  private scheduleRelayAuthorizationRetry(generation: number, reuseAttempt: boolean): void {
    if (generation !== this.connectionGeneration || this.relayRefreshRetryTimer) return;
    const lease = this.latestHello?.relayAuthorization ?? null;
    const delayMs = RELAY_REAUTH_RETRY_DELAYS_MS[
      Math.min(this.relayRefreshRetryCount, RELAY_REAUTH_RETRY_DELAYS_MS.length - 1)
    ];
    if (!lease || Date.now() + delayMs > lease.expiresAt + lease.graceMs) return;
    this.relayRefreshRetryCount += 1;
    const attempt = reuseAttempt ? this.relayRefreshAttempt : null;
    if (attempt?.responseTimer) {
      clearTimeout(attempt.responseTimer);
      attempt.responseTimer = null;
    }
    if (!reuseAttempt) this.relayRefreshAttempt = null;
    this.relayRefreshRetryTimer = setTimeout(() => {
      this.relayRefreshRetryTimer = null;
      if (generation !== this.connectionGeneration || !this.isConnected()) return;
      if (attempt && this.relayRefreshAttempt === attempt) {
        this.sendRelayAuthorizationAttempt(attempt);
        return;
      }
      this.beginRelayAuthorizationRefresh(generation);
    }, delayMs);
  }

  private handleRelayReauthorizeResult(
    payload: SyncRelayReauthorizeResultPayload,
    requestId: string | null,
  ): void {
    const attempt = this.relayRefreshAttempt;
    if (!attempt || requestId !== attempt.requestId || attempt.generation !== this.connectionGeneration) return;
    if (attempt.responseTimer) clearTimeout(attempt.responseTimer);
    attempt.responseTimer = null;
    if (this.relayRefreshRetryTimer) clearTimeout(this.relayRefreshRetryTimer);
    this.relayRefreshRetryTimer = null;

    if (payload.ok) {
      this.relayRefreshAttempt = null;
      this.relayRefreshRetryCount = 0;
      if (this.latestHello) {
        this.latestHello = {
          ...this.latestHello,
          relayAuthorization: payload.relayAuthorization,
        };
      }
      this.scheduleRelayAuthorizationRefresh(
        attempt.generation,
        payload.relayAuthorization,
        true,
      );
      return;
    }

    if (payload.error.code === "relay_account_changed") {
      const socket = this.ws;
      this.relayRefreshAttempt = null;
      this.shouldReconnect = false;
      this.relayAuthorizationTerminalError = payload.error.message;
      this.setStatus({ state: "auth_failed", error: payload.error.message });
      try {
        socket?.close(4003, `${BRAND.NAME} account session changed`);
      } catch {
        // The terminal state is already recorded even if close throws.
      }
      return;
    }
    if (!payload.error.retryable) {
      this.relayRefreshAttempt = null;
      return;
    }
    const requiresFreshToken = payload.error.code === "token_not_advanced"
      || payload.error.code === "token_too_short"
      || payload.error.code === "token_expired";
    this.scheduleRelayAuthorizationRetry(attempt.generation, !requiresFreshToken);
  }

  private handleAuthFailure(
    environment: WebClientEnvironmentRecord,
    payload: SyncHelloErrorPayload,
    options: {
      suppressNonTerminalErrorStatus?: boolean;
      deferRelayAccountRequired?: boolean;
    } = {},
  ): SyncConnectionError {
    if (payload.code === "connection_attempt_superseded") {
      return new SyncConnectionError(
        payload.message || "Connection attempt superseded.",
        payload.code,
        payload,
      );
    }
    if (payload.code === "protocol_version_mismatch") {
      this.shouldReconnect = false;
      const message = protocolVersionMismatchMessage(payload);
      this.setStatus({ state: "error", error: message });
      return new SyncConnectionError(message, payload.code, payload);
    }
    if (payload.code === "relay_account_required") {
      if (!options.deferRelayAccountRequired) {
        this.shouldReconnect = false;
        this.setStatus({ state: "error", error: payload.message });
      }
      return new SyncConnectionError(payload.message, "relay_account_required", payload);
    }
    // These account/host states are not a reason to destroy a saved pairing, so they must not
    // reach the `auth_failed` status that WebMachineSessionManager treats as a
    // signal to invalidate the environment. The account session moving under a
    // handshake is transient — keep reconnecting. A host too old to verify
    // accounts is not: stop dialing, but keep the pairing and show the host's
    // own message so the fix ("update ADE over there") is the one displayed.
    if (payload.code === "account_session_changed") {
      if (!options.suppressNonTerminalErrorStatus) {
        this.setStatus({ state: "error", error: payload.message });
      }
      return new SyncConnectionError(payload.message, "account_session_changed", payload);
    }
    if (
      payload.code === "host_update_required"
      || payload.code === "clock_skew"
      || payload.code === "account_not_signed_in"
      || payload.code === "account_verification_failed"
    ) {
      this.shouldReconnect = false;
      this.setStatus({ state: "error", error: payload.message });
      return new SyncConnectionError(payload.message, payload.code, payload);
    }
    const attributedToPairing = payload.host?.deviceId === environment.hostDeviceId;
    this.consecutiveAuthFailures += 1;
    this.emit("authFailed", { payload, attributedToPairing });
    if (attributedToPairing) {
      this.shouldReconnect = false;
      this.setStatus({ state: "auth_failed", error: payload.message });
      return new SyncConnectionError(payload.message, "attributed_auth_failed", payload);
    }
    if (this.consecutiveAuthFailures >= MAX_CONSECUTIVE_AUTH_FAILURES) {
      this.shouldReconnect = false;
      this.setStatus({
        state: "auth_failed",
        error: `Pairing invalid. Pair this browser with your ${BRAND.NAME} machine again.`,
      });
      return new SyncConnectionError(payload.message, "terminal_auth_failed", payload);
    }
    if (!options.suppressNonTerminalErrorStatus) {
      this.setStatus({ state: "error", error: payload.message });
    }
    return new SyncConnectionError(payload.message, "auth_failed", payload);
  }

  private isTerminalConnectionError(error: unknown): error is SyncConnectionError {
    return error instanceof SyncConnectionError
      && (
        error.code === "attributed_auth_failed"
        || error.code === "terminal_auth_failed"
        || error.code === "relay_account_required"
        || error.code === "host_update_required"
        || error.code === "clock_skew"
        || error.code === "account_not_signed_in"
        || error.code === "account_verification_failed"
        || error.code === "invalidation_only_v1_unsupported"
        || error.code === "protocol_version_mismatch"
      );
  }

  private requireInvalidationOnlyV1(payload: SyncHelloOkPayload): SyncConnectionError | null {
    if (hostAcceptedInvalidationOnlyV1(payload)) return null;
    this.shouldReconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setStatus({
      state: "error",
      connectedAt: null,
      error: INVALIDATION_ONLY_V1_HOST_UPDATE_MESSAGE,
    });
    return new SyncConnectionError(
      INVALIDATION_ONLY_V1_HOST_UPDATE_MESSAGE,
      "invalidation_only_v1_unsupported",
    );
  }

  private startHeartbeat(intervalMs: number | undefined): void {
    this.heartbeatIntervalMs = Math.max(
      5_000,
      Math.floor(intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS),
    );
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.scheduleHeartbeatFallback(this.heartbeatIntervalMs * 2);
  }

  /**
   * Single periodic fallback timer: instead of tearing down and reallocating a
   * `setTimeout` on every inbound frame, compare `Date.now() - lastInboundAtMs`
   * when the timer fires and reschedule only for the remaining delta if traffic
   * arrived in the meantime.
   */
  private scheduleHeartbeatFallback(delayMs = this.heartbeatIntervalMs * 2): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      if (!this.isConnected()) return;
      const fallbackIntervalMs = this.heartbeatIntervalMs * 2;
      const elapsedMs = this.lastInboundAtMs !== null
        ? Date.now() - this.lastInboundAtMs
        : fallbackIntervalMs;
      if (elapsedMs < fallbackIntervalMs) {
        const remainingMs = Math.min(
          fallbackIntervalMs,
          Math.max(1, fallbackIntervalMs - Math.max(0, elapsedMs)),
        );
        this.scheduleHeartbeatFallback(remainingMs);
        return;
      }
      this.sendPing();
      this.scheduleHeartbeatFallback(fallbackIntervalMs);
    }, delayMs);
  }

  private sendPing(): void {
    this.send({
      type: "heartbeat",
      payload: {
        kind: "ping",
        sentAt: nowIso(),
        dbVersion: 0,
      } satisfies SyncHeartbeatPayload,
    });
  }

  private startInboundStaleWatchdog(): void {
    if (this.inboundStaleTimer) clearInterval(this.inboundStaleTimer);
    this.inboundStaleTimer = setInterval(() => {
      this.closeIfInboundStale(false);
    }, INBOUND_STALE_CHECK_INTERVAL_MS);
  }

  private closeIfInboundStale(bypassBackoff: boolean): boolean {
    if (!this.isConnected() || !visible(this.documentRef)) return false;
    const lastSeenAtMs = this.lastInboundAtMs
      ?? (this.status.lastSeenAt ? Date.parse(this.status.lastSeenAt) : Number.NaN);
    if (!Number.isFinite(lastSeenAtMs) || Date.now() - lastSeenAtMs < INBOUND_STALE_MS) return false;
    return this.closeStaleSocket(bypassBackoff);
  }

  /**
   * Asks a quiet link for an answer. A laptop that slept or changed networks
   * keeps a socket that reads open and carries nothing, and the watchdog above
   * takes over a minute to find it.
   */
  private testQuietLink(quietMs: number): void {
    const heardAtMs = this.lastInboundAtMs;
    if (heardAtMs === null || Date.now() - heardAtMs < quietMs) return;
    // A test with no answer yet goes on. One that was answered says nothing
    // about a network that changed since.
    if (this.returnPing?.heardAtMs === heardAtMs) return;
    if (this.returnPing) clearTimeout(this.returnPing.timer);
    this.sendPing();
    const timer = setTimeout(() => {
      this.returnPing = null;
      // Hidden again: a throttled page proves nothing. Clear any pending resync
      // so an unrelated frame while hidden cannot trigger foreground catch-up.
      if (!this.isConnected() || !visible(this.documentRef) || this.lastInboundAtMs !== heardAtMs) {
        if (!visible(this.documentRef)) this.pendingForegroundResync = null;
        return;
      }
      this.closeStaleSocket(true);
    }, RETURN_PING_TIMEOUT_MS);
    this.returnPing = { heardAtMs, timer };
  }

  private closeStaleSocket(bypassBackoff: boolean): boolean {
    const socket = this.ws;
    if (!socket) return false;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(4008, "Inbound connection stale");
    } catch {
      // The local close is still authoritative for reconnect bookkeeping.
    }
    this.handleClose(
      { code: 4008, reason: "Inbound connection stale" } as CloseEvent,
      bypassBackoff,
      socket,
      this.connectionGeneration,
    );
    return true;
  }

  private errorForClose(event: Pick<CloseEvent, "code" | "reason">): SyncConnectionError {
    const host = this.status.hostName?.trim() || "This computer";
    switch (event.code) {
      case 4501:
        // The relay answered: it is the computer that is not connected to it.
        return new SyncConnectionError(
          `${host} isn't connected to ${BRAND.NAME}'s relay. Make sure it's awake, online, and ${BRAND.NAME} is open there. Retrying…`,
          "relay_host_offline",
        );
      case 4507:
        return new SyncConnectionError("Your computer couldn't accept the connection. Retrying…", "relay_bridge_rejected");
      case 4508:
        return new SyncConnectionError("Connection setup expired. Reconnecting.", "relay_stale_pipe");
      case 4509:
        return new SyncConnectionError("Connection forwarding failed. Reconnecting.", "relay_forward_failed");
      case 4510:
        return new SyncConnectionError("Connection was not ready. Reconnecting.", "relay_not_ready");
      case 4503:
        return new SyncConnectionError("Too many active connections to this computer", "relay_capacity");
      case 4502:
        return new SyncConnectionError("Connection lost. Reconnecting.", "relay_idle");
      case 4505:
        return new SyncConnectionError("Connection lost. Reconnecting.", "relay_superseded");
      case 4506:
        return new SyncConnectionError("Connection lost. Reconnecting.", "relay_buffer_overflow");
      case 4000:
        return new SyncConnectionError("Connection lost. Reconnecting.", "relay_partner_closed");
      case 4008:
        // It had been working: a computer that stops answering is usually
        // overloaded, asleep or off the network, not misconfigured.
        return new SyncConnectionError(
          `${host} stopped responding. It may be overloaded, asleep, or off the network. Reconnecting.`,
          "connection_stale",
        );
      default:
        return new SyncConnectionError(event.reason || "Connection lost. Reconnecting.", "connection_closed");
    }
  }

  private handleClose(
    event: CloseEvent,
    bypassBackoff = false,
    socket: WebSocketLike | null = this.ws,
    generation = this.connectionGeneration,
  ): void {
    if (!socket || !this.isCurrentSocket(socket, generation)) return;
    const terminalError = this.relayAuthorizationTerminalError;
    const closeGeneration = ++this.connectionGeneration;
    this.outboundSendPending = 0;
    this.snapshotLastInboundIntoStatus();
    this.stopTimers();
    this.envelopeChunks.reset();
    this.ws = null;
    this.latestHello = null;
    this.emit("close", { code: event.code, reason: event.reason });
    if (this.connectionGeneration !== closeGeneration || this.ws !== null) return;
    if (this.intentionalClose) return;
    this.setStatus({
      state: terminalError ? "auth_failed" : "disconnected",
      connectedAt: null,
      error: terminalError ?? this.errorForClose(event).message,
    });
    if (this.connectionGeneration !== closeGeneration || this.ws !== null) return;
    if (this.shouldReconnect) {
      this.scheduleReconnect(
        bypassBackoff ? this.visibilityReconnectDelayMs() : 0,
        bypassBackoff,
      );
    }
  }

  /**
   * Marks whether this connection belongs to a non-displayed background machine.
   * Background machines stagger `visibilitychange` reconnects (0-250 ms) so
   * returning to a tab with many machines does not stampede Relay dials + DPoP
   * signing in a single frame, while the active machine stays at 0 ms.
   */
  setBackgroundReconnect(background: boolean): void {
    this.backgroundReconnect = background;
  }

  private scheduleReconnect(minimumDelayMs = 0, bypassBackoff = false): void {
    if (!this.environment || !visible(this.documentRef) || this.reconnectTimer) return;
    const generation = this.connectionGeneration;
    const socket = this.ws;
    const jitter = Math.floor(Math.random() * 350);
    const visibilityStagger = bypassBackoff && this.backgroundReconnect
      ? Math.floor(Math.random() * BACKGROUND_VISIBILITY_STAGGER_MAX_MS)
      : 0;
    const delay = bypassBackoff
      ? minimumDelayMs + visibilityStagger
      : Math.max(minimumDelayMs, Math.min(BACKOFF_MAX_MS, this.backoffMs) + jitter);
    if (!bypassBackoff) this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    this.setStatus({ state: "reconnecting" });
    if (this.connectionGeneration !== generation || this.ws !== socket) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (
        !this.environment
        || !this.shouldReconnect
        || !visible(this.documentRef)
        || this.isConnected()
        || this.pendingAttemptCancel !== null
      ) {
        return;
      }
      void this.connectWithCandidates(this.environment, this.endpoints).catch(() => {
        if (this.shouldReconnect) this.scheduleReconnect();
      });
    }, delay);
  }

  private scheduleStableBackoffReset(generation: number): void {
    if (this.backoffResetTimer) clearTimeout(this.backoffResetTimer);
    this.backoffResetTimer = setTimeout(() => {
      this.backoffResetTimer = null;
      if (generation !== this.connectionGeneration || !this.isConnected()) return;
      this.backoffMs = BACKOFF_MIN_MS;
    }, BACKOFF_STABLE_CONNECTED_MS);
  }

  private visibilityReconnectDelayMs(): number {
    const elapsedSinceDialMs = Date.now() - this.lastDialStartedAtMs;
    return elapsedSinceDialMs < VISIBILITY_RECONNECT_DEBOUNCE_MS
      ? VISIBILITY_RECONNECT_DEBOUNCE_MS - elapsedSinceDialMs
      : 0;
  }

  private isCurrentSocket(socket: WebSocketLike, generation: number): boolean {
    return this.ws === socket && this.connectionGeneration === generation;
  }

  private readonly handleVisibilityChange = () => {
    if (!visible(this.documentRef)) {
      this.pendingForegroundResync = null;
      if (this.hiddenAtMs === 0) this.hiddenAtMs = Date.now();
    } else {
      const online = this.networkChangedWhileHidden;
      this.handleReturn(online ? 0 : RETURN_QUIET_MS, { online, skipCoalesce: online });
    }
  };

  /** The network changed under the socket, so a link that spoke a second ago is tested too. */
  private readonly handleOnline = () => {
    this.networkChangedWhileHidden = !visible(this.documentRef);
    this.handleReturn(0, { online: true, skipCoalesce: true });
  };

  /**
   * Window focus probes quiet connected sockets without treating blur as a
   * hidden tab. A laptop can sleep with the page visible, so a longer silence
   * also reads the open chats again once the link answers.
   */
  private readonly handleWindowFocus = () => {
    if (!visible(this.documentRef)) return;
    if (this.isConnected()) {
      if (this.closeIfInboundStale(true)) return;
      const quietDurationMs = this.lastInboundAtMs !== null
        ? Date.now() - this.lastInboundAtMs
        : Number.POSITIVE_INFINITY;
      if (quietDurationMs >= RETURN_CONNECTED_PROBE_QUIET_MS) {
        if (quietDurationMs >= RETURN_QUIET_MS) {
          this.pendingForegroundResync ??= { hiddenMs: quietDurationMs, online: false };
        }
        this.testQuietLink(RETURN_CONNECTED_PROBE_QUIET_MS);
      }
    }
  };

  private readonly handlePageShow = (event: Event) => {
    if (!visible(this.documentRef)) return;
    const persisted = Boolean((event as PageTransitionEvent | undefined)?.persisted);
    this.handleReturn(persisted ? 0 : RETURN_QUIET_MS, { online: persisted, skipCoalesce: persisted });
  };

  private readonly handlePageHide = () => {
    this.pendingForegroundResync = null;
    if (this.hiddenAtMs === 0) this.hiddenAtMs = Date.now();
  };

  /** The page is in front again, or the network is back: connect now, not when the backoff ends. */
  private handleReturn(
    quietMs: number,
    options: { online?: boolean; skipCoalesce?: boolean } = {},
  ): void {
    if (!visible(this.documentRef)) return;
    const now = Date.now();
    // Only a live socket: one that closed while the page was hidden has no dial
    // of its own, so this event can be the only one that starts it.
    if (!options.skipCoalesce && this.isConnected() && now - this.lastReturnHandledAtMs < RETURN_EVENT_COALESCE_MS) {
      return;
    }
    this.lastReturnHandledAtMs = now;
    const hiddenMs = this.hiddenAtMs > 0 ? Math.max(0, now - this.hiddenAtMs) : 0;
    this.hiddenAtMs = 0;
    const online = options.online === true || this.networkChangedWhileHidden;
    this.networkChangedWhileHidden = false;
    // A look at another tab for a moment changes no offline backoff wait.
    // Otherwise the waits so far were for a computer nobody could reach from
    // here: start over, also for the wait after an attempt that runs now, or a
    // link that drops now. A new network (no quiet time) is never brief.
    const brief = !online && quietMs > 0 && hiddenMs < quietMs;
    if (!brief) this.backoffMs = BACKOFF_MIN_MS;
    if (this.isConnected()) {
      if (this.closeIfInboundStale(true)) return;
      const shouldResyncForeground = online || hiddenMs >= FOREGROUND_RESYNC_MIN_HIDDEN_MS;
      const probeThresholdMs = online ? 0 : Math.min(quietMs, RETURN_CONNECTED_PROBE_QUIET_MS);
      const quietDurationMs = this.lastInboundAtMs !== null ? now - this.lastInboundAtMs : Number.POSITIVE_INFINITY;
      if (quietDurationMs >= probeThresholdMs) {
        this.pendingForegroundResync = shouldResyncForeground ? { hiddenMs, online } : null;
        this.testQuietLink(probeThresholdMs);
      } else if (shouldResyncForeground) {
        this.pendingForegroundResync = null;
        this.emit("foregroundResumed", { hiddenMs, online });
      } else {
        this.pendingForegroundResync = null;
      }
      const lease = this.latestHello?.relayAuthorization ?? null;
      if (lease) {
        this.beginRelayAuthorizationRefreshIfDue(this.connectionGeneration);
      }
      return;
    }
    this.pendingForegroundResync = null;
    if (!this.environment || !this.shouldReconnect) return;
    if (this.pendingAttemptCancel !== null || this.status.state === "connecting") return;
    // No timer: the wait ended while the page was hidden, so the dial is due.
    if (brief && this.reconnectTimer) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.scheduleReconnect(this.visibilityReconnectDelayMs(), true);
  }

  private cleanupSocket(): void {
    this.connectionGeneration += 1;
    this.outboundSendPending = 0;
    this.snapshotLastInboundIntoStatus();
    this.stopTimers();
    this.envelopeChunks.reset();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close(1000, "Next candidate");
      } catch {
        // ignore
      }
    }
    this.ws = null;
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.inboundStaleTimer) {
      clearInterval(this.inboundStaleTimer);
      this.inboundStaleTimer = null;
    }
    if (this.returnPing) {
      clearTimeout(this.returnPing.timer);
      this.returnPing = null;
    }
    this.pendingForegroundResync = null;
    if (this.backoffResetTimer) {
      clearTimeout(this.backoffResetTimer);
      this.backoffResetTimer = null;
    }
    if (this.relayRefreshTimer) {
      clearTimeout(this.relayRefreshTimer);
      this.relayRefreshTimer = null;
    }
    if (this.relayRefreshRetryTimer) {
      clearTimeout(this.relayRefreshRetryTimer);
      this.relayRefreshRetryTimer = null;
    }
    if (this.relayRefreshAttempt?.responseTimer) {
      clearTimeout(this.relayRefreshAttempt.responseTimer);
    }
    this.relayRefreshAttempt = null;
    this.relayRefreshPreparation = null;
    this.relayRefreshRetryCount = 0;
    this.relayRefreshDueAtMs = null;
    this.relayLastRefreshStartedAtMs = null;
  }

  private setStatus(patch: Partial<SyncConnectionStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emit("statusChanged", this.getStatus());
  }

  private emit<K extends keyof SyncConnectionEvents>(event: K, payload: SyncConnectionEvents[K]): void {
    for (const listener of this.listeners[event]) {
      listener(payload);
    }
  }
}

export function platformFromNavigator(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent): SyncPeerMetadata["platform"] {
  const value = userAgent.toLowerCase();
  if (value.includes("mac os") || value.includes("macintosh")) return "macOS";
  if (value.includes("windows")) return "windows";
  if (value.includes("linux")) return "linux";
  return "unknown";
}

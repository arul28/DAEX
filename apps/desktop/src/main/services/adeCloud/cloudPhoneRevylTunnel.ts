import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import { WebSocket, type RawData } from "ws";
import type { CloudPhoneRevylTunnelAccess } from "../../../../../account-directory/src/cloud/contract";
import type { CloudPhoneTunnel, CloudPhoneTunnelStatus } from "./cloudPhoneNomacTunnel";

// Matches RevylAI/revyl-cli (`internal/hotreload/relay.go`, `relay_tcp.go`, `cmd/revyl/tunnel.go`).
export const REVYL_TUNNEL_STREAM_PATH = "/_revyl/tunnel/v1";
export const REVYL_TUNNEL_KEY_HEADER = "X-Revyl-Tunnel-Key";
export const REVYL_TUNNEL_SUBPROTOCOL = "revyl-tunnel.v1";
const RELAY_AGENT_CAPABILITIES_HEADER = "X-Relay-Agent-Capabilities";
const RELAY_DRAIN_HINT_CAPABILITY = "drain-hint";
const RELAY_DRAIN_HINT_KIND = "relay.drain";

const CHUNK_BYTES = 32 * 1024;
const MAX_STREAMS = 64;
const SEND_BUFFER = 4 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const ACTIVITY_INTERVAL_MS = 60_000;
const HEARTBEAT_FAILURES_BEFORE_FATAL = 5;
const REATTACH_FAILURES_BEFORE_FATAL = 3;
const MAX_RETRIES = 8;
const GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;

type RelayEnvelope = {
  kind: string;
  stream_id?: string;
  path?: string;
  query?: string;
  headers?: Record<string, string[] | string>;
  subprotocols?: string[];
  subprotocol?: string;
  body_chunk_b64?: string;
  binary?: boolean;
  close_code?: number;
  message?: string;
};

export type RevylTunnelStartRequest = {
  relay_url: string;
  key: string;
  selectors: string[];
  tunnel_id: string;
};

export type RevylTunnelActivityRequest = {
  tunnel_id: string;
  carried_traffic: boolean;
};

export type RevylTunnelActivityResponse = {
  active: boolean;
  tunnel_id?: string;
  unsupported?: boolean;
};

export type RevylTunnelOps = {
  createRelay: (signal: AbortSignal) => Promise<CloudPhoneRevylTunnelAccess>;
  heartbeatRelay: (relayId: string, signal: AbortSignal) => Promise<{ active: boolean; gone?: boolean }>;
  revokeRelay: (relayId: string) => Promise<void>;
  tunnelStart: (req: RevylTunnelStartRequest, signal: AbortSignal) => Promise<void>;
  tunnelActivity: (req: RevylTunnelActivityRequest, signal: AbortSignal) => Promise<RevylTunnelActivityResponse>;
  tunnelStop: (req: { tunnel_id: string }) => Promise<void>;
};

export type RevylTunnelOptions = {
  heartbeatIntervalMs?: number;
  activityIntervalMs?: number;
  connectTimeoutMs?: number;
  reconnectBaseMs?: number;
  createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket;
};

function waitingForPort() {
  let resolve!: (port: number) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<number>((yes, no) => { resolve = yes; reject = no; });
  // A background reconnect may fail with no status/start call waiting on it.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function headerValue(headers: Record<string, string[] | string> | undefined, name: string): string {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return "";
}

function constantTimeEquals(a: Buffer, b: Buffer): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Reverse TCP tunnel for a Revyl cloud iPhone session.
 *
 * Provisions a Revyl relay (`POST /api/v1/hotreload/relays`), holds its WebSocket
 * control plane, authorizes incoming destination-tunnel streams with constant-time
 * key and selector verification, bridges raw TCP bytes to `localHost:localPort`,
 * reports `tunnel_activity` (keeping the session alive and auto-reattaching if
 * dropped), and cleans up via `tunnel_stop` + `DELETE` relay on close/cancel.
 */
export class CloudPhoneRevylTunnel implements CloudPhoneTunnel {
  private readonly abort = new AbortController();
  private readonly connections = new Map<string, { socket: Socket; remoteClosed: boolean; aborted: boolean }>();
  private readonly tunnelKey: string;
  private readonly tunnelKeyBytes: Buffer;
  private readonly tunnelId: string;
  private readonly selector: string;
  private ws?: WebSocket;
  private relay?: CloudPhoneRevylTunnelAccess;
  private attached = false;
  private attaching = false;
  private attachDispatched = false;
  private inFlightAttach: Promise<unknown> | null = null;
  private heartbeatInFlight = false;
  private activityInFlight = false;
  private skipWorkerStop = false;
  private connectGen = 0;
  private reconnect?: ReturnType<typeof setTimeout>;
  private connectTimeout?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private activityTimer?: ReturnType<typeof setInterval>;
  private drain?: ReturnType<typeof setInterval>;
  private handshake = waitingForPort();
  private failures = 0;
  private heartbeatFailures = 0;
  private reattachFailures = 0;
  private activitySupported = true;
  private bytesUp = 0;
  private bytesDown = 0;
  private reportedBytes = 0;
  private openedAt = 0;
  private state: "connecting" | "open" | "closed" = "connecting";
  private phonePort: number | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly activityIntervalMs: number;
  private readonly connectTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly createWebSocket: (url: string, headers: Record<string, string>) => WebSocket;

  constructor(
    readonly localPort: number,
    readonly localHost: string,
    private readonly ops: RevylTunnelOps,
    private readonly onStop?: () => void,
    options: RevylTunnelOptions = {},
  ) {
    this.tunnelKey = randomBytes(32).toString("base64url");
    this.tunnelKeyBytes = Buffer.from(this.tunnelKey, "utf8");
    this.tunnelId = randomUUID();
    // `localhost:<port>` causes the session forwarder to bind both 127.0.0.1 and ::1 on that port.
    this.selector = `localhost:${localPort}`;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.activityIntervalMs = options.activityIntervalMs ?? ACTIVITY_INTERVAL_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.createWebSocket = options.createWebSocket ?? ((url, headers) => new WebSocket(url, { headers }));
    void this.start();
  }

  ready(): Promise<number> {
    return this.handshake.promise;
  }

  status(): CloudPhoneTunnelStatus {
    return {
      localPort: this.localPort,
      phonePort: this.phonePort,
      state: this.state,
      connections: this.connections.size,
    };
  }

  stop(error = new Error("The cloud iPhone tunnel stopped.")): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    clearTimeout(this.reconnect);
    clearInterval(this.heartbeatTimer);
    clearInterval(this.activityTimer);
    this.heartbeatTimer = undefined;
    this.activityTimer = undefined;
    const relayId = this.relay?.relayId ?? null;
    const shouldStopWorker = (this.attached || this.attaching || this.attachDispatched) && !this.skipWorkerStop;
    this.attached = false;
    this.disconnect();
    this.state = "closed";
    this.handshake.reject(error);
    this.onStop?.();
    // Clean teardown: detach from session worker and revoke relay without blocking synchronous stop().
    // When an attach call is still in flight, also serialize a post-settlement `tunnelStop` behind it (#17).
    const pendingAttach = this.inFlightAttach;
    if (shouldStopWorker) {
      const sendStop = () => void this.ops.tunnelStop({ tunnel_id: this.tunnelId }).catch(() => {});
      if (pendingAttach) {
        void pendingAttach.then(() => undefined, () => undefined).then(() => {
          if (!this.skipWorkerStop) sendStop();
        });
      } else {
        sendStop();
      }
    }
    if (relayId) {
      void this.ops.revokeRelay(relayId).catch(() => {});
    }
  }

  private startRequest(): RevylTunnelStartRequest {
    return {
      relay_url: this.relay!.publicUrl,
      key: this.tunnelKey,
      selectors: [this.selector],
      tunnel_id: this.tunnelId,
    };
  }

  private disconnect(): void {
    this.connectGen += 1;
    clearTimeout(this.connectTimeout);
    this.connectTimeout = undefined;
    clearInterval(this.drain);
    this.drain = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.removeAllListeners();
      // Keep a no-op error listener attached so cancelling an in-flight handshake never throws an uncaught error event.
      ws.on("error", () => {});
      try { ws.close(); } catch { ws.terminate(); }
    }
    for (const entry of this.connections.values()) entry.socket.destroy();
    this.connections.clear();
  }

  private async start(): Promise<void> {
    try {
      const relay = await this.ops.createRelay(this.abort.signal);
      if (this.abort.signal.aborted) {
        void this.ops.revokeRelay(relay.relayId).catch(() => {});
        return;
      }
      this.relay = relay;
      await this.connectRelay(relay);
      if (this.abort.signal.aborted) return;
      this.attaching = true;
      this.attachDispatched = true;
      let attachSettledWithAbort = false;
      const attachPromise = this.ops.tunnelStart(this.startRequest(), this.abort.signal);
      this.inFlightAttach = attachPromise;
      try {
        await attachPromise;
      } catch (attachErr) {
        if (this.abort.signal.aborted) attachSettledWithAbort = true;
        throw attachErr;
      } finally {
        this.attaching = false;
        if (this.inFlightAttach === attachPromise) this.inFlightAttach = null;
        // Compensate ANY uncertain dispatched attach (whether it resolved late OR rejected/aborted after dispatch) (#17).
        if ((this.abort.signal.aborted || attachSettledWithAbort) && !this.skipWorkerStop) {
          void this.ops.tunnelStop({ tunnel_id: this.tunnelId }).catch(() => {});
        }
      }
      if (this.abort.signal.aborted) return;
      this.attached = true;
      this.phonePort = this.localPort;
      this.state = "open";
      this.openedAt = Date.now();
      this.handshake.resolve(this.localPort);
      this.startMonitors();
    } catch (error) {
      const err = error instanceof Error ? error : new Error("The cloud iPhone tunnel could not connect.");
      this.stop(err);
    }
  }

  private connectRelay(relay: CloudPhoneRevylTunnelAccess): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.abort.signal.aborted) {
        reject(new Error("The cloud iPhone tunnel stopped."));
        return;
      }
      // Close any prior socket and bump generation so stale sockets can never schedule duplicate retries.
      this.disconnect();
      const gen = ++this.connectGen;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${relay.connectToken}`,
        "User-Agent": "daex-cloud-phone-relay",
        [RELAY_AGENT_CAPABILITIES_HEADER]: RELAY_DRAIN_HINT_CAPABILITY,
      };
      const ws = this.createWebSocket(relay.connectUrl, headers);
      this.ws = ws;
      let settled = false;
      let opened = false;
      const closeQuietly = () => {
        ws.removeAllListeners();
        ws.on("error", () => {});
        try { ws.close(); } catch { try { ws.terminate(); } catch { /* ignore */ } }
        if (this.ws === ws) this.ws = undefined;
      };
      const failConnect = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.connectTimeout);
        this.connectTimeout = undefined;
        closeQuietly();
        reject(err);
      };
      this.connectTimeout = setTimeout(() => {
        failConnect(new Error("The cloud iPhone tunnel timed out connecting."));
      }, this.connectTimeoutMs);
      this.connectTimeout.unref();

      ws.once("open", () => {
        if (this.abort.signal.aborted || gen !== this.connectGen || this.ws !== ws) {
          failConnect(new Error("The cloud iPhone tunnel stopped."));
          return;
        }
        opened = true;
        settled = true;
        clearTimeout(this.connectTimeout);
        this.connectTimeout = undefined;
        resolve();
      });

      ws.on("message", (raw: RawData) => {
        if (gen !== this.connectGen || this.ws !== ws) return;
        this.onMessage(raw);
      });

      ws.on("error", () => {
        if (!opened) {
          failConnect(new Error("The cloud iPhone tunnel relay connection failed."));
        }
      });

      ws.on("close", (code: number) => {
        // A socket that never finished opening must only reject the connect promise;
        // `reconnectNow` owns retry scheduling so error-then-close cannot spawn duplicate loops.
        if (!opened) {
          failConnect(new Error("The cloud iPhone tunnel relay closed before opening."));
          return;
        }
        if (gen === this.connectGen && this.ws === ws) {
          this.dropped(code === 1012);
        }
      });
    });
  }

  private dropped(fastReconnect = false): void {
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.disconnect();
    if (this.abort.signal.aborted) return;
    const wasOpen = this.state === "open";
    this.failures = wasOpen && Date.now() - this.openedAt > 60_000 ? 1 : this.failures + 1;
    if (!this.relay || this.phonePort === null || this.failures > MAX_RETRIES) {
      this.stop(new Error("The cloud iPhone tunnel lost its relay connection."));
      return;
    }
    if (wasOpen) this.handshake = waitingForPort();
    this.state = "connecting";
    const delay = fastReconnect
      ? Math.min(250, this.reconnectBaseMs)
      : Math.min(30_000, this.reconnectBaseMs * 2 ** (this.failures - 1));
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      void this.reconnectNow();
    }, delay);
    this.reconnect.unref();
  }

  private async reconnectNow(): Promise<void> {
    if (this.abort.signal.aborted || !this.relay) return;
    try {
      await this.connectRelay(this.relay);
      if (this.abort.signal.aborted) return;
      this.state = "open";
      this.openedAt = Date.now();
      this.handshake.resolve(this.localPort);
    } catch {
      if (!this.abort.signal.aborted && !this.reconnect) {
        this.dropped();
      }
    }
  }

  private startMonitors(): void {
    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => void this.runHeartbeat(), this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }
    if (this.activityIntervalMs > 0) {
      this.activityTimer = setInterval(() => void this.runActivity(), this.activityIntervalMs);
      this.activityTimer.unref();
    }
  }

  private async runHeartbeat(): Promise<void> {
    if (this.abort.signal.aborted || !this.relay || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      const status = await this.ops.heartbeatRelay(this.relay.relayId, this.abort.signal);
      if (this.abort.signal.aborted) return;
      if (status.gone || !status.active) {
        this.stop(new Error("The cloud iPhone tunnel relay expired."));
        return;
      }
      this.heartbeatFailures = 0;
    } catch {
      if (this.abort.signal.aborted) return;
      this.heartbeatFailures += 1;
      if (this.heartbeatFailures >= HEARTBEAT_FAILURES_BEFORE_FATAL) {
        this.stop(new Error("The cloud iPhone tunnel relay became unreachable."));
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async runActivity(): Promise<void> {
    if (this.abort.signal.aborted || !this.activitySupported || !this.relay || this.activityInFlight) return;
    this.activityInFlight = true;
    const moved = this.bytesUp + this.bytesDown;
    const carriedTraffic = moved > this.reportedBytes;
    try {
      const status = await this.ops.tunnelActivity(
        { tunnel_id: this.tunnelId, carried_traffic: carriedTraffic },
        this.abort.signal,
      );
      if (this.abort.signal.aborted) return;
      if (status.unsupported) {
        this.activitySupported = false;
        return;
      }
      if (status.tunnel_id && status.tunnel_id !== this.tunnelId) {
        if (!status.active) return;
        this.skipWorkerStop = true;
        this.stop(new Error("Another tunnel replaced this cloud iPhone tunnel."));
        return;
      }
      if (status.active) {
        // Monotonically advance traffic accounting only when the worker explicitly acknowledged active: true (#18).
        this.reportedBytes = Math.max(this.reportedBytes, moved);
        this.reattachFailures = 0;
        return;
      }
      // The worker confirmed detachment: re-attach cleanly without tearing down the relay (serialized by activityInFlight).
      this.attaching = true;
      this.attachDispatched = true;
      const reattachPromise = this.ops.tunnelStart(this.startRequest(), this.abort.signal);
      this.inFlightAttach = reattachPromise;
      try {
        await reattachPromise;
        this.reattachFailures = 0;
      } catch {
        if (this.abort.signal.aborted) return;
        this.reattachFailures += 1;
        if (this.reattachFailures >= REATTACH_FAILURES_BEFORE_FATAL) {
          this.stop(new Error("The cloud iPhone tunnel could not be re-attached."));
        }
        return;
      } finally {
        this.attaching = false;
        if (this.inFlightAttach === reattachPromise) this.inFlightAttach = null;
        if (this.abort.signal.aborted && !this.skipWorkerStop) {
          void this.ops.tunnelStop({ tunnel_id: this.tunnelId }).catch(() => {});
        }
      }
    } catch {
      // Transient error checking activity: leave `reportedBytes` unchanged and retry on the next tick.
    } finally {
      this.activityInFlight = false;
    }
  }

  private onMessage(raw: RawData): void {
    let envelope: RelayEnvelope;
    try {
      const text = typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      envelope = parsed as RelayEnvelope;
    } catch {
      return;
    }
    if (envelope.kind === RELAY_DRAIN_HINT_KIND) {
      this.dropped(true);
      return;
    }
    switch (envelope.kind) {
      case "ping":
        this.sendEnvelope({ kind: "pong" });
        return;
      case "ws.start":
        this.handleTcpStart(envelope);
        return;
      case "ws.message":
      case "ws.close":
      case "stream.error":
        this.deliverTcp(envelope);
        return;
      case "http.request.start":
        if (envelope.stream_id) {
          this.sendEnvelope({ kind: "stream.error", stream_id: envelope.stream_id, message: "this relay carries a tunnel only" });
        }
        return;
      default:
        return;
    }
  }

  private authorizeStream(envelope: RelayEnvelope): boolean {
    if (envelope.path !== REVYL_TUNNEL_STREAM_PATH) return false;
    if (!Array.isArray(envelope.subprotocols) || !envelope.subprotocols.includes(REVYL_TUNNEL_SUBPROTOCOL)) return false;
    const presented = Buffer.from(headerValue(envelope.headers, REVYL_TUNNEL_KEY_HEADER), "utf8");
    if (!constantTimeEquals(presented, this.tunnelKeyBytes)) return false;
    const dst = new URLSearchParams(envelope.query ?? "").get("dst");
    return dst === this.selector;
  }

  private handleTcpStart(envelope: RelayEnvelope): void {
    const streamId = envelope.stream_id;
    if (!streamId) return;
    if (!this.authorizeStream(envelope)) {
      this.sendEnvelope({ kind: "stream.error", stream_id: streamId, message: "tunnel stream refused" });
      return;
    }
    if (this.connections.has(streamId) || this.connections.size >= MAX_STREAMS) {
      this.sendEnvelope({ kind: "stream.error", stream_id: streamId, message: "tunnel stream limit reached" });
      return;
    }
    const socket = connect({ host: this.localHost, port: this.localPort });
    const entry = { socket, remoteClosed: false, aborted: false };
    this.connections.set(streamId, entry);
    let opened = false;

    socket.once("connect", () => {
      if (this.connections.get(streamId) !== entry) {
        socket.destroy();
        return;
      }
      opened = true;
      this.sendEnvelope({ kind: "ws.opened", stream_id: streamId, subprotocol: REVYL_TUNNEL_SUBPROTOCOL });
      if (this.drain) socket.pause();
    });

    socket.on("data", (bytes: Buffer) => {
      if (this.connections.get(streamId) !== entry) return;
      this.bytesDown += bytes.length;
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        const slice = bytes.subarray(offset, offset + CHUNK_BYTES);
        this.sendEnvelope({
          kind: "ws.message",
          stream_id: streamId,
          binary: true,
          body_chunk_b64: slice.toString("base64"),
        });
      }
    });

    socket.on("error", () => {
      if (!opened && this.connections.get(streamId) === entry) {
        this.connections.delete(streamId);
        this.sendEnvelope({ kind: "stream.error", stream_id: streamId, message: "tunnel destination unavailable" });
      } else {
        // Mark established socket errors as abnormal so `close` emits code 1011 rather than clean EOF 1000.
        entry.aborted = true;
      }
      socket.destroy();
    });

    socket.on("close", () => {
      if (this.connections.get(streamId) !== entry) return;
      this.connections.delete(streamId);
      if (!opened || this.abort.signal.aborted || entry.remoteClosed) return;
      this.sendEnvelope({
        kind: "ws.close",
        stream_id: streamId,
        close_code: entry.aborted ? 1011 : 1000,
      });
    });
  }

  private deliverTcp(env: RelayEnvelope): void {
    const streamId = env.stream_id;
    if (!streamId) return;
    const entry = this.connections.get(streamId);
    if (!entry) return;
    if (env.kind === "ws.close" || env.kind === "stream.error") {
      entry.remoteClosed = true;
      entry.socket.removeAllListeners("data");
      if (env.kind === "ws.close" && (env.close_code === undefined || env.close_code === 1000)) {
        const drainTimer = setTimeout(() => {
          entry.socket.destroy();
        }, GRACEFUL_CLOSE_TIMEOUT_MS);
        drainTimer.unref();
        entry.socket.once("close", () => clearTimeout(drainTimer));
        entry.socket.end(() => {
          clearTimeout(drainTimer);
          entry.socket.destroy();
        });
      } else {
        entry.socket.destroy();
      }
      return;
    }
    if (!env.binary || typeof env.body_chunk_b64 !== "string") {
      entry.aborted = true;
      entry.socket.destroy();
      return;
    }
    const payload = Buffer.from(env.body_chunk_b64, "base64");
    this.bytesUp += payload.length;
    if (entry.socket.writableEnded) return;
    if (entry.socket.writableLength + payload.length > SEND_BUFFER) {
      entry.aborted = true;
      entry.socket.destroy();
      return;
    }
    entry.socket.write(payload);
  }

  private sendEnvelope(env: RelayEnvelope): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(env));
    if (ws.bufferedAmount <= SEND_BUFFER || this.drain) return;
    for (const entry of this.connections.values()) entry.socket.pause();
    this.drain = setInterval(() => {
      if (!this.ws || this.ws.bufferedAmount >= SEND_BUFFER / 2) return;
      clearInterval(this.drain);
      this.drain = undefined;
      for (const entry of this.connections.values()) entry.socket.resume();
    }, 20);
    this.drain.unref();
  }
}

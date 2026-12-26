import { connect, type Socket } from "node:net";
import type { CloudPhoneNomacTunnelAccess } from "../../../../../account-directory/src/cloud/contract";

// simulator-use v0.19.4: one type byte, uint32 connection and uint32 length (both big-endian).
const HELLO = 1;
const OPEN = 2;
const DATA = 3;
const CLOSE = 4;
const HEADER = 9;
const MAX_PAYLOAD = 64 * 1024;
const MAX_CONNECTIONS = 64;
const SEND_BUFFER = 4 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 8;

function frame(type: number, connection: number, payload?: Buffer): Buffer<ArrayBuffer> {
  const bytes = Buffer.allocUnsafe(HEADER + (payload?.length ?? 0));
  bytes.writeUInt8(type, 0);
  bytes.writeUInt32BE(connection, 1);
  bytes.writeUInt32BE(payload?.length ?? 0, 5);
  payload?.copy(bytes, HEADER);
  return bytes;
}

function waitingForPort() {
  let resolve!: (port: number) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<number>((yes, no) => { resolve = yes; reject = no; });
  // A background reconnect may fail with no status/start call waiting on it.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

export class CloudPhoneNomacTunnel {
  private readonly abort = new AbortController();
  private readonly connections = new Map<number, Socket>();
  private ws?: WebSocket;
  private reconnect?: ReturnType<typeof setTimeout>;
  private helloTimeout?: ReturnType<typeof setTimeout>;
  private drain?: ReturnType<typeof setInterval>;
  private handshake = waitingForPort();
  private failures = 0;
  private openedAt = 0;
  private state: "connecting" | "open" | "closed" = "connecting";
  private phonePort: number | null = null;

  constructor(
    readonly localPort: number,
    readonly localHost: string,
    private readonly issueAccess: (signal: AbortSignal) => Promise<Pick<CloudPhoneNomacTunnelAccess, "url" | "protocol" | "token">>,
    private readonly onStop: () => void,
  ) {
    void this.open();
  }

  ready(): Promise<number> {
    return this.handshake.promise;
  }

  status() {
    return { localPort: this.localPort, phonePort: this.phonePort, state: this.state, connections: this.connections.size };
  }

  stop(error = new Error("The cloud iPhone tunnel stopped.")): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    clearTimeout(this.reconnect);
    this.disconnect();
    this.state = "closed";
    this.handshake.reject(error);
    this.onStop();
  }

  private disconnect(): void {
    clearTimeout(this.helloTimeout);
    clearInterval(this.drain);
    this.drain = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onmessage = ws.onclose = null;
      ws.close();
    }
    for (const socket of this.connections.values()) socket.destroy();
    this.connections.clear();
  }

  private dropped(error = new Error("The cloud iPhone tunnel could not connect.")): void {
    this.disconnect();
    if (this.abort.signal.aborted) return;
    const wasOpen = this.state === "open";
    this.failures = wasOpen && Date.now() - this.openedAt > 60_000 ? 1 : this.failures + 1;
    if (this.phonePort === null || this.failures > MAX_RETRIES) {
      this.stop(error);
      return;
    }
    if (wasOpen) this.handshake = waitingForPort();
    this.state = "connecting";
    this.reconnect = setTimeout(() => void this.open(), Math.min(30_000, 1_000 * 2 ** (this.failures - 1)));
    this.reconnect.unref();
  }

  private async open(): Promise<void> {
    try {
      const access = await this.issueAccess(this.abort.signal);
      if (this.abort.signal.aborted) return;
      const ws = new globalThis.WebSocket(access.url, [access.protocol, `nomac.token.${access.token}`]);
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      let buffered: Buffer = Buffer.alloc(0);
      this.helloTimeout = setTimeout(() => this.dropped(new Error("The cloud iPhone tunnel did not announce a port in time.")), HELLO_TIMEOUT_MS);
      this.helloTimeout.unref();
      ws.onclose = () => this.dropped();
      ws.onmessage = ({ data }) => {
        try {
          if (!(data instanceof ArrayBuffer) || data.byteLength > SEND_BUFFER) throw new Error("Invalid tunnel message");
          const chunk = Buffer.from(data);
          buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
          while (buffered.length >= HEADER) {
            const length = buffered.readUInt32BE(5);
            if (length > MAX_PAYLOAD) throw new Error("Invalid tunnel frame length");
            if (buffered.length < HEADER + length) break;
            this.receive(buffered.readUInt8(0), buffered.readUInt32BE(1), buffered.subarray(HEADER, HEADER + length));
            buffered = buffered.subarray(HEADER + length);
          }
        } catch {
          this.dropped();
        }
      };
    } catch {
      // Construction errors may contain the relay address or WebSocket protocols.
      this.dropped();
    }
  }

  private receive(type: number, id: number, payload: Buffer): void {
    if (this.state === "connecting" && type === HELLO && id === 0) {
      const port = JSON.parse(payload.toString("utf8"))?.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid tunnel port");
      this.phonePort = port;
      this.state = "open";
      this.openedAt = Date.now();
      clearTimeout(this.helloTimeout);
      this.handshake.resolve(port);
      return;
    }
    if (this.state !== "open" || id === 0) throw new Error("Invalid tunnel connection");
    if (type === OPEN) {
      if (this.connections.has(id) || payload.length) throw new Error("Invalid tunnel open frame");
      if (this.connections.size >= MAX_CONNECTIONS) this.send(frame(CLOSE, id));
      else this.dial(id);
      return;
    }
    const socket = this.connections.get(id);
    if (type === DATA) {
      // WebSockets have no read-side pause. Close an individual slow consumer before its TCP queue grows unbounded.
      if (!socket || socket.writableEnded) return;
      if (socket.writableLength + payload.length > SEND_BUFFER) socket.destroy();
      else socket.write(payload);
    } else if (type === CLOSE && !payload.length) {
      // Flush preceding DATA before closing TCP. Removing it on close still lets stop destroy a socket that's draining.
      socket?.removeAllListeners("data");
      socket?.end(() => socket.destroy());
    } else {
      throw new Error("Invalid tunnel frame type");
    }
  }

  private dial(id: number): void {
    const socket = connect({ host: this.localHost, port: this.localPort });
    this.connections.set(id, socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (this.connections.get(id) !== socket) return;
      this.connections.delete(id);
      this.send(frame(CLOSE, id));
    });
    socket.on("data", (bytes: Buffer) => {
      for (let offset = 0; offset < bytes.length; offset += MAX_PAYLOAD) {
        this.send(frame(DATA, id, bytes.subarray(offset, offset + MAX_PAYLOAD)));
      }
    });
    if (this.drain) socket.pause();
  }

  private send(bytes: Buffer<ArrayBuffer>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(bytes);
    if (ws.bufferedAmount <= SEND_BUFFER || this.drain) return;
    for (const socket of this.connections.values()) socket.pause();
    this.drain = setInterval(() => {
      if (ws.bufferedAmount >= SEND_BUFFER / 2) return;
      clearInterval(this.drain);
      this.drain = undefined;
      for (const socket of this.connections.values()) socket.resume();
    }, 20);
    this.drain.unref();
  }
}

export type CloudPhoneTunnelStatus = ReturnType<CloudPhoneNomacTunnel["status"]>;

/** Shared tunnel interface implemented by both NoMac and Revyl reverse tunnels. */
export type CloudPhoneTunnel = {
  readonly localPort: number;
  readonly localHost: string;
  ready(): Promise<number>;
  status(): CloudPhoneTunnelStatus;
  stop(error?: Error): void;
};

import { WebSocket, type RawData } from "ws";

/**
 * One app window's screencast, read over its own DevTools socket.
 *
 * A viewer's stream does not share App Control's screencast client: that one
 * parses every frame's JSON and keeps the base64 for snapshots. Here a frame
 * message stays raw bytes, so the process that opened the socket (the
 * desktop's main process, where the window's UI also runs) never parses the
 * picture. Whoever draws it does (`readScreencastFrame`, `liveVideoEncoderProtocol.ts`).
 *
 * Chromium sends the next frame only after an ack, with two in flight. Acking
 * no faster than `maxFps` is what caps the rate at the source: a frame that is
 * never made costs the app no JPEG encode.
 */

const LIVE_SCREENCAST_QUALITY = 80;
const CONNECT_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 5_000;
/** An event is `{"method":"Page.screencastFrame",…`: enough bytes to see the name. */
const METHOD_PREFIX_BYTES = 64;
const FRAME_METHOD = "Page.screencastFrame";

export type CdpScreencastFeed = {
  /**
   * The app has drawn (or dropped) this frame: Chromium may send another.
   * `gapMs` is what the next one waits when that is longer than `maxFps` asks.
   */
  ack(frameId: number, gapMs?: number): void;
  setMaxFps(maxFps: number): void;
  close(): void;
};

/**
 * DevTools sockets are loopback only. The URL arrives over the desktop bridge,
 * which only this account can open, and is checked anyway: a connection to any
 * other host is never this feature.
 */
function isLoopbackCdpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "ws:"
      && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
      && url.pathname.startsWith("/devtools/");
  } catch {
    return false;
  }
}

function asBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

export async function openCdpScreencastFeed(args: {
  cdpUrl: string;
  maxFps: number;
  maxLongEdge: number;
  /** The raw `Page.screencastFrame` message. Ack it once it is drawn. */
  onFrame: (message: Buffer) => void;
  /** Called once, when the app's socket went away without `close()`. */
  onEnd: (error?: Error) => void;
}): Promise<CdpScreencastFeed> {
  if (!isLoopbackCdpUrl(args.cdpUrl)) throw new Error("App Control live video needs a loopback DevTools address.");
  let minAckGapMs = 1000 / args.maxFps;
  const ws = new WebSocket(args.cdpUrl, { handshakeTimeout: CONNECT_TIMEOUT_MS, perMessageDeflate: false });
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const ackTimers = new Set<ReturnType<typeof setTimeout>>();
  let nextId = 1;
  let nextAckAt = 0;
  let closed = false;

  /** True once, for whoever ends it first. */
  const settle = (error?: Error): boolean => {
    if (closed) return false;
    closed = true;
    for (const timer of ackTimers) clearTimeout(timer);
    ackTimers.clear();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error ?? new Error("The app's DevTools connection closed."));
    }
    pending.clear();
    return true;
  };
  const finish = (error?: Error): void => {
    if (settle(error)) args.onEnd(error);
  };
  const post = (method: string, params: Record<string, unknown>): number => {
    const id = nextId++;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, method, params }));
    return id;
  };
  const command = (method: string, params: Record<string, unknown> = {}): Promise<void> =>
    new Promise((resolve, reject) => {
      const id = post(method, params);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, COMMAND_TIMEOUT_MS);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
    });

  ws.on("message", (data: RawData) => {
    if (closed) return;
    const bytes = asBuffer(data);
    if (bytes.subarray(0, METHOD_PREFIX_BYTES).includes(FRAME_METHOD)) {
      args.onFrame(bytes);
      return;
    }
    let message: { id?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(bytes.toString("utf8")) as typeof message;
    } catch {
      return;
    }
    const entry = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (!entry) return;
    pending.delete(message.id as number);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message ?? "DevTools refused the command."));
    else entry.resolve();
  });
  ws.on("close", () => finish());
  ws.on("error", (error: Error) => finish(error));

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
      ws.once("close", () => reject(new Error("The app's DevTools connection closed.")));
    });
    await command("Page.enable");
    await command("Page.startScreencast", {
      format: "jpeg",
      quality: LIVE_SCREENCAST_QUALITY,
      maxWidth: args.maxLongEdge,
      maxHeight: args.maxLongEdge,
      everyNthFrame: 1,
    });
  } catch (error) {
    settle();
    ws.terminate();
    throw error;
  }

  return {
    setMaxFps(maxFps) {
      minAckGapMs = 1000 / maxFps;
    },
    ack(frameId, gapMs = 0) {
      if (closed) return;
      const now = Date.now();
      const waitMs = Math.max(0, nextAckAt - now);
      nextAckAt = Math.max(now, nextAckAt) + Math.max(minAckGapMs, gapMs);
      if (waitMs < 2) {
        post("Page.screencastFrameAck", { sessionId: frameId });
        return;
      }
      const timer = setTimeout(() => {
        ackTimers.delete(timer);
        if (!closed) post("Page.screencastFrameAck", { sessionId: frameId });
      }, waitMs);
      ackTimers.add(timer);
    },
    close() {
      // The socket owns its screencast: closing it is what stops the frames.
      if (settle()) ws.close();
    },
  };
}

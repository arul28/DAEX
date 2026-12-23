import { WebSocket, type RawData } from "ws";

/**
 * One app window's screencast, read over its own DevTools socket.
 *
 * A viewer's stream does not share App Control's screencast client: that one
 * parses every frame's JSON and keeps the base64 for snapshots. Here a frame
 * message stays raw bytes, so the process that opened the socket (the
 * desktop's main process, where the window's UI also runs) never parses the
 * picture. Whoever draws it does (`readScreencastFrame`).
 *
 * Chromium sends the next frame only after an ack, with two in flight. Acking
 * no faster than `maxFps` is what caps the rate at the source: a frame that is
 * never made costs the app no JPEG encode.
 */

export const LIVE_SCREENCAST_MAX_FPS = 60;
const LIVE_SCREENCAST_QUALITY = 80;
const CONNECT_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 5_000;
/** An event is `{"method":"Page.screencastFrame",…`: enough bytes to see the name. */
const METHOD_PREFIX_BYTES = 64;
const FRAME_METHOD = "Page.screencastFrame";

export type CdpScreencastFeed = {
  /** The app has drawn (or dropped) this frame: Chromium may send another. */
  ack(frameId: number): void;
  close(): void;
};

/**
 * DevTools sockets are loopback only. The URL arrives over the desktop bridge,
 * which only this account can open, and is checked anyway: a connection to any
 * other host is never this feature.
 */
export function isLoopbackCdpUrl(value: string): boolean {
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
  maxFps?: number;
  maxLongEdge: number;
  /** The raw `Page.screencastFrame` message. Ack it once it is drawn. */
  onFrame: (message: Buffer) => void;
  /** Called once, when the app's socket went away without `close()`. */
  onEnd: (error?: Error) => void;
}): Promise<CdpScreencastFeed> {
  if (!isLoopbackCdpUrl(args.cdpUrl)) throw new Error("App Control live video needs a loopback DevTools address.");
  const minAckGapMs = 1000 / Math.min(LIVE_SCREENCAST_MAX_FPS, Math.max(1, args.maxFps ?? LIVE_SCREENCAST_MAX_FPS));
  const ws = new WebSocket(args.cdpUrl, { handshakeTimeout: CONNECT_TIMEOUT_MS, perMessageDeflate: false });
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const ackTimers = new Set<ReturnType<typeof setTimeout>>();
  let nextId = 1;
  let nextAckAt = 0;
  let closed = false;

  const finish = (error?: Error): void => {
    if (closed) return;
    closed = true;
    for (const timer of ackTimers) clearTimeout(timer);
    ackTimers.clear();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error ?? new Error("The app's DevTools connection closed."));
    }
    pending.clear();
    args.onEnd(error);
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
    closed = true;
    ws.terminate();
    throw error;
  }

  return {
    ack(frameId) {
      if (closed) return;
      const now = Date.now();
      const waitMs = Math.max(0, nextAckAt - now);
      nextAckAt = Math.max(now, nextAckAt) + minAckGapMs;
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
      if (closed) return;
      closed = true;
      for (const timer of ackTimers) clearTimeout(timer);
      ackTimers.clear();
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      // The socket owns its screencast: closing it is what stops the frames.
      ws.close();
    },
  };
}

export type ScreencastPicture = {
  frameId: number;
  jpeg: Buffer;
  /** The page's size in CSS px. */
  viewportWidth: number;
  viewportHeight: number;
};

/** The picture in a raw frame message, for a process that has no page to parse it in. */
export function readScreencastFrame(message: Buffer): ScreencastPicture | null {
  try {
    const { params } = JSON.parse(message.toString("latin1")) as {
      params?: { data?: unknown; sessionId?: unknown; metadata?: { deviceWidth?: unknown; deviceHeight?: unknown } };
    };
    if (typeof params?.data !== "string" || typeof params.sessionId !== "number") return null;
    const width = Number(params.metadata?.deviceWidth);
    const height = Number(params.metadata?.deviceHeight);
    return {
      frameId: params.sessionId,
      jpeg: Buffer.from(params.data, "base64"),
      viewportWidth: width > 0 ? Math.round(width) : 0,
      viewportHeight: height > 0 ? Math.round(height) : 0,
    };
  } catch {
    return null;
  }
}

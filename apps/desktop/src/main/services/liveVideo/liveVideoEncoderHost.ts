import { randomBytes } from "node:crypto";
import type { Server, ServerResponse } from "node:http";
import path from "node:path";
import { BrowserWindow, MessageChannelMain, session, type MessagePortMain, type WebContents } from "electron";
import {
  LIVE_VIDEO_ENCODER_PORT_CHANNEL,
  type LiveVideoEncoderCommand,
  type LiveVideoEncoderEvent,
  type LiveVideoTabLayout,
} from "../../../shared/liveVideoEncoderProtocol";
import type { LiveVideoBridgeOpen, LiveVideoBridgeStream, LiveVideoRate } from "../../../shared/types/liveVideoBridge";
import {
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_TYPE_CONFIG,
  isVideoRecordKeyframePacket,
} from "../../../shared/types/videoRecords";
import type { Logger } from "../logging/logger";
import {
  ZERO_CLIENT_GRACE_MS,
  answerLoopbackPreamble,
  bindLoopbackServer,
  openStreamBody,
  safeEqual,
  writeWithBacklog,
  type BacklogClient,
} from "../media/loopbackTokenServer";
import { openCdpScreencastFeed, type CdpScreencastFeed } from "./cdpScreencastFeed";

/**
 * Live H.264 of a browser tab or an App Control app, for viewers on a phone,
 * the web or another computer.
 *
 * One hidden window encodes every stream (`preload/liveVideoEncoder.ts`). Each
 * stream is served as a token-guarded loopback body, which this machine's
 * brain reads and relays. The window lives in its own in-memory partition
 * where every request answers an empty page, and its display-media handler
 * grants exactly the tab main armed for the stream being opened.
 */

const ENCODER_PARTITION = "ade-live-video";
/** WebCodecs needs a secure context, so the empty page is served over https by the partition itself. */
const ENCODER_PAGE_URL = "https://ade-live-video.invalid/";
const MAX_STREAMS = 8;
/** A tab that gives no picture by then is captured once more: the first capture after a park can start without frames. */
const FIRST_PICTURE_TIMEOUT_MS = 2_500;
/** Nobody read the stream they asked for. */
const FIRST_READER_TIMEOUT_MS = 10_000;
const WINDOW_IDLE_MS = 20_000;
/** A resize or a phone-size layout reaches the capture within this. The read is in memory. */
const LAYOUT_POLL_MS = 200;

export type LiveVideoSource =
  /** `release` lets go of whatever keeps the tab drawing. `layout` is read again while the stream runs. */
  | { kind: "tab"; webContents: WebContents; layout: () => LiveVideoTabLayout; release: () => void }
  | { kind: "screencast"; cdpUrl: string };

export type LiveVideoOpenOptions = Omit<LiveVideoBridgeOpen, "source">;

type Reader = BacklogClient & { response: ServerResponse; started: boolean };
type Stream = {
  id: string;
  token: string;
  port: MessagePortMain | null;
  feed: CdpScreencastFeed | null;
  release: () => void;
  layoutTimer: ReturnType<typeof setInterval> | null;
  readers: Set<Reader>;
  config: Uint8Array | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  onFirstRecord: (() => void) | null;
  onFailed: ((error: Error) => void) | null;
  ended: boolean;
  openedAt: number;
  frames: number;
  bytes: number;
};

export type LiveVideoEncoderHost = ReturnType<typeof createLiveVideoEncoderHost>;

const encoderWindows = new WeakSet<BrowserWindow>();

/** True for the hidden window that encodes. `main.ts` leaves it out wherever it counts or picks DAEX's own windows. */
export function isLiveVideoEncoderWindow(win: BrowserWindow): boolean {
  return encoderWindows.has(win);
}

export function createLiveVideoEncoderHost(deps: { logger: Pick<Logger, "info" | "warn" | "debug"> }) {
  const { logger } = deps;
  const streams = new Map<string, Stream>();
  let window: Promise<BrowserWindow> | null = null;
  let windowIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let server: Promise<{ server: Server; port: number }> | null = null;
  let armed: { target: WebContents; granted: () => void } | null = null;
  /** One capture is granted at a time, so a grant can never reach another stream. */
  let captureTurn: Promise<unknown> = Promise.resolve();
  let disposed = false;

  const prepareSession = (): void => {
    const encoderSession = session.fromPartition(ENCODER_PARTITION);
    if (!encoderSession.protocol.isProtocolHandled("https")) {
      encoderSession.protocol.handle("https", () => new Response("<!doctype html><title>DAEX live video</title>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }));
    }
    encoderSession.setDisplayMediaRequestHandler((_request, callback) => {
      const grant = armed;
      armed = null;
      if (!grant || grant.target.isDestroyed()) {
        logger.warn("live_video.capture_denied", { reason: grant ? "target_destroyed" : "not_armed" });
        callback(null as unknown as Electron.Streams);
        return;
      }
      callback({ video: grant.target.mainFrame });
      grant.granted();
    });
  };

  /** `isCurrent`: whether streams still open in this window, and not in one that replaced it. */
  const openWindow = async (isCurrent: () => boolean): Promise<BrowserWindow> => {
    prepareSession();
    const created = new BrowserWindow({
      show: false,
      width: 16,
      height: 16,
      webPreferences: {
        partition: ENCODER_PARTITION,
        preload: path.join(__dirname, "..", "preload", "liveVideoEncoder.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    encoderWindows.add(created);
    const gone = (reason: string): void => {
      if (isCurrent()) {
        window = null;
        for (const stream of [...streams.values()]) endStream(stream, new Error(`The live video encoder stopped (${reason}).`));
      }
      if (!created.isDestroyed()) created.destroy();
    };
    created.webContents.once("render-process-gone", (_event, details) => {
      logger.warn("live_video.encoder_gone", { reason: details.reason });
      gone(details.reason);
    });
    created.once("closed", () => gone("closed"));
    try {
      await created.loadURL(ENCODER_PAGE_URL);
    } catch (error) {
      if (!created.isDestroyed()) created.destroy();
      throw error;
    }
    return created;
  };
  const encoderWindow = (): Promise<BrowserWindow> => {
    if (windowIdleTimer) clearTimeout(windowIdleTimer);
    windowIdleTimer = null;
    if (!window) {
      const opening: Promise<BrowserWindow> = openWindow(() => window === opening);
      window = opening;
      opening.catch(() => {
        if (window === opening) window = null;
      });
    }
    return window;
  };
  const closeWindowWhenIdle = (): void => {
    if (streams.size > 0 || !window || windowIdleTimer) return;
    windowIdleTimer = setTimeout(() => {
      windowIdleTimer = null;
      if (streams.size === 0) closeWindow();
    }, WINDOW_IDLE_MS);
    windowIdleTimer.unref?.();
  };
  const closeWindow = (): void => {
    const current = window;
    window = null;
    void current?.then((opened) => {
      if (!opened.isDestroyed()) opened.destroy();
    }, () => {});
  };

  const send = (stream: Stream, command: LiveVideoEncoderCommand): void => {
    try {
      stream.port?.postMessage(command);
    } catch (error) {
      endStream(stream, error instanceof Error ? error : new Error(String(error)));
    }
  };

  /** Tells the page when the tab's own size or drawn scale changed. */
  const followLayout = (stream: Stream, read: () => LiveVideoTabLayout, sent: LiveVideoTabLayout): void => {
    if (stream.ended) return;
    let last = JSON.stringify(sent);
    stream.layoutTimer = setInterval(() => {
      const layout = read();
      const next = JSON.stringify(layout);
      if (next === last) return;
      last = next;
      send(stream, { t: "layout", layout });
    }, LAYOUT_POLL_MS);
    stream.layoutTimer.unref?.();
  };

  const closeCapture = (stream: Stream): void => {
    const { port, feed } = stream;
    if (stream.layoutTimer) clearInterval(stream.layoutTimer);
    stream.layoutTimer = null;
    stream.port = null;
    stream.feed = null;
    feed?.close();
    if (!port) return;
    port.removeAllListeners("message");
    try {
      port.postMessage({ t: "stop" } satisfies LiveVideoEncoderCommand);
      port.close();
    } catch {
      // The page is gone and its capture with it.
    }
  };

  function endStream(stream: Stream, error?: Error): void {
    if (stream.ended) return;
    stream.ended = true;
    streams.delete(stream.id);
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    closeCapture(stream);
    stream.release();
    for (const reader of stream.readers) reader.response.end();
    stream.readers.clear();
    const seconds = Math.max(0.001, (Date.now() - stream.openedAt) / 1000);
    logger[error ? "warn" : "info"]("live_video.stream_closed", {
      streamId: stream.id,
      seconds: Math.round(seconds),
      fps: Math.round((stream.frames / seconds) * 10) / 10,
      kbps: Math.round((stream.bytes * 8) / seconds / 1000),
      ...(error ? { error: error.message } : {}),
    });
    stream.onFailed?.(error ?? new Error("The live video was closed."));
    closeWindowWhenIdle();
  }

  const closeUnread = (stream: Stream, afterMs: number): void => {
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    stream.idleTimer = setTimeout(() => {
      if (stream.readers.size === 0) endStream(stream);
    }, afterMs);
    stream.idleTimer.unref?.();
  };

  const dropReader = (stream: Stream, reader: Reader): void => {
    if (!stream.readers.delete(reader)) return;
    reader.response.end();
    if (!stream.ended && stream.readers.size === 0) closeUnread(stream, ZERO_CLIENT_GRACE_MS);
  };

  const onRecord = (stream: Stream, bytes: Uint8Array): void => {
    const config = bytes[4] === VIDEO_RECORD_TYPE_CONFIG;
    if (config) {
      stream.config = bytes;
    } else {
      stream.frames += 1;
      stream.bytes += bytes.byteLength;
    }
    stream.onFirstRecord?.();
    stream.onFirstRecord = null;
    for (const reader of [...stream.readers]) {
      // A reader joins on a keyframe: earlier deltas name frames it never saw.
      // A config that comes before it is that keyframe's own.
      if (!reader.started && !config) {
        if (!isVideoRecordKeyframePacket(bytes)) continue;
        reader.started = true;
      }
      writeWithBacklog(reader, reader.response, bytes, () => dropReader(stream, reader));
    }
  };

  const serve = (): Promise<{ server: Server; port: number }> => {
    server ??= bindLoopbackServer((request, response) => {
      if (answerLoopbackPreamble(request, response)) return;
      const id = /^\/live\/([A-Za-z0-9_-]+)$/.exec(request.url ?? "")?.[1];
      const stream = id ? streams.get(id) : undefined;
      const token = /^Bearer[ ]+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
      if (!stream || !safeEqual(token, stream.token)) {
        response.writeHead(stream ? 403 : 404).end();
        return;
      }
      if (stream.idleTimer) clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
      openStreamBody(request, response);
      const reader: Reader = { response, backlogBytes: 0, started: false };
      stream.readers.add(reader);
      response.on("close", () => dropReader(stream, reader));
      if (stream.config) writeWithBacklog(reader, response, stream.config, () => dropReader(stream, reader));
      send(stream, { t: "keyframe" });
    }, { bindErrorMessage: "The live video server could not open a loopback port." });
    server.catch(() => {
      server = null;
    });
    return server;
  };

  /** Starts the capture and waits for its first picture, or for the time that would take. */
  const startCapture = async (stream: Stream, source: LiveVideoSource, options: LiveVideoOpenOptions): Promise<boolean> => {
    const page = (await encoderWindow()).webContents;
    const { port1, port2 } = new MessageChannelMain();
    stream.port = port2;
    port2.on("message", (event) => {
      if (stream.port !== port2) return;
      const message = event.data as LiveVideoEncoderEvent;
      if (message.t === "record") onRecord(stream, message.bytes);
      else if (message.t === "ack") stream.feed?.ack(message.frameId);
      else endStream(stream, new Error(message.message));
    });
    port2.start();
    page.postMessage(LIVE_VIDEO_ENCODER_PORT_CHANNEL, null, [port1]);
    const firstRecord = new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        stream.onFirstRecord = null;
        stream.onFailed = null;
        resolve(false);
      }, FIRST_PICTURE_TIMEOUT_MS);
      stream.onFirstRecord = () => {
        clearTimeout(timer);
        stream.onFailed = null;
        resolve(true);
      };
      stream.onFailed = (error) => {
        clearTimeout(timer);
        reject(error);
      };
    });
    firstRecord.catch(() => {});
    if (source.kind === "tab") {
      const turn = captureTurn.then(async () => {
        // `getDisplayMedia` needs a user gesture, which this page never gets.
        // A page that crashes here never answers, and the stream's end does.
        await Promise.race([page.executeJavaScript("void 0", true), firstRecord]);
        const granted = new Promise<void>((resolve) => {
          armed = { target: source.webContents, granted: resolve };
        });
        const layout = source.layout();
        send(stream, { t: "start", source: "tab", ...options, layout });
        followLayout(stream, source.layout, layout);
        await Promise.race([granted, firstRecord.then(() => {}, () => {})]);
        armed = null;
      });
      captureTurn = turn.catch(() => {});
      await turn;
    } else {
      send(stream, { t: "start", source: "screencast", ...options });
      const feed = await openCdpScreencastFeed({
        cdpUrl: source.cdpUrl,
        maxFps: options.maxFps,
        maxLongEdge: options.maxLongEdge,
        // `ws` may slice a message out of a shared buffer, and a clone copies the whole buffer.
        onFrame: (message) => send(stream, { t: "frame", message: new Uint8Array(message) }),
        onEnd: (error) => endStream(stream, error ?? new Error("The app closed its DevTools connection.")),
      });
      if (stream.ended) feed.close();
      else stream.feed = feed;
    }
    return await firstRecord;
  };

  return {
    /** Resolves once the stream has a picture. An app that draws nothing yet (minimized) resolves without one. */
    async open(source: LiveVideoSource, options: LiveVideoOpenOptions): Promise<LiveVideoBridgeStream> {
      const release = source.kind === "tab" ? source.release : () => {};
      if (disposed || streams.size >= MAX_STREAMS) {
        release();
        throw new Error(disposed ? "Live video is shutting down." : `At most ${MAX_STREAMS} live views can run at once.`);
      }
      const stream: Stream = {
        id: randomBytes(12).toString("base64url"),
        token: randomBytes(32).toString("base64url"),
        port: null,
        feed: null,
        release,
        layoutTimer: null,
        readers: new Set(),
        config: null,
        idleTimer: null,
        onFirstRecord: null,
        onFailed: null,
        ended: false,
        openedAt: Date.now(),
        frames: 0,
        bytes: 0,
      };
      streams.set(stream.id, stream);
      try {
        const { port } = await serve();
        let drew = await startCapture(stream, source, options);
        if (!drew && source.kind === "tab" && !stream.ended) {
          logger.warn("live_video.capture_retried", { streamId: stream.id });
          closeCapture(stream);
          drew = await startCapture(stream, source, options);
          if (!drew) throw new Error("The tab gave no picture.");
        }
        if (stream.ended) throw new Error("The live video was closed.");
        closeUnread(stream, FIRST_READER_TIMEOUT_MS);
        logger.info("live_video.stream_opened", {
          streamId: stream.id,
          source: source.kind,
          drew,
          startMs: Date.now() - stream.openedAt,
          config: stream.config ? Buffer.from(stream.config.subarray(VIDEO_RECORD_HEADER_BYTES)).toString("utf8") : null,
        });
        return { streamId: stream.id, url: `http://127.0.0.1:${port}/live/${stream.id}`, token: stream.token };
      } catch (error) {
        endStream(stream, error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    },
    requestKeyframe(streamId: string): boolean {
      const stream = streams.get(streamId);
      if (stream) send(stream, { t: "keyframe" });
      return stream != null;
    },
    setRate(streamId: string, rate: LiveVideoRate): boolean {
      const stream = streams.get(streamId);
      if (!stream) return false;
      stream.feed?.setMaxFps(rate.maxFps);
      send(stream, { t: "rate", ...rate });
      return true;
    },
    close(streamId: string): void {
      const stream = streams.get(streamId);
      if (stream) endStream(stream);
    },
    dispose(): void {
      disposed = true;
      for (const stream of [...streams.values()]) endStream(stream);
      if (windowIdleTimer) clearTimeout(windowIdleTimer);
      closeWindow();
      void server?.then((bound) => bound.server.close(), () => {});
      server = null;
    },
  };
}

import { ipcRenderer } from "electron";
import {
  LIVE_VIDEO_ENCODER_PORT_CHANNEL,
  type LiveVideoEncoderCommand,
  type LiveVideoEncoderEvent,
  type LiveVideoEncoderStart,
  type LiveVideoTabLayout,
} from "../shared/liveVideoEncoderProtocol";
import { SURFACE_STREAM_JPEG_CODEC } from "../shared/types/surfaceStream";
import {
  VIDEO_RECORD_FLAG_KEYFRAME,
  VIDEO_RECORD_HEADER_BYTES,
  VIDEO_RECORD_MAGIC,
  VIDEO_RECORD_TYPE_ACCESS_UNIT,
  VIDEO_RECORD_TYPE_CONFIG,
} from "../shared/types/videoRecords";

/**
 * The live H.264 encoder: a hidden page that turns a browser tab's own frames,
 * or an app's DevTools screencast, into video records.
 *
 * It runs in a sandboxed preload, not in a page script, so the port to main
 * never exists in the page's world. WebCodecs picks the machine's hardware
 * encoder (Media Foundation on Windows, VideoToolbox on macOS) and falls back
 * to software by itself.
 *
 * Every frame goes out as soon as it is encoded. A busy encoder drops the
 * frame instead of queueing it: late video is worse than less of it.
 */

/** Frames waiting in the encoder before a new one is dropped. */
const MAX_QUEUED_FRAMES = 2;
/** Where this machine has no H.264 encoder: whole JPEG pictures, at most this many a second. */
const JPEG_MAX_FPS = 15;
const JPEG_QUALITY = 0.8;
/**
 * A picture that stopped moving was encoded at a moving picture's quality.
 * Encoding it again spends the idle link on sharp text.
 */
const REFINE_AFTER_MS = [120, 400] as const;

type MediaStreamTrackProcessorCtor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => {
  readable: ReadableStream<VideoFrame>;
};
type ScreencastMessage = {
  params?: { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };
};
type Geometry = { viewportWidth: number; viewportHeight: number };
type PictureConfig = { codec: string; width: number; height: number };

function framedRecord(type: number, keyframe: boolean, byteLength: number, fill: (payload: Uint8Array) => void): Uint8Array {
  const record = new Uint8Array(VIDEO_RECORD_HEADER_BYTES + byteLength);
  const view = new DataView(record.buffer);
  view.setUint32(0, VIDEO_RECORD_MAGIC, false);
  view.setUint8(4, type);
  view.setUint8(5, keyframe ? VIDEO_RECORD_FLAG_KEYFRAME : 0);
  view.setUint32(8, byteLength, false);
  fill(record.subarray(VIDEO_RECORD_HEADER_BYTES));
  return record;
}

function bytesFromBase64(data: string): Uint8Array {
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array }).fromBase64;
  if (fromBase64) return fromBase64.call(Uint8Array, data);
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  return bytes;
}

/** The smallest H.264 level that carries the picture at this rate, High profile first. */
function codecCandidates(width: number, height: number, fps: number): string[] {
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const rate = macroblocks * fps;
  const level = macroblocks <= 8_192 && rate <= 245_760 ? "28"
    : macroblocks <= 8_704 && rate <= 522_240 ? "2a"
      : macroblocks <= 36_864 && rate <= 983_040 ? "33" : "34";
  return [`avc1.6400${level}`, `avc1.4d00${level}`, `avc1.4200${level}`];
}

function tabConstraints(start: LiveVideoEncoderStart, layout: LiveVideoTabLayout | undefined): MediaTrackConstraints {
  return {
    frameRate: { ideal: start.maxFps, max: start.maxFps },
    ...(layout ? { width: { max: layout.maxWidth }, height: { max: layout.maxHeight } } : {}),
  };
}

/** The part of the surface the page covers. Takes the frame over. */
function drawnPart(frame: VideoFrame, drawnScale: number): VideoFrame {
  if (drawnScale >= 1 || drawnScale <= 0) return frame;
  const rect = frame.visibleRect;
  const part = new VideoFrame(frame, {
    visibleRect: {
      x: rect?.x ?? 0,
      y: rect?.y ?? 0,
      // Even: the frame is 4:2:0.
      width: Math.max(2, Math.round((rect?.width ?? frame.codedWidth) * drawnScale) & ~1),
      height: Math.max(2, Math.round((rect?.height ?? frame.codedHeight) * drawnScale) & ~1),
    },
  });
  frame.close();
  return part;
}

function runEncoder(port: MessagePort): void {
  let settings: LiveVideoEncoderStart | null = null;
  let encoder: VideoEncoder | null = null;
  let config: PictureConfig | null = null;
  let encoderConfig: VideoEncoderConfig | null = null;
  let jpegCanvas: OffscreenCanvas | null = null;
  let jpegBusy = false;
  let jpegTimer: ReturnType<typeof setTimeout> | null = null;
  let lastJpegAt = 0;
  let geometry: Geometry | null = null;
  let announced = "";
  let wantsKeyframe = true;
  let lastFrame: VideoFrame | null = null;
  let lastTimestamp = 0;
  let refineTimer: ReturnType<typeof setTimeout> | null = null;
  let decoding = false;
  /** The newest screencast frame that arrived while one was being drawn. */
  let waitingMessage: Uint8Array | null = null;
  /** Set once, by `stop` or a failure. Nothing is posted after it. */
  let ended = false;
  let stopCapture: (() => void) | null = null;
  let drawnScale = 1;
  let tabTrack: MediaStreamTrack | null = null;
  const textDecoder = new TextDecoder("latin1");

  // Copied, not transferred: Electron's main-process port drops transferred buffers.
  const post = (event: LiveVideoEncoderEvent): void => {
    if (!ended) port.postMessage(event);
  };
  const end = (): void => {
    if (ended) return;
    ended = true;
    if (refineTimer) clearTimeout(refineTimer);
    if (jpegTimer) clearTimeout(jpegTimer);
    stopCapture?.();
    lastFrame?.close();
    lastFrame = null;
    if (encoder && encoder.state !== "closed") encoder.close();
    encoder = null;
    waitingMessage = null;
  };
  const fail = (error: unknown): void => {
    if (ended) return;
    post({ t: "failed", message: error instanceof Error ? error.message : String(error) });
    end();
  };

  const announce = (): void => {
    if (!config) return;
    const text = JSON.stringify({ ...config, annexB: config.codec !== SURFACE_STREAM_JPEG_CODEC, ...geometry });
    if (text === announced) return;
    announced = text;
    const payload = new TextEncoder().encode(text);
    post({ t: "record", bytes: framedRecord(VIDEO_RECORD_TYPE_CONFIG, false, payload.byteLength, (out) => out.set(payload)) });
  };

  const configure = async (width: number, height: number): Promise<void> => {
    if (!settings) return;
    announced = "";
    wantsKeyframe = true;
    for (const codec of codecCandidates(width, height, settings.maxFps)) {
      const candidate: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate: settings.bitrateKbps * 1000,
        framerate: settings.maxFps,
        bitrateMode: "variable",
        latencyMode: "realtime",
        hardwareAcceleration: "no-preference",
        avc: { format: "annexb" },
      };
      const supported = await VideoEncoder.isConfigSupported(candidate).then((result) => result.supported === true, () => false);
      if (ended) return;
      if (!supported) continue;
      if (encoder && encoder.state !== "closed") encoder.close();
      // The callbacks belong to this encoder only: a late chunk of the one it
      // replaced has another size and must not reach the viewers.
      const next: VideoEncoder = new VideoEncoder({
        output: (chunk) => {
          if (encoder !== next) return;
          const keyframe = chunk.type === "key";
          post({ t: "record", bytes: framedRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, keyframe, chunk.byteLength, (out) => chunk.copyTo(out)) });
        },
        error: (error) => {
          if (encoder === next) fail(error);
        },
      });
      next.configure(candidate);
      encoder = next;
      encoderConfig = candidate;
      config = { codec, width, height };
      return;
    }
    if (encoder && encoder.state !== "closed") encoder.close();
    encoder = null;
    encoderConfig = null;
    config = { codec: SURFACE_STREAM_JPEG_CODEC, width, height };
  };

  /** Sends the newest picture as a JPEG, now or when the rate allows. */
  const encodeJpeg = async (): Promise<void> => {
    if (jpegBusy || jpegTimer || !lastFrame || !config) return;
    const waitMs = lastJpegAt + 1000 / JPEG_MAX_FPS - performance.now();
    if (waitMs > 1) {
      jpegTimer = setTimeout(() => {
        jpegTimer = null;
        void encodeJpeg();
      }, waitMs);
      return;
    }
    jpegBusy = true;
    lastJpegAt = performance.now();
    const drawn = lastFrame;
    try {
      const { width, height } = config;
      if (!jpegCanvas || jpegCanvas.width !== width || jpegCanvas.height !== height) jpegCanvas = new OffscreenCanvas(width, height);
      jpegCanvas.getContext("2d")?.drawImage(drawn, 0, 0, width, height);
      const blob = await jpegCanvas.convertToBlob({ type: "image/jpeg", quality: JPEG_QUALITY });
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      announce();
      post({ t: "record", bytes: framedRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, true, jpeg.byteLength, (out) => out.set(jpeg)) });
    } catch (error) {
      fail(error);
    } finally {
      jpegBusy = false;
    }
    if (!ended && lastFrame !== drawn) void encodeJpeg();
  };

  const encodeNow = (frame: VideoFrame): void => {
    if (!encoder || encoder.state !== "configured") return;
    announce();
    encoder.encode(frame, { keyFrame: wantsKeyframe });
    wantsKeyframe = false;
  };

  /** Encode the picture on screen again, for a new viewer or for sharper text. */
  const encodeAgain = (): void => {
    if (!lastFrame) return;
    if (config?.codec === SURFACE_STREAM_JPEG_CODEC) {
      void encodeJpeg();
      return;
    }
    if (!encoder || encoder.encodeQueueSize > 0) return;
    lastTimestamp = Math.max(lastTimestamp + 1, Math.round(performance.now() * 1000));
    const again = new VideoFrame(lastFrame, { timestamp: lastTimestamp });
    encodeNow(again);
    again.close();
  };
  const scheduleRefine = (step = 0): void => {
    if (refineTimer) clearTimeout(refineTimer);
    refineTimer = null;
    const waitMs = REFINE_AFTER_MS[step];
    if (waitMs == null) return;
    refineTimer = setTimeout(() => {
      encodeAgain();
      scheduleRefine(step + 1);
    }, waitMs);
  };

  /** Takes the frame over. The encoder scales it to the configured size. */
  const present = async (source: VideoFrame, nextGeometry: Geometry | null): Promise<void> => {
    let frame = source;
    try {
      const scale = Math.min(1, (settings?.maxLongEdge ?? Infinity) / Math.max(source.displayWidth, source.displayHeight));
      const width = Math.round(source.displayWidth * scale) & ~1;
      const height = Math.round(source.displayHeight * scale) & ~1;
      if (width < 2 || height < 2 || ended) return;
      lastTimestamp = Math.max(lastTimestamp + 1, Math.round(performance.now() * 1000));
      frame = new VideoFrame(source, { timestamp: lastTimestamp });
      if (!config || config.width !== width || config.height !== height) await configure(width, height);
      if (ended) return;
      geometry = nextGeometry;
      lastFrame?.close();
      lastFrame = frame.clone();
      if (config?.codec === SURFACE_STREAM_JPEG_CODEC) {
        void encodeJpeg();
        return;
      }
      if (encoder && encoder.encodeQueueSize <= MAX_QUEUED_FRAMES) encodeNow(frame);
      scheduleRefine();
    } catch (error) {
      fail(error);
    } finally {
      if (frame !== source) frame.close();
      source.close();
    }
  };

  const startTabCapture = async (start: LiveVideoEncoderStart): Promise<void> => {
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor }).MediaStreamTrackProcessor;
    if (!Processor) throw new Error("This Chromium cannot read a tab's frames.");
    drawnScale = start.layout?.drawnScale ?? 1;
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: tabConstraints(start, start.layout), audio: false });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error("The tab gave no picture.");
    tabTrack = track;
    // One buffered frame: a slow reader gets the newest, never a queue.
    const reader = new Processor({ track, maxBufferSize: 1 }).readable.getReader();
    stopCapture = () => {
      track.stop();
      void reader.cancel().catch(() => {});
    };
    if (ended) stopCapture();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      await present(drawnPart(step.value, drawnScale), null);
    }
    throw new Error("The tab's picture ended.");
  };

  const drawScreencastFrame = async (message: Uint8Array): Promise<void> => {
    let params: ScreencastMessage["params"];
    try {
      params = (JSON.parse(textDecoder.decode(message)) as ScreencastMessage).params;
    } catch {
      return;
    }
    const frameId = params?.sessionId;
    try {
      if (!params?.data || ended) return;
      const decoder = new ImageDecoder({ data: bytesFromBase64(params.data), type: "image/jpeg" });
      const { image } = await decoder.decode();
      decoder.close();
      const width = params.metadata?.deviceWidth ?? 0;
      const height = params.metadata?.deviceHeight ?? 0;
      await present(image, width > 0 && height > 0
        ? { viewportWidth: Math.round(width), viewportHeight: Math.round(height) }
        : null);
    } catch (error) {
      fail(error);
    } finally {
      if (typeof frameId === "number") post({ t: "ack", frameId });
    }
  };
  /**
   * One at a time and in order. Chromium keeps at most two unacked, so what
   * waits here is one frame, and it is drawn: it may be the last one before
   * the app goes still.
   */
  const onScreencastFrame = async (message: Uint8Array): Promise<void> => {
    if (decoding) {
      waitingMessage = message;
      return;
    }
    decoding = true;
    for (let next: Uint8Array | null = message; next; ) {
      await drawScreencastFrame(next);
      next = waitingMessage;
      waitingMessage = null;
    }
    decoding = false;
  };

  port.onmessage = (event: MessageEvent<LiveVideoEncoderCommand>) => {
    const command = event.data;
    if (ended) return;
    switch (command.t) {
      case "stop":
        end();
        port.close();
        return;
      case "start":
        if (settings) return;
        settings = command;
        if (typeof VideoEncoder !== "function") fail(new Error("This Chromium has no video encoder."));
        else if (command.source === "tab") void startTabCapture(command).catch(fail);
        return;
      case "frame":
        void onScreencastFrame(command.message);
        return;
      case "layout":
        drawnScale = command.layout.drawnScale;
        // A refused change keeps the size it had: a softer picture, not a lost one.
        if (settings) void tabTrack?.applyConstraints(tabConstraints(settings, command.layout)).catch(() => {});
        return;
      case "keyframe":
        wantsKeyframe = true;
        encodeAgain();
        return;
      case "bitrate":
        if (settings) settings.bitrateKbps = command.kbps;
        if (encoder?.state === "configured" && encoderConfig) {
          encoderConfig = { ...encoderConfig, bitrate: command.kbps * 1000 };
          encoder.configure(encoderConfig);
        }
        return;
    }
  };
}

ipcRenderer.on(LIVE_VIDEO_ENCODER_PORT_CHANNEL, (event) => {
  const port = event.ports[0];
  if (port) runEncoder(port);
});

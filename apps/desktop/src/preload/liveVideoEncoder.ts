import { ipcRenderer } from "electron";
import {
  LIVE_VIDEO_ENCODER_PORT_CHANNEL,
  readScreencastFrame,
  type LiveVideoEncoderCommand,
  type LiveVideoEncoderEvent,
  type LiveVideoEncoderStart,
  type LiveVideoTabLayout,
  type LiveVideoTabStart,
} from "../shared/liveVideoEncoderProtocol";
import { createFrameBudget } from "../shared/liveVideoFrameBudget";
import {
  LIVE_VIDEO_BITRATE_KBPS,
  LIVE_VIDEO_JPEG_MAX_FPS,
  LIVE_VIDEO_MAX_FPS,
  type LiveVideoRate,
} from "../shared/types/liveVideoBridge";
import { SURFACE_STREAM_JPEG_CODEC } from "../shared/types/surfaceStream";
import {
  allocateVideoRecord,
  encodeVideoRecord,
  VIDEO_RECORD_HEADER_BYTES,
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
/**
 * Media Foundation keeps the bit rate it started with in `variable` mode,
 * whatever `configure` asks for later. VideoToolbox follows it.
 */
const BITRATE_MODES: VideoEncoderBitrateMode[] = process.platform === "win32" ? ["constant", "variable"] : ["variable"];
/** What a frame of a moving page needs to stay readable. A low bit rate is spent on fewer frames, not on blur. */
const KBITS_PER_FRAME = 20;
const LOWEST_FPS = 10;
/** Where this machine has no H.264 encoder: whole JPEG pictures. */
const JPEG_QUALITY = 0.8;
/**
 * A picture that stopped moving was encoded at a moving picture's quality.
 * Encoding it again spends the idle link on sharp text.
 */
const REFINE_AFTER_MS = [120, 400] as const;

type MediaStreamTrackProcessorCtor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => {
  readable: ReadableStream<VideoFrame>;
};
type Geometry = { viewportWidth: number; viewportHeight: number };
type PictureConfig = { codec: string; width: number; height: number };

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

/** The rate as the encoder is told it: it shares the bits out over this many frames. */
function encoderRate({ bitrateKbps, maxFps }: LiveVideoRate): Pick<VideoEncoderConfig, "bitrate" | "framerate"> {
  return {
    bitrate: bitrateKbps * 1000,
    framerate: Math.min(maxFps, Math.max(LOWEST_FPS, Math.round(bitrateKbps / KBITS_PER_FRAME))),
  };
}

function tabConstraints(maxFps: number, layout: LiveVideoTabLayout): MediaTrackConstraints {
  return {
    frameRate: { ideal: maxFps, max: maxFps },
    width: { max: layout.maxWidth },
    height: { max: layout.maxHeight },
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

/** The full rate is a ceiling that the encoder keeps to by itself. Anything lower is what a link can carry. */
function limitFor({ bitrateKbps }: LiveVideoRate): number | null {
  return bitrateKbps < LIVE_VIDEO_BITRATE_KBPS ? bitrateKbps : null;
}

function runEncoder(port: MessagePort): void {
  let settings: LiveVideoEncoderStart | null = null;
  let encoder: VideoEncoder | null = null;
  let config: PictureConfig | null = null;
  let encoderConfig: VideoEncoderConfig | null = null;
  const budget = createFrameBudget(() => performance.now());
  let jpegCanvas: HTMLCanvasElement | null = null;
  let screencastCanvas: HTMLCanvasElement | null = null;
  let lastJpegAt = 0;
  /** The newest picture goes out when this ends. */
  let heldTimer: ReturnType<typeof setTimeout> | null = null;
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
    if (heldTimer) clearTimeout(heldTimer);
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
    post({ t: "record", bytes: encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, new TextEncoder().encode(text)) });
  };

  const postChunk = (chunk: EncodedVideoChunk): void => {
    const bytes = allocateVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, chunk.byteLength, { keyframe: chunk.type === "key" });
    chunk.copyTo(bytes.subarray(VIDEO_RECORD_HEADER_BYTES));
    budget.spent(bytes.byteLength);
    post({ t: "record", bytes });
  };

  const configure = async (width: number, height: number): Promise<void> => {
    if (!settings) return;
    announced = "";
    wantsKeyframe = true;
    const codecs = codecCandidates(width, height, LIVE_VIDEO_MAX_FPS);
    for (const { codec, bitrateMode } of BITRATE_MODES.flatMap((mode) => codecs.map((name) => ({ codec: name, bitrateMode: mode })))) {
      const candidate: VideoEncoderConfig = {
        codec,
        width,
        height,
        ...encoderRate(settings),
        bitrateMode,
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
          if (encoder === next) postChunk(chunk);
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

  /** True when the newest picture has to wait. It goes out by itself then. */
  const held = (waitMs: number): boolean => {
    if (waitMs <= 1) return false;
    heldTimer ??= setTimeout(() => {
      heldTimer = null;
      try {
        encodeAgain();
      } catch (error) {
        fail(error);
      }
    }, waitMs);
    return true;
  };

  const encodeJpeg = (): void => {
    if (!lastFrame || !config) return;
    if (held(Math.max(lastJpegAt + 1000 / LIVE_VIDEO_JPEG_MAX_FPS - performance.now(), budget.waitMs()))) return;
    lastJpegAt = performance.now();
    const { width, height } = config;
    jpegCanvas ??= document.createElement("canvas");
    if (jpegCanvas.width !== width || jpegCanvas.height !== height) Object.assign(jpegCanvas, { width, height });
    jpegCanvas.getContext("2d")?.drawImage(lastFrame, 0, 0, width, height);
    // `toBlob` and `convertToBlob` wait for an idle moment, which a window that
    // is never shown gets once a second. This takes a few milliseconds.
    const dataUrl = jpegCanvas.toDataURL("image/jpeg", JPEG_QUALITY);
    const bytes = encodeVideoRecord(VIDEO_RECORD_TYPE_ACCESS_UNIT, bytesFromBase64(dataUrl.slice(dataUrl.indexOf(",") + 1)), { keyframe: true });
    budget.spent(bytes.byteLength);
    announce();
    post({ t: "record", bytes });
  };

  const encodeNow = (frame: VideoFrame): void => {
    if (!encoder || encoder.state !== "configured") return;
    announce();
    encoder.encode(frame, { keyFrame: wantsKeyframe });
    wantsKeyframe = false;
  };
  /** A keyframe never waits: a viewer has no picture without it. */
  const waitsForRate = (): boolean => !wantsKeyframe && held(budget.waitMs());

  /** Encode the picture on screen again: for a new viewer, for sharper text, or because it had to wait. */
  const encodeAgain = (): void => {
    if (!lastFrame) return;
    if (config?.codec === SURFACE_STREAM_JPEG_CODEC) {
      encodeJpeg();
      return;
    }
    if (!encoder || encoder.encodeQueueSize > 0 || waitsForRate()) return;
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
        encodeJpeg();
        return;
      }
      if (encoder && encoder.encodeQueueSize <= MAX_QUEUED_FRAMES && !waitsForRate()) encodeNow(frame);
      scheduleRefine();
    } catch (error) {
      fail(error);
    } finally {
      if (frame !== source) frame.close();
      source.close();
    }
  };

  const startTabCapture = async (start: LiveVideoTabStart): Promise<void> => {
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor }).MediaStreamTrackProcessor;
    if (!Processor) throw new Error("This Chromium cannot read a tab's frames.");
    drawnScale = start.layout.drawnScale;
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: tabConstraints(start.maxFps, start.layout), audio: false });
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

  /**
   * A JPEG's colours are full range. Media Foundation marks that video limited
   * range without converting it, and every dark colour comes out near black.
   * A canvas gives it the colours that it does convert. Takes the image over.
   */
  const inVideoColours = (image: VideoFrame): VideoFrame => {
    const { displayWidth: width, displayHeight: height } = image;
    screencastCanvas ??= document.createElement("canvas");
    if (screencastCanvas.width !== width || screencastCanvas.height !== height) Object.assign(screencastCanvas, { width, height });
    const context = screencastCanvas.getContext("2d", { alpha: false });
    if (!context) return image;
    context.drawImage(image, 0, 0);
    image.close();
    return new VideoFrame(screencastCanvas, { timestamp: 0 });
  };

  const drawScreencastFrame = async (message: Uint8Array): Promise<void> => {
    const frame = readScreencastFrame(textDecoder.decode(message));
    if (!frame) return;
    try {
      if (ended) return;
      const decoder = new ImageDecoder({ data: bytesFromBase64(frame.data), type: "image/jpeg" });
      const { image } = await decoder.decode();
      decoder.close();
      const { viewportWidth, viewportHeight } = frame;
      await present(inVideoColours(image), viewportWidth && viewportHeight ? { viewportWidth, viewportHeight } : null);
    } catch (error) {
      fail(error);
    } finally {
      post({ t: "ack", frameId: frame.frameId });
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
        budget.limit(limitFor(command));
        if (typeof VideoEncoder !== "function") fail(new Error("This Chromium has no video encoder."));
        else if (command.source === "tab") void startTabCapture(command).catch(fail);
        return;
      case "frame":
        void onScreencastFrame(command.message);
        return;
      case "layout":
        drawnScale = command.layout.drawnScale;
        // A refused change keeps the size it had: a softer picture, not a lost one.
        if (settings) void tabTrack?.applyConstraints(tabConstraints(settings.maxFps, command.layout)).catch(() => {});
        return;
      case "keyframe":
        wantsKeyframe = true;
        encodeAgain();
        return;
      case "rate": {
        if (!settings) return;
        const { bitrateKbps, maxFps } = command;
        settings = { ...settings, bitrateKbps, maxFps };
        budget.limit(limitFor(command));
        if (encoder?.state === "configured" && encoderConfig) {
          encoderConfig = { ...encoderConfig, ...encoderRate(command) };
          encoder.configure(encoderConfig);
        }
        return;
      }
    }
  };
}

ipcRenderer.on(LIVE_VIDEO_ENCODER_PORT_CHANNEL, (event) => {
  const port = event.ports[0];
  if (port) runEncoder(port);
});

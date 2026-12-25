/**
 * An emulator's live picture and input: one scrcpy run per emulator, served
 * to any number of viewers.
 *
 * `startStream` pushes and starts the pinned scrcpy server (`scrcpyServer.ts`),
 * turns its packets into video records (`scrcpyVideo.ts`), and serves them on
 * the loopback stream server (`androidStreamServer.ts`). Touch, keys and text
 * go back through the same run's control socket (`scrcpyControl.ts`).
 *
 * Streams are keyed by adb serial (`emulator-5554`). The owning service maps a
 * lane to its emulator's serial and passes the lane id through for `status`.
 *
 * A run that ends on its own (the server crashed, the emulator restarted its
 * system UI) is restarted on the same transport, so a viewer keeps its URL and
 * picks up the new run's keyframe. After `MAX_RESTARTS` inside
 * `RESTART_WINDOW_MS` it stays down and `status` reports why.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { terminateProcessTree } from "../shared/processExecution";
import { jpegDimensions } from "../shared/imageDimensions";
import { resolveExecutableFromKnownLocations } from "../ai/cliExecutableResolver";
import type { Logger } from "../logging/logger";
import { carryExpected, markExpected } from "../../../shared/expectedError";
import { getErrorMessage } from "../shared/utils";
import type {
  AndroidEmulatorErrorCode,
  AndroidHardwareKey,
  AndroidStreamStatus,
  AndroidStreamTransport,
  AndroidTouchEvent,
} from "../../../shared/types/androidEmulator";
import { runAdb, runAdbText } from "./adb";
import { parseWmSize } from "./androidDeviceShell";
import { AndroidEmulatorFailure } from "./androidEmulatorErrors";
import { createAndroidStreamServer, type AndroidStreamServer } from "./androidStreamServer";
import {
  encodeHardwareKeyPress,
  encodeKeyCombo,
  encodeKeycodeSequence,
  encodeInjectText,
  encodeInjectTouch,
  encodeResetVideo,
  SCRCPY_POINTER_ID_GENERIC_FINGER,
} from "./scrcpyControl";
import { startScrcpySession, type ScrcpySession, type ScrcpySessionEnd } from "./scrcpyServer";
import { createScrcpyRecordBuilder, type ScrcpyVideoPacket } from "./scrcpyVideo";

/*
 * Encoder defaults, measured on the Windows emulator (API 36, 4 vCPUs). The
 * emulator has only a software H.264 encoder, so the picture's size and bit
 * rate set the frame rate while the screen moves: 720x1600 at 8 Mbps gave
 * 15-27 fps, 576x1280 at 4 Mbps 29-52 fps, 464x1024 35-55. With scrcpy
 * v5.0.1, 1024 averaged 39 fps (52 max) against 23-36 at 1280. One setting
 * serves every view, so the panel and the larger view never restart the
 * encoder. The server sets real-time priority and one-frame latency itself
 * (scrcpy 4.0 and later).
 */
export const ANDROID_STREAM_DEFAULTS = {
  /** Longest side of the encoded picture (464x1024 for a 1080x2400 phone). */
  maxSize: 1024,
  bitRate: 4_000_000,
  maxFps: 60,
} as const;
/** How long a start waits for the first config record. */
const FIRST_CONFIG_TIMEOUT_MS = 20_000;
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 60_000;
const RESTART_BACKOFF_MS = 500;
/** How long a touch waits for a new session's first config; adb input takes it after that. */
const TOUCH_READY_TIMEOUT_MS = 5_000;

class AndroidStreamError extends Error {
  constructor(
    readonly code: AndroidEmulatorErrorCode,
    message: string,
    readonly serverLog: string[] = [],
  ) {
    super(message);
    this.name = "AndroidStreamError";
  }
}

/** Rethrows a stream's refusal as the service's coded one; anything else as it is. */
export function asStreamFailure(error: unknown): never {
  if (error instanceof AndroidStreamError) {
    // The code's own kind wins; a stream code with none (ANDROID_STREAM_FAILED)
    // keeps the kind the scrcpy step marked (a device that never opened its
    // socket is the device's state), so the rewrap does not report it.
    const failure = new AndroidEmulatorFailure(error.code, error.message);
    throw failure.adeExpected ? failure : carryExpected(error, failure);
  }
  throw error;
}

export type AndroidStreamStartArgs = {
  adbPath: string;
  serial: string;
  /** The bundled jar; `resolveScrcpyServerJarPath` gives it. */
  serverJarPath: string;
  laneId?: string | null;
  maxSize?: number;
  bitRate?: number;
  maxFps?: number;
  /** scrcpy `video_codec_options` (`key[:type]=value,…`); none by default. */
  codecOptions?: string | null;
  videoEncoder?: string | null;
  logger?: Logger | null;
};

/** One finger of a live gesture. The point is a fraction of the video frame. */
export type AndroidLiveFinger = { action: "down" | "move" | "up"; slot: 0 | 1; x: number; y: number };

/**
 * The live fingers' pointer ids. The server takes any id, so these stay clear
 * of a browser's or a phone's own (0 and up) and of scrcpy's special ones.
 */
const LIVE_POINTER_IDS = [-101n, -102n] as const;

const DECODER_IDLE_TIMEOUT_MS = 60_000;
const HASH_FRAME_WIDTH = 160;
const HASH_FRAME_HEIGHT = 320;
const HASH_FRAME_BYTES = HASH_FRAME_WIDTH * HASH_FRAME_HEIGHT;
const RESET_VIDEO_DEBOUNCE_MS = 250;

type DecodedPacket<T> = {
  value: T;
  frameSeq: number;
  capturedAtMs: number;
  arrivedAtPerf: number;
};

type H264PipeDecoderSpec<T> = {
  binary: string;
  ffmpegArgs: string[];
  maxPendingBytes: number;
  defaultWaitAfterInputMs: number;
  logEvent: string;
  label: string;
  logger: Logger | null;
  ended: () => void;
  extract: (pending: Buffer, emit: (value: T) => void) => Buffer;
};

/**
 * Shared low-delay H.264 stdin->stdout ffmpeg pipe decoder used by both
 * `previewDecoder` (JPEG frames) and `hashDecoder` (status-bar-masked raw
 * grayscale hashes). Uses only stdin/stdout pipes so it runs identically on
 * macOS, Windows, and Linux.
 */
function createH264PipeDecoder<T>(spec: H264PipeDecoderSpec<T>) {
  const child = spawn(spec.binary, spec.ffmpegArgs, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let latest: DecodedPacket<T> | null = null;
  // Each non-config H.264 access unit records its ingress time and monotonic
  // device videoFrameSeq. ffmpeg emits one output unit per decoded access unit
  // in passthrough mode, keeping frameSeq consistent across decoders.
  const arrivals: Array<{ at: number; seq: number }> = [];
  let inputAtPerf = 0;
  let needKeyframe = true;
  let submitted = 0;
  let decoded = 0;
  let discardThrough = 0;
  let pending: Buffer = Buffer.alloc(0);
  let stopped = false;
  let idle: NodeJS.Timeout | undefined;
  const readers = new Set<(frame: DecodedPacket<T> | null) => void>();
  const reset = () => {
    // Keep `pending` untouched so fixed-size rawvideo framing never loses byte
    // alignment mid-frame; stale outputs are skipped via `discardThrough`.
    latest = null;
    discardThrough = submitted;
  };
  const markInput = () => {
    inputAtPerf = performance.now();
  };
  const stop = (error?: Error) => {
    if (stopped) return;
    stopped = true;
    if (error) spec.logger?.warn(spec.logEvent, { error: error.message });
    clearTimeout(idle);
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && !child.killed) terminateProcessTree(child);
    for (const resolve of [...readers]) resolve(null);
    readers.clear();
    spec.ended();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.once("close", () => stop());
  child.stdout.on("data", (data: Buffer) => {
    pending = pending.length === 0 ? data : Buffer.concat([pending, data]);
    if (pending.length > spec.maxPendingBytes) return stop(new Error(`Oversized ${spec.label} buffer`));
    pending = spec.extract(pending, (value) => {
      const arrival = arrivals.shift();
      const nowPerf = performance.now();
      if (++decoded <= discardThrough || arrival === undefined) return;
      const packet: DecodedPacket<T> = {
        value,
        frameSeq: arrival.seq,
        capturedAtMs: Math.round(Date.now() - Math.max(0, nowPerf - arrival.at)),
        arrivedAtPerf: arrival.at,
      };
      latest = packet;
      for (const resolve of [...readers]) resolve(packet);
    });
  });
  // AUD terminates the last access unit even when the emulator goes still.
  const delimiter = Buffer.from([0, 0, 0, 1, 9, 0xf0]);
  const bumpIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(stop, DECODER_IDLE_TIMEOUT_MS);
    idle.unref();
  };
  return {
    stop,
    invalidate: reset,
    markInput,
    push(packet: ScrcpyVideoPacket, videoSeq: number) {
      if (stopped) return;
      if (packet.config) {
        reset();
        needKeyframe = true;
      } else {
        // A decoder joining mid-GOP drops leading deltas. Counting them
        // would date all subsequent frames against the wrong packets.
        if (needKeyframe && !packet.keyframe) return;
        needKeyframe = false;
        if (arrivals.length >= 60) return stop(new Error(`${spec.label} stopped producing frames`));
        arrivals.push({ at: performance.now(), seq: videoSeq });
        submitted++;
      }
      if (child.stdin.writableLength > 2 * 1024 * 1024) return stop(new Error(`${spec.label} fell behind`));
      child.stdin.write(packet.data);
      if (!packet.config) child.stdin.write(delimiter);
    },
    read(timeout: number, refresh?: () => void, options?: { waitAfterInputMs?: number }): Promise<DecodedPacket<T> | null> {
      if (stopped) return Promise.resolve(null);
      bumpIdle();
      // Static scrcpy screens emit no H.264 packets until pixels change: keep
      // reusing `latest` directly without restarting MediaCodec.
      if (latest && latest.arrivedAtPerf >= inputAtPerf) {
        return Promise.resolve(latest);
      }
      // After an input, wait briefly for a post-input delta. Ignore in-flight
      // pre-input frames; if no post-input frame arrives, return the current
      // frame cleanly without triggering an expensive encoder reset.
      if (latest) {
        const waitMs = Math.min(timeout, Math.max(0, options?.waitAfterInputMs ?? spec.defaultWaitAfterInputMs));
        if (waitMs <= 0) return Promise.resolve(latest);
        const inputCutoff = inputAtPerf;
        return new Promise((resolve) => {
          const done = (value: DecodedPacket<T> | null) => {
            if (value && value.arrivedAtPerf < inputCutoff) return;
            readers.delete(done);
            clearTimeout(timer);
            resolve(stopped ? null : (value ?? latest));
          };
          const timer = setTimeout(() => {
            readers.delete(done);
            resolve(stopped ? null : latest);
          }, waitMs);
          timer.unref?.();
          readers.add(done);
        });
      }
      if (!readers.size) refresh?.();
      return new Promise((resolve) => {
        const done = (value: DecodedPacket<T> | null) => {
          readers.delete(done);
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => done(null), timeout);
        timer.unref?.();
        readers.add(done);
      });
    },
    waitForNext(afterSeq: number, timeout: number): Promise<DecodedPacket<T> | null> {
      if (stopped) return Promise.resolve(null);
      bumpIdle();
      if (latest && latest.frameSeq > afterSeq) return Promise.resolve(latest);
      if (timeout <= 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        const done = (value: DecodedPacket<T> | null) => {
          if (value && value.frameSeq <= afterSeq) return;
          readers.delete(done);
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => {
          readers.delete(done);
          resolve(null);
        }, timeout);
        timer.unref?.();
        readers.add(done);
      });
    },
  };
}

// A decoder belongs to a single scrcpy session and only exists during a
// burst of agent reads. Never backpressure the control or recording sockets.
function previewDecoder(binary: string, logger: Logger | null, ended: () => void, display: { width: number; height: number }) {
  // Scale in the decoder so a point on the JPEG always names a device
  // pixel. scrcpy turns the video with the display.
  const long = Math.max(display.width, display.height);
  const short = Math.min(display.width, display.height);
  const scale = `scale=w='if(gt(iw,ih),${long},${short})':h='if(gt(iw,ih),${short},${long})':flags=fast_bilinear`;
  const eoi = Buffer.from([0xff, 0xd9]);
  return createH264PipeDecoder<Buffer>({
    binary,
    ffmpegArgs: [
      "-nostdin", "-loglevel", "error", "-protocol_whitelist", "pipe", "-threads", "1",
      "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1",
      "-f", "h264", "-i", "pipe:0", "-an", "-threads", "1", "-fps_mode", "passthrough",
      "-vf", scale, "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1",
    ],
    maxPendingBytes: 8 * 1024 * 1024,
    defaultWaitAfterInputMs: 80,
    logEvent: "android.preview_decoder_failed",
    label: "Preview decoder",
    logger,
    ended,
    extract: (pending, emit) => {
      let rest = pending;
      for (let end = rest.indexOf(eoi); end !== -1; end = rest.indexOf(eoi)) {
        emit(Buffer.from(rest.subarray(0, end + 2)));
        rest = rest.subarray(end + 2);
      }
      return rest;
    },
  });
}

/**
 * Lightweight status-bar-masked frame hasher over the live scrcpy H.264 stream.
 * Crops the top 6% status bar (clock/battery/signal) and downscales to a fixed
 * 160x320 grayscale frame (51,200 bytes) for sub-millisecond SHA-256 hashing.
 */
function hashDecoder(binary: string, logger: Logger | null, ended: () => void) {
  const filter = `crop=iw:ih-ceil(ih*0.06):0:ceil(ih*0.06),scale=${HASH_FRAME_WIDTH}:${HASH_FRAME_HEIGHT}:flags=fast_bilinear,format=gray`;
  return createH264PipeDecoder<string>({
    binary,
    ffmpegArgs: [
      "-nostdin", "-loglevel", "error", "-protocol_whitelist", "pipe", "-threads", "1",
      "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1",
      "-f", "h264", "-i", "pipe:0", "-an", "-threads", "1", "-fps_mode", "passthrough",
      "-vf", filter, "-f", "rawvideo", "pipe:1",
    ],
    maxPendingBytes: 4 * 1024 * 1024,
    defaultWaitAfterInputMs: 60,
    logEvent: "android.hash_decoder_failed",
    label: "Hash decoder",
    logger,
    ended,
    extract: (pending, emit) => {
      let rest = pending;
      while (rest.length >= HASH_FRAME_BYTES) {
        const frame = rest.subarray(0, HASH_FRAME_BYTES);
        rest = rest.subarray(HASH_FRAME_BYTES);
        emit(createHash("sha256").update(frame).digest("hex"));
      }
      return rest;
    },
  });
}

type DeviceStream = {
  preview?: ReturnType<typeof previewDecoder>;
  hasher?: ReturnType<typeof hashDecoder>;
  videoFrameSeq: number;
  lastResetVideoAt: number;
  args: AndroidStreamStartArgs;
  session: ScrcpySession | null;
  builder: ReturnType<typeof createScrcpyRecordBuilder>;
  /** The display's size in its natural orientation, from `wm size`. */
  displaySize: { width: number; height: number } | null;
  displayRevision: number;
  displayRead?: Promise<void>;
  starting: Promise<AndroidStreamTransport> | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  restarts: number[];
  stopped: boolean;
  /** Set when the run is down for good. */
  failure: AndroidStreamError | null;
  firstConfig: { promise: Promise<void>; resolve: () => void };
  lastEnd: ScrcpySessionEnd | null;
  /** The session has not sent its first config yet. */
  awaitingConfig: boolean;
  /** Settles when this session sends its first config, or ends without one. */
  sessionConfig: { promise: Promise<void>; resolve: () => void };
  /** Where each live finger of this session is down, by slot, as fractions of the frame. */
  liveFingers: Map<0 | 1, { x: number; y: number }>;
  /** The last config packet, so a tap that joins mid-stream knows the SPS and PPS. */
  lastConfigPacket: ScrcpyVideoPacket | null;
  /** Readers of the raw packets (a recording). Kept across a session restart. */
  packetTaps: Set<(packet: ScrcpyVideoPacket) => void>;
  /** A bit rate change in flight (`recap`), so two changes run one after the other. */
  recapping: Promise<boolean> | null;
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function serverLogOf(error: unknown): string[] {
  return error instanceof Error && "serverLog" in error ? (error as { serverLog: string[] }).serverLog : [];
}

/**
 * Every emulator stream of one process, and the one loopback server they
 * share. Each process builds one (`main.ts`, `bootstrap.ts`) and gives it to
 * every emulator service it builds. A service holds it with `retain`; when the
 * last holder lets go, every stream and the server stop.
 */
export function createAndroidStreamHub() {
  const devices = new Map<string, DeviceStream>();
  let streamServer: AndroidStreamServer | null = null;
  let serverLogger: Logger | null = null;
  let holders = 0;

  const ensureStreamServer = (logger: Logger | null): AndroidStreamServer => {
    serverLogger ??= logger;
    streamServer ??= createAndroidStreamServer({
      logger: serverLogger,
      requestKeyframe: (serial) => {
        const device = devices.get(serial);
        const control = device?.session?.control;
        // A new session opens with a keyframe: a reset before it is a second restart.
        if (!device || device.awaitingConfig || !control?.isOpen()) return;
        void control.send([encodeResetVideo()]).catch(() => undefined);
      },
    });
    return streamServer;
  };

  const transportOf = (device: DeviceStream): AndroidStreamTransport | null => {
    const transport = streamServer?.getTransport(device.args.serial);
    const config = device.builder.currentConfig();
    if (!transport || !config) return null;
    return { url: transport.url, token: transport.token, codec: config.codec, width: config.width, height: config.height };
  };

  // A fold can change both the display and the encoder. Invalidate pending
  // reads immediately. An older wm response must never undo a newer fold.
  const setDisplay = (device: DeviceStream, size: DeviceStream["displaySize"]) => {
    device.preview?.stop();
    device.hasher?.stop();
    device.displaySize = size;
    device.displayRead = undefined;
    return ++device.displayRevision;
  };
  const requestResetVideo = (device: DeviceStream, onError?: (error: Error) => void) => {
    const now = performance.now();
    if (now - device.lastResetVideoAt < RESET_VIDEO_DEBOUNCE_MS) return;
    device.lastResetVideoAt = now;
    void device.session?.control.send([encodeResetVideo()]).catch((error) => {
      if (onError) onError(error instanceof Error ? error : new Error(String(error)));
    });
  };
  const markStreamInput = (device: DeviceStream) => {
    device.preview?.markInput();
    device.hasher?.markInput();
  };
  const refreshDisplay = (device: DeviceStream) => {
    const revision = setDisplay(device, null);
    const { serial, adbPath } = device.args;
    device.displayRead = runAdbText(adbPath, ["shell", "wm", "size"], { serial, timeoutMs: 10_000 })
      .catch(() => "")
      .then((text) => {
        if (revision !== device.displayRevision || devices.get(serial) !== device) return;
        device.displaySize = parseWmSize(text);
        device.displayRead = undefined;
      });
    return device.displayRead;
  };

  /**
   * The video size a touch may name now. A new scrcpy server has no map from
   * video to display until its capture starts, and it injects a touch that
   * comes earlier at its raw video pixels (0.43 of the way down a 1080x2400
   * phone). The first config packet proves the capture runs, so the size kept
   * from the session before it does not count until then.
   */
  const touchVideo = (device: DeviceStream) =>
    device.session && !device.awaitingConfig ? device.builder.currentConfig() : null;

  const waitForTouchVideo = async (device: DeviceStream): Promise<void> => {
    if (!device.session || !device.awaitingConfig) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      device.sessionConfig.promise,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, TOUCH_READY_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
  };

  // Frames and touches must agree on the same device-to-video transform.
  // wm can switch screens before scrcpy. Allow encoder block rounding only.
  const geometry = (device: DeviceStream) => {
    const display = device.displaySize;
    const video = touchVideo(device);
    if (!display || !video || !(display.width > 0 && display.height > 0)) return null;
    const long = Math.max(display.width, display.height);
    const short = Math.min(display.width, display.height);
    const videoShort = Math.min(video.width, video.height);
    const videoLong = Math.max(video.width, video.height);
    if (Math.abs(videoShort - videoLong * short / long) > 16) return null;
    return video.width > video.height
      ? { video, width: long, height: short }
      : { video, width: short, height: long };
  };

  const sendFingers = (
    control: ScrcpySession["control"],
    video: { width: number; height: number },
    fingers: readonly AndroidLiveFinger[],
  ): Promise<void> => control.send(fingers.map((finger) => encodeInjectTouch({
    action: finger.action,
    pointerId: LIVE_POINTER_IDS[finger.slot],
    x: Math.min(video.width - 1, finger.x * video.width),
    y: Math.min(video.height - 1, finger.y * video.height),
    videoWidth: video.width,
    videoHeight: video.height,
  })));

  /**
   * Ends the session on purpose. A live finger comes up first: Android keeps an
   * injected finger down after the server that put it there is gone.
   */
  const endSession = async (device: DeviceStream): Promise<void> => {
    const { session } = device;
    device.session = null;
    device.sessionConfig.resolve();
    const video = device.builder.currentConfig();
    const fingers = [...device.liveFingers].map(([slot, at]) => ({ action: "up" as const, slot, ...at }));
    device.liveFingers.clear();
    if (!session) return;
    if (video && fingers.length > 0) await sendFingers(session.control, video, fingers).catch(() => undefined);
    await session.stop();
  };

  const openSession = async (device: DeviceStream): Promise<void> => {
    const { args } = device;
    const server = ensureStreamServer(args.logger ?? null);
    device.awaitingConfig = true;
    device.sessionConfig = deferred();
    const session = await startScrcpySession(
      {
        adbPath: args.adbPath,
        serial: args.serial,
        serverJarPath: args.serverJarPath,
        maxSize: args.maxSize ?? ANDROID_STREAM_DEFAULTS.maxSize,
        videoBitRate: args.bitRate ?? ANDROID_STREAM_DEFAULTS.bitRate,
        maxFps: args.maxFps ?? ANDROID_STREAM_DEFAULTS.maxFps,
        codecOptions: args.codecOptions ?? null,
        videoEncoder: args.videoEncoder ?? null,
        logger: args.logger ?? null,
      },
      {
        onPacket: (packet) => {
          if (devices.get(args.serial) !== device) return;
          if (packet.config) device.lastConfigPacket = packet;
          else device.videoFrameSeq += 1;
          device.preview?.push(packet, device.videoFrameSeq);
          device.hasher?.push(packet, device.videoFrameSeq);
          for (const tap of device.packetTaps) {
            try {
              tap(packet);
            } catch (error) {
              args.logger?.warn("android.stream_tap_failed", { serial: args.serial, error: getErrorMessage(error) });
            }
          }
          const previous = device.builder.currentConfig();
          let outputs;
          try {
            outputs = device.builder.push(packet);
          } catch (error) {
            server.recordError(args.serial, getErrorMessage(error));
            return;
          }
          // The builder answers a config that did not change with nothing, so
          // the packet itself says the session is up.
          if (packet.config) {
            device.awaitingConfig = false;
            device.sessionConfig.resolve();
          }
          for (const output of outputs) {
            server.publish(args.serial, output);
            if (output.kind === "config") {
              if (previous && (previous.width !== output.width || previous.height !== output.height)) {
                void refreshDisplay(device);
              }
              device.firstConfig.resolve();
            }
          }
        },
        onEnd: (end) => handleSessionEnd(device, end),
      },
    );
    if (device.stopped || devices.get(args.serial) !== device) {
      await session.stop();
      return;
    }
    device.session = session;
  };

  const handleSessionEnd = (device: DeviceStream, end: ScrcpySessionEnd): void => {
    device.preview?.stop();
    device.hasher?.stop();
    device.lastEnd = end;
    device.session = null;
    device.sessionConfig.resolve();
    if (device.liveFingers.size > 0) {
      // The server died with a finger down, and Android keeps it there. The
      // next server cannot lift it, because it did not put it there.
      device.liveFingers.clear();
      const { adbPath, serial, logger } = device.args;
      runAdb(adbPath, ["shell", "input", "motionevent", "CANCEL", "0", "0"], { serial, timeoutMs: 5_000 })
        .catch((error) => logger?.warn("android.live_finger_left_down", { serial, error: getErrorMessage(error) }));
    }
    if (end.reason === "stopped" || device.stopped || devices.get(device.args.serial) !== device) return;
    const server = streamServer;
    server?.recordError(device.args.serial, end.message ?? end.reason);
    const at = Date.now();
    device.restarts = device.restarts.filter((when) => at - when < RESTART_WINDOW_MS);
    if (device.restarts.length >= MAX_RESTARTS) {
      device.failure = new AndroidStreamError(
        "ANDROID_STREAM_FAILED",
        `The emulator's video stopped ${MAX_RESTARTS + 1} times in a minute: ${end.message ?? end.reason}`,
        end.serverLog,
      );
      device.args.logger?.warn("android.stream_gave_up", { serial: device.args.serial, reason: end.reason, message: end.message });
      server?.stop(device.args.serial);
      return;
    }
    device.restarts.push(at);
    const backoff = RESTART_BACKOFF_MS * device.restarts.length;
    device.args.logger?.info("android.stream_restarting", { serial: device.args.serial, reason: end.reason, backoffMs: backoff });
    device.restartTimer = setTimeout(() => {
      device.restartTimer = null;
      if (device.stopped) return;
      openSession(device).catch((error: unknown) => {
        handleSessionEnd(device, {
          reason: "server-exited",
          message: getErrorMessage(error),
          serverLog: serverLogOf(error),
        });
      });
    }, backoff);
  };

  /** Stops the emulator's stream: ends the server, removes the forward, closes every viewer. */
  const stopStream = async (serial: string): Promise<void> => {
    const device = devices.get(serial);
    if (!device) return;
    devices.delete(serial);
    device.preview?.stop();
    device.hasher?.stop();
    device.stopped = true;
    // A start still waiting for its first picture fails now, not at its timeout.
    device.firstConfig.resolve();
    if (device.restartTimer) clearTimeout(device.restartTimer);
    device.restartTimer = null;
    streamServer?.stop(serial);
    await endSession(device);
  };

  /** Stops every stream and the loopback server. */
  const stopAllStreams = async (): Promise<void> => {
    await Promise.all([...devices.keys()].map((serial) => stopStream(serial)));
    streamServer?.dispose();
    streamServer = null;
    serverLogger = null;
  };

  const runningDevice = (serial: string): { device: DeviceStream; session: ScrcpySession } => {
    const device = devices.get(serial);
    if (device?.failure) throw device.failure;
    const session = device?.session;
    if (!device || !session || !session.control.isOpen()) {
      const restarting = Boolean(device && !device.stopped && (device.restartTimer || device.lastEnd));
      throw new AndroidStreamError(
        "ANDROID_NOT_RUNNING",
        restarting
          ? `The stream for ${serial} is restarting (${device?.lastEnd?.message ?? "the server stopped"}).`
          : `No stream is running for ${serial}.`,
      );
    }
    return { device, session };
  };

  /** The running session and the transform its touches use, once both are known. */
  const touchTarget = async (serial: string) => {
    const { device, session } = runningDevice(serial);
    const assertSame = (same: boolean) => {
      if (same && devices.get(serial) === device && device.session === session) return;
      throw new AndroidStreamError("ANDROID_STREAM_FAILED", "The display changed while preparing the touch.");
    };
    await waitForTouchVideo(device);
    assertSame(true);
    if (device.displayRead) {
      const revision = device.displayRevision;
      await device.displayRead;
      assertSame(revision === device.displayRevision);
    }
    const screen = geometry(device);
    if (!screen) throw new AndroidStreamError("ANDROID_STREAM_FAILED", "Touch needs matching display and video dimensions.");
    markStreamInput(device);
    return { device, session, screen };
  };

  /** One touch message: device pixels in, video pixels with the video size out. */
  const touchMessage = (screen: NonNullable<ReturnType<typeof geometry>>, event: AndroidTouchEvent): Buffer => {
    const { video, width, height } = screen;
    return encodeInjectTouch({
      action: event.action,
      pointerId: typeof event.pointerId === "number" && event.pointerId >= 0
        ? BigInt(Math.trunc(event.pointerId))
        : SCRCPY_POINTER_ID_GENERIC_FINGER,
      x: Math.min(video.width - 1, Math.max(0, event.x * video.width / width)),
      y: Math.min(video.height - 1, Math.max(0, event.y * video.height / height)),
      videoWidth: video.width,
      videoHeight: video.height,
    });
  };

  return {
    /**
     * Holds the hub for one service. The returned call lets go; the last one
     * to let go stops every stream and the loopback server.
     */
    retain(): () => Promise<void> {
      holders += 1;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        holders -= 1;
        if (holders === 0) await stopAllStreams();
      };
    },

    /**
     * Starts the emulator's stream, or returns the one already running. Resolves
     * once the first config record exists, so the transport names the codec and
     * the size.
     */
    async startStream(args: AndroidStreamStartArgs): Promise<AndroidStreamTransport> {
      const existing = devices.get(args.serial);
      if (existing && !existing.stopped && !existing.failure) {
        if (existing.starting) return existing.starting;
        const transport = transportOf(existing);
        if (transport) return transport;
      }
      if (existing) await stopStream(args.serial);

      const device: DeviceStream = {
        args,
        videoFrameSeq: 0,
        lastResetVideoAt: 0,
        session: null,
        builder: createScrcpyRecordBuilder(),
        displaySize: null,
        displayRevision: 0,
        starting: null,
        restartTimer: null,
        restarts: [],
        stopped: false,
        failure: null,
        firstConfig: deferred(),
        lastEnd: null,
        awaitingConfig: true,
        sessionConfig: deferred(),
        liveFingers: new Map(),
        lastConfigPacket: null,
        // A stream that failed and starts again keeps its taps: a recording
        // on it goes on with the new stream's packets.
        packetTaps: existing?.packetTaps ?? new Set(),
        recapping: null,
      };
      devices.set(args.serial, device);
      const server = ensureStreamServer(args.logger ?? null);

      device.starting = (async () => {
        try {
          await server.start(args.serial);
          await refreshDisplay(device);
          await openSession(device);
          let timer: ReturnType<typeof setTimeout> | null = null;
          const timedOut = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), FIRST_CONFIG_TIMEOUT_MS);
          });
          const result = await Promise.race([device.firstConfig.promise.then(() => "config" as const), timedOut]);
          if (timer) clearTimeout(timer);
          if (device.stopped) {
            // Not `ANDROID_NOT_RUNNING`: the device runs, so a viewer that still wants it asks again.
            throw markExpected(new AndroidStreamError("ANDROID_STREAM_FAILED", "The stream was stopped while it was starting."), "user");
          }
          if (result === "timeout") {
            throw new AndroidStreamError("ANDROID_STREAM_FAILED", `The emulator sent no video within ${FIRST_CONFIG_TIMEOUT_MS / 1000} s.`);
          }
          const transport = transportOf(device);
          if (!transport) throw new AndroidStreamError("ANDROID_STREAM_FAILED", "The emulator's stream stopped while it was starting.");
          return transport;
        } catch (error) {
          if (devices.get(args.serial) === device) await stopStream(args.serial);
          if (error instanceof AndroidStreamError) throw error;
          throw carryExpected(error, new AndroidStreamError("ANDROID_STREAM_FAILED", getErrorMessage(error), serverLogOf(error)));
        } finally {
          device.starting = null;
        }
      })();
      return device.starting;
    },

    stopStream,

    /**
     * Gives the running stream a new bit rate (`null` puts the default back).
     * scrcpy cannot change its encoder's rate while it runs, so this ends
     * the session and opens a new one on the same transport: every viewer
     * keeps its URL and gets the new run's config and keyframe after a short
     * gap. It never starts a stream. Answers false when no stream runs.
     */
    async recap(serial: string, bitRate: number | null): Promise<boolean> {
      const device = devices.get(serial);
      if (!device || device.stopped || device.failure) return false;
      if (device.starting) await device.starting.catch(() => undefined);
      const wanted = bitRate ?? undefined;
      const previous = device.recapping ?? Promise.resolve();
      const run = previous.then(async () => {
        if (device.stopped || devices.get(serial) !== device) return false;
        if ((device.args.bitRate ?? ANDROID_STREAM_DEFAULTS.bitRate) === (wanted ?? ANDROID_STREAM_DEFAULTS.bitRate)) {
          return true;
        }
        device.preview?.stop();
        device.hasher?.stop();
        device.args = { ...device.args, bitRate: wanted };
        // A planned stop: `handleSessionEnd` sees "stopped" and does not restart it.
        await endSession(device);
        if (device.stopped || devices.get(serial) !== device) return false;
        await openSession(device);
        device.args.logger?.info("android.stream_recapped", { serial, bitRate: wanted ?? ANDROID_STREAM_DEFAULTS.bitRate });
        return true;
      });
      const tracked: Promise<boolean> = run.catch(() => false).finally(() => {
        if (device.recapping === tracked) device.recapping = null;
      });
      device.recapping = tracked;
      try {
        return await run;
      } catch (error) {
        // The new session did not open: treat it like a crash, which restarts it.
        handleSessionEnd(device, { reason: "server-exited", message: getErrorMessage(error), serverLog: serverLogOf(error) });
        return false;
      }
    },

    /**
     * Hands every raw packet of the running stream to `tap` (a recording), first
     * the last config packet, then a fresh keyframe (asked for here). Returns
     * the call that stops it. The tap ends with the stream (`stopStream`).
     */
    subscribePackets(serial: string, tap: (packet: ScrcpyVideoPacket) => void): () => void {
      const { device, session } = runningDevice(serial);
      device.packetTaps.add(tap);
      if (device.lastConfigPacket) tap(device.lastConfigPacket);
      void session.control.send([encodeResetVideo()]).catch(() => undefined);
      return () => {
        device.packetTaps.delete(tap);
      };
    },

    setLaneDisplay(laneId: string, size: DeviceStream["displaySize"]) {
      for (const device of devices.values()) {
        if (!device.stopped && device.args.laneId === laneId) setDisplay(device, size);
      }
    },

    async previewFrameWithMeta(
      serial: string,
      laneId: string,
      options?: { waitAfterInputMs?: number },
    ): Promise<{
      buffer: Buffer;
      width: number;
      height: number;
      frameSeq: number;
      capturedAtMs: number;
      frameAgeMs: number;
    } | null> {
      const device = devices.get(serial);
      if (!device?.session || device.stopped || device.args.laneId !== laneId) return null;
      const screen = geometry(device);
      if (!screen || screen.width * screen.height > 16_777_216) return null;
      const checked = async (decoder: ReturnType<typeof previewDecoder>, timeout: number) => {
        const frame = await decoder.read(timeout, () => {
          requestResetVideo(device, (error) => decoder.stop(error));
        }, options);
        if (!frame || device.preview !== decoder) return null;
        const size = jpegDimensions(frame.value);
        if (size?.width !== screen.width || size?.height !== screen.height) return null;
        return {
          buffer: frame.value,
          width: size.width,
          height: size.height,
          frameSeq: frame.frameSeq,
          capturedAtMs: frame.capturedAtMs,
          frameAgeMs: Math.max(0, Math.round(performance.now() - frame.arrivedAtPerf)),
        };
      };
      if (device.preview) return checked(device.preview, 400);
      const binary = resolveExecutableFromKnownLocations("ffmpeg");
      if (!binary) return null;
      const decoder = previewDecoder(binary.path, device.args.logger ?? null, () => { delete device.preview; }, screen);
      device.preview = decoder;
      if (device.lastConfigPacket) decoder.push(device.lastConfigPacket, device.videoFrameSeq);
      return checked(decoder, 800);
    },

    async previewFrame(serial: string, laneId: string): Promise<Buffer | null> {
      const frame = await this.previewFrameWithMeta(serial, laneId);
      return frame?.buffer ?? null;
    },

    async previewFrameHash(
      serial: string,
      laneId: string,
      options?: { waitAfterInputMs?: number },
    ): Promise<{
      hash: string;
      frameSeq: number;
      capturedAtMs: number;
      frameAgeMs: number;
    } | null> {
      const device = devices.get(serial);
      if (!device?.session || device.stopped || device.args.laneId !== laneId) return null;
      const readFrom = async (decoder: ReturnType<typeof hashDecoder>, timeout: number) => {
        const frame = await decoder.read(timeout, () => {
          requestResetVideo(device, (error) => decoder.stop(error));
        }, options);
        if (!frame || device.hasher !== decoder) return null;
        return {
          hash: frame.value,
          frameSeq: frame.frameSeq,
          capturedAtMs: frame.capturedAtMs,
          frameAgeMs: Math.max(0, Math.round(performance.now() - frame.arrivedAtPerf)),
        };
      };
      if (device.hasher) return readFrom(device.hasher, 300);
      const binary = resolveExecutableFromKnownLocations("ffmpeg");
      if (!binary) return null;
      const decoder = hashDecoder(binary.path, device.args.logger ?? null, () => { delete device.hasher; });
      device.hasher = decoder;
      if (device.lastConfigPacket) decoder.push(device.lastConfigPacket, device.videoFrameSeq);
      return readFrom(decoder, 800);
    },

    async waitForNextFrameHash(
      serial: string,
      laneId: string,
      afterSeq: number,
      timeoutMs: number,
    ): Promise<{
      hash: string;
      frameSeq: number;
      capturedAtMs: number;
      frameAgeMs: number;
    } | null> {
      const device = devices.get(serial);
      if (!device?.session || device.stopped || device.args.laneId !== laneId || !device.hasher) return null;
      const frame = await device.hasher.waitForNext(afterSeq, timeoutMs);
      if (!frame) return null;
      return {
        hash: frame.value,
        frameSeq: frame.frameSeq,
        capturedAtMs: frame.capturedAtMs,
        frameAgeMs: Math.max(0, Math.round(performance.now() - frame.arrivedAtPerf)),
      };
    },

    frameSeq(serial: string): number | null {
      const device = devices.get(serial);
      if (!device || device.stopped || device.failure || !device.session || device.videoFrameSeq <= 0) return null;
      return device.videoFrameSeq;
    },

    screenSize(serial: string): { width: number; height: number } | null {
      const device = devices.get(serial);
      if (!device || device.stopped || device.failure || !device.session) return null;
      const screen = geometry(device);
      return screen ? { width: screen.width, height: screen.height } : null;
    },

    /**
     * Whether a touch can go through the stream now. Waits for a session that
     * just opened (a bit rate change, a restart). When this is false, adb
     * input takes the touch.
     */
    async touchReady(serial: string): Promise<boolean> {
      const device = devices.get(serial);
      if (!device) return false;
      await waitForTouchVideo(device);
      return devices.get(serial) === device && geometry(device) !== null && Boolean(device.session?.control.isOpen());
    },

    /**
     * Resolves display geometry once for a multi-point continuous gesture
     * (`swipe`, `touchPath`, `drag`), avoiding per-move geometry checks and
     * preview invalidation thrash over the scrcpy control socket.
     */
    async prepareTouch(serial: string): Promise<{
      send(event: AndroidTouchEvent): Promise<void>;
      finish(): void;
    }> {
      const { device, session, screen } = await touchTarget(serial);
      return {
        async send(event: AndroidTouchEvent): Promise<void> {
          if (devices.get(serial) !== device || device.session !== session || !session.control.isOpen()) {
            throw new AndroidStreamError("ANDROID_NOT_RUNNING", `The stream for ${serial} closed during the gesture.`);
          }
          await session.control.send([touchMessage(screen, event)]);
        },
        finish(): void {
          markStreamInput(device);
        },
      };
    },

    /**
     * Sends one touch event. Coordinates are device pixels in the current
     * orientation; the server wants video pixels with the video size, so they are
     * scaled here. Use one `pointerId` for the whole gesture (down, moves, up).
     */
    async sendTouch(serial: string, event: AndroidTouchEvent): Promise<void> {
      const { session, screen } = await touchTarget(serial);
      await session.control.send([touchMessage(screen, event)]);
    },

    /** The size of the picture a live finger touches, in video pixels; null while a new session opens. */
    videoSize(serial: string): { width: number; height: number } | null {
      const device = devices.get(serial);
      const config = device && !device.stopped ? touchVideo(device) : null;
      return config ? { width: config.width, height: config.height } : null;
    },

    /**
     * Fingers of a live gesture, in one write. Fractions of the frame need no
     * display size, so this never waits for one. False when the stream cannot
     * take them now, or restarted since the finger went down.
     */
    sendLiveFingers(serial: string, fingers: readonly AndroidLiveFinger[]): boolean {
      const device = devices.get(serial);
      const video = device ? touchVideo(device) : null;
      const control = device?.session?.control;
      if (!device || device.stopped || !video || !control?.isOpen()) return false;
      // In order: one write can put a finger down and move it.
      const down = new Map(device.liveFingers);
      for (const { action, slot, x, y } of fingers) {
        if (action !== "down" && !down.has(slot)) return false;
        if (action === "up") down.delete(slot);
        else down.set(slot, { x, y });
      }
      device.liveFingers = down;
      if (fingers.some((finger) => finger.action !== "move")) markStreamInput(device);
      void sendFingers(control, video, fingers).catch(() => undefined);
      return true;
    },

    /**
     * Asks for a keyframe now. scrcpy has no lighter way than restarting its
     * encoder on the same session, so the stream server lets one run at a
     * time. False when no stream runs.
     */
    requestKeyframe(serial: string): boolean {
      const device = devices.get(serial);
      return Boolean(device && !device.stopped && !device.failure && streamServer?.requestKeyframe(serial));
    },

    /** Presses and releases one hardware key. Back also wakes a dark screen. */
    async sendKey(serial: string, key: AndroidHardwareKey): Promise<void> {
      const { session, device } = runningDevice(serial);
      markStreamInput(device);
      await session.control.send(encodeHardwareKeyPress(key));
    },

    /** Parity: one key code with modifiers (`encodeKeyCombo`), on the control socket. */
    async sendKeyCombo(serial: string, keycode: number, modifiers: ReadonlyArray<{ keycode: number; meta: number }>): Promise<void> {
      const { session, device } = runningDevice(serial);
      markStreamInput(device);
      await session.control.send(encodeKeyCombo(keycode, modifiers));
    },

    /** Sends a batched sequence of key down+up presses in a single control write. */
    async sendKeySequence(serial: string, keycodes: readonly number[]): Promise<void> {
      if (keycodes.length === 0) return;
      const { session, device } = runningDevice(serial);
      markStreamInput(device);
      await session.control.send(encodeKeycodeSequence(keycodes));
    },

    /**
     * Types text into the focused field. The server types it with the virtual
     * keyboard's key map, so characters that map has no keys for (most non-ASCII)
     * are skipped on the device.
     */
    async sendText(serial: string, text: string): Promise<void> {
      if (!text) return;
      const { session, device } = runningDevice(serial);
      markStreamInput(device);
      await session.control.send(encodeInjectText(text));
    },

    status(serial: string, laneId?: string | null): AndroidStreamStatus {
      const device = devices.get(serial) ?? null;
      const running = Boolean(device && !device.failure && device.session);
      const metrics = streamServer?.metrics(serial) ?? null;
      return {
        laneId: laneId ?? device?.args.laneId ?? "",
        running,
        backend: running ? "scrcpy" : null,
        transport: running && device ? transportOf(device) : null,
        fps: running ? metrics?.fps ?? null : null,
        bitrateKbps: running && metrics ? Math.round((metrics.bytesPerSecond * 8) / 1000) : null,
        capKbps: running && device ? Math.round((device.args.bitRate ?? ANDROID_STREAM_DEFAULTS.bitRate) / 1000) : null,
      };
    },

  };
}

export type AndroidStreamHub = ReturnType<typeof createAndroidStreamHub>;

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
import { runAdbText } from "./adb";
import { parseWmSize } from "./androidDeviceShell";
import { AndroidEmulatorFailure } from "./androidEmulatorErrors";
import { createAndroidStreamServer, type AndroidStreamServer } from "./androidStreamServer";
import {
  encodeHardwareKeyPress,
  encodeKeyCombo,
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

// A decoder belongs to a single scrcpy session and only exists during a
// burst of agent reads. Never backpressure the control or recording sockets.
function previewDecoder(binary: string, logger: Logger | null, ended: () => void, display: { width: number; height: number }) {
  // Scale in the decoder so a point on the JPEG always names a device
  // pixel. scrcpy turns the video with the display.
  const long = Math.max(display.width, display.height);
  const short = Math.min(display.width, display.height);
  const scale = `scale=w='if(gt(iw,ih),${long},${short})':h='if(gt(iw,ih),${short},${long})':flags=fast_bilinear`;
  const child = spawn(binary, [
    "-nostdin", "-loglevel", "error", "-protocol_whitelist", "pipe", "-threads", "1",
    "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1",
    "-f", "h264", "-i", "pipe:0", "-an", "-threads", "1", "-fps_mode", "passthrough",
    "-vf", scale, "-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  let latest: Buffer | null = null;
  let latestSeq = 0;
  let latestCapturedAtMs = 0;
  // One non-config packet is one H.264 access unit. ffmpeg emits one
  // JPEG per decoded unit in passthrough mode. Discard outstanding output
  // across input boundaries, including partially received JPEGs.
  // Date the access unit at ingress. A slow decoder cannot turn queued
  // video into a fresh observation just by producing output now.
  const arrivals: number[] = [];
  let latestAt = 0;
  let needKeyframe = true;
  let submitted = 0;
  let decoded = 0;
  let discardThrough = 0;
  const invalidate = () => {
    latest = null;
    discardThrough = submitted;
  };
  let pending: Buffer = Buffer.alloc(0);
  let stopped = false;
  let idle: NodeJS.Timeout | undefined;
  type FramePacket = { buffer: Buffer; frameSeq: number; capturedAtMs: number; arrivedAtPerf: number };
  const readers = new Set<(frame: FramePacket | null) => void>();
  const stop = (error?: Error) => {
    if (stopped) return;
    stopped = true;
    if (error) logger?.warn("android.preview_decoder_failed", { error: error.message });
    clearTimeout(idle);
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && !child.killed) terminateProcessTree(child);
    for (const resolve of readers) resolve(null);
    ended();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.once("close", () => stop());
  const eoi = Buffer.from([0xff, 0xd9]);
  child.stdout.on("data", (data: Buffer) => {
    pending = Buffer.concat([pending, data]);
    if (pending.length > 8 * 1024 * 1024) return stop(new Error("Oversized preview image"));
    for (let end = pending.indexOf(eoi); end !== -1; end = pending.indexOf(eoi)) {
      const image = pending.subarray(0, end + 2);
      pending = pending.subarray(end + 2);
      const arrived = arrivals.shift();
      const nowPerf = performance.now();
      if (++decoded <= discardThrough || arrived === undefined || nowPerf - arrived >= 250) continue;
      latestAt = arrived;
      latestSeq = decoded;
      latestCapturedAtMs = Math.round(Date.now() - Math.max(0, nowPerf - arrived));
      latest = image;
      const packet: FramePacket = { buffer: image, frameSeq: latestSeq, capturedAtMs: latestCapturedAtMs, arrivedAtPerf: latestAt };
      for (const resolve of readers) resolve(packet);
    }
  });
  // AUD terminates the last access unit even when the emulator goes still.
  const delimiter = Buffer.from([0, 0, 0, 1, 9, 0xf0]);
  return {
    stop,
    invalidate,
    push(packet: ScrcpyVideoPacket) {
      if (stopped) return;
      if (packet.config) {
        invalidate();
        needKeyframe = true;
      } else {
        // A decoder joining mid-GOP drops leading deltas. Counting them
        // would date all subsequent JPEGs against the wrong packets.
        if (needKeyframe && !packet.keyframe) return;
        needKeyframe = false;
        if (arrivals.length >= 60) return stop(new Error("Preview decoder stopped producing images"));
        arrivals.push(performance.now());
        submitted++;
      }
      if (child.stdin.writableLength > 2 * 1024 * 1024) return stop(new Error("Preview decoder fell behind"));
      child.stdin.write(packet.data);
      if (!packet.config) child.stdin.write(delimiter);
    },
    read(timeout: number, refresh?: () => void): Promise<FramePacket | null> {
      if (stopped) return Promise.resolve(null);
      clearTimeout(idle);
      idle = setTimeout(stop, 30_000);
      idle.unref();
      if (latest && performance.now() - latestAt < 250) {
        return Promise.resolve({ buffer: latest, frameSeq: latestSeq, capturedAtMs: latestCapturedAtMs, arrivedAtPerf: latestAt });
      }
      if (!readers.size) refresh?.();
      return new Promise((resolve) => {
        const done = (value: FramePacket | null) => {
          readers.delete(done);
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => done(null), timeout);
        readers.add(done);
      });
    },
  };
}

type DeviceStream = {
  preview?: ReturnType<typeof previewDecoder>;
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
        const control = devices.get(serial)?.session?.control;
        if (!control?.isOpen()) return;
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
    device.displaySize = size;
    device.displayRead = undefined;
    return ++device.displayRevision;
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

  // Frames and touches must agree on the same device-to-video transform.
  // wm can switch screens before scrcpy. Allow encoder block rounding only.
  const geometry = (device: DeviceStream) => {
    const display = device.displaySize;
    const video = device.builder.currentConfig();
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

  const openSession = async (device: DeviceStream): Promise<void> => {
    const { args } = device;
    const server = ensureStreamServer(args.logger ?? null);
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
          device.preview?.push(packet);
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
    device.lastEnd = end;
    device.session = null;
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
    device.stopped = true;
    // A start still waiting for its first picture fails now, not at its timeout.
    device.firstConfig.resolve();
    if (device.restartTimer) clearTimeout(device.restartTimer);
    device.restartTimer = null;
    streamServer?.stop(serial);
    const session = device.session;
    device.session = null;
    await session?.stop();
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
        device.args = { ...device.args, bitRate: wanted };
        const session = device.session;
        device.session = null;
        // A planned stop: `handleSessionEnd` sees "stopped" and does not restart it.
        await session?.stop();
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

    async previewFrameWithMeta(serial: string, laneId: string): Promise<{
      buffer: Buffer;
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
          // A still screen sends no deltas. Ask once for a current keyframe.
          void device.session?.control.send([encodeResetVideo()]).catch((error) => decoder.stop(error));
        });
        if (!frame || device.preview !== decoder) return null;
        const size = jpegDimensions(frame.buffer);
        if (size?.width !== screen.width || size?.height !== screen.height) return null;
        return {
          buffer: frame.buffer,
          frameSeq: frame.frameSeq,
          capturedAtMs: frame.capturedAtMs,
          frameAgeMs: Math.max(0, Math.round(performance.now() - frame.arrivedAtPerf)),
        };
      };
      if (device.preview) return checked(device.preview, 100);
      const binary = resolveExecutableFromKnownLocations("ffmpeg");
      if (!binary) return null;
      const decoder = previewDecoder(binary.path, device.args.logger ?? null, () => { delete device.preview; }, screen);
      device.preview = decoder;
      if (device.lastConfigPacket) decoder.push(device.lastConfigPacket);
      return checked(decoder, 600);
    },

    async previewFrame(serial: string, laneId: string): Promise<Buffer | null> {
      const frame = await this.previewFrameWithMeta(serial, laneId);
      return frame?.buffer ?? null;
    },

    hasDisplaySize(serial: string): boolean {
      const device = devices.get(serial);
      return !!device && geometry(device) !== null;
    },

    /**
     * Sends one touch event. Coordinates are device pixels in the current
     * orientation; the server wants video pixels with the video size, so they are
     * scaled here. Use one `pointerId` for the whole gesture (down, moves, up).
     */
    async sendTouch(serial: string, event: AndroidTouchEvent): Promise<void> {
      const { device, session } = runningDevice(serial);
      if (device.displayRead) {
        const revision = device.displayRevision;
        await device.displayRead;
        if (devices.get(serial) !== device || device.session !== session || revision !== device.displayRevision) {
          throw new AndroidStreamError("ANDROID_STREAM_FAILED", "The display changed while preparing the touch.");
        }
      }
      const screen = geometry(device);
      if (!screen) throw new AndroidStreamError("ANDROID_STREAM_FAILED", "Touch needs matching display and video dimensions.");
      const { video, width, height } = screen;
      const x = Math.min(video.width - 1, Math.max(0, event.x * video.width / width));
      const y = Math.min(video.height - 1, Math.max(0, event.y * video.height / height));
      device.preview?.invalidate();
      await session.control.send([
        encodeInjectTouch({
          action: event.action,
          pointerId: typeof event.pointerId === "number" && event.pointerId >= 0
            ? BigInt(Math.trunc(event.pointerId))
            : SCRCPY_POINTER_ID_GENERIC_FINGER,
          x,
          y,
          videoWidth: video.width,
          videoHeight: video.height,
        }),
      ]);
    },

    /** Presses and releases one hardware key. Back also wakes a dark screen. */
    async sendKey(serial: string, key: AndroidHardwareKey): Promise<void> {
      const { session, device } = runningDevice(serial);
      device.preview?.invalidate();
      await session.control.send(encodeHardwareKeyPress(key));
    },

    /** Parity: one key code with modifiers (`encodeKeyCombo`), on the control socket. */
    async sendKeyCombo(serial: string, keycode: number, modifiers: ReadonlyArray<{ keycode: number; meta: number }>): Promise<void> {
      const { session, device } = runningDevice(serial);
      device.preview?.invalidate();
      await session.control.send(encodeKeyCombo(keycode, modifiers));
    },

    /**
     * Types text into the focused field. The server types it with the virtual
     * keyboard's key map, so characters that map has no keys for (most non-ASCII)
     * are skipped on the device.
     */
    async sendText(serial: string, text: string): Promise<void> {
      if (!text) return;
      const { session, device } = runningDevice(serial);
      device.preview?.invalidate();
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

/**
 * The token-guarded loopback endpoint the live view reads a lane's display from.
 *
 * Mirrors `iosVideoStreamServer.ts`: one loopback HTTP listener, a token minted
 * per `startStream`, framed H.264 records on the wire, and the same 12-byte
 * record header the renderer's reader already understands. The bytes do not go
 * through the runtime RPC channel, for the same reason they do not there — that
 * channel polls a cursor every 750ms with a per-event ceiling, which is right
 * for state and useless for video.
 *
 * Two differences from the simulator server, both forced by the shape of this
 * feature:
 *
 * 1. **Many lanes at once.** Each lane has its own display, its own token and
 *    its own encoder, so state is per lane and the URL names the lane.
 * 2. **The encoder is the helper.** `ade-desktop-driver` already encodes and
 *    already frames; this server opens a TCP connection to the port the helper
 *    handed back and copies bytes. One upstream connection per reader, so a
 *    reader that attaches late gets the helper's own config record and
 *    keyframe rather than waiting for the next one on a shared pipe.
 */

import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";

import type { Logger } from "../logging/logger";
import {
  ZERO_CLIENT_GRACE_MS,
  answerLoopbackPreamble,
  bindLoopbackServer,
  openStreamBody,
  pipeWithBacklog,
  safeEqual,
} from "../media/loopbackTokenServer";
import {
  createVideoRecordSplitter,
  encodeVideoRecord,
  VideoRecordFramingError,
} from "../media/videoRecords";
import {
  VIDEO_RECORD_TYPE_CONFIG,
} from "../../../shared/types/videoRecords";
import {
  MAC_DESKTOP_ACTIVE_FPS,
  MAC_DESKTOP_IDLE_FPS,
  MAC_DESKTOP_IDLE_STREAM_AFTER_MS,
  MAC_DESKTOP_REAL_INPUT_COMMANDS,
  MAC_DESKTOP_STREAM_PATH,
  type MacDesktopRealInputCommand,
  type MacDesktopSetStreamRateResult,
} from "../../../shared/types/macDesktop";

export type MacDesktopStreamTransportWithSecret = {
  url: string;
  port: number;
  token: string;
  codec: string | null;
  width: number | null;
  height: number | null;
};

export type MacDesktopStreamStartArgs = {
  laneId: string;
  /** Loopback TCP port the helper writes this lane's framed H.264 to. */
  sourcePort: number;
  codec?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  idleFps?: number | null;
};

export type MacDesktopStreamLaneMetrics = {
  laneId: string;
  running: boolean;
  clients: number;
  fps: number;
  idleFps: number;
  idle: boolean;
  bitrateKbps: number | null;
  lastError: string | null;
  codec: string | null;
  width: number | null;
  height: number | null;
  port: number;
  /** When this run was started. */
  startedAtMs: number;
  /** When a reader was last sent bytes, or null for never. */
  lastBytesAtMs: number | null;
};

export type MacDesktopStreamRateCap = {
  fps?: number | null;
  /** Encoder bitrate cap in kbps (`0` or `null` restores driver default). */
  bitrateKbps?: number | null;
};

export type MacDesktopStreamSetRateResult = MacDesktopSetStreamRateResult;

export type MacDesktopStreamServerDeps = {
  logger: Logger;
  now?: () => number;
  /**
   * Asks the helper to change the encoder's rate (and optional bitrate cap).
   * Called when a lane goes idle, returns to active, or adapts to a constrained
   * remote sync viewer — never on a timer that runs regardless.
   */
  setRate?: (args: {
    laneId: string;
    fps: number;
    bitrateKbps?: number | null;
  }) => void | MacDesktopStreamSetRateResult | Promise<void | MacDesktopStreamSetRateResult>;
  /**
   * Whether the active seat provider supports encoder `bitrateKbps` caps
   * separately from `fps`. Defaults to `true`; Linux seats return `false` so
   * remote caps adapt FPS only and never confirm unapplied bitrates.
   */
  supportsBitrateCap?: () => boolean;
  /**
   * Fired after `setRate` is confirmed by the driver and `metrics(laneId)`
   * reflects the updated confirmed FPS, so callers can emit accurate status.
   */
  onRateConfirmed?: (laneId: string) => void;
  /** Fired after the grace period once a lane has no readers left. */
  onZeroClients?: (laneId: string) => void;
  /** Test seam. Defaults to `net.connect`. */
  connectUpstream?: (port: number) => Socket;
  /**
   * The takeover fast path: a real-input command for a lane whose stream
   * token the caller presented. Absent on hosts with no input module.
   */
  postRealInput?: (args: {
    laneId: string;
    controllerId: string;
    chatSessionId?: string | null;
    command: MacDesktopRealInputCommand;
    payload: Record<string, unknown>;
  }) => Promise<void>;
};

export const MAC_DESKTOP_INPUT_PATH = "/mac-desktop/input";
/** Query param tagging a loopback stream reader with its remote subscription owner id. */
export const MAC_DESKTOP_STREAM_OWNER_PARAM = "owner";
const MAX_INPUT_BODY_BYTES = 16 * 1024;
const INPUT_COMMANDS = new Set<string>(MAC_DESKTOP_REAL_INPUT_COMMANDS);
const KEYFRAME_PROBE_MIN_INTERVAL_MS = 1_000;
/** Exponential backoff for repeated keyframe probes when uncapped viewers exist (avoids 1 Hz Linux ffmpeg restarts). */
const KEYFRAME_PROBE_UNCAPPED_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;
const KEYFRAME_PROBE_BACKOFF_RESET_MS = 16_000;
const KEYFRAME_PROBE_TIMEOUT_MS = 3_000;
/** Backoff steps (ms) when retrying a rejected `stream.setRate` call while target remains unmet. */
const RATE_RETRY_BACKOFF_MS = [250, 1_000, 5_000, 15_000, 60_000] as const;

type LaneClient = {
  response: ServerResponse;
  upstream: Socket;
  backlogBytes: number;
  /** Subscription owner id from `?owner=…`, or `null` for a local/unowned viewer. */
  ownerId: string | null;
};

/**
 * Rewrites the helper's config record into the one the renderer parses.
 *
 * The Swift driver writes the bare codec string — `avc1.640032`, an 11-byte
 * payload — while the renderer's reader `JSON.parse`s the config payload, so
 * forwarding the helper's bytes untouched produced a stream that arrived and
 * then failed to configure a decoder. Rewriting here, rather than in the
 * driver, also lets the config carry the display's width and height, which the
 * encoder does not know and `stream.start` already told this process.
 *
 * Returns null when the payload names no codec at all; the caller drops the
 * record rather than sending a config a decoder cannot use.
 */
export function normalizeConfigPayload(
  payload: Buffer,
  size: { width: number | null; height: number | null },
): { json: Buffer; codec: string; width: number | null; height: number | null } | null {
  const text = payload.toString("utf8").trim();
  let codec = text;
  let width = size.width;
  let height = size.height;
  if (text.startsWith("{")) {
    let parsed: { codec?: unknown; width?: unknown; height?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return null;
    }
    codec = typeof parsed.codec === "string" ? parsed.codec : "";
    if (typeof parsed.width === "number") width = parsed.width;
    if (typeof parsed.height === "number") height = parsed.height;
  }
  if (!codec) return null;
  return {
    json: Buffer.from(JSON.stringify({
      codec,
      width: width ?? null,
      height: height ?? null,
      // The driver emits Annex-B access units, same as the simulator encoder,
      // so the decoder is configured without a `description`.
      annexB: true,
    })),
    codec,
    width,
    height,
  };
}

type LaneStream = {
  laneId: string;
  token: string;
  sourcePort: number;
  codec: string | null;
  width: number | null;
  height: number | null;
  activeFps: number;
  idleFps: number;
  idle: boolean;
  /** Per-remote-subscriber rate caps; the tightest active cap governs the lane. */
  remoteRateCaps: Map<string, { fps: number | null; bitrateKbps: number | null }>;
  /** Last rate confirmed by the driver (used by status metrics and reset checks). */
  confirmedFps: number;
  confirmedBitrateKbps: number | null;
  /** Latest desired target computed by `syncRate`. */
  desiredFps: number;
  desiredBitrateKbps: number | null;
  /** Target currently in flight to `deps.setRate` (serialized to prevent out-of-order overwrites). */
  inFlightRate: { fps: number; bitrateKbps: number | null; generation: number } | null;
  /**
   * True after a `setRate` rejection/timeout because the driver may still apply
   * the timed-out command late; forces resending the full desired rate (with
   * explicit `bitrateKbps: 0` when uncapped) until a subsequent call succeeds.
   */
  rateStateUnknown: boolean;
  rateGeneration: number;
  rateRetryTimer: ReturnType<typeof setTimeout> | null;
  rateRetryAttempt: number;
  clients: Set<LaneClient>;
  bytesInWindow: number;
  windowStartedAtMs: number;
  bitrateKbps: number | null;
  lastError: string | null;
  startedAtMs: number;
  lastBytesAtMs: number | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastKeyframeProbeAtMs: number;
  keyframeProbeBackoffStep: number;
  keyframeProbe: { socket: Socket; timer: ReturnType<typeof setTimeout> } | null;
};

/** The one FPS clamp: 1..60, rounded, with a fallback for a missing number. */
export const clampFps = (value: number | null | undefined, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(60, Math.round(value)));
};

const clampBitrateKbps = (value: number | null | undefined): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(100, Math.min(24_000, Math.round(value)));
};

export function createMacDesktopStreamServer(deps: MacDesktopStreamServerDeps) {
  const now = deps.now ?? (() => Date.now());
  const connectUpstream = deps.connectUpstream ?? ((port: number) => netConnect({ host: "127.0.0.1", port }));
  const supportsBitrateCap = deps.supportsBitrateCap ?? (() => true);

  const lanes = new Map<string, LaneStream>();
  let server: Server | null = null;
  let port = 0;
  let disposed = false;
  /** The bind in flight, so two first starts share one server. */
  let binding: Promise<number> | null = null;

  const clearRateRetry = (lane: LaneStream): void => {
    if (lane.rateRetryTimer) {
      clearTimeout(lane.rateRetryTimer);
      lane.rateRetryTimer = null;
    }
  };

  const scheduleRateRetry = (lane: LaneStream): void => {
    if (lane.rateRetryTimer || disposed || lanes.get(lane.laneId) !== lane) return;
    const delayMs = RATE_RETRY_BACKOFF_MS[
      Math.min(lane.rateRetryAttempt, RATE_RETRY_BACKOFF_MS.length - 1)
    ]!;
    lane.rateRetryAttempt = Math.min(lane.rateRetryAttempt + 1, RATE_RETRY_BACKOFF_MS.length - 1);
    lane.rateRetryTimer = setTimeout(() => {
      lane.rateRetryTimer = null;
      if (disposed || lanes.get(lane.laneId) !== lane) return;
      flushDesiredRate(lane);
    }, delayMs);
    lane.rateRetryTimer.unref?.();
  };

  const hasAttachedOwner = (lane: LaneStream, ownerId: string): boolean => {
    for (const client of lane.clients) {
      if (client.ownerId === ownerId) return true;
    }
    return false;
  };

  /** Evaluates rate caps strictly against readers still attached to the lane. */
  const activeAttachedCaps = (lane: LaneStream) => {
    const caps: Array<{ fps: number | null; bitrateKbps: number | null }> = [];
    let hasUncappedViewers = false;
    for (const client of lane.clients) {
      const cap = client.ownerId !== null ? lane.remoteRateCaps.get(client.ownerId) : undefined;
      if (!cap) hasUncappedViewers = true;
      else caps.push(cap);
    }
    return { allClientsCapped: !hasUncappedViewers && caps.length > 0, hasUncappedViewers, caps };
  };

  const flushDesiredRate = (lane: LaneStream): void => {
    if (disposed || lanes.get(lane.laneId) !== lane) return;
    if (lane.inFlightRate || lane.rateRetryTimer) return;
    const bitrateCapSupported = supportsBitrateCap();
    const targetFps = lane.desiredFps;
    const targetBitrateKbps = bitrateCapSupported ? lane.desiredBitrateKbps : null;
    if (!lane.rateStateUnknown && targetFps === lane.confirmedFps && targetBitrateKbps === lane.confirmedBitrateKbps) {
      clearRateRetry(lane);
      lane.rateRetryAttempt = 0;
      return;
    }
    if (!deps.setRate) {
      lane.confirmedFps = targetFps;
      lane.confirmedBitrateKbps = targetBitrateKbps;
      lane.rateStateUnknown = false;
      clearRateRetry(lane);
      lane.rateRetryAttempt = 0;
      deps.onRateConfirmed?.(lane.laneId);
      return;
    }
    const wireBitrateKbps = !bitrateCapSupported
      ? undefined
      : targetBitrateKbps !== null
        ? targetBitrateKbps
        : (lane.confirmedBitrateKbps !== null || lane.rateStateUnknown)
          ? 0
          : undefined;
    clearRateRetry(lane);
    lane.rateGeneration += 1;
    const generation = lane.rateGeneration;
    lane.inFlightRate = { fps: targetFps, bitrateKbps: targetBitrateKbps, generation };

    const onConfirmed = (reply?: MacDesktopStreamSetRateResult | void): void => {
      if (disposed || lanes.get(lane.laneId) !== lane) return;
      if (lane.inFlightRate?.generation !== generation) return;
      lane.inFlightRate = null;

      const prevFps = lane.confirmedFps;
      const prevBitrate = lane.confirmedBitrateKbps;
      lane.confirmedFps = reply?.fps !== undefined ? clampFps(reply.fps, targetFps) : targetFps;

      // Legacy void callbacks confirm as requested; structured replies confirm
      // bitrate only when the provider/driver reports it was applied.
      const bitrateSatisfied = wireBitrateKbps === undefined
        || reply == null
        || reply.bitrateApplied === true
        || (reply.bitrateApplied !== false && reply.bitrateKbps !== undefined);
      if (wireBitrateKbps !== undefined && bitrateSatisfied) {
        lane.confirmedBitrateKbps = reply?.bitrateKbps !== undefined
          ? clampBitrateKbps(reply.bitrateKbps)
          : targetBitrateKbps;
      }
      // An encoder may accept the average but reject its burst limit.
      // Reconcile a later reset explicitly even if the old cap was null.
      lane.rateStateUnknown = !bitrateSatisfied;
      if (bitrateSatisfied) lane.rateRetryAttempt = 0;
      if (bitrateSatisfied || lane.confirmedFps !== prevFps || lane.confirmedBitrateKbps !== prevBitrate) {
        deps.onRateConfirmed?.(lane.laneId);
      }

      const desiredBitrate = supportsBitrateCap() ? lane.desiredBitrateKbps : null;
      if (lane.desiredFps !== targetFps || desiredBitrate !== targetBitrateKbps) {
        lane.rateRetryAttempt = 0;
        flushDesiredRate(lane);
      } else if (!bitrateSatisfied) {
        scheduleRateRetry(lane);
      }
    };

    const onRejected = (error: unknown): void => {
      deps.logger.debug("mac_desktop.stream_set_rate_failed", {
        laneId: lane.laneId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (disposed || lanes.get(lane.laneId) !== lane) return;
      if (lane.inFlightRate?.generation !== generation) return;
      lane.inFlightRate = null;
      // A rejected/timed-out write may still have been applied late by the
      // driver, so mark driver state unknown until a fresh setRate succeeds.
      lane.rateStateUnknown = true;
      // If a newer target replaced the failed one while in flight, reconcile
      // with the full desired target right away; otherwise retry with backoff.
      const effectiveDesiredBitrateKbps = supportsBitrateCap() ? lane.desiredBitrateKbps : null;
      if (lane.desiredFps !== targetFps || effectiveDesiredBitrateKbps !== targetBitrateKbps) {
        lane.rateRetryAttempt = 0;
        flushDesiredRate(lane);
      } else {
        scheduleRateRetry(lane);
      }
    };

    let result: unknown;
    try {
      result = deps.setRate({
        laneId: lane.laneId,
        fps: targetFps,
        ...(wireBitrateKbps !== undefined ? { bitrateKbps: wireBitrateKbps } : {}),
      });
    } catch (error) {
      onRejected(error);
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void (result as PromiseLike<MacDesktopStreamSetRateResult | void>).then(onConfirmed, onRejected);
    } else {
      onConfirmed(result as MacDesktopStreamSetRateResult | void);
    }
  };

  const syncRate = (lane: LaneStream): void => {
    const bitrateCapSupported = supportsBitrateCap();
    let targetFps = lane.idle ? lane.idleFps : lane.activeFps;
    let targetBitrateKbps: number | null = null;
    // Apply remote rate caps only when every attached reader owns an active
    // cap; an uncapped local desktop pane (or fast uncapped remote viewer)
    // keeps the shared encoder at full rate while constrained remote viewers
    // drop frames and recover on requested keyframes.
    const { allClientsCapped, caps } = activeAttachedCaps(lane);
    if (allClientsCapped) {
      for (const cap of caps) {
        if (cap.fps !== null) targetFps = Math.min(targetFps, cap.fps);
        if (bitrateCapSupported && cap.bitrateKbps !== null) {
          targetBitrateKbps = targetBitrateKbps === null
            ? cap.bitrateKbps
            : Math.min(targetBitrateKbps, cap.bitrateKbps);
        }
      }
    }
    targetFps = clampFps(targetFps, lane.idle ? lane.idleFps : lane.activeFps);
    const targetChanged = targetFps !== lane.desiredFps || targetBitrateKbps !== lane.desiredBitrateKbps;
    lane.desiredFps = targetFps;
    lane.desiredBitrateKbps = targetBitrateKbps;
    if (targetChanged) {
      clearRateRetry(lane);
      lane.rateRetryAttempt = 0;
    }
    flushDesiredRate(lane);
  };

  const scheduleIdleDrop = (lane: LaneStream): void => {
    if (lane.idleTimer) clearTimeout(lane.idleTimer);
    lane.idleTimer = setTimeout(() => {
      lane.idleTimer = null;
      if (lane.idle) return;
      lane.idle = true;
      syncRate(lane);
    }, MAC_DESKTOP_IDLE_STREAM_AFTER_MS);
    lane.idleTimer.unref?.();
  };

  const dropClient = (lane: LaneStream, client: LaneClient, reason: string): void => {
    if (!lane.clients.delete(client)) return;
    if (client.ownerId !== null && !hasAttachedOwner(lane, client.ownerId)) {
      lane.remoteRateCaps.delete(client.ownerId);
    }
    // Info, not debug: a reader coming and going is rare, and it is the one
    // fact that tells a stream nobody read from a stream whose reader left.
    deps.logger.info("mac_desktop.stream_client_dropped", {
      laneId: lane.laneId,
      reason,
      clients: lane.clients.size,
    });
    client.upstream.destroy();
    client.response.destroy();
    syncRate(lane);
    scheduleZeroClientStop(lane);
  };

  function scheduleZeroClientStop(lane: LaneStream): void {
    if (lane.clients.size > 0) return;
    if (lane.graceTimer) clearTimeout(lane.graceTimer);
    lane.graceTimer = setTimeout(() => {
      lane.graceTimer = null;
      if (lane.clients.size > 0) return;
      deps.onZeroClients?.(lane.laneId);
    }, ZERO_CLIENT_GRACE_MS);
    lane.graceTimer.unref?.();
  }

  const recordBytes = (lane: LaneStream, byteLength: number): void => {
    lane.bytesInWindow += byteLength;
    lane.lastBytesAtMs = now();
    const elapsedMs = now() - lane.windowStartedAtMs;
    if (elapsedMs < 1_000) return;
    lane.bitrateKbps = Math.round((lane.bytesInWindow * 8) / elapsedMs);
    lane.bytesInWindow = 0;
    lane.windowStartedAtMs = now();
  };

  const suppliedStreamToken = (request: IncomingMessage, url: URL): string => {
    const auth = request.headers.authorization;
    if (typeof auth === "string") {
      const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
      if (match?.[1]) return match[1];
    }
    return url.searchParams.get("token") ?? "";
  };

  /**
   * `POST /mac-desktop/input?lane=…` (with `Authorization: Bearer …` or query
   * `token=…`) and a JSON body `{controllerId, chatSessionId?, command, payload}`.
   * Same token as the stream, so only a viewer that was handed the lane's
   * transport can drive it; the lease check inside `postRealInput` decides
   * whether that viewer may.
   */
  const handleInput = (request: IncomingMessage, response: ServerResponse, url: URL): void => {
    const laneId = url.searchParams.get("lane")?.trim() ?? "";
    const supplied = suppliedStreamToken(request, url);
    const lane = laneId ? lanes.get(laneId) ?? null : null;
    if (!lane || !lane.token || !supplied || !safeEqual(supplied, lane.token) || !deps.postRealInput) {
      response.writeHead(403).end();
      return;
    }
    request.socket.setNoDelay(true);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finishStatus = (status: number, headers?: Record<string, string>, body?: string): void => {
      if (settled || response.writableEnded || response.headersSent) return;
      settled = true;
      if (headers) response.writeHead(status, headers).end(body);
      else response.writeHead(status).end(body);
    };
    request.on("error", () => {
      settled = true;
    });
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_INPUT_BODY_BYTES) {
        finishStatus(413);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        finishStatus(400);
        return;
      }
      const command = typeof body.command === "string" ? body.command : "";
      const controllerId = typeof body.controllerId === "string" ? body.controllerId.trim() : "";
      const payload = body.payload && typeof body.payload === "object" ? body.payload as Record<string, unknown> : null;
      if (!INPUT_COMMANDS.has(command) || !controllerId || !payload) {
        finishStatus(400);
        return;
      }
      void deps.postRealInput!({
        laneId,
        controllerId,
        chatSessionId: typeof body.chatSessionId === "string" ? body.chatSessionId : null,
        command: command as MacDesktopRealInputCommand,
        payload,
      }).then(
        () => { finishStatus(204); },
        (error: unknown) => {
          const err = error as { code?: unknown; message?: unknown };
          finishStatus(409, { "Content-Type": "application/json" }, JSON.stringify({
            code: typeof err?.code === "string" ? err.code : "MAC_DESKTOP_INPUT_FAILED",
            message: typeof err?.message === "string" ? err.message : String(error),
          }));
        },
      );
    });
  };

  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (answerLoopbackPreamble(request, response)) return;
    if (url.pathname === MAC_DESKTOP_INPUT_PATH && request.method === "POST") {
      handleInput(request, response, url);
      return;
    }
    if (url.pathname !== MAC_DESKTOP_STREAM_PATH || request.method !== "GET") {
      response.writeHead(404).end();
      return;
    }
    const laneId = url.searchParams.get("lane")?.trim() ?? "";
    const supplied = suppliedStreamToken(request, url);
    const lane = laneId ? lanes.get(laneId) ?? null : null;
    // One answer for "no such lane" and "wrong token": a 404 that distinguishes
    // them tells a local prober which lane ids exist on this Mac.
    if (!lane || !lane.token || !supplied || !safeEqual(supplied, lane.token)) {
      response.writeHead(403).end();
      return;
    }

    let upstream: Socket;
    try {
      upstream = connectUpstream(lane.sourcePort);
    } catch (error) {
      lane.lastError = error instanceof Error ? error.message : String(error);
      response.writeHead(502).end();
      return;
    }

    openStreamBody(request, response);

    const rawOwner = url.searchParams.get(MAC_DESKTOP_STREAM_OWNER_PARAM);
    const ownerId = rawOwner && rawOwner.length > 0 ? rawOwner : null;
    const client: LaneClient = { response, upstream, backlogBytes: 0, ownerId };
    lane.clients.add(client);
    syncRate(lane);
    deps.logger.info("mac_desktop.stream_client_attached", {
      laneId: lane.laneId,
      clients: lane.clients.size,
      afterMs: now() - lane.startedAtMs,
    });
    if (lane.graceTimer) {
      clearTimeout(lane.graceTimer);
      lane.graceTimer = null;
    }

    const splitter = createVideoRecordSplitter();
    let sentConfig: string | null = null;
    pipeWithBacklog(upstream, client, response, {
      onBytes: (byteLength) => recordBytes(lane, byteLength),
      onDrop: (reason) => dropClient(lane, client, reason),
      transform: (chunk) => {
        let records;
        try {
          records = splitter.push(chunk);
        } catch (error) {
          lane.lastError = error instanceof VideoRecordFramingError
            ? error.message
            : error instanceof Error ? error.message : String(error);
          dropClient(lane, client, "framing-error");
          return [];
        }
        const out: Uint8Array[] = [];
        for (const record of records) {
          if (record.type !== VIDEO_RECORD_TYPE_CONFIG) {
            out.push(record.raw);
            continue;
          }
          const config = normalizeConfigPayload(record.payload, lane);
          if (!config) continue;
          lane.codec = config.codec;
          lane.width = config.width;
          lane.height = config.height;
          const json = config.json.toString("utf8");
          // The renderer tears its decoder down and rebuilds it on every config
          // record, which costs a keyframe wait. The helper re-sends the same
          // one on attach and on transition, so only a change is worth sending.
          if (sentConfig === json) continue;
          sentConfig = json;
          out.push(encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, config.json));
        }
        return out;
      },
    });
    upstream.on("error", (error: Error) => {
      lane.lastError = error.message;
      dropClient(lane, client, "upstream-error");
    });
    upstream.on("close", () => dropClient(lane, client, "upstream-closed"));
    response.on("close", () => dropClient(lane, client, "client-closed"));
  };

  /**
   * Binds the loopback server once. Memoized on the bind itself, not its
   * result: two lanes starting together both used to see no server, both
   * bind, and the first one's server leaked with its lane's URL pointing at a
   * port the second bind had just overwritten. A bind that lands after
   * `dispose` closes what it bound.
   */
  const ensureServer = (): Promise<number> => {
    if (server && port) return Promise.resolve(port);
    if (binding) return binding;
    const attempt = bindLoopbackServer(handleRequest, {
      bindErrorMessage: "The lane screen video server could not bind a loopback port.",
    }).then((bound) => {
      if (disposed) {
        bound.server.close();
        throw new Error("The lane screen video server has been disposed.");
      }
      server = bound.server;
      port = bound.port;
      deps.logger.info("mac_desktop.stream_server_listening", { port });
      return port;
    }).finally(() => {
      // A failed bind may be retried by the next start.
      if (binding === attempt) binding = null;
    });
    binding = attempt;
    return attempt;
  };

  const transportFor = (lane: LaneStream): MacDesktopStreamTransportWithSecret => ({
    url: `http://127.0.0.1:${port}${MAC_DESKTOP_STREAM_PATH}?lane=${encodeURIComponent(lane.laneId)}&token=${lane.token}`,
    port,
    token: lane.token,
    codec: lane.codec,
    width: lane.width,
    height: lane.height,
  });

  const metricsFor = (lane: LaneStream): MacDesktopStreamLaneMetrics => ({
    laneId: lane.laneId,
    running: true,
    clients: lane.clients.size,
    fps: lane.confirmedFps,
    idleFps: lane.idleFps,
    idle: lane.idle,
    bitrateKbps: lane.bitrateKbps,
    lastError: lane.lastError,
    codec: lane.codec,
    width: lane.width,
    height: lane.height,
    port,
    startedAtMs: lane.startedAtMs,
    lastBytesAtMs: lane.lastBytesAtMs,
  });

  const closeKeyframeProbe = (lane: LaneStream): void => {
    const probe = lane.keyframeProbe;
    if (!probe) return;
    lane.keyframeProbe = null;
    clearTimeout(probe.timer);
    probe.socket.destroy();
  };

  const stopLane = (laneId: string, reason: string): boolean => {
    const lane = lanes.get(laneId);
    if (!lane) return false;
    lanes.delete(laneId);
    lane.remoteRateCaps.clear();
    clearRateRetry(lane);
    lane.inFlightRate = null;
    closeKeyframeProbe(lane);
    if (lane.graceTimer) clearTimeout(lane.graceTimer);
    if (lane.idleTimer) clearTimeout(lane.idleTimer);
    for (const client of [...lane.clients]) {
      lane.clients.delete(client);
      client.upstream.destroy();
      client.response.destroy();
    }
    deps.logger.debug("mac_desktop.stream_lane_stopped", { laneId, reason });
    return true;
  };

  return {
    /**
     * Starts serving a lane and mints its token.
     *
     * A token is minted per *run*, not per call. It is the only thing between a
     * local process and the lane's screen, so one that escapes into a log or a
     * transcript stops working when the stream it belonged to ends — but
     * rotating it while the stream is still running would have made the second
     * viewer of a lane silently evict the first, whose URL carries the old
     * token. Starting a lane that is already serving therefore returns the
     * transport it is already serving on, unchanged; `stop` is the only thing
     * that ends a run.
     */
    async start(args: MacDesktopStreamStartArgs): Promise<MacDesktopStreamTransportWithSecret> {
      if (disposed) throw new Error("The lane screen video server has been disposed.");
      await ensureServer();
      if (disposed) throw new Error("The lane screen video server has been disposed.");
      const existing = lanes.get(args.laneId);
      if (existing) return transportFor(existing);
      const activeFps = clampFps(args.fps, MAC_DESKTOP_ACTIVE_FPS);
      const lane: LaneStream = {
        laneId: args.laneId,
        token: randomBytes(32).toString("hex"),
        sourcePort: args.sourcePort,
        codec: args.codec ?? null,
        width: args.width ?? null,
        height: args.height ?? null,
        activeFps,
        idleFps: clampFps(args.idleFps, MAC_DESKTOP_IDLE_FPS),
        idle: false,
        remoteRateCaps: new Map(),
        confirmedFps: activeFps,
        confirmedBitrateKbps: null,
        desiredFps: activeFps,
        desiredBitrateKbps: null,
        inFlightRate: null,
        rateStateUnknown: false,
        rateGeneration: 0,
        rateRetryTimer: null,
        rateRetryAttempt: 0,
        clients: new Set(),
        bytesInWindow: 0,
        windowStartedAtMs: now(),
        bitrateKbps: null,
        lastError: null,
        startedAtMs: now(),
        lastBytesAtMs: null,
        graceTimer: null,
        idleTimer: null,
        lastKeyframeProbeAtMs: -Infinity,
        keyframeProbeBackoffStep: 0,
        keyframeProbe: null,
      };
      lanes.set(args.laneId, lane);
      scheduleIdleDrop(lane);
      // A run nobody ever reads from must still end. The grace used to arm
      // only when a reader dropped, so a viewer that left before its reader
      // connected left the encoder running for good. The first reader cancels
      // this, and the timer re-checks for readers before it fires.
      scheduleZeroClientStop(lane);
      return transportFor(lane);
    },

    /**
     * The transport a lane is currently served on, token included, or null.
     *
     * The service reads this instead of re-starting a running lane, which is
     * the same thing `start` now does — this is the read that says so.
     */
    getTransport(laneId: string): MacDesktopStreamTransportWithSecret | null {
      const lane = lanes.get(laneId);
      return lane ? transportFor(lane) : null;
    },

    /**
     * Something happened on this display — an agent action, a takeover, a key.
     * Returns to full rate now and schedules the drop back to idle.
     */
    noteActivity(laneId: string): void {
      const lane = lanes.get(laneId);
      if (!lane) return;
      if (lane.idle) {
        lane.idle = false;
        syncRate(lane);
      }
      scheduleIdleDrop(lane);
    },

    /**
     * Records or clears one remote subscriber's adaptive rate cap. The lane
     * runs at the minimum fps / bitrate requested across active caps and
     * restores its normal rate as soon as the last cap clears.
     */
    setRemoteRateCap(laneId: string, ownerId: string, cap: MacDesktopStreamRateCap | null): void {
      const lane = lanes.get(laneId);
      if (!lane) return;
      const fps = cap?.fps != null ? clampFps(cap.fps, lane.activeFps) : null;
      const bitrateKbps = cap?.bitrateKbps != null ? clampBitrateKbps(cap.bitrateKbps) : null;
      if (fps === null && bitrateKbps === null) {
        lane.remoteRateCaps.delete(ownerId);
      } else {
        lane.remoteRateCaps.set(ownerId, { fps, bitrateKbps });
      }
      syncRate(lane);
    },

    /**
     * Triggers an immediate keyframe on the lane's driver encoder by briefly
     * connecting an upstream TCP probe (without touching `lane.clients`).
     * Works identically on macOS, Windows, and Linux drivers so a recovering
     * sync viewer never waits out a 30-frame or 600-frame GOP.
     */
    requestKeyframe(laneId: string): void {
      const lane = lanes.get(laneId);
      if (!lane || lane.keyframeProbe || disposed) return;
      const at = now();
      const { hasUncappedViewers } = activeAttachedCaps(lane);
      const elapsedMs = at - lane.lastKeyframeProbeAtMs;
      const withinBackoffWindow = elapsedMs < KEYFRAME_PROBE_BACKOFF_RESET_MS;
      if (!hasUncappedViewers || !withinBackoffWindow) {
        lane.keyframeProbeBackoffStep = 0;
      }
      const minIntervalMs = hasUncappedViewers
        ? KEYFRAME_PROBE_UNCAPPED_BACKOFF_MS[
            Math.min(lane.keyframeProbeBackoffStep, KEYFRAME_PROBE_UNCAPPED_BACKOFF_MS.length - 1)
          ]!
        : KEYFRAME_PROBE_MIN_INTERVAL_MS;
      if (elapsedMs < minIntervalMs) return;
      lane.lastKeyframeProbeAtMs = at;
      if (hasUncappedViewers && withinBackoffWindow) {
        lane.keyframeProbeBackoffStep = Math.min(
          lane.keyframeProbeBackoffStep + 1,
          KEYFRAME_PROBE_UNCAPPED_BACKOFF_MS.length - 1,
        );
      }
      let probeSocket: Socket;
      try {
        probeSocket = connectUpstream(lane.sourcePort);
      } catch {
        return;
      }
      const finish = (): void => {
        if (lane.keyframeProbe?.socket !== probeSocket) return;
        closeKeyframeProbe(lane);
      };
      const timer = setTimeout(finish, KEYFRAME_PROBE_TIMEOUT_MS);
      timer.unref?.();
      lane.keyframeProbe = { socket: probeSocket, timer };
      probeSocket.once("data", finish);
      probeSocket.on("error", finish);
      probeSocket.once("close", finish);
    },

    isStreaming(laneId: string): boolean {
      return lanes.has(laneId);
    },

    clientCount(laneId: string): number {
      return lanes.get(laneId)?.clients.size ?? 0;
    },

    totalClients(): number {
      let total = 0;
      for (const lane of lanes.values()) total += lane.clients.size;
      return total;
    },

    metrics(laneId: string): MacDesktopStreamLaneMetrics | null {
      const lane = lanes.get(laneId);
      return lane ? metricsFor(lane) : null;
    },

    recordError(laneId: string, message: string): void {
      const lane = lanes.get(laneId);
      if (lane) lane.lastError = message;
    },

    stop(laneId: string): boolean {
      return stopLane(laneId, "stopped");
    },

    port(): number {
      return port;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const laneId of [...lanes.keys()]) stopLane(laneId, "disposed");
      const running = server;
      server = null;
      port = 0;
      running?.close();
    },
  };
}

export type MacDesktopStreamServer = ReturnType<typeof createMacDesktopStreamServer>;

import {
  isUnavailableOnConnectedHostMessage,
  isUnknownAdeActionMessage,
  isUnsupportedAdeActionError,
  parseCodedErrorMessage,
} from "../../../shared/codedError";
import {
  readSurfaceConfigRecord,
  SURFACE_CONTROL_GRANT_TTL_MS,
  SURFACE_CONTROL_TAKEN_CODE,
  SURFACE_STREAM_JPEG_CODEC,
  SURFACE_STREAM_NOT_RUNNING_CODE,
  SURFACE_STREAM_UNAVAILABLE_CODE,
  type SurfaceControlGrant,
  type SurfaceControlGrantArgs,
  type SurfaceInputEvent,
  type SurfaceStreamConfig,
  type SurfaceStreamTarget,
  type SurfaceStreamTicket,
} from "../../../shared/types/surfaceStream";
import { isVideoRecordKeyframePacket, VIDEO_RECORD_TYPE_CONFIG } from "../../../shared/types/videoRecords";
import { logRendererDebugEvent } from "../../lib/debugLog";
import {
  createH264StreamPlayer,
  isWebCodecsAvailable,
  type H264RecordHandlers,
  type H264StreamPlayer,
} from "./h264StreamPlayer";
import { createVideoRecordParser } from "./videoRecordParser";

/**
 * One live view of an App Control app or a browser tab, over one socket: its
 * video (or JPEG pictures, where the host has no encoder) onto a canvas, and
 * this viewer's input back.
 *
 * The device players dial a socket they own and send input as commands. Here
 * the socket carries both, so this session owns it, answers the relay's acks
 * and hands the records to the same H.264 player.
 *
 * - A lost socket is opened again with a new ticket. The canvas keeps its last
 *   picture meanwhile, and a viewer in control asks to keep control.
 * - A host without live video answers so once, and the phase says
 *   `unavailable`: the caller shows the picture-by-picture view instead.
 * - Every socket has its own `current()`: a callback of one that was replaced
 *   changes nothing.
 */

/**
 * `connecting`: no picture yet. `reconnecting`: the last picture stays up.
 * `unavailable`: use the older view; the session may still come back by itself.
 */
export type LiveSurfacePhase = "connecting" | "live" | "reconnecting" | "unavailable";

export type LiveSurfaceGeometry = Pick<SurfaceStreamConfig, "width" | "height"> & {
  viewportWidth: number;
  viewportHeight: number;
};

export type LiveSurfaceState = {
  phase: LiveSurfacePhase;
  /** The canvas holds a picture, live or the last one. */
  hasPicture: boolean;
  geometry: LiveSurfaceGeometry | null;
  controlling: boolean;
  /** The host does not let this viewer drive: send input the older way. */
  controlRefused: boolean;
};

export const INITIAL_LIVE_SURFACE_STATE: LiveSurfaceState = {
  phase: "connecting",
  hasPicture: false,
  geometry: null,
  controlling: false,
  controlRefused: false,
};

export type LiveSurfaceSessionOptions = {
  target: SurfaceStreamTarget;
  canvas: HTMLCanvasElement;
  requestTicket: (args: SurfaceStreamTarget) => Promise<SurfaceStreamTicket>;
  requestGrant: (args: SurfaceControlGrantArgs) => Promise<SurfaceControlGrant>;
  /**
   * `held`: only between `setControl(true)` and `setControl(false)`.
   * `on-input`: the first click, wheel or key takes control, and a pause gives it back.
   */
  control: "held" | "on-input";
  onState: (state: LiveSurfaceState) => void;
  /** Another device took control. Not called for control this viewer gave up. */
  onControlTaken?: () => void;
};

export type LiveSurfaceSession = {
  /** Off screen: the host may stop encoding. The socket and the picture stay. */
  setPaused(paused: boolean): void;
  setControl(on: boolean): void;
  /**
   * One input. False when the live path did not take it, so the caller may
   * send it the older way. A bare pointer move never takes control.
   * `now`: refuse it unless this view is in control on the open socket, for
   * input that must not be lost while control is asked for.
   */
  send(event: SurfaceInputEvent, options?: { now?: boolean }): boolean;
  /** Ends the view. The canvas keeps its last picture. Idempotent. */
  stop(): void;
};

const REDIAL_DELAYS_MS = [0, 250, 750, 1_500, 3_000];
/** The app is restarting, or the tab is gone: worth asking, not in a hurry. */
const NOT_RUNNING_DELAY_MS = 1_500;
/** With no first picture for this long the caller shows the older view. */
const FIRST_PICTURE_BUDGET_MS = 6_000;
/** A view that worked gets longer: a machine that wakes, a network that changes. */
const RECONNECT_BUDGET_MS = 12_000;
const UNAVAILABLE_RETRY_MS = 20_000;
/** An open socket that brings no picture for this long is replaced. */
const SOCKET_PICTURE_MS = 6_000;
/** Records with no picture for this long: the decoder waits for a keyframe. */
const STARVED_MS = 400;
/** Decoder failures in a row, each on a new socket, before the older view. */
const DECODER_GIVE_UP = 3;

const ACK_BATCH_RECORDS = 4;
const ACK_MAX_DELAY_MS = 40;

const RENEW_EVERY_MS = SURFACE_CONTROL_GRANT_TTL_MS / 3;
const CONTROL_RETRY_MS = 3_000;
const CONTROL_RETRIES = 6;
/** `on-input` control is given back after this long without input. */
const CONTROL_IDLE_MS = 25_000;
/** Input waiting for a grant. Older than this it would land on another picture. */
const PENDING_INPUT_MS = 1_500;
/** Movement past this many waiting inputs is dropped. Presses, keys and text never are. */
const PENDING_INPUT_MAX = 64;

/**
 * Why a view opens again. `unavailable`: no live video there right now (the
 * desktop app may start later). `unsupported`: there never will be on this
 * host. Both show the older view at once.
 */
type RedialReason = "lost" | "failed" | "not-running" | "unavailable" | "unsupported";

function ticketRefusal(error: unknown): RedialReason {
  const { code, message } = parseCodedErrorMessage(error);
  if (code === SURFACE_STREAM_UNAVAILABLE_CODE) return "unavailable";
  if (code === SURFACE_STREAM_NOT_RUNNING_CODE) return "not-running";
  return isUnsupportedAdeActionError(error)
    || isUnknownAdeActionMessage(message)
    || isUnavailableOnConnectedHostMessage(message) ? "unsupported" : "failed";
}

export function createLiveSurfaceSession(options: LiveSurfaceSessionOptions): LiveSurfaceSession {
  const { target, canvas } = options;
  let stopped = false;
  let paused = false;
  let state = INITIAL_LIVE_SURFACE_STATE;
  const log = (event: string, data: Record<string, unknown>): void =>
    logRendererDebugEvent(`live_view.${event}`, { surface: target.surface, ...data });

  /* ── The socket in use ────────────────────────────────────────────────── */

  type Link = { socket: WebSocket | null; ticket: SurfaceStreamTicket | null; close: () => void };
  let link: Link | null = null;
  let redialTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let decoderFailures = 0;
  /** Since when the view has been without a live picture. */
  let withoutPictureSince = Date.now();

  /* ── Control ──────────────────────────────────────────────────────────── */

  let wantsControl = false;
  /** The person asked just now, so control may be taken from another device. A renewal may not. */
  let mayTake = false;
  let asking = false;
  /**
   * The socket the host granted control on. After a drop control stays on, and
   * input waits until the new socket has it too: the host ignores it before.
   */
  let grantedLink: Link | null = null;
  /** The app session control was asked for. Null for a tab, and while nobody asked. */
  let controlledApp: string | null = null;
  let failedRenewals = 0;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let lastInputAt = 0;
  let pending: Array<{ event: SurfaceInputEvent; at: number }> = [];

  const update = (patch: Partial<LiveSurfaceState>): void => {
    if (stopped) return;
    const next = { ...state, ...patch };
    if ((Object.keys(patch) as Array<keyof LiveSurfaceState>).every((key) => state[key] === next[key])) return;
    state = next;
    options.onState(state);
  };

  const post = (message: Record<string, unknown> | SurfaceInputEvent): boolean => {
    const socket = link?.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };

  const grant = (args: { viewerId: string; renew?: boolean; revoke?: boolean }): Promise<SurfaceControlGrant> => {
    const sessionId = link?.ticket?.sessionId;
    return options.requestGrant({ ...target, ...(sessionId ? { sessionId } : {}), ...args });
  };

  const dropControl = (): void => {
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = null;
    pending = [];
    grantedLink = null;
    controlledApp = null;
    update({ controlling: false });
  };

  const releaseControl = (): void => {
    wantsControl = false;
    mayTake = false;
    const viewerId = link?.ticket?.viewerId;
    const held = state.controlling || asking;
    if (state.controlling) post({ t: "ptr", p: "cancel" });
    dropControl();
    if (held && viewerId) void grant({ viewerId, revoke: true }).catch(() => {});
  };

  const askControl = (): void => {
    const asked = link;
    const renew = !mayTake;
    const viewerId = asked?.ticket?.viewerId;
    if (asking || paused || !viewerId || !wantsControl) return;
    if (options.control === "on-input" && state.controlling && Date.now() - lastInputAt > CONTROL_IDLE_MS) {
      releaseControl();
      return;
    }
    asking = true;
    controlledApp ??= asked.ticket?.sessionId ?? null;
    const again = (delayMs: number): void => {
      if (renewTimer) clearTimeout(renewTimer);
      renewTimer = setTimeout(askControl, delayMs);
    };
    grant({ viewerId, ...(renew ? { renew: true } : {}) }).then(() => {
      asking = false;
      if (stopped || link !== asked) {
        // The socket was replaced while asking: its successor asks for itself.
        if (!stopped) askControl();
        return;
      }
      if (!wantsControl) {
        void grant({ viewerId, revoke: true }).catch(() => {});
        return;
      }
      mayTake = false;
      failedRenewals = 0;
      grantedLink = asked;
      update({ controlling: true, controlRefused: false });
      again(RENEW_EVERY_MS);
      const now = Date.now();
      const waiting = pending.filter((entry) => now - entry.at <= PENDING_INPUT_MS);
      pending = [];
      for (const entry of waiting) post(entry.event);
    }, (error: unknown) => {
      asking = false;
      if (stopped || link !== asked) {
        // The new socket asked while this answer was still out, and was not heard.
        if (!stopped) askControl();
        return;
      }
      const { code } = parseCodedErrorMessage(error);
      if (code === SURFACE_CONTROL_TAKEN_CODE) {
        wantsControl = false;
        dropControl();
        options.onControlTaken?.();
        return;
      }
      failedRenewals += 1;
      if (state.controlling && failedRenewals <= CONTROL_RETRIES) {
        // A renewal the network lost. The grant still has time left.
        again(CONTROL_RETRY_MS);
        return;
      }
      wantsControl = false;
      failedRenewals = 0;
      dropControl();
      log("control_refused", { code: code ?? null });
      // The app closing is a moment. Any other answer is this viewer's rights.
      if (code !== SURFACE_STREAM_NOT_RUNNING_CODE) update({ controlRefused: true });
    });
  };

  const onNote = (text: string): void => {
    let note: { t?: unknown; state?: unknown };
    try {
      note = JSON.parse(text) as typeof note;
    } catch {
      return;
    }
    if (note.t !== "control") return;
    if (note.state === "taken") {
      wantsControl = false;
      dropControl();
      options.onControlTaken?.();
    } else if (note.state === "ended") {
      if (options.control === "held" && wantsControl) {
        // The host takes nothing until it answers again, so input waits for that.
        grantedLink = null;
        askControl();
      } else {
        wantsControl = false;
        dropControl();
      }
    }
  };

  /* ── Opening, and opening again ───────────────────────────────────────── */

  const redial = (reason: RedialReason): void => {
    if (stopped) return;
    link?.close();
    link = null;
    // A still page may have drawn its last picture long ago.
    if (state.phase === "live") withoutPictureSince = Date.now();
    const waited = Date.now() - withoutPictureSince;
    const budget = state.hasPicture ? RECONNECT_BUDGET_MS : FIRST_PICTURE_BUDGET_MS;
    const giveUp = reason === "unsupported" || reason === "unavailable" || (reason !== "not-running" && waited > budget);
    if (giveUp) {
      if (state.phase !== "unavailable") log("gave_up", { reason, hadPicture: state.hasPicture, waitedMs: waited });
      if (state.controlling || wantsControl) {
        wantsControl = false;
        dropControl();
      }
      update({ phase: "unavailable" });
    } else if (state.phase !== "unavailable") {
      update({ phase: state.hasPicture ? "reconnecting" : "connecting" });
    }
    let delay = REDIAL_DELAYS_MS[Math.min(attempts, REDIAL_DELAYS_MS.length - 1)]!;
    if (reason === "not-running") delay = NOT_RUNNING_DELAY_MS * Math.min(attempts + 1, 5);
    if (state.phase === "unavailable") delay = UNAVAILABLE_RETRY_MS;
    attempts += 1;
    if (redialTimer) clearTimeout(redialTimer);
    // An older host stays one: ask again only when this view is opened again.
    if (reason === "unsupported" && !state.hasPicture) return;
    redialTimer = setTimeout(() => {
      redialTimer = null;
      void dial();
    }, delay);
  };

  const dial = async (): Promise<void> => {
    if (stopped || paused || link) return;
    const mine: Link = { socket: null, ticket: null, close: () => {} };
    link = mine;
    const current = (): boolean => !stopped && link === mine;
    try {
      mine.ticket = await options.requestTicket({ ...target });
    } catch (error) {
      if (current()) redial(ticketRefusal(error));
      return;
    }
    if (!current()) return;
    if (!mine.ticket.url) {
      redial("unsupported");
      return;
    }
    // Control, or the ask for it, was for the app that is gone. So was the input that waits.
    if (controlledApp != null && controlledApp !== mine.ticket.sessionId) {
      wantsControl = false;
      dropControl();
    }
    openSocket(mine, mine.ticket.url, current);
  };

  const openSocket = (mine: Link, url: string, current: () => boolean): void => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      redial("failed");
      return;
    }
    mine.socket = socket;
    socket.binaryType = "arraybuffer";
    const parser = createVideoRecordParser();
    let player: H264StreamPlayer | null = null;
    let records: H264RecordHandlers | null = null;
    let jpeg = false;

    /* Pictures. */
    let pictureTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (current()) redial("failed");
    }, SOCKET_PICTURE_MS);
    let undrawn = 0;
    let lastDrawnAt = Date.now();
    let starvedTimer: ReturnType<typeof setTimeout> | null = null;
    const drawn = (): void => {
      undrawn = 0;
      lastDrawnAt = Date.now();
      withoutPictureSince = lastDrawnAt;
      if (state.phase === "live") return;
      if (pictureTimer) clearTimeout(pictureTimer);
      pictureTimer = null;
      attempts = 0;
      update({ phase: "live", hasPicture: true });
    };
    const watchStarvation = (): void => {
      starvedTimer ??= setTimeout(() => {
        starvedTimer = null;
        if (!current() || paused || undrawn === 0) return;
        if (Date.now() - lastDrawnAt >= STARVED_MS) post({ t: "keyframe" });
        watchStarvation();
      }, STARVED_MS);
    };

    let decodingJpeg = false;
    let nextJpeg: Uint8Array | null = null;
    const paintJpeg = async (): Promise<void> => {
      if (decodingJpeg) return;
      decodingJpeg = true;
      while (nextJpeg && current()) {
        const bytes = nextJpeg;
        nextJpeg = null;
        try {
          const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/jpeg" }));
          if (current() && jpeg) {
            if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
            }
            canvas.getContext("2d", { alpha: false })?.drawImage(bitmap, 0, 0);
            drawn();
          }
          bitmap.close();
        } catch {
          // One unreadable picture. The next one replaces it.
        }
      }
      decodingJpeg = false;
    };

    const startPlayer = (): void => {
      if (player) return;
      player = createH264StreamPlayer({
        source: {
          kind: "push",
          subscribe(handlers) {
            records = handlers;
            return () => {
              if (records === handlers) records = null;
            };
          },
        },
        canvas,
        streamName: "live view",
        onFrame: () => {
          if (!current()) return;
          decoderFailures = 0;
          drawn();
        },
        onStatus: (status) => {
          if (!current()) return;
          // A pushed stream cannot ask for the keyframe a new decoder needs, so this does.
          if (status === "connecting" && undrawn > 0) post({ t: "keyframe" });
          if (status !== "error") return;
          decoderFailures += 1;
          log("decoder_failed", { failures: decoderFailures });
          redial(decoderFailures >= DECODER_GIVE_UP ? "unsupported" : "failed");
        },
      });
    };

    const onConfig = (packet: Uint8Array): boolean => {
      const config = readSurfaceConfigRecord(packet);
      if (!config || typeof config.codec !== "string") return false;
      jpeg = config.codec === SURFACE_STREAM_JPEG_CODEC;
      if (!jpeg && !isWebCodecsAvailable()) {
        redial("unsupported");
        return false;
      }
      const { width = 0, height = 0 } = config;
      if (width > 0 && height > 0) {
        update({
          geometry: {
            width,
            height,
            viewportWidth: config.viewportWidth || width,
            viewportHeight: config.viewportHeight || height,
          },
        });
      }
      if (jpeg) {
        player?.stop();
        player = null;
      } else {
        startPlayer();
      }
      return true;
    };

    /* Acks: how the relay measures how far behind this viewer is. */
    let received = 0;
    let acked = 0;
    let ackedAt = 0;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    const ack = (): void => {
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = null;
      if (received <= acked || !current()) return;
      acked = received;
      ackedAt = performance.now();
      post({ t: "ack", n: acked });
    };

    socket.onmessage = (event: MessageEvent) => {
      if (!current()) return;
      if (typeof event.data === "string") {
        onNote(event.data);
        return;
      }
      const packet = new Uint8Array(event.data as ArrayBuffer);
      received += 1;
      if (
        received <= ACK_BATCH_RECORDS
        || received - acked >= ACK_BATCH_RECORDS
        || isVideoRecordKeyframePacket(packet)
        || performance.now() - ackedAt >= ACK_MAX_DELAY_MS
      ) ack();
      else ackTimer ??= setTimeout(ack, ACK_MAX_DELAY_MS);
      try {
        // The relay sends one record a message.
        if (packet[4] === VIDEO_RECORD_TYPE_CONFIG && !onConfig(packet)) return;
        for (const record of parser.push(packet)) {
          if (record.kind === "access-unit") {
            undrawn += 1;
            watchStarvation();
            if (jpeg) {
              nextJpeg = record.bytes;
              void paintJpeg();
              continue;
            }
          }
          if (!jpeg) records?.onRecord(record);
        }
      } catch {
        redial("failed");
      }
    };
    socket.onopen = () => {
      if (!current()) return;
      if (paused) post({ t: "hidden" });
      update({ controlRefused: false });
      if (wantsControl) askControl();
    };
    socket.onclose = (event) => {
      if (!current()) return;
      log("socket_closed", { code: event.code, reason: event.reason, phase: state.phase });
      redial("lost");
    };
    mine.close = () => {
      if (pictureTimer) clearTimeout(pictureTimer);
      if (starvedTimer) clearTimeout(starvedTimer);
      if (ackTimer) clearTimeout(ackTimer);
      player?.stop();
      player = null;
      try {
        socket.close();
      } catch {
        // Already closing.
      }
    };
  };

  void dial();

  return {
    setPaused(next) {
      if (stopped || paused === next) return;
      paused = next;
      if (paused) {
        pending = [];
        if (redialTimer) clearTimeout(redialTimer);
        redialTimer = null;
        post({ t: "hidden" });
        return;
      }
      withoutPictureSince = Date.now();
      if (link) {
        post({ t: "visible" });
        if (wantsControl) askControl();
      } else {
        attempts = 0;
        void dial();
      }
    },

    setControl(on) {
      if (stopped) return;
      if (!on) {
        releaseControl();
        return;
      }
      wantsControl = true;
      mayTake = true;
      lastInputAt = Date.now();
      update({ controlRefused: false });
      askControl();
    },

    send(event, { now = false } = {}) {
      if (stopped || paused || state.phase !== "live" || state.controlRefused) return false;
      const bareMove = event.t === "ptr" && event.p === "move";
      if (state.controlling && grantedLink === link) {
        if (!bareMove) lastInputAt = Date.now();
        return post(event);
      }
      if (now) return false;
      if (options.control === "held" && !wantsControl) return false;
      if (!asking && bareMove) return false;
      // A release with nothing pressed takes nothing.
      if (!asking && event.t === "ptr" && event.p !== "down") return true;
      lastInputAt = Date.now();
      const movement = bareMove || event.t === "wheel";
      if (!movement || pending.length < PENDING_INPUT_MAX) pending.push({ event, at: lastInputAt });
      if (!asking) {
        // Control that only lost its socket is asked for again, and not taken from another device.
        if (!state.controlling) mayTake = true;
        wantsControl = true;
        askControl();
      }
      return true;
    },

    stop() {
      if (stopped) return;
      releaseControl();
      stopped = true;
      if (redialTimer) clearTimeout(redialTimer);
      redialTimer = null;
      link?.close();
      link = null;
    },
  };
}

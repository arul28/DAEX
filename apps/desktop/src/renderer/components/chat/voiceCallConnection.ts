import { isWebClientMode } from "../../lib/webClientMode";
// ---------------------------------------------------------------------------
// Module-scoped voice call connection lifecycle & canonical UI action router.
//
// Owns live audio media, host sync polling, 30s idle / 10m silent-ceiling
// timers, OS sleep/lock hangup, tab/pane persistence (`retainedInWindowCalls`),
// and cross-window BroadcastChannel handoff OUTSIDE React component mount so
// switching tabs (Work -> PRs / Lanes / Settings) never drops heartbeats or
// triggers the brain's 20-second orphan timer.
// ---------------------------------------------------------------------------

import type {
  AgentChatCodexRealtimeCaption,
  AgentChatGeminiVoiceTranscriptLine,
  AgentChatVoiceEndCause,
  AgentChatVoiceEndReason,
  OpenProjectBinding,
  VoiceUiAction,
} from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import type { VoiceEngine } from "../../../shared/codexVoice";
import { captureError } from "../../../shared/sentry/capture";
import { navigateToAppTarget, openUrlInAdeBrowser } from "../../lib/openExternal";
import { globalVoiceRecorder } from "../../services/globalVoiceRecorder";
import { nextFilesOpenNonce, requestFilesOpenInTools } from "../files/v2/filesOpenRequests";
import { requestGitDiffOpenInTools, requestWorkTool } from "../terminals/workToolRequests";
import type { AgentChatApi } from "./agentChatApi";
import { withChatPin } from "./chatMachinePin";
import type { GeminiVoiceLiveHandle, GeminiVoiceUsageCounters } from "./geminiVoiceTransport";
import { playVoiceCue } from "./voiceCues";

export const STATE_FALLBACK_POLL_MS = 2_000;
export const GEMINI_SYNC_POLL_MS = 1_500;
export const LEVEL_TICK_MS = 80;
/** RMS above this counts as sound; below it is room noise. */
export const SPEAKING_THRESHOLD = 0.035;
/** How long "Speaking" lingers after the model's audio drops, so it does not flicker. */
export const SPEAKING_HOLD_MS = 450;
/**
 * Quiet speech stays under the level meter's threshold. This is dictation's own
 * line for sound.
 */
const QUIET_SPEECH_RMS = 0.006;
/**
 * Auto-hangup after 30s of real silence. Quiet speech, a running lookup, a
 * followed agent turn, a muted microphone and a reconnect are not silence.
 */
export const IDLE_HANGUP_MS = 30_000;
/** Show the quiet countdown on Bar D during the final 10s before idle hangup. */
export const IDLE_COUNTDOWN_WINDOW_MS = 10_000;
/** Hard silent ceiling even if a followed agent turn stalls. */
export const SILENT_CEILING_MS = 10 * 60_000;
/** Keep the last completed lookup line visible on Bar D briefly before collapsing back to 1 row. */
export const ACTIVITY_LINGER_MS = 5_000;
export const TRANSFER_TIMEOUT_MS = 12_000;
/** The brain ends a call it has not heard from for this long (`ORPHAN_AFTER_MS` of each engine's session). */
const HOST_LOST_MS: Record<VoiceEngine, number> = { daex: 20_000, codex: 15_000 };
const HOST_RECONNECTING_NOTICE_MS = 6_000;
/** The call ends this long before its token does, while a clean goodbye still gets through. */
const EXPIRY_MARGIN_MS = 15_000;
const EXPIRY_NOTICE_MS = 60_000;

export type VoiceBarActivity = {
  kind: "lookup" | "surface" | "handoff";
  label: string;
  detail?: string;
  running: boolean;
  ok?: boolean;
  updatedAt: number;
};

export type CodexMedia = {
  kind: "codex";
  pc: RTCPeerConnection;
  stream: MediaStream;
  audio: HTMLAudioElement;
  audioContext: AudioContext | null;
  micAnalyser: AnalyserNode | null;
  speakerAnalyser: AnalyserNode | null;
};

export type GeminiMedia = {
  kind: "daex";
  handle: GeminiVoiceLiveHandle;
  interactionId: string;
  authToken: string;
  source: "daex" | "byo";
};

export type VoiceMedia = CodexMedia | GeminiMedia;

export type VoiceUiPatch = {
  captions?: AgentChatCodexRealtimeCaption[];
  activity?: VoiceBarActivity | null;
  working?: boolean;
  micLevel?: number;
  speaking?: boolean;
  muted?: boolean;
  idleSecondsLeft?: number | null;
  /** What the person should know about the call itself: a lost link, or the end of its 30 minutes. */
  notice?: string | null;
  ended?: { error: string | null };
};

export type VoiceConnection = {
  callId: string;
  api: AgentChatApi;
  sessionId: string;
  machine: string;
  laneId: string | null;
  provider?: string;
  pin: OpenProjectBinding | null;
  engine: VoiceEngine;
  fallbackFrom: VoiceEngine | null;
  token: string | null;
  startedAt: number;
  /** True once setup succeeded and the call went live (prevents cancelled setups from recording completed calls). */
  wentLive: boolean;
  cancelPendingMint?: () => void;
  media: VoiceMedia | null;
  remote?: BroadcastChannel;
  lastMediaAt?: number;
  nextTranscriptSeq: number;
  pendingTranscript: AgentChatGeminiVoiceTranscriptLine[];
  ackedOutboundSeq: number;
  pendingUserSpokeText: string | null;
  pendingUserSpokeSeq: number;
  pendingModelSpoke: boolean;
  pendingModelSpokeSeq: number;
  syncErrorReported?: boolean;
  lookupCount: number;
  handoffCount: number;
  soundCues: boolean;
  lastActivityAt: number;
  /**
   * Last moment something held off the idle hang-up without being activity.
   * Apart from `lastActivityAt`, so the 10 minute silent ceiling still counts.
   */
  notIdleAt?: number;
  muted?: boolean;
  runningLookups?: number;
  /** The audio link to the voice service is being set up again. */
  reconnecting?: boolean;
  /** When the voice service stops taking this call's token, by this computer's clock. */
  expiresAt?: number;
  followingCallTurn: boolean;
  activity: VoiceBarActivity | null;
  captions: AgentChatCodexRealtimeCaption[];
  working: boolean;
  closed: boolean;
  /** Module-owned teardown of timers/subscriptions attached to this connection. */
  stopLoops?: () => void;
  endCallTimer?: number;
  onUiUpdate?: (patch: VoiceUiPatch) => void;
  onUiAction?: (action: VoiceUiAction) => void;
};

/** A single-use cross-window transfer within this desktop. Never persist it or put it in a URL. */
export type ExistingVoiceCall = {
  transferId: string;
  sessionId: string;
  machine: string;
  engine: VoiceEngine;
  fallbackFrom: VoiceEngine | null;
  token: string;
  startedAt: number;
  channel: string;
};

export function logVoice(message: string, detail?: unknown): void {
  if (isWebClientMode()) return;
  if (detail === undefined) console.info(`[voice] ${message}`);
  else console.info(`[voice] ${message}`, detail);
}

let pageUnloading = false;

function reportVoiceIpcFailure(op: string, error: unknown, engine: VoiceEngine): void {
  if (pageUnloading || isWebClientMode()) return;
  if (error instanceof DOMException && error.name === "AbortError") return;
  const message = error instanceof Error ? error.message : String(error);
  if (/\b(?:aborted|cancelled|canceled|destroyed|disposed|window was closed)\b/i.test(message)) return;
  console.warn(`[voice] ${op} failed`, message);
  captureError(error, {
    fingerprint: ["daex_voice", "renderer_ipc_failed", op],
    tags: { area: "daex_voice", op, engine },
    handled: true,
  });
}

export function sameCaptions(
  a: AgentChatCodexRealtimeCaption[],
  b: AgentChatCodexRealtimeCaption[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right || left.id !== right.id || left.role !== right.role || left.text !== right.text || left.final !== right.final) {
      return false;
    }
  }
  return true;
}

function rms(analyser: AnalyserNode | null, buffer: Float32Array<ArrayBuffer>): number {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const v = buffer[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / buffer.length);
}

export function sampleLevels(media: VoiceMedia) {
  const buffer = new Float32Array(512);
  let lastSpokeAt = -Infinity;
  let noiseFloor = Infinity;
  let voiced = 0;
  return () => {
    const muted = media.kind === "daex"
      ? media.handle.isMuted()
      : !media.stream.getAudioTracks().some((track) => track.enabled);
    const micAnalyser = media.kind === "daex" ? media.handle.micAnalyser : media.micAnalyser;
    const speakerAnalyser = media.kind === "daex" ? media.handle.getSpeakerAnalyser() : media.speakerAnalyser;
    const mic = muted ? 0 : rms(micAnalyser, buffer);
    // Speech rises and falls, a fan does not: only sound well above the room's
    // own steady noise counts. It has to last a few ticks, so a click or the
    // countdown's own tone does not.
    noiseFloor = Math.min(mic, noiseFloor * 1.02 + 0.00001);
    voiced = mic > Math.max(QUIET_SPEECH_RMS, noiseFloor * 3) ? Math.min(10, voiced + 2) : Math.max(0, voiced - 1);
    const now = performance.now();
    if (rms(speakerAnalyser, buffer) > SPEAKING_THRESHOLD) lastSpokeAt = now;
    return { muted, micLevel: Math.min(1, mic / 0.2), heard: voiced >= 8, speaking: now - lastSpokeAt < SPEAKING_HOLD_MS };
  };
}

/**
 * In-window tab/pane persistence: when a chat composer unmounts because the
 * user switched to PRs, Lanes, or Settings, its live connection parks here with
 * its sync heartbeat, idle/ceiling timers, and OS suspend handler still running.
 */
export const retainedInWindowCalls = new Map<string, VoiceConnection>();
export const retainedKey = (sessionId: string, machine: string) => `${sessionId}::${machine}`;

const activeConnections = new Set<VoiceConnection>();
/** Pending async startup attempts (mic acquired / minting / connecting) cancelled on sleep or pagehide. */
const pendingStartupCancels = new Set<() => void>();
/** Deferred DAEX usage/revoke settlements waiting on the 400ms completion drain; flushed synchronously on `pagehide`. */
const pendingDeferredSettlements = new Set<() => void>();

let offSuspend: (() => void) | undefined;
export function registerPendingVoiceAttempt(cancel: () => void, pin?: OpenProjectBinding | null): () => void {
  // Refresh even when the federated proxy is unchanged. The previous call
  // might have belonged to a different computer.
  offSuspend?.();
  offSuspend = window.ade?.voice?.onSystemSuspend?.(suspendVoice, pin);
  pendingStartupCancels.add(cancel);
  return () => {
    pendingStartupCancels.delete(cancel);
  };
}

/** Main holds an update's restart while a call runs. The web has no main, and its stand-in for this rejects. */
function reportCallActive(): void {
  if (isWebClientMode()) return;
  window.ade?.app?.reportVoiceCallActive?.(activeConnections.size > 0);
}

globalVoiceRecorder.callInProgress = () => activeConnections.size > 0 || pendingStartupCancels.size > 0;

export function cancelAllPendingAttempts(): void {
  for (const cancel of [...pendingStartupCancels]) {
    pendingStartupCancels.delete(cancel);
    try {
      cancel();
    } catch {
      // Best-effort cancellation during sleep/pagehide.
    }
  }
}

export function releaseMedia(media: VoiceMedia): void {
  if (media.kind === "daex") {
    void media.handle.close().catch(() => {});
    return;
  }
  media.stream.getTracks().forEach((track) => track.stop());
  media.pc.close();
  media.audio.pause();
  media.audio.srcObject = null;
  void media.audioContext?.close().catch(() => {});
}

const ZERO_USAGE: GeminiVoiceUsageCounters = {
  inputAudioTokens: 0,
  inputVideoTokens: 0,
  inputTextTokens: 0,
  cachedInputTokens: 0,
  outputAudioTokens: 0,
  outputTextTokens: 0,
};

function settleDaexUsageAndRevoke(
  connection: VoiceConnection,
  capturedMedia: GeminiMedia,
  usage: GeminiVoiceUsageCounters,
  durationSeconds: number,
  endReason: AgentChatVoiceEndReason,
): void {
  void window.ade?.voice?.revokeToken({
    interactionId: capturedMedia.interactionId,
    authToken: capturedMedia.authToken,
    source: capturedMedia.source,
  }).catch((error: unknown) => reportVoiceIpcFailure("revoke_token", error, "daex"));
  void window.ade?.voice?.reportUsage({
    source: capturedMedia.source,
    engine: "daex",
    callId: connection.callId,
    interactionId: capturedMedia.interactionId,
    fallbackFrom: connection.fallbackFrom,
    endReason,
    durationSeconds,
    lookupCount: connection.lookupCount,
    handoffCount: connection.handoffCount,
    ...usage,
    provider: connection.provider,
    sessionId: connection.sessionId,
  }).catch((error: unknown) => reportVoiceIpcFailure("report_usage", error, "daex"));
}

function settleAndStopCall(
  connection: VoiceConnection,
  capturedMedia: VoiceMedia | null,
  capturedUsage: GeminiVoiceUsageCounters | null,
  notifyBrain: boolean,
  endReason: AgentChatVoiceEndReason = "user",
  error: string | null = null,
  skipDaexUsage = false,
): void {
  const { api, pin, sessionId, token, engine } = connection;
  const durationSeconds = Math.max(0, Math.round((Date.now() - connection.startedAt) / 1000));

  if (engine === "daex") {
    const usage = capturedUsage ?? ZERO_USAGE;
    const geminiStop = api.codex.geminiStop;
    if (notifyBrain && token && geminiStop) {
      const trailing = connection.pendingTranscript.splice(0, connection.pendingTranscript.length);
      void withChatPin(pin, (chatPin) => geminiStop({
        sessionId,
        token,
        endReason,
        error,
        transcriptLines: trailing,
      }, chatPin)).catch((err: unknown) => reportVoiceIpcFailure("gemini_stop", err, "daex"));
    }
    if (!skipDaexUsage && capturedMedia?.kind === "daex") {
      settleDaexUsageAndRevoke(connection, capturedMedia, usage, durationSeconds, endReason);
    }
    return;
  }

  if (notifyBrain && token) {
    void withChatPin(pin, (chatPin) => api.codex.realtimeStop({ sessionId, token, endReason, error }, chatPin))
      .catch((err: unknown) => reportVoiceIpcFailure("codex_stop", err, "codex"));
  }
  if (!connection.wentLive) return;
  void window.ade?.voice?.reportUsage({
    source: "byo",
    engine: "codex",
    callId: connection.callId,
    fallbackFrom: connection.fallbackFrom,
    endReason,
    durationSeconds,
    lookupCount: 0,
    handoffCount: connection.handoffCount,
    ...ZERO_USAGE,
    provider: connection.provider,
    sessionId,
  }).catch((err: unknown) => reportVoiceIpcFailure("report_usage", err, "codex"));
}

export function closeConnection(
  connection: VoiceConnection,
  notifyHost: boolean,
  endReason: AgentChatVoiceEndReason = "user",
  error: string | null = null,
  playCue = false,
  syncOnly = false,
): void {
  if (connection.closed) return;
  connection.closed = true;
  connection.cancelPendingMint?.();
  connection.cancelPendingMint = undefined;
  activeConnections.delete(connection);
  const key = retainedKey(connection.sessionId, connection.machine);
  if (retainedInWindowCalls.get(key) === connection) {
    retainedInWindowCalls.delete(key);
  }
  if (connection.endCallTimer != null) {
    window.clearTimeout(connection.endCallTimer);
    connection.endCallTimer = undefined;
  }
  connection.stopLoops?.();
  connection.stopLoops = undefined;

  // Snapshot media, duration, and remote flag BEFORE releasing/clearing so
  // revokeToken and reportUsage always receive real DAEX session details
  // and transferred calls never double-stop.
  const capturedMedia = connection.media;
  const durationSeconds = Math.max(0, Math.round((Date.now() - connection.startedAt) / 1000));
  const wasMuted = capturedMedia?.kind === "daex"
    ? capturedMedia.handle.isMuted()
    : capturedMedia
      ? !capturedMedia.stream.getAudioTracks().some((t) => t.enabled)
      : false;
  const hadRemote = Boolean(connection.remote);

  if (playCue) {
    playVoiceCue("disconnect", { enabled: connection.soundCues, muted: wasMuted });
  }

  const deferDaexSettlement = Boolean(!hadRemote && !syncOnly && capturedMedia?.kind === "daex");
  if (capturedMedia) {
    connection.media = null;
    if (deferDaexSettlement && capturedMedia.kind === "daex") {
      // Wait briefly (~400ms max) for `connection.complete()` to deliver final
      // `interaction.completed` token counters before settling `/voice/usage`
      // and revoking the ephemeral token. Mic tracks stop synchronously inside
      // `close()`, and `pendingDeferredSettlements` ensures `pagehide` flushes
      // synchronously if the window reloads during the grace window.
      let settled = false;
      const flushSettlement = () => {
        if (settled) return;
        settled = true;
        pendingDeferredSettlements.delete(flushSettlement);
        settleDaexUsageAndRevoke(
          connection,
          capturedMedia,
          capturedMedia.handle.getUsage(),
          durationSeconds,
          endReason,
        );
      };
      pendingDeferredSettlements.add(flushSettlement);
      void capturedMedia.handle.close().catch(() => {}).finally(flushSettlement);
    } else {
      releaseMedia(capturedMedia);
    }
  }
  if (connection.remote) {
    connection.remote.postMessage("stop");
    connection.remote.close();
    connection.remote = undefined;
  }
  // Always settle usage & revoke ephemeral tokens on desktop main when this
  // window owns the call (`!hadRemote`); `notifyHost` gates only the brain stop RPC.
  if (!hadRemote) {
    const capturedUsage = capturedMedia?.kind === "daex" ? capturedMedia.handle.getUsage() : null;
    settleAndStopCall(connection, capturedMedia, capturedUsage, notifyHost, endReason, error, deferDaexSettlement);
  }
  const notifyUi = connection.onUiUpdate;
  connection.onUiUpdate = undefined;
  notifyUi?.({ ended: { error } });
}

/** One live call per window: ends every other one, on screen or parked. */
export function closeOtherLiveCalls(keep: VoiceConnection): void {
  for (const conn of new Set([...activeConnections, ...retainedInWindowCalls.values()])) {
    if (conn !== keep) closeConnection(conn, true, "user", null, false);
  }
}

/** How to report a call the brain ended by itself. An older brain gives no cause. */
function endedByHost(state: { endCause?: AgentChatVoiceEndCause; error: string | null }): {
  endReason: AgentChatVoiceEndReason;
  error: string | null;
} {
  if (state.endCause === "replaced") return { endReason: "error", error: "This call moved to another window or device." };
  if (state.endCause === "unknown_session") return { endReason: "error", error: `The computer running this chat restarted ${BRAND.NAME}.` };
  return { endReason: state.endCause ?? (state.error ? "error" : "user"), error: state.error };
}

/**
 * Starts connection-owned level/idle/ceiling timers and host sync polling so
 * parked calls stay alive across tab/pane switches and clean up reliably even
 * if the composer is unmounted.
 */
export function startConnectionLoops(connection: VoiceConnection): void {
  connection.wentLive = true;
  connection.stopLoops?.();
  let stopped = false;
  let syncInFlight = false;
  let lastSyncAt = Date.now();
  let wasMuted = false;
  let countingDown = false;
  const sample = connection.media ? sampleLevels(connection.media) : null;

  const tickTimer = window.setInterval(() => {
    if (stopped || connection.closed) return;
    const now = Date.now();
    const levels = sample?.();
    if (levels) {
      connection.muted = levels.muted;
      if (levels.speaking || levels.micLevel > 0.16) connection.lastActivityAt = now;
    }
    // Unmuting is the person coming back.
    if (wasMuted && !connection.muted) connection.lastActivityAt = now;
    wasMuted = Boolean(connection.muted);
    if (
      levels?.heard || connection.muted || connection.runningLookups
      || connection.followingCallTurn || connection.reconnecting
    ) {
      connection.notIdleAt = now;
    }

    if (now - connection.lastActivityAt >= SILENT_CEILING_MS) {
      closeConnection(connection, true, "ceiling_timeout", null, true);
      return;
    }
    // Counted from the last moment that was not idle, so the voice still gets
    // its 30s to report after a long lookup or agent turn.
    const idleLeft = IDLE_HANGUP_MS - (now - Math.max(connection.lastActivityAt, connection.notIdleAt ?? 0));
    if (idleLeft <= 0) {
      closeConnection(connection, true, "idle_timeout", null, true);
      return;
    }
    const idleSecondsLeft = idleLeft <= IDLE_COUNTDOWN_WINDOW_MS ? Math.ceil(idleLeft / 1000) : null;

    // A lookup can hold back the next sync. The brain waits for it too.
    if (connection.runningLookups) lastSyncAt = now;
    const unheardMs = now - lastSyncAt;
    if (unheardMs >= HOST_LOST_MS[connection.engine]) {
      closeConnection(connection, true, "error", "Lost connection to this chat's computer.", true);
      return;
    }
    const callLeft = connection.expiresAt == null ? Infinity : connection.expiresAt - EXPIRY_MARGIN_MS - now;
    if (callLeft <= 0) {
      closeConnection(connection, true, "error", "Voice calls are limited to 30 minutes. Call again to continue.", true);
      return;
    }
    const notice = unheardMs >= HOST_RECONNECTING_NOTICE_MS
      ? "Reconnecting to this chat's computer…"
      : connection.reconnecting
        ? "Reconnecting…"
        : callLeft <= EXPIRY_NOTICE_MS
          ? `Calls are limited to 30 minutes. Ending in ${Math.ceil(callLeft / 1000)}s`
          : null;

    const ending = idleSecondsLeft != null || callLeft <= EXPIRY_NOTICE_MS;
    if (ending && !countingDown) playVoiceCue("ending", { enabled: connection.soundCues });
    countingDown = ending;

    if (connection.activity && !connection.activity.running && now - connection.activity.updatedAt > ACTIVITY_LINGER_MS) {
      connection.activity = null;
      connection.onUiUpdate?.({ activity: null });
    }
    connection.onUiUpdate?.({
      ...(levels ? { micLevel: levels.micLevel, speaking: levels.speaking } : {}),
      idleSecondsLeft,
      notice,
    });
  }, LEVEL_TICK_MS);

  const pollHost = async () => {
    if (stopped || connection.closed || !connection.token) return;
    if (connection.lastMediaAt != null && Date.now() - connection.lastMediaAt > TRANSFER_TIMEOUT_MS) {
      closeConnection(connection, true, "error", "The voice window went away.", false);
      return;
    }
    if (syncInFlight) return;
    syncInFlight = true;
    const token = connection.token;
    try {
      const geminiSync = connection.api.codex.geminiSync;
      if (connection.engine === "daex" && geminiSync) {
        // Snapshot pending lines & versioned speech signals; clear ONLY if no newer signal arrived.
        const linesSnapshot = connection.pendingTranscript.slice();
        const userSpokeText = connection.pendingUserSpokeText ?? undefined;
        const userSpokeSeq = connection.pendingUserSpokeSeq;
        const modelSpoke = connection.pendingModelSpoke || undefined;
        const modelSpokeSeq = connection.pendingModelSpokeSeq;
        const ackOutboundSeq = connection.ackedOutboundSeq;
        const sync = await withChatPin(connection.pin, (chatPin) => geminiSync({
          sessionId: connection.sessionId,
          token,
          ...(linesSnapshot.length ? { transcriptLines: linesSnapshot } : {}),
          ...(ackOutboundSeq > 0 ? { ackOutboundSeq } : {}),
          ...(userSpokeText ? { userSpokeText } : {}),
          ...(modelSpoke ? { modelSpoke } : {}),
        }, chatPin));
        if (stopped || connection.closed) return;
        connection.syncErrorReported = false;
        if (linesSnapshot.length) {
          connection.pendingTranscript.splice(0, linesSnapshot.length);
        }
        if (userSpokeText && connection.pendingUserSpokeSeq === userSpokeSeq) {
          connection.pendingUserSpokeText = null;
        }
        if (modelSpoke && connection.pendingModelSpokeSeq === modelSpokeSeq) {
          connection.pendingModelSpoke = false;
        }
        connection.remote?.postMessage("attached");
        if (sync.status === "ended") {
          const { endReason, error } = endedByHost(sync);
          closeConnection(connection, false, endReason, error, true);
          return;
        }
        connection.working = sync.working;
        connection.followingCallTurn = sync.followingCallTurn;
        connection.handoffCount = sync.handoffs;
        connection.onUiUpdate?.({ working: sync.working });
        if (sync.pendingInputs.length && connection.media?.kind === "daex") {
          for (const item of sync.pendingInputs) {
            if (item.seq != null && item.seq <= connection.ackedOutboundSeq) continue;
            if (item.mode === "queue") connection.lastActivityAt = Date.now();
            const accepted = await connection.media.handle.sendInput(item.mode, item.text);
            if (!accepted) break;
            if (item.seq != null && item.seq > connection.ackedOutboundSeq) {
              connection.ackedOutboundSeq = item.seq;
            }
          }
        }
      } else if (connection.engine === "codex") {
        const state = await withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeState({
          sessionId: connection.sessionId,
          token,
        }, chatPin));
        if (stopped || connection.closed) return;
        connection.syncErrorReported = false;
        connection.remote?.postMessage("attached");
        if (state.status === "ended") {
          const { endReason, error } = endedByHost(state);
          closeConnection(connection, false, endReason, error, true);
          return;
        }
        connection.working = state.working;
        if (state.handoffs > connection.handoffCount) {
          connection.handoffCount = state.handoffs;
          connection.followingCallTurn = true;
          connection.lastActivityAt = Date.now();
        } else if (!state.working) {
          connection.followingCallTurn = false;
        }
        if (!sameCaptions(connection.captions, state.captions)) {
          connection.lastActivityAt = Date.now();
          connection.captions = state.captions;
          connection.onUiUpdate?.({ captions: state.captions });
        }
        connection.onUiUpdate?.({ working: state.working });
      }
      lastSyncAt = Date.now();
    } catch (error) {
      if (isWebClientMode()) {
        closeConnection(connection, true, "error", "Lost connection to the voice session.");
        return;
      }
      if (!connection.syncErrorReported) {
        connection.syncErrorReported = true;
        reportVoiceIpcFailure("state_sync", error, connection.engine);
      }
    } finally {
      syncInFlight = false;
    }
  };

  void pollHost();
  const unsubscribeEvents = connection.pin
    ? connection.api.onEvent((event) => {
        if (!stopped && !connection.closed && event.sessionId === connection.sessionId) {
          void pollHost();
        }
      }, connection.pin)
    : null;
  const pollIntervalMs = connection.engine === "daex" ? GEMINI_SYNC_POLL_MS : STATE_FALLBACK_POLL_MS;
  const syncTimer = window.setInterval(() => void pollHost(), pollIntervalMs);
  const onVisibility = () => {
    if (document.visibilityState === "visible") void pollHost();
  };
  document.addEventListener("visibilitychange", onVisibility);
  // Only an unplugged or revoked microphone fires this, never our own `stop()`.
  const onMicEnded = () => closeConnection(connection, true, "error", "Your microphone was disconnected.", true);
  const micStream = connection.media?.kind === "daex" ? connection.media.handle.stream : connection.media?.stream;
  const micTracks = micStream?.getAudioTracks() ?? [];
  for (const track of micTracks) track.addEventListener("ended", onMicEnded);

  activeConnections.add(connection);
  reportCallActive();
  connection.stopLoops = () => {
    stopped = true;
    activeConnections.delete(connection);
    reportCallActive();
    window.clearInterval(tickTimer);
    window.clearInterval(syncTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    for (const track of micTracks) track.removeEventListener("ended", onMicEnded);
    unsubscribeEvents?.();
  };
}

export function retainMediaAcrossWindows(connection: VoiceConnection, media: VoiceMedia, channel: string): void {
  const port = new BroadcastChannel(channel);
  const sample = sampleLevels(media);
  let lastRead = Date.now();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    window.clearInterval(timer);
    window.removeEventListener("pagehide", close);
    if (media.kind === "codex") media.pc.onconnectionstatechange = null;
    const usage = media.kind === "daex" ? media.handle.getUsage() : null;
    releaseMedia(media);
    port.postMessage("ended");
    port.close();
    settleAndStopCall(connection, media, usage, true, "user", null);
  };
  const timer = window.setInterval(() => {
    if (Date.now() - lastRead > TRANSFER_TIMEOUT_MS) close();
    else port.postMessage(sample());
  }, LEVEL_TICK_MS);
  port.onmessage = ({ data }) => {
    if (data === "stop") close();
    if (data === "attached") lastRead = Date.now();
    if (data === "toggle") {
      const nextMuted = !sample().muted;
      if (media.kind === "daex") media.handle.setMuted(nextMuted);
      else media.stream.getAudioTracks().forEach((track) => { track.enabled = !nextMuted; });
    }
  };
  if (media.kind === "codex") {
    media.pc.onconnectionstatechange = () => { if (media.pc.connectionState === "failed") close(); };
  }
  window.addEventListener("pagehide", close);
}

/**
 * Canonical renderer execution for `navigate_ui` actions returned by DAEX Voice.
 * Uses DAEX's real request channels (`requestWorkTool`, `requestFilesOpenInTools`,
 * built-in browser panel, and hash routing) so every advertised action works.
 */
export function executeVoiceUiAction(
  action: VoiceUiAction,
  context: {
    sessionId?: string | null;
    laneId: string | null;
    pin: OpenProjectBinding | null;
    isRetained?: () => boolean;
    onLocalAction?: (action: VoiceUiAction) => boolean;
  },
): void {
  if (context.onLocalAction?.(action)) return;
  switch (action.kind) {
    case "open_url": {
      openUrlInAdeBrowser(action.url, { runtimePin: context.pin });
      return;
    }
    case "open_pr": {
      window.location.hash = action.prNumber
        ? `#/prs?pr=${encodeURIComponent(String(action.prNumber))}`
        : "#/prs";
      return;
    }
    case "switch_lane": {
      window.location.hash = `#/lanes?laneId=${encodeURIComponent(action.laneId)}&focus=single`;
      return;
    }
    case "open_file": {
      const normalized = action.path.replace(/\\/g, "/");
      requestFilesOpenInTools({
        path: normalized,
        laneId: context.laneId,
        pin: context.pin,
        pathType: "file",
        ...(action.line ? { line: action.line } : {}),
        nonce: nextFilesOpenNonce(),
      });
      requestWorkTool("files");
      return;
    }
    case "open_diff": {
      const retained = Boolean(context.isRetained?.());
      requestGitDiffOpenInTools(action.path ?? null, context.laneId, context.pin, { openTool: !retained });
      if (retained && context.sessionId) {
        navigateToAppTarget({
          kind: "work",
          sessionId: context.sessionId,
          laneId: context.laneId,
          ...(context.pin?.kind === "remote" ? { accountMachineKey: context.pin.targetId } : {}),
        });
      }
      return;
    }
    case "open_panel": {
      if (action.panel === "browser") {
        requestWorkTool("browser");
        void window.ade?.builtInBrowser?.showPanel?.({}, context.pin ?? undefined).catch(() => {});
      } else if (action.panel === "app_control") {
        requestWorkTool("app-control");
      } else if (action.panel === "ios") {
        requestWorkTool("ios");
      } else if (action.panel === "android") {
        requestWorkTool("android");
      } else if (action.panel === "files") {
        requestWorkTool("files");
      } else if (action.panel === "git") {
        requestWorkTool("git");
      }
      return;
    }
  }
}

// Single window-level lifecycle listeners: end active, parked, and connecting calls on pagehide or OS sleep/lock.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    pageUnloading = true;
    cancelAllPendingAttempts();
    for (const flush of [...pendingDeferredSettlements]) {
      try { flush(); } catch { /* ignore */ }
    }
    for (const conn of [...activeConnections, ...retainedInWindowCalls.values()]) {
      closeConnection(conn, true, "user", null, false, true);
    }
    retainedInWindowCalls.clear();
  });
  window.addEventListener("pageshow", () => { pageUnloading = false; });
}

function suspendVoice(payload: { reason: "suspend" | "lock-screen" | "signed-out" }): void {
  const signedOut = payload.reason === "signed-out";
  cancelAllPendingAttempts();
  for (const flush of [...pendingDeferredSettlements]) {
    try { flush(); } catch { /* A failed settlement must not leave another microphone running. */ }
  }
  for (const conn of [...activeConnections, ...retainedInWindowCalls.values()]) {
    closeConnection(
      conn,
      true,
      signedOut ? "error" : "system_sleep",
      signedOut ? `The call ended because you signed out of ${BRAND.NAME}.` : null,
      false,
      isWebClientMode(),
    );
  }
  retainedInWindowCalls.clear();
}

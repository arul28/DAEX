import { isWebClientMode } from "../../lib/webClientMode";
// ---------------------------------------------------------------------------
// Module-scoped voice call connection lifecycle & canonical UI action router.
//
// Owns live audio media, host sync polling, the 30s idle and 10 minute limit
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
  VoiceHangUpReason,
  AppNavigationTarget,
  OpenProjectBinding,
  VoiceUiAction,
} from "../../../shared/types";
import { create } from "zustand";
import { BRAND } from "../../../shared/brand";
import { VOICE_CALL_LIMIT_MS, VOICE_CALL_WARNING_MS, type VoiceEngine } from "../../../shared/codexVoice";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { POPOUT_ROUTE_HASH } from "../../../shared/popoutRoute";
import { parseLoopbackUrl } from "../../../shared/remoteLoopbackUrl";
import { captureError } from "../../../shared/sentry/capture";
import { canOpenUrlOnThisMachine, navigateToAppTarget, openUrlInAdeBrowser, tryOpenExternalUrl } from "../../lib/openExternal";
import { focusWorkSession, openTargetInProject } from "../../lib/workSessionRequests";
import { globalVoiceRecorder } from "../../services/globalVoiceRecorder";
import { rootAppStoreApi, selectActiveProjectStateKey, type AppStoreApi } from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";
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
 * followed agent turn and a reconnect are not silence. A muted microphone
 * counts as silence when nothing else is happening.
 */
export const IDLE_HANGUP_MS = 30_000;
/** Show the quiet countdown on Bar D during the final 10s before idle hangup. */
export const IDLE_COUNTDOWN_WINDOW_MS = 10_000;
/** A brain that ends the call at the limit itself gets this long to do it. */
const LIMIT_BACKUP_MS = 5_000;
/** Keep the last completed lookup line visible on Bar D briefly before collapsing back to 1 row. */
export const ACTIVITY_LINGER_MS = 5_000;
export const TRANSFER_TIMEOUT_MS = 12_000;
/** The brain ends a call it has not heard from for this long (`ORPHAN_AFTER_MS` of each engine's session). */
const HOST_LOST_MS: Record<VoiceEngine, number> = { daex: 20_000, codex: 15_000 };
const HOST_RECONNECTING_NOTICE_MS = 6_000;
/** How long a chat may take to come on screen before the voice says it did not. */
const SHOW_CHAT_WAIT_MS = 3_000;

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
  /** Set in the last minute before the call's limit. */
  limitSecondsLeft?: number | null;
  /** What the person should know about the call itself: a lost link. */
  notice?: string | null;
  ended?: { error: string | null };
};

/** Where a call belongs: the top bar leads back there, and the voice opens things there. */
export type VoiceCallHome = {
  /** The page of a chat that does not open in Work (a Scout's). */
  page: AppNavigationTarget | null;
  /** The project tab the call was made from. Null for a Scout, which has no project. */
  store: AppStoreApi | null;
};

export type VoiceConnection = {
  callId: string;
  api: AgentChatApi;
  sessionId: string;
  machine: string;
  laneId: string | null;
  provider?: string;
  pin: OpenProjectBinding | null;
  offSuspend?: () => void;
  home?: VoiceCallHome;
  /** The chat's title or the Scout's name, once known. */
  name?: string | null;
  /** Reads a chat's title, which can change during the call. */
  readName?: () => Promise<string | null>;
  /** The chat's own call bar is on screen, so the top bar needs none. */
  barOnScreen?: boolean;
  engine: VoiceEngine;
  fallbackFrom: VoiceEngine | null;
  token: string | null;
  startedAt: number;
  /** Set when the brain warns of the call's limit and ends it there. Then this window only backs it up. */
  limitMs?: number;
  limitAnnounced?: boolean;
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
  /** Last moment something held off the idle hang-up without being activity. */
  notIdleAt?: number;
  muted?: boolean;
  runningLookups?: number;
  /** The audio link to the voice service is being set up again. */
  reconnecting?: boolean;
  followingCallTurn: boolean;
  activity: VoiceBarActivity | null;
  captions: AgentChatCodexRealtimeCaption[];
  working: boolean;
  closed: boolean;
  /** Module-owned teardown of timers/subscriptions attached to this connection. */
  stopLoops?: () => void;
  /** Sends the usage report that still waits for the final counts of a closed call. */
  flushSettlement?: () => void;
  endCallTimer?: number;
  onUiUpdate?: (patch: VoiceUiPatch) => void;
  /** The chat on screen opens what it can by itself (its own App Control and simulator drawers). */
  onLocalAction?: (action: VoiceUiAction) => boolean;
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
  limitMs?: number;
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

export function isMediaMuted(media: VoiceMedia): boolean {
  return media.kind === "daex"
    ? media.handle.isMuted()
    : !media.stream.getAudioTracks().some((track) => track.enabled);
}

function setMediaMuted(media: VoiceMedia, muted: boolean): void {
  if (media.kind === "daex") media.handle.setMuted(muted);
  else media.stream.getAudioTracks().forEach((track) => { track.enabled = !muted; });
}

export function sampleLevels(media: VoiceMedia) {
  const buffer = new Float32Array(512);
  let lastSpokeAt = -Infinity;
  let noiseFloor = Infinity;
  let voiced = 0;
  return () => {
    const muted = isMediaMuted(media);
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
 * its sync heartbeat, idle/limit timers, and OS suspend handler still running.
 */
export const retainedInWindowCalls = new Map<string, VoiceConnection>();
export const retainedKey = (sessionId: string, machine: string) => `${sessionId}::${machine}`;

const activeConnections = new Set<VoiceConnection>();
/** A call that is being set up: microphone, session, connection. Sleep, sign-out and pagehide cancel it. */
export type PendingVoiceAttempt = {
  sessionId: string;
  name: string | null;
  isScout: boolean;
  cancel: () => void;
};
const pendingAttempts = new Set<PendingVoiceAttempt>();
/** Deferred DAEX usage/revoke settlements waiting on the 400ms completion drain; flushed synchronously on `pagehide`. */
const pendingDeferredSettlements = new Set<() => void>();

export function registerPendingVoiceAttempt(attempt: PendingVoiceAttempt): () => void {
  pendingAttempts.add(attempt);
  reportCallActive();
  const offSuspend = window.ade?.voice?.onSystemSuspend?.(attempt.cancel);
  return () => {
    pendingAttempts.delete(attempt);
    reportCallActive();
    offSuspend?.();
  };
}

export function updatePendingVoiceAttemptName(attempt: PendingVoiceAttempt, name: string | null): void {
  if (attempt.name === name) return;
  attempt.name = name;
  if (pendingAttempts.has(attempt)) reportCallActive();
}

/** The call this window is on. Its chat can be on another page, behind a tab, or closed. */
export type LiveVoiceCall = {
  connection: VoiceConnection;
  sessionId: string;
  name: string | null;
  startedAt: number;
  muted: boolean;
  barOnScreen: boolean;
  /** No chat on any page shows it, so the next one to open can take it. */
  parked: boolean;
};

export const useLiveVoiceCall = create<{ call: LiveVoiceCall | null }>()(() => ({ call: null }));

function publishCall(connection: VoiceConnection): void {
  if (!activeConnections.has(connection)) return;
  useLiveVoiceCall.setState({
    call: {
      connection,
      sessionId: connection.sessionId,
      name: connection.name?.trim() || null,
      startedAt: connection.startedAt,
      muted: Boolean(connection.muted),
      barOnScreen: Boolean(connection.barOnScreen),
      parked: retainedInWindowCalls.get(retainedKey(connection.sessionId, connection.machine)) === connection,
    },
  });
}

function refreshCallName(connection: VoiceConnection): void {
  void connection.readName?.().then((name) => {
    if (!name || name === connection.name) return;
    connection.name = name;
    publishCall(connection);
    reportCallActive();
  });
}

export function setCallBarOnScreen(connection: VoiceConnection, onScreen: boolean): void {
  if (Boolean(connection.barOnScreen) === onScreen) return;
  connection.barOnScreen = onScreen;
  publishCall(connection);
  if (!onScreen) refreshCallName(connection);
}

/** The chat that showed the call left the page. The call goes on. */
export function parkCall(connection: VoiceConnection): void {
  connection.onUiUpdate = undefined;
  connection.onLocalAction = undefined;
  connection.barOnScreen = false;
  retainedInWindowCalls.set(retainedKey(connection.sessionId, connection.machine), connection);
  publishCall(connection);
  refreshCallName(connection);
}

/** The parked call of a chat that is on a page again, or null. */
export function takeParkedCall(key: string): VoiceConnection | null {
  const parked = retainedInWindowCalls.get(key);
  if (!parked || parked.closed) return null;
  retainedInWindowCalls.delete(key);
  publishCall(parked);
  return parked;
}

/** Called for every change of the microphone, from the call bar, the top bar or another window. */
export function noteCallMuted(connection: VoiceConnection, muted: boolean): void {
  if (connection.muted === muted) return;
  const wasMuted = Boolean(connection.muted);
  connection.muted = muted;
  // Unmuting is the person coming back.
  if (wasMuted && !muted) {
    connection.lastActivityAt = Date.now();
    connection.onUiUpdate?.({ muted, idleSecondsLeft: null });
  } else {
    connection.onUiUpdate?.({ muted });
  }
  publishCall(connection);
}

export function toggleCallMute(connection: VoiceConnection): void {
  if (connection.remote) {
    noteCallMuted(connection, !connection.muted);
    connection.remote.postMessage("toggle");
    return;
  }
  if (!connection.media) return;
  const muted = !isMediaMuted(connection.media);
  setMediaMuted(connection.media, muted);
  noteCallMuted(connection, muted);
}

/** A chat's title is quoted, so it reads as one thing in a sentence. */
export function spokenCallName(name: string | null | undefined, isScout: boolean): string {
  const text = name?.trim();
  if (!text) return isScout ? `a ${BRAND.BOT_NOUN}` : "another chat";
  return isScout ? text : `“${text}”`;
}

/** The call that a call with this chat would end: a live one, or one that is still connecting. */
export function callInTheWay(sessionId: string): { who: string; live: boolean } | null {
  for (const { sessionId: other, name, home } of activeConnections) {
    if (other !== sessionId) return { who: spokenCallName(name, Boolean(home?.page)), live: true };
  }
  for (const { sessionId: other, name, isScout } of pendingAttempts) {
    if (other !== sessionId) return { who: spokenCallName(name, isScout), live: false };
  }
  return null;
}

const WEB_CALL_SYNC_CHANNEL = "daex:voice-calls:v1";
const WEB_CALL_QUERY_TIMEOUT_MS = 80;
let webCallSyncChannel: BroadcastChannel | null = null;
const webCallQueryWaiters = new Map<string, {
  excludeSessionId: string;
  resolve: (call: { sessionId: string; who: string; live: boolean }) => void;
}>();

function currentWindowCall(): { sessionId: string; who: string; live: boolean } | null {
  const [call] = activeConnections;
  if (call) return { sessionId: call.sessionId, who: spokenCallName(call.name, Boolean(call.home?.page)), live: true };
  const [attempt] = pendingAttempts;
  if (attempt) return { sessionId: attempt.sessionId, who: spokenCallName(attempt.name, attempt.isScout), live: false };
  return null;
}

function getWebCallSyncChannel(): BroadcastChannel | null {
  if (!isWebClientMode() || typeof BroadcastChannel === "undefined") return null;
  if (webCallSyncChannel) return webCallSyncChannel;
  try {
    const channel = new BroadcastChannel(WEB_CALL_SYNC_CHANNEL);
    channel.onmessage = ({ data }) => {
      if (!data || typeof data !== "object") return;
      if (data.type === "query" && typeof data.id === "string") {
        const active = currentWindowCall();
        if (active) channel.postMessage({ type: "reply", id: data.id, ...active });
      } else if (
        data.type === "reply"
        && typeof data.id === "string"
        && typeof data.sessionId === "string"
        && typeof data.who === "string"
      ) {
        const waiter = webCallQueryWaiters.get(data.id);
        if (waiter && data.sessionId !== waiter.excludeSessionId) {
          webCallQueryWaiters.delete(data.id);
          waiter.resolve({ sessionId: data.sessionId, who: data.who, live: data.live !== false });
        }
      } else if (data.type === "cancel-pending") {
        cancelAllPendingAttempts();
      } else if (data.type === "end") {
        cancelAllPendingAttempts();
        for (const conn of new Set([...activeConnections, ...retainedInWindowCalls.values()])) {
          closeConnection(conn, true, "user", null, false);
        }
      }
    };
    webCallSyncChannel = channel;
    return channel;
  } catch {
    return null;
  }
}

/** The same for the app's other windows (desktop) or other browser tabs (web). */
export async function callInOtherWindow(sessionId: string): Promise<{ sessionId: string; who: string; live: boolean } | null> {
  if (isWebClientMode()) {
    const channel = getWebCallSyncChannel();
    if (!channel) return null;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const found = await new Promise<{ sessionId: string; who: string; live: boolean } | null>((resolve) => {
      const timer = window.setTimeout(() => {
        webCallQueryWaiters.delete(id);
        resolve(null);
      }, WEB_CALL_QUERY_TIMEOUT_MS);
      webCallQueryWaiters.set(id, {
        excludeSessionId: sessionId,
        resolve: (call) => {
          window.clearTimeout(timer);
          resolve(call);
        },
      });
      channel.postMessage({ type: "query", id });
    });
    return found;
  }
  const call = await window.ade?.voice?.callInOtherWindow?.().catch(() => null);
  // The same chat's call just moves here.
  return call && call.sessionId !== sessionId
    ? { sessionId: call.sessionId, who: call.who, live: call.live !== false }
    : null;
}

let musicHeld = false;
/** The music on this computer is quiet from the moment the mic opens until the call ends. */
function holdMusic(): void {
  const inCall = pendingAttempts.size > 0 || activeConnections.size > 0;
  if (inCall === musicHeld) return;
  musicHeld = inCall;
  void window.ade?.music?.hold(inCall).catch(() => {});
}

/** Main holds an update's restart while a call runs or connects. The web coordinates across tabs via BroadcastChannel. */
function reportCallActive(): void {
  holdMusic();
  if (isWebClientMode()) {
    if (currentWindowCall()) getWebCallSyncChannel();
    return;
  }
  const active = currentWindowCall();
  window.ade?.app?.reportVoiceCallActive?.(Boolean(active), active ?? undefined);
}

globalVoiceRecorder.callInProgress = () => activeConnections.size > 0 || pendingAttempts.size > 0;

export function cancelAllPendingAttempts(): void {
  const hadAttempts = pendingAttempts.size > 0;
  for (const attempt of [...pendingAttempts]) {
    pendingAttempts.delete(attempt);
    try {
      attempt.cancel();
    } catch {
      // Best-effort cancellation during sleep/pagehide.
    }
  }
  if (hadAttempts) reportCallActive();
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
  groundedSearches: 0,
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
  const wasMuted = capturedMedia ? isMediaMuted(capturedMedia) : false;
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
        connection.flushSettlement = undefined;
        releaseSuspend(connection);
        settleDaexUsageAndRevoke(
          connection,
          capturedMedia,
          capturedMedia.handle.getUsage(),
          durationSeconds,
          endReason,
        );
      };
      pendingDeferredSettlements.add(flushSettlement);
      connection.flushSettlement = flushSettlement;
      void capturedMedia.handle.close().catch(() => {}).finally(flushSettlement);
    } else {
      releaseMedia(capturedMedia);
    }
  }
  if (connection.remote) {
    connection.remote.postMessage({ type: "stop", notifyHost, endReason, error });
    connection.remote.close();
    connection.remote = undefined;
  }
  // Always settle usage & revoke ephemeral tokens on desktop main when this
  // window owns the call (`!hadRemote`); `notifyHost` gates only the brain stop RPC.
  if (!hadRemote) {
    const capturedUsage = capturedMedia?.kind === "daex" ? capturedMedia.handle.getUsage() : null;
    settleAndStopCall(connection, capturedMedia, capturedUsage, notifyHost, endReason, error, deferDaexSettlement);
  }
  // A sign-out that comes before the usage report is out must still send it.
  if (!deferDaexSettlement) releaseSuspend(connection);
  const notifyUi = connection.onUiUpdate;
  connection.onUiUpdate = undefined;
  notifyUi?.({ ended: { error } });
  if (endReason === "ceiling_timeout") {
    showToast({
      id: "voice-call-ended",
      tone: "info",
      title: "Call ended",
      message: `Calls last ${VOICE_CALL_LIMIT_MS / 60_000} minutes. Call again to keep talking.`,
    });
  } else if (error && connection.wentLive && !connection.barOnScreen) {
    // The chat that would say why is not on screen.
    showToast({ id: "voice-call-ended", tone: "warning", title: "Call ended", message: error });
  }
}

function releaseSuspend(connection: VoiceConnection): void {
  connection.offSuspend?.();
  connection.offSuspend = undefined;
}

export function cancelPendingCallsInOtherWindows(): void {
  if (isWebClientMode()) getWebCallSyncChannel()?.postMessage({ type: "cancel-pending" });
  else window.ade?.voice?.endCallsInOtherWindows?.();
}

/** One live call per window: ends every other one, on screen or parked. */
export function closeOtherLiveCalls(keep: VoiceConnection): void {
  for (const conn of new Set([...activeConnections, ...retainedInWindowCalls.values()])) {
    if (conn !== keep) closeConnection(conn, true, "user", null, false);
  }
  if (isWebClientMode()) getWebCallSyncChannel()?.postMessage({ type: "end" });
  else window.ade?.voice?.endCallsInOtherWindows?.();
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

/** For a brain that does not know the limit. ChatGPT takes no such text, so there only the call bar says it. */
function announceLimit(connection: VoiceConnection): void {
  if (connection.media?.kind !== "daex" || connection.reconnecting) return;
  connection.limitAnnounced = true;
  connection.lastActivityAt = Date.now();
  void connection.media.handle.sendInput(
    "queue",
    "[DAEX UPDATE — say this briefly to the user]: This call ends in one minute. You can call back right after.",
  ).then((sent) => { connection.limitAnnounced = sent; });
}

/**
 * Starts connection-owned level/idle/limit timers and host sync polling so
 * parked calls stay alive across tab/pane switches and clean up reliably even
 * if the composer is unmounted.
 */
export function startConnectionLoops(connection: VoiceConnection): void {
  connection.wentLive = true;
  connection.stopLoops?.();
  let stopped = false;
  let syncInFlight = false;
  let lastSyncAt = Date.now();
  let countingDown = false;
  const sample = connection.media ? sampleLevels(connection.media) : null;

  const tickTimer = window.setInterval(() => {
    if (stopped || connection.closed) return;
    const now = Date.now();
    const levels = sample?.();
    if (levels) {
      noteCallMuted(connection, levels.muted);
      if (levels.speaking || levels.micLevel > 0.16) connection.lastActivityAt = now;
    }
    if (
      levels?.heard || connection.runningLookups
      || connection.followingCallTurn || connection.reconnecting
    ) {
      connection.notIdleAt = now;
    }

    const limitLeft = connection.startedAt + (connection.limitMs ?? VOICE_CALL_LIMIT_MS) - now;
    if (limitLeft <= (connection.limitMs ? -LIMIT_BACKUP_MS : 0)) {
      closeConnection(connection, true, "ceiling_timeout", null, true);
      return;
    }
    const lastMinute = limitLeft <= VOICE_CALL_LIMIT_MS - VOICE_CALL_WARNING_MS;
    if (lastMinute && !connection.limitMs && !connection.limitAnnounced) announceLimit(connection);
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
    const notice = unheardMs >= HOST_RECONNECTING_NOTICE_MS
      ? "Reconnecting to this chat's computer…"
      : connection.reconnecting
        ? "Reconnecting…"
        : null;

    const ending = idleSecondsLeft != null;
    if (ending && !countingDown) playVoiceCue("ending", { enabled: connection.soundCues });
    countingDown = ending;

    if (connection.activity && !connection.activity.running && now - connection.activity.updatedAt > ACTIVITY_LINGER_MS) {
      connection.activity = null;
      connection.onUiUpdate?.({ activity: null });
    }
    connection.onUiUpdate?.({
      ...(levels ? { micLevel: levels.micLevel, speaking: levels.speaking } : {}),
      idleSecondsLeft,
      limitSecondsLeft: lastMinute ? Math.max(0, Math.ceil(limitLeft / 1000)) : null,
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
          // Kept: a call that ends between two sends clears `connection.media`.
          const { handle } = connection.media;
          for (const item of sync.pendingInputs) {
            if (item.seq != null && item.seq <= connection.ackedOutboundSeq) continue;
            if (item.mode === "queue") connection.lastActivityAt = Date.now();
            const accepted = await handle.sendInput(item.mode, item.text);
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

  // Not tied to the call's computer: on the web a sign-out has to end the call
  // also while that computer is not connected.
  connection.offSuspend ??= window.ade?.voice?.onSystemSuspend?.(
    ({ reason }) => suspendCall(connection, reason),
  );
  activeConnections.add(connection);
  reportCallActive();
  publishCall(connection);
  refreshCallName(connection);
  connection.stopLoops = () => {
    stopped = true;
    activeConnections.delete(connection);
    if (useLiveVoiceCall.getState().call?.connection === connection) useLiveVoiceCall.setState({ call: null });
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
  const close = (
    notifyHost = true,
    endReason: AgentChatVoiceEndReason = "user",
    error: string | null = null,
  ) => {
    if (closed) return;
    closed = true;
    window.clearInterval(timer);
    window.removeEventListener("pagehide", onPageHide);
    if (media.kind === "codex") media.pc.onconnectionstatechange = null;
    const usage = media.kind === "daex" ? media.handle.getUsage() : null;
    releaseMedia(media);
    port.postMessage("ended");
    port.close();
    settleAndStopCall(connection, media, usage, notifyHost, endReason, error);
  };
  const onPageHide = () => close(true, "user", null);
  const timer = window.setInterval(() => {
    if (Date.now() - lastRead > TRANSFER_TIMEOUT_MS) close(true, "error", "The voice window went away.");
    else port.postMessage(sample());
  }, LEVEL_TICK_MS);
  port.onmessage = ({ data }) => {
    if (data === "stop") close(true, "user", null);
    else if (typeof data === "object" && data && data.type === "stop") {
      close(
        data.notifyHost !== false,
        typeof data.endReason === "string" ? data.endReason as AgentChatVoiceEndReason : "user",
        typeof data.error === "string" ? data.error : null,
      );
    } else if (data === "attached") lastRead = Date.now();
    else if (data === "toggle") {
      setMediaMuted(media, !isMediaMuted(media));
      port.postMessage(sample());
    }
  };
  if (media.kind === "codex") {
    media.pc.onconnectionstatechange = () => { if (media.pc.connectionState === "failed") close(true, "error", "Voice connection failed."); };
  }
  window.addEventListener("pagehide", onPageHide);
}

/** Brings the call's own chat, or the Scout's page, on screen. */
export function returnToCall({ home, sessionId, laneId, pin }: VoiceConnection): void {
  const project = home?.store?.getState();
  if (home?.page) {
    void openTargetInProject(home.page, project?.projectBinding);
    return;
  }
  if (inPopoutWindow()) {
    navigateToAppTarget({ kind: "work", sessionId, laneId });
    return;
  }
  focusWorkSession(sessionId, laneId, pin, project ? projectScopeKey(project) : undefined);
  void openTargetInProject({ kind: "work" }, project?.projectBinding);
}

/** A popped-out chat has no pages and no tools: the main window opens things for it. */
const inPopoutWindow = () => window.location.hash.startsWith(POPOUT_ROUTE_HASH);

/** Routes are in the hash in the packaged app, in the path on the web. */
const onWorkPage = () => /^#?\/work(?:[/?]|$)/.test(window.location.hash || window.location.pathname);

type ProjectState = ReturnType<AppStoreApi["getState"]>;
const projectScopeKey = (project: ProjectState) => project.projectBinding?.key?.trim() || project.project?.rootPath?.trim() || null;

/** Shows the call's chat in Work, where the tools open beside it. False when it did not come on screen. */
async function showCallInWork(connection: VoiceConnection, project: ProjectState): Promise<boolean> {
  // The Focus grid has no tools pane.
  const viewKey = selectActiveProjectStateKey(project);
  const inGrid = Boolean(viewKey && project.workViewByProject[viewKey]?.workFocusGrid);
  if (connection.barOnScreen && !inGrid && onWorkPage()) return true;
  if (inGrid) project.setWorkViewState(viewKey, { workFocusGrid: false });
  returnToCall(connection);
  const giveUpAt = Date.now() + SHOW_CHAT_WAIT_MS;
  while (!connection.closed && Date.now() < giveUpAt) {
    await new Promise((resolve) => window.setTimeout(resolve, 200));
    if (connection.barOnScreen && onWorkPage()) return true;
  }
  return false;
}

async function openInProject(target: AppNavigationTarget, connection: VoiceConnection, project: ProjectState): Promise<boolean> {
  if (inPopoutWindow()) {
    const result = await window.ade?.popout?.window
      .openInMain({ kind: "target", target, projectKey: (connection.pin ?? project.projectBinding)?.key ?? null })
      .catch(() => null);
    return result?.ok === true;
  }
  await openTargetInProject(target, project.projectBinding);
  const front = rootAppStoreApi.getState();
  return front.projectBinding?.key === project.projectBinding?.key;
}

const PANEL_TOOLS = {
  browser: "browser",
  app_control: "app-control",
  ios: "ios",
  android: "android",
  files: "files",
  git: "git",
} as const;

/**
 * Carries out a `navigate_ui` action of the voice, in the project and beside
 * the chat of the call, wherever the person is now. Null once it opened, or
 * why it did not: the voice says that instead of "done".
 */
export async function executeVoiceUiAction(connection: VoiceConnection, action: VoiceUiAction): Promise<string | null> {
  const { home, laneId, pin } = connection;
  const project = home?.store?.getState();
  const popout = inPopoutWindow();

  if (action.kind === "open_url") {
    // A browser blocks a page that opens without a click.
    if (isWebClientMode()) return "Links can't open from a call on the web. Say the address instead.";
    if (!project || home?.page || popout) {
      if (!canOpenUrlOnThisMachine(action.url, { runtimePin: pin }) || (!project && parseLoopbackUrl(action.url))) {
        return "That address only works on the chat's own computer.";
      }
      return await tryOpenExternalUrl(action.url) ? null : "The browser did not open.";
    }
  }
  if (!project) return `A call with a ${BRAND.BOT_NOUN} can only open web pages. Say where to find it instead.`;

  if (action.kind === "open_pr") {
    const opened = await openInProject(
      action.prNumber ? { kind: "pr", prNumber: action.prNumber } : { kind: "route", route: "/prs" },
      connection,
      project,
    );
    return opened ? null : "The pull request did not open.";
  }
  if (action.kind === "switch_lane") {
    const known = project.lanes.some((lane) => lane.id === action.laneId)
      || Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId)
        .some((machine) => machine.lanes.some((lane) => lane.id === action.laneId));
    if (!known) return "That lane is not in this chat's project.";
    const opened = await openInProject({ kind: "lane", laneId: action.laneId, machineId: machineIdForBinding(pin ?? project.projectBinding) }, connection, project);
    return opened ? null : "The lane did not open.";
  }
  if (popout) {
    if (action.kind === "open_file") {
      const opened = await openInProject({
        kind: "file",
        path: action.path.replace(/\\/g, "/"),
        ...(action.line ? { line: action.line } : {}),
        laneId,
        filesPin: pin,
      }, connection, project);
      return opened ? null : "The file did not open.";
    }
    return "This chat is in its own small window, which has no tools. They open once the chat is back in the main window.";
  }
  if (home?.page) return "That can't open beside this chat. Say where to find it instead.";

  if (!await showCallInWork(connection, project)) return "This chat could not come on screen, so nothing opened.";
  const scopeKey = projectScopeKey(project);
  switch (action.kind) {
    case "open_url":
      openUrlInAdeBrowser(action.url, { runtimePin: pin });
      return null;
    case "open_file":
      requestFilesOpenInTools({
        path: action.path.replace(/\\/g, "/"),
        laneId,
        pin,
        pathType: "file",
        ...(action.line ? { line: action.line } : {}),
        projectScopeKey: scopeKey,
        nonce: nextFilesOpenNonce(),
      });
      requestWorkTool("files", scopeKey);
      return null;
    case "open_diff":
      requestGitDiffOpenInTools(action.path ?? null, laneId, pin, { projectScopeKey: scopeKey });
      return null;
    case "open_panel":
      if (connection.onLocalAction?.(action)) return null;
      requestWorkTool(PANEL_TOOLS[action.panel], scopeKey);
      if (action.panel === "browser") {
        void window.ade?.builtInBrowser?.showPanel?.({}, pin ?? undefined).catch(() => {});
      }
      return null;
  }
}

// The window goes away: end active, parked, and connecting calls.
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

/** This computer sleeps or locks, or the account that pays for this call signed out. */
function suspendCall(connection: VoiceConnection, reason: VoiceHangUpReason): void {
  if (reason === "switched") return closeConnection(connection, true, "user", null, false);
  const signedOut = reason === "signed-out";
  connection.flushSettlement?.();
  closeConnection(
    connection,
    true,
    signedOut ? "error" : "system_sleep",
    signedOut ? `The call ended because you signed out of ${BRAND.NAME}.` : null,
    false,
    isWebClientMode(),
  );
}

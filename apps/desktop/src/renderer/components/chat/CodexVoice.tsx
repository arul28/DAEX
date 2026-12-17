import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowBendDownRight,
  Eye,
  Microphone,
  MicrophoneSlash,
  PhoneDisconnect,
  SpinnerGap,
  Waveform,
} from "@phosphor-icons/react";
import type {
  AgentChatCodexRealtimeCaption,
  AgentChatVoiceEndReason,
  OpenProjectBinding,
  VoiceSurfaceKind,
  VoiceUiAction,
} from "../../../shared/types";
import {
  codexPlanIncludesVoice,
  formatCodexVoiceDuration,
  type CodexVoicePreferences,
  type VoiceEngine,
} from "../../../shared/codexVoice";
import { peekAiStatusCached } from "../../lib/aiDiscoveryCache";
import { isDaexVoiceReady, useDaexVoiceStatus } from "../../lib/daexVoiceStatusCache";
import { settingsRouteFor } from "../settings/settingsManifest";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { microphonePermissionGuidance } from "./microphonePermissionGuidance";
import { useAgentChatApi, useChatPaneScope, type AgentChatApi } from "./agentChatApi";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { plainErrorText } from "../../lib/plainError";
import { useTicker } from "../../lib/ticker";
import { playVoiceCue } from "./voiceCues";
import "../settings/VoiceSettingsSection.css";
import { connectGeminiVoiceWebRTC, type GeminiVoiceLiveHandle } from "./geminiVoiceTransport";

/**
 * Live voice calls: talk with any chat via DAEX Voice (`gemini-live-1`) or
 * Codex Voice (ChatGPT Plus/Pro realtime v3), with automatic engine fallback,
 * fast read-only workspace lookups, on-demand surface eyes, 30-second idle
 * auto-hangup (paused only while following a turn requested during this call,
 * with a 10-minute silent ceiling), OS sleep/lock hangup, subtle WebAudio
 * earcons, and seamless persistence across tab/pane switches.
 */

const STATE_FALLBACK_POLL_MS = 2_000;
const GEMINI_SYNC_POLL_MS = 1_500;
const LEVEL_TICK_MS = 80;
/** RMS above this counts as sound; below it is room noise. */
const SPEAKING_THRESHOLD = 0.035;
/** How long "Speaking" lingers after the model's audio drops, so it does not flicker. */
const SPEAKING_HOLD_MS = 450;
/** Auto-hangup after 30s of quiet when not following a turn started during this call. */
const IDLE_HANGUP_MS = 30_000;
/** Show the quiet countdown on Bar D during the final 10s before idle hangup. */
const IDLE_COUNTDOWN_WINDOW_MS = 10_000;
/** Hard silent ceiling even if a followed agent turn stalls. */
const SILENT_CEILING_MS = 10 * 60_000;
/** Keep the last completed lookup line visible on Bar D briefly before collapsing back to 1 row. */
const ACTIVITY_LINGER_MS = 5_000;
const TRANSFER_TIMEOUT_MS = 12_000;

type Phase = "idle" | "connecting" | "live";

export type VoiceBarActivity = {
  kind: "lookup" | "surface" | "handoff";
  label: string;
  detail?: string;
  running: boolean;
  ok?: boolean;
  updatedAt: number;
};

type CodexMedia = {
  kind: "codex";
  pc: RTCPeerConnection;
  stream: MediaStream;
  audio: HTMLAudioElement;
  audioContext: AudioContext | null;
  micAnalyser: AnalyserNode | null;
  speakerAnalyser: AnalyserNode | null;
};

type GeminiMedia = {
  kind: "daex";
  handle: GeminiVoiceLiveHandle;
  interactionId: string;
  authToken: string;
  source: "daex" | "byo";
};

type VoiceMedia = CodexMedia | GeminiMedia;

type VoiceConnection = {
  api: AgentChatApi;
  sessionId: string;
  provider?: string;
  pin: OpenProjectBinding | null;
  engine: VoiceEngine;
  fallbackFrom: VoiceEngine | null;
  token: string | null;
  startedAt: number;
  media: VoiceMedia | null;
  remote?: BroadcastChannel;
  lastMediaAt?: number;
  pendingTranscript: Array<{ role: "user" | "assistant"; text: string }>;
  lookupCount: number;
  handoffCount: number;
  soundCues: boolean;
  /** Latest activity timestamp for the 30s idle / 10m ceiling timers. */
  lastActivityAt: number;
  /** True ONLY while following a turn started/steered during this call. */
  followingCallTurn: boolean;
  /** Live callbacks pushed to the currently mounted React hook (swappable across tab switches!). */
  onUiUpdate?: (patch: {
    captions?: AgentChatCodexRealtimeCaption[];
    activity?: VoiceBarActivity | null;
    working?: boolean;
    followingCallTurn?: boolean;
    ended?: { error: string | null };
  }) => void;
  onUiAction?: (action: VoiceUiAction) => void;
};

export type CodexVoiceController = {
  canStart: boolean;
  phase: Phase;
  engine: VoiceEngine;
  fallbackFrom: VoiceEngine | null;
  muted: boolean;
  startedAt: number | null;
  micLevel: number;
  speaking: boolean;
  working: boolean;
  captions: AgentChatCodexRealtimeCaption[];
  activity: VoiceBarActivity | null;
  idleSecondsLeft: number | null;
  canLookAtSurface: boolean;
  lookingAtSurface: boolean;
  start: () => void;
  stop: () => void;
  toggleMute: () => void;
  stayOnCall: () => void;
  lookAtSurface: () => void;
  /** Pass the result in memory to CodexVoiceTransfer.Provider around the destination composer. */
  detach: () => ExistingVoiceCall | null;
};

function logVoice(message: string, detail?: unknown): void {
  if (detail === undefined) console.info(`[voice] ${message}`);
  else console.info(`[voice] ${message}`, detail);
}

function rms(analyser: AnalyserNode | null, buffer: Float32Array<ArrayBuffer>): number {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i += 1) sum += buffer[i]! * buffer[i]!;
  return Math.sqrt(sum / buffer.length);
}

function sameCaptions(
  a: AgentChatCodexRealtimeCaption[],
  b: AgentChatCodexRealtimeCaption[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.id !== right.id || left.role !== right.role || left.text !== right.text || left.final !== right.final) {
      return false;
    }
  }
  return true;
}

function cleanError(error: unknown): string {
  return plainErrorText(error, "voice isn't available right now.");
}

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
export const CodexVoiceTransfer = React.createContext<ExistingVoiceCall | null>(null);
const liveCalls = new Map<string, CodexVoiceController["detach"]>();

/**
 * In-window tab/pane persistence: when a chat composer unmounts because the
 * user switched to PRs, Lanes, or Settings, its live connection parks here so
 * audio never drops and reattaches immediately on return. Closed immediately on
 * pagehide, OS sleep/lock, explicit stop, or starting a call on another chat.
 */
const retainedInWindowCalls = new Map<string, VoiceConnection>();
const retainedKey = (sessionId: string, machine: string) => `${sessionId}::${machine}`;

function releaseMedia(media: VoiceMedia): void {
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

function stopCallOnHost(
  connection: VoiceConnection,
  endReason: AgentChatVoiceEndReason = "user",
  error: string | null = null,
): void {
  const { api, pin, sessionId, token, engine, media } = connection;
  const durationSeconds = Math.max(0, Math.round((Date.now() - connection.startedAt) / 1000));

  if (engine === "daex") {
    const usage = media?.kind === "daex"
      ? media.handle.getUsage()
      : { inputAudioTokens: 0, inputVideoTokens: 0, inputTextTokens: 0, cachedInputTokens: 0, outputAudioTokens: 0, outputTextTokens: 0 };
    if (token && api.codex.geminiStop) {
      const trailing = connection.pendingTranscript.splice(0, connection.pendingTranscript.length);
      void withChatPin(pin, (chatPin) => api.codex.geminiStop!({
        sessionId,
        token,
        endReason,
        error,
        transcriptLines: trailing,
      }, chatPin)).catch((err: unknown) => logVoice("gemini stop failed", err));
    }
    if (media?.kind === "daex") {
      void window.ade?.voice?.revokeToken({
        interactionId: media.interactionId,
        authToken: media.authToken,
        source: media.source,
      }).catch(() => {});
      void window.ade?.voice?.reportUsage({
        source: media.source,
        engine: "daex",
        fallbackFrom: connection.fallbackFrom,
        endReason,
        durationSeconds,
        lookupCount: connection.lookupCount,
        handoffCount: connection.handoffCount,
        ...usage,
        provider: connection.provider,
        sessionId,
      }).catch(() => {});
    }
    return;
  }

  if (token) {
    void withChatPin(pin, (chatPin) => api.codex.realtimeStop({ sessionId, token }, chatPin))
      .catch((err: unknown) => logVoice("codex stop failed", err));
  }
  void window.ade?.voice?.reportUsage({
    source: "byo",
    engine: "codex",
    fallbackFrom: connection.fallbackFrom,
    endReason,
    durationSeconds,
    lookupCount: 0,
    handoffCount: connection.handoffCount,
    inputAudioTokens: 0,
    inputVideoTokens: 0,
    inputTextTokens: 0,
    cachedInputTokens: 0,
    outputAudioTokens: 0,
    outputTextTokens: 0,
    provider: connection.provider,
    sessionId,
  }).catch(() => {});
}

function closeConnection(
  connection: VoiceConnection,
  notifyHost: boolean,
  endReason: AgentChatVoiceEndReason = "user",
  error: string | null = null,
): void {
  if (connection.media) {
    releaseMedia(connection.media);
    connection.media = null;
  }
  connection.remote?.postMessage("stop");
  connection.remote?.close();
  connection.remote = undefined;
  if (notifyHost && !connection.remote) {
    stopCallOnHost(connection, endReason, error);
  }
}

function sampleLevels(media: VoiceMedia) {
  const buffer = new Float32Array(512);
  let lastSpokeAt = -Infinity;
  return () => {
    const muted = media.kind === "daex"
      ? media.handle.isMuted()
      : !media.stream.getAudioTracks().some((track) => track.enabled);
    const micAnalyser = media.kind === "daex" ? media.handle.micAnalyser : media.micAnalyser;
    const speakerAnalyser = media.kind === "daex" ? media.handle.getSpeakerAnalyser() : media.speakerAnalyser;
    const micLevel = muted ? 0 : Math.min(1, rms(micAnalyser, buffer) / 0.2);
    const now = performance.now();
    if (rms(speakerAnalyser, buffer) > SPEAKING_THRESHOLD) lastSpokeAt = now;
    return { muted, micLevel, speaking: now - lastSpokeAt < SPEAKING_HOLD_MS };
  };
}

function retainMediaAcrossWindows(connection: VoiceConnection, media: VoiceMedia, channel: string) {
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
    releaseMedia(media);
    port.postMessage("ended");
    port.close();
    stopCallOnHost(connection, "user", null);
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

// End any retained background call when the window closes.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const [key, conn] of [...retainedInWindowCalls]) {
      retainedInWindowCalls.delete(key);
      closeConnection(conn, true, "user", null);
    }
  });
}

function executeVoiceUiAction(action: VoiceUiAction, onUiAction?: (action: VoiceUiAction) => void): void {
  if (onUiAction) {
    onUiAction(action);
    return;
  }
  if (action.kind === "open_url") {
    const showBrowser = window.ade?.builtInBrowser?.showPanel;
    if (showBrowser) void showBrowser({ url: action.url }).catch(() => {});
    else void window.ade?.app?.openExternal?.(action.url).catch(() => {});
    return;
  }
  if (action.kind === "open_pr") {
    window.location.hash = "#/prs";
    return;
  }
  window.dispatchEvent(new CustomEvent("daex:voice-ui-action", { detail: action }));
}

export function useCodexVoice({
  sessionId,
  runtimePin,
  preferences,
  openSurfaces,
  onUiAction,
  onError,
}: {
  sessionId: string | null;
  runtimePin: OpenProjectBinding | null;
  preferences: CodexVoicePreferences;
  openSurfaces?: VoiceSurfaceKind[];
  onUiAction?: (action: VoiceUiAction) => void;
  onError?: (message: string) => void;
}): CodexVoiceController {
  const api = useAgentChatApi();
  const scope = useChatPaneScope();
  const scout = scope?.kind === "bot";
  const pin = chatApiPin(runtimePin, scout);
  const authPin = scout ? api.codex.voiceSettingsPin : runtimePin;
  const aiStatus = sessionId && authPin ? peekAiStatusCached(authPin.rootPath, authPin) : null;
  const codexAccount = aiStatus?.providerConnections?.codex;
  const codexReady = Boolean(
    aiStatus?.availableProviders.codex === true
    && (!codexAccount || (codexAccount.authAvailable && (!codexAccount.signInState || codexAccount.signInState === "signed-in")))
    && codexPlanIncludesVoice(codexAccount?.accountPlan),
  );
  const daexStatus = useDaexVoiceStatus(preferences.enabled);
  const daexReady = isDaexVoiceReady(daexStatus) && Boolean(api.codex.geminiStart && window.ade?.voice?.mintSession);
  const canStart = preferences.enabled && (daexReady || codexReady);

  const machine = scout
    ? JSON.stringify([scope.modelCatalogScopeKey, scope.cloudMachine?.machineKey, scope.cloudMachine?.targetId])
    : pin?.key ?? "";
  const existingCall = React.useContext(CodexVoiceTransfer);

  const [phase, setPhase] = useState<Phase>("idle");
  const [activeEngine, setActiveEngine] = useState<VoiceEngine>(preferences.engine);
  const [fallbackFrom, setFallbackFrom] = useState<VoiceEngine | null>(null);
  const [muted, setMuted] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [working, setWorking] = useState(false);
  const [captions, setCaptions] = useState<AgentChatCodexRealtimeCaption[]>([]);
  const [activity, setActivity] = useState<VoiceBarActivity | null>(null);
  const [idleSecondsLeft, setIdleSecondsLeft] = useState<number | null>(null);
  const [lookingAtSurface, setLookingAtSurface] = useState(false);
  const [browserSurfaceOpen, setBrowserSurfaceOpen] = useState(false);

  const connectionRef = useRef<VoiceConnection | null>(null);
  const attemptRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onUiActionRef = useRef(onUiAction);
  onUiActionRef.current = onUiAction;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const runtimePinRef = useRef(pin);
  runtimePinRef.current = pin;
  const openSurfacesRef = useRef<VoiceSurfaceKind[]>(openSurfaces ?? []);
  openSurfacesRef.current = openSurfaces ?? [];
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;

  const resetUiState = useCallback(() => {
    setPhase("idle");
    setFallbackFrom(null);
    setMuted(false);
    setStartedAt(null);
    setMicLevel(0);
    setSpeaking(false);
    setWorking(false);
    setCaptions([]);
    setActivity(null);
    setIdleSecondsLeft(null);
    setLookingAtSurface(false);
    setBrowserSurfaceOpen(false);
  }, []);

  const teardown = useCallback((
    notifyHost: boolean,
    endReason: AgentChatVoiceEndReason = "user",
    error: string | null = null,
    playCue = true,
  ) => {
    attemptRef.current += 1;
    const connection = connectionRef.current;
    connectionRef.current = null;
    if (sessionId) retainedInWindowCalls.delete(retainedKey(sessionId, machine));
    if (connection) {
      connection.onUiUpdate = undefined;
      if (playCue && phaseRef.current === "live") {
        playVoiceCue("disconnect", { enabled: connection.soundCues, muted: mutedRef.current });
      }
      closeConnection(connection, notifyHost, endReason, error);
    }
    resetUiState();
  }, [machine, resetUiState, sessionId]);

  const attachConnectionUi = useCallback((conn: VoiceConnection) => {
    conn.onUiAction = (action) => executeVoiceUiAction(action, onUiActionRef.current);
    conn.onUiUpdate = (patch) => {
      if (connectionRef.current !== conn) return;
      if (patch.captions !== undefined) {
        setCaptions((cur) => (sameCaptions(cur, patch.captions!) ? cur : patch.captions!));
      }
      if (patch.activity !== undefined) setActivity(patch.activity);
      if (patch.working !== undefined) setWorking(patch.working);
      if (patch.ended) {
        teardown(true, patch.ended.error ? "error" : "user", patch.ended.error);
        if (patch.ended.error) onErrorRef.current?.(`Voice ended: ${patch.ended.error}`);
      }
    };
  }, [teardown]);

  const teardownRef = useRef(teardown);
  teardownRef.current = teardown;
  const attachConnectionUiRef = useRef(attachConnectionUi);
  attachConnectionUiRef.current = attachConnectionUi;

  // Persist live calls across tab/pane switches in this window!
  // On mount: reattach any retained call for this exact (sessionId, machine).
  // On unmount: park live calls in `retainedInWindowCalls` instead of dropping them.
  useEffect(() => {
    if (!sessionId) return;
    const key = retainedKey(sessionId, machine);
    const parked = retainedInWindowCalls.get(key);
    if (parked && !connectionRef.current) {
      retainedInWindowCalls.delete(key);
      connectionRef.current = parked;
      attachConnectionUiRef.current(parked);
      setActiveEngine(parked.engine);
      setFallbackFrom(parked.fallbackFrom);
      setStartedAt(parked.startedAt);
      setPhase("live");
      if (parked.media) {
        const isMuted = parked.media.kind === "daex"
          ? parked.media.handle.isMuted()
          : !parked.media.stream.getAudioTracks().some((t) => t.enabled);
        setMuted(isMuted);
      }
    }
    return () => {
      const conn = connectionRef.current;
      if (!conn) {
        attemptRef.current += 1;
        return;
      }
      // Keep live calls alive across tab/pane switches!
      if (conn.token && (conn.media || conn.remote)) {
        conn.onUiUpdate = undefined;
        retainedInWindowCalls.set(key, conn);
        connectionRef.current = null;
      } else {
        teardownRef.current(true, "user", null, false);
      }
    };
  }, [machine, sessionId]);

  // Auto-hangup immediately when macOS or Windows sleeps or locks screen.
  useEffect(() => {
    const subscribe = window.ade?.voice?.onSystemSuspend;
    if (!subscribe) return;
    return subscribe(() => {
      if (connectionRef.current) {
        teardown(true, "system_sleep", null, false);
      }
      for (const [key, conn] of [...retainedInWindowCalls]) {
        retainedInWindowCalls.delete(key);
        closeConnection(conn, true, "system_sleep", null);
      }
    });
  }, [teardown]);

  const detach = useCallback((): ExistingVoiceCall | null => {
    const connection = connectionRef.current;
    if (!connection?.token || !startedAt) return null;
    const channel = connection.remote?.name ?? crypto.randomUUID();
    if (connection.media) retainMediaAcrossWindows(connection, connection.media, channel);
    connection.remote?.close();
    connectionRef.current = null;
    if (sessionId) retainedInWindowCalls.delete(retainedKey(sessionId, machine));
    resetUiState();
    return {
      transferId: crypto.randomUUID(),
      sessionId: connection.sessionId,
      machine,
      engine: connection.engine,
      fallbackFrom: connection.fallbackFrom,
      token: connection.token,
      startedAt,
      channel,
    };
  }, [machine, resetUiState, sessionId, startedAt]);

  useEffect(() => {
    if (!sessionId || phase !== "live") return;
    liveCalls.set(sessionId, detach);
    return () => {
      if (liveCalls.get(sessionId) === detach) liveCalls.delete(sessionId);
    };
  }, [detach, phase, sessionId]);

  const adopted = useRef<string | null>(null);
  useEffect(() => {
    if (!canStart || !existingCall || adopted.current === existingCall.transferId || existingCall.sessionId !== sessionId || existingCall.machine !== machine) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || connectionRef.current) return;
      adopted.current = existingCall.transferId;
      const remote = new BroadcastChannel(existingCall.channel);
      const conn: VoiceConnection = {
        api,
        sessionId,
        pin: runtimePinRef.current,
        engine: existingCall.engine,
        fallbackFrom: existingCall.fallbackFrom,
        token: existingCall.token,
        startedAt: existingCall.startedAt,
        media: null,
        remote,
        lastMediaAt: Date.now(),
        pendingTranscript: [],
        lookupCount: 0,
        handoffCount: 0,
        soundCues: preferencesRef.current.soundCues,
        lastActivityAt: Date.now(),
        followingCallTurn: false,
      };
      connectionRef.current = conn;
      attachConnectionUi(conn);
      remote.onmessage = ({ data }) => {
        if (connectionRef.current?.remote !== remote) return;
        if (data === "ended") {
          remote.close();
          connectionRef.current = null;
          resetUiState();
        } else if (typeof data === "object" && data) {
          connectionRef.current.lastMediaAt = Date.now();
          setMuted(data.muted);
          setMicLevel(data.micLevel);
          setSpeaking(data.speaking);
          if (data.speaking || data.micLevel > 0.18) {
            connectionRef.current.lastActivityAt = Date.now();
          }
        }
      };
      remote.postMessage("attached");
      setActiveEngine(existingCall.engine);
      setFallbackFrom(existingCall.fallbackFrom);
      setStartedAt(existingCall.startedAt);
      setPhase("live");
    });
    return () => { cancelled = true; };
  }, [api, attachConnectionUi, canStart, existingCall, machine, resetUiState, sessionId]);

  const startCodexEngine = useCallback(async (
    stream: MediaStream,
    attempt: number,
    fallbackSource: VoiceEngine | null,
  ): Promise<boolean> => {
    const pc = new RTCPeerConnection();
    const audio = new Audio();
    audio.autoplay = true;
    let audioContext: AudioContext | null = null;
    let micAnalyser: AnalyserNode | null = null;
    try {
      audioContext = new AudioContext();
      micAnalyser = audioContext.createAnalyser();
      micAnalyser.fftSize = 512;
      audioContext.createMediaStreamSource(stream).connect(micAnalyser);
    } catch {
      // Level meter best effort.
    }
    const media: CodexMedia = { kind: "codex", pc, stream, audio, audioContext, micAnalyser, speakerAnalyser: null };
    const now = Date.now();
    const connection: VoiceConnection = {
      api,
      sessionId: sessionId!,
      pin: runtimePinRef.current,
      engine: "codex",
      fallbackFrom: fallbackSource,
      token: null,
      startedAt: now,
      media,
      pendingTranscript: [],
      lookupCount: 0,
      handoffCount: 0,
      soundCues: preferencesRef.current.soundCues,
      lastActivityAt: now,
      followingCallTurn: false,
    };
    connectionRef.current = connection;
    attachConnectionUi(connection);

    pc.ontrack = (event) => {
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      audio.srcObject = remote;
      if (audioContext) {
        try {
          const analyser = audioContext.createAnalyser();
          analyser.fftSize = 512;
          audioContext.createMediaStreamSource(remote).connect(analyser);
          media.speakerAnalyser = analyser;
        } catch {
          // Best effort.
        }
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" && connectionRef.current === connection) {
        teardown(true, "error", "Voice lost its connection to OpenAI.");
        onErrorRef.current?.("Voice lost its connection to OpenAI.");
      }
    };
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    pc.createDataChannel("oai-events");

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const result = await withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStart({
      sessionId: sessionId!,
      sdp: offer.sdp ?? "",
      preferences: preferencesRef.current,
    }, chatPin));
    if (attemptRef.current !== attempt || connectionRef.current !== connection) {
      void withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStop({ sessionId: sessionId!, token: result.token }, chatPin)).catch(() => {});
      releaseMedia(media);
      return false;
    }
    connection.token = result.token;
    await pc.setRemoteDescription({ type: "answer", sdp: result.sdp });
    await audioContext?.resume().catch(() => {});
    if (attemptRef.current !== attempt || connectionRef.current !== connection) return false;
    setActiveEngine("codex");
    setFallbackFrom(fallbackSource);
    setStartedAt(Date.now());
    connection.startedAt = Date.now();
    connection.lastActivityAt = Date.now();
    setPhase("live");
    playVoiceCue("connect", { enabled: connection.soundCues, muted: false });
    return true;
  }, [api, attachConnectionUi, sessionId, teardown]);

  const startDaexEngine = useCallback(async (
    stream: MediaStream,
    attempt: number,
    fallbackSource: VoiceEngine | null,
  ): Promise<{ ok: true } | { ok: false; reason: string; allowFallback: boolean }> => {
    if (!api.codex.geminiStart || !api.codex.geminiTool || !window.ade?.voice?.mintSession) {
      return { ok: false, reason: "DAEX Voice isn't available in this host.", allowFallback: true };
    }
    const brainSession = await withChatPin(runtimePinRef.current, (chatPin) => api.codex.geminiStart!({
      sessionId: sessionId!,
      preferences: preferencesRef.current,
      fallbackFrom: fallbackSource,
      openSurfaces: openSurfacesRef.current,
    }, chatPin));

    if (attemptRef.current !== attempt) {
      void withChatPin(runtimePinRef.current, async (chatPin) => {
        await api.codex.geminiStop?.({ sessionId: sessionId!, token: brainSession.token }, chatPin);
      }).catch(() => {});
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    const minted = await window.ade.voice.mintSession({
      systemInstruction: brainSession.systemInstruction,
      tools: brainSession.tools,
      history: brainSession.history,
      voice: brainSession.voice,
      language: brainSession.language,
    });
    if (!minted.ok) {
      logVoice("DAEX Voice mint failed", minted.message);
      void withChatPin(runtimePinRef.current, async (chatPin) => {
        await api.codex.geminiStop?.({ sessionId: sessionId!, token: brainSession.token }, chatPin);
      }).catch(() => {});
      return {
        ok: false,
        reason: minted.message,
        allowFallback: minted.code === "requires_paid_plan" || minted.code === "safety_cap" || minted.code === "not_configured" || minted.code === "signed_out",
      };
    }

    if (attemptRef.current !== attempt) {
      void window.ade.voice.revokeToken({ interactionId: minted.interactionId, authToken: minted.authToken, source: minted.source }).catch(() => {});
      void withChatPin(runtimePinRef.current, async (chatPin) => {
        await api.codex.geminiStop?.({ sessionId: sessionId!, token: brainSession.token }, chatPin);
      }).catch(() => {});
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    const now = Date.now();
    const connection: VoiceConnection = {
      api,
      sessionId: sessionId!,
      pin: runtimePinRef.current,
      engine: "daex",
      fallbackFrom: fallbackSource,
      token: brainSession.token,
      startedAt: now,
      media: null,
      pendingTranscript: [],
      lookupCount: 0,
      handoffCount: 0,
      soundCues: preferencesRef.current.soundCues,
      lastActivityAt: now,
      followingCallTurn: false,
    };
    connectionRef.current = connection;
    attachConnectionUi(connection);

    const handle = await connectGeminiVoiceWebRTC({
      interactionId: minted.interactionId,
      authToken: minted.authToken,
      stream,
      callbacks: {
        onCaptionUpdate: (nextCaptions) => {
          connection.lastActivityAt = Date.now();
          connection.onUiUpdate?.({ captions: nextCaptions });
        },
        onFinalTranscriptLine: (line) => {
          connection.lastActivityAt = Date.now();
          connection.pendingTranscript.push(line);
        },
        onUserSpeechActivity: () => {
          connection.lastActivityAt = Date.now();
        },
        onModelSpeechActivity: () => {
          connection.lastActivityAt = Date.now();
        },
        onToolCall: async (call) => {
          connection.lastActivityAt = Date.now();
          const kind: VoiceBarActivity["kind"] = call.name === "look_at_surface"
            ? "surface"
            : call.name === "send_to_chat"
              ? "handoff"
              : "lookup";
          const pendingLabel = call.name === "look_at_surface"
            ? "Looking at surface…"
            : call.name === "send_to_chat"
              ? "Handing to agent…"
              : `${call.name.replaceAll("_", " ")}…`;
          connection.onUiUpdate?.({
            activity: { kind, label: pendingLabel, running: true, updatedAt: Date.now() },
          });
          playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });

          const toolRes = await withChatPin(connection.pin, (chatPin) => connection.api.codex.geminiTool!({
            sessionId: connection.sessionId,
            token: connection.token!,
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
          }, chatPin));

          connection.lastActivityAt = Date.now();
          if (toolRes.followedTurnStarted) {
            connection.followingCallTurn = true;
            connection.handoffCount += 1;
          } else if (call.name !== "end_call") {
            connection.lookupCount += 1;
          }
          if (toolRes.uiAction) {
            connection.onUiAction?.(toolRes.uiAction);
          }
          connection.onUiUpdate?.({
            activity: {
              kind,
              label: toolRes.lookup.label,
              detail: toolRes.lookup.detail,
              running: false,
              ok: toolRes.ok,
              updatedAt: Date.now(),
            },
          });
          if (toolRes.shouldEndCall) {
            window.setTimeout(() => {
              if (connectionRef.current === connection) {
                teardown(true, "voice", null);
              }
            }, 2_600);
          }
          return {
            isError: !toolRes.ok,
            result: toolRes.result,
            videoFrameBase64: toolRes.videoFrame?.dataBase64,
          };
        },
        onClosed: (err) => {
          connection.onUiUpdate?.({ ended: { error: err } });
        },
      },
    });

    if (attemptRef.current !== attempt || connectionRef.current !== connection) {
      void handle.close().catch(() => {});
      void window.ade.voice.revokeToken({ interactionId: minted.interactionId, authToken: minted.authToken, source: minted.source }).catch(() => {});
      void withChatPin(connection.pin, async (chatPin) => {
        await api.codex.geminiStop?.({ sessionId: sessionId!, token: brainSession.token }, chatPin);
      }).catch(() => {});
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    connection.media = {
      kind: "daex",
      handle,
      interactionId: minted.interactionId,
      authToken: minted.authToken,
      source: minted.source,
    };
    setActiveEngine("daex");
    setFallbackFrom(fallbackSource);
    setStartedAt(Date.now());
    connection.startedAt = Date.now();
    connection.lastActivityAt = Date.now();
    setWorking(brainSession.working);
    setPhase("live");
    playVoiceCue("connect", { enabled: connection.soundCues, muted: false });
    return { ok: true };
  }, [api, attachConnectionUi, sessionId, teardown]);

  const start = useCallback(async () => {
    if (!canStart || !sessionId || connectionRef.current) return;
    // Close any retained background call on a different chat before starting a new one.
    for (const [key, conn] of [...retainedInWindowCalls]) {
      retainedInWindowCalls.delete(key);
      closeConnection(conn, true, "user", null);
    }

    attemptRef.current += 1;
    const attempt = attemptRef.current;
    setPhase("connecting");
    setStartedAt(null);
    setFallbackFrom(null);

    const ensureAccess = window.ade?.transcription?.requestMicAccess;
    if (ensureAccess) {
      const access = await ensureAccess().catch(() => null);
      if (attemptRef.current !== attempt) return;
      if (access && access.status !== "granted") {
        setPhase("idle");
        onErrorRef.current?.(microphonePermissionGuidance());
        return;
      }
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      logVoice("microphone unavailable", error);
      if (attemptRef.current === attempt) {
        setPhase("idle");
        onErrorRef.current?.(microphonePermissionGuidance());
      }
      return;
    }

    if (attemptRef.current !== attempt) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    const preferred = preferencesRef.current.engine;
    try {
      if (preferred === "daex") {
        if (daexReady) {
          const result = await startDaexEngine(stream, attempt, null);
          if (result.ok) return;
          if (!result.allowFallback || !codexReady || attemptRef.current !== attempt) {
            stream.getTracks().forEach((track) => track.stop());
            if (attemptRef.current === attempt) {
              resetUiState();
              onErrorRef.current?.(`Voice could not start: ${result.reason}`);
            }
            return;
          }
          // Automatic fallback: DAEX Voice -> Codex Voice
          await startCodexEngine(stream, attempt, "daex");
          return;
        }
        if (codexReady) {
          await startCodexEngine(stream, attempt, "daex");
          return;
        }
      } else {
        if (codexReady) {
          try {
            await startCodexEngine(stream, attempt, null);
            return;
          } catch (codexErr) {
            if (!daexReady || attemptRef.current !== attempt) throw codexErr;
            const fallbackRes = await startDaexEngine(stream, attempt, "codex");
            if (fallbackRes.ok) return;
            throw codexErr;
          }
        }
        if (daexReady) {
          const res = await startDaexEngine(stream, attempt, "codex");
          if (res.ok) return;
          throw new Error(res.reason);
        }
      }
      throw new Error("No voice engine is signed in or configured. Check Settings → Voice.");
    } catch (error) {
      logVoice("start failed", error);
      stream.getTracks().forEach((track) => track.stop());
      if (attemptRef.current !== attempt) return;
      teardown(true, "error", cleanError(error), false);
      onErrorRef.current?.(`Voice could not start: ${cleanError(error)}`);
    }
  }, [canStart, codexReady, daexReady, resetUiState, sessionId, startCodexEngine, startDaexEngine, teardown]);

  const stop = useCallback(() => teardown(true, "user", null), [teardown]);
  const startVoice = useCallback(() => void start(), [start]);

  const toggleMute = useCallback(() => {
    const connection = connectionRef.current;
    if (!connection) return;
    if (connection.remote) return connection.remote.postMessage("toggle");
    if (connection.media?.kind === "daex") {
      const next = !connection.media.handle.isMuted();
      connection.media.handle.setMuted(next);
      setMuted(next);
      return;
    }
    const tracks = connection.media?.stream.getAudioTracks() ?? [];
    const next = tracks.some((track) => track.enabled);
    tracks.forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }, []);

  const stayOnCall = useCallback(() => {
    const connection = connectionRef.current;
    if (!connection) return;
    connection.lastActivityAt = Date.now();
    setIdleSecondsLeft(null);
  }, []);

  const lookAtSurface = useCallback(async () => {
    const connection = connectionRef.current;
    if (!connection || connection.engine !== "daex" || !connection.token || connection.media?.kind !== "daex" || !connection.api.codex.geminiTool) return;
    if (lookingAtSurface) return;
    setLookingAtSurface(true);
    connection.lastActivityAt = Date.now();
    setActivity({ kind: "surface", label: "Looking at open surface…", running: true, updatedAt: Date.now() });
    playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });
    try {
      const res = await withChatPin(connection.pin, (chatPin) => connection.api.codex.geminiTool!({
        sessionId: connection.sessionId,
        token: connection.token!,
        callId: `eye_${Date.now()}`,
        name: "look_at_surface",
        arguments: { surface: "auto" },
      }, chatPin));
      connection.lookupCount += 1;
      connection.lastActivityAt = Date.now();
      if (res.videoFrame?.dataBase64 && connection.media?.kind === "daex") {
        await connection.media.handle.sendVideoFrame(res.videoFrame.dataBase64);
        await connection.media.handle.sendInput(
          "silent",
          `[DAEX] The user shared a fresh frame from ${res.videoFrame.surfaceLabel}. Briefly describe anything notable if they ask.`,
        );
      }
      setActivity({
        kind: "surface",
        label: res.lookup.label,
        detail: res.lookup.detail,
        running: false,
        ok: res.ok,
        updatedAt: Date.now(),
      });
    } catch (error) {
      setActivity({
        kind: "surface",
        label: "Surface look failed",
        detail: cleanError(error).slice(0, 48),
        running: false,
        ok: false,
        updatedAt: Date.now(),
      });
    } finally {
      setLookingAtSurface(false);
    }
  }, [lookingAtSurface]);

  // Live audio level meter + 30s idle auto-hangup + 10m silent ceiling + activity linger timer.
  useEffect(() => {
    const connection = connectionRef.current;
    if (phase !== "live" || !connection) return;
    const sample = connection.media ? sampleLevels(connection.media) : null;
    const timer = window.setInterval(() => {
      const conn = connectionRef.current;
      if (!conn) return;
      const now = Date.now();
      if (sample) {
        const levels = sample();
        setMicLevel(levels.micLevel);
        setSpeaking(levels.speaking);
        if (levels.speaking || levels.micLevel > 0.16) {
          conn.lastActivityAt = now;
        }
      }
      const silentMs = now - conn.lastActivityAt;
      if (silentMs >= SILENT_CEILING_MS) {
        teardown(true, "ceiling_timeout", null);
        return;
      }
      if (!conn.followingCallTurn) {
        const remaining = IDLE_HANGUP_MS - silentMs;
        if (remaining <= 0) {
          teardown(true, "idle_timeout", null);
          return;
        }
        if (remaining <= IDLE_COUNTDOWN_WINDOW_MS) {
          setIdleSecondsLeft(Math.ceil(remaining / 1000));
        } else {
          setIdleSecondsLeft((prev) => (prev === null ? null : null));
        }
      } else {
        setIdleSecondsLeft((prev) => (prev === null ? null : null));
      }
      setActivity((cur) => (cur && !cur.running && now - cur.updatedAt > ACTIVITY_LINGER_MS ? null : cur));
    }, LEVEL_TICK_MS);
    return () => window.clearInterval(timer);
  }, [phase, teardown]);

  // Host state sync (Codex captions/working OR Gemini narration relay + followed-turn state).
  useEffect(() => {
    if (phase !== "live") return;
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      const conn = connectionRef.current;
      if (!conn?.token) return;
      if (conn.lastMediaAt != null && Date.now() - conn.lastMediaAt > TRANSFER_TIMEOUT_MS) {
        closeConnection(conn, true, "error", "The voice window went away.");
        connectionRef.current = null;
        resetUiState();
        return;
      }
      if (inFlight) return;
      inFlight = true;
      const token = conn.token;
      try {
        if (conn.engine === "daex" && conn.api.codex.geminiSync) {
          const lines = conn.pendingTranscript.splice(0, conn.pendingTranscript.length);
          const sync = await withChatPin(conn.pin, (chatPin) => conn.api.codex.geminiSync!({
            sessionId: conn.sessionId,
            token,
            ...(lines.length ? { transcriptLines: lines } : {}),
          }, chatPin));
          if (cancelled || connectionRef.current !== conn) return;
          conn.remote?.postMessage("attached");
          if (sync.status === "ended") {
            teardown(false, sync.error ? "error" : "user", sync.error);
            if (sync.error) onErrorRef.current?.(`Voice ended: ${sync.error}`);
            return;
          }
          setWorking(sync.working);
          conn.followingCallTurn = sync.followingCallTurn;
          conn.handoffCount = sync.handoffs;
          if (sync.pendingInputs.length && conn.media?.kind === "daex") {
            for (const item of sync.pendingInputs) {
              if (item.mode === "queue") conn.lastActivityAt = Date.now();
              await conn.media.handle.sendInput(item.mode, item.text);
            }
          }
        } else if (conn.engine === "codex") {
          const state = await withChatPin(conn.pin, (chatPin) => conn.api.codex.realtimeState({
            sessionId: conn.sessionId,
            token,
          }, chatPin));
          if (cancelled || connectionRef.current !== conn) return;
          conn.remote?.postMessage("attached");
          if (state.status === "ended") {
            teardown(false, state.error ? "error" : "user", state.error);
            if (state.error) onErrorRef.current?.(`Voice ended: ${state.error}`);
            return;
          }
          setWorking(state.working);
          if (state.handoffs > conn.handoffCount) {
            conn.handoffCount = state.handoffs;
            conn.followingCallTurn = true;
            conn.lastActivityAt = Date.now();
          } else if (!state.working) {
            conn.followingCallTurn = false;
          }
          setCaptions((current) => (sameCaptions(current, state.captions) ? current : state.captions));
        }
      } catch (error) {
        logVoice("state sync failed", error);
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const activeConnection = connectionRef.current;
    const unsubscribeEvents = activeConnection?.pin
      ? activeConnection.api.onEvent((event) => {
          if (cancelled || event.sessionId !== activeConnection.sessionId) return;
          void poll();
        }, activeConnection.pin)
      : null;
    const intervalMs = activeConnection?.engine === "daex" ? GEMINI_SYNC_POLL_MS : STATE_FALLBACK_POLL_MS;
    const timer = window.setInterval(() => void poll(), intervalMs);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeEvents?.();
    };
  }, [phase, resetUiState, teardown]);

  // Check once when a DAEX Voice call goes live whether a DAEX Browser tab is open
  // so the [👁] eyes button appears for browser tabs as well as App Control / simulators.
  useEffect(() => {
    if (phase !== "live" || activeEngine !== "daex") return;
    let cancelled = false;
    void window.ade?.builtInBrowser?.getStatus?.(undefined, runtimePinRef.current).then((status) => {
      if (!cancelled) {
        setBrowserSurfaceOpen(Boolean(status?.visible || (Array.isArray(status?.tabs) && status.tabs.length > 0)));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeEngine, phase]);

  const canLookAtSurface = activeEngine === "daex" && ((openSurfaces?.length ?? 0) > 0 || browserSurfaceOpen);

  return useMemo(() => ({
    canStart,
    phase,
    engine: activeEngine,
    fallbackFrom,
    muted,
    startedAt,
    micLevel,
    speaking,
    working,
    captions,
    activity,
    idleSecondsLeft,
    canLookAtSurface,
    lookingAtSurface,
    start: startVoice,
    stop,
    toggleMute,
    stayOnCall,
    lookAtSurface: () => void lookAtSurface(),
    detach,
  }), [
    activeEngine,
    activity,
    canLookAtSurface,
    canStart,
    captions,
    detach,
    fallbackFrom,
    idleSecondsLeft,
    lookAtSurface,
    lookingAtSurface,
    micLevel,
    muted,
    phase,
    speaking,
    startVoice,
    startedAt,
    stayOnCall,
    stop,
    toggleMute,
    working,
  ]);
}

/** The toolbar control: starts voice, and ends it while a session is live. */
export function CodexVoiceButton({ voice, className }: { voice: CodexVoiceController; className?: string }) {
  const active = voice.phase !== "idle";
  if (!active && !voice.canStart) return null;
  return (
    <SmartTooltip
      forceEnabled
      content={{
        label: active ? "End voice call" : "Talk to this chat",
        description: active
          ? "End the live voice call."
          : "Start a live voice call with this chat. Configure engine and voices in Settings → Voice.",
      }}
    >
      <button
        type="button"
        onClick={() => (active ? voice.stop() : voice.start())}
        className={cn(
          "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-fg/40",
          voice.phase === "connecting"
            ? "ade-voice-btn-connecting"
            : active
              ? "bg-[color:color-mix(in_srgb,var(--chat-accent)_16%,transparent)] text-[var(--chat-accent)]"
              : "text-muted-fg/35 hover:bg-[color:color-mix(in_srgb,var(--chat-accent)_10%,transparent)] hover:text-[var(--chat-accent)]",
          className,
        )}
        aria-label={active ? "End voice call" : "Talk to this chat"}
        aria-pressed={active}
        data-codex-voice-phase={voice.phase}
      >
        <Waveform size={14} weight={active ? "fill" : "regular"} />
      </button>
    </SmartTooltip>
  );
}

function useElapsed(startedAt: number | null): string {
  const now = useTicker(1_000, startedAt != null);
  return formatCodexVoiceDuration(startedAt == null ? 0 : Math.max(0, now - startedAt));
}

const WAVE_WEIGHTS = [0.4, 0.7, 1, 0.76, 0.48, 0.84];
const WAVE_WIDTH = 24;

function VoiceWaveform({
  level,
  connecting,
  muted,
}: {
  level: number;
  connecting: boolean;
  muted: boolean;
}) {
  return (
    <span
      aria-hidden
      style={{ width: WAVE_WIDTH }}
      className="flex h-4 shrink-0 items-center justify-between"
    >
      {WAVE_WEIGHTS.map((weight, index) => (
        <span
          key={index}
          className={cn(
            "w-[2px] rounded-full",
            connecting
              ? "ade-voice-wave-bar-connecting"
              : "bg-[var(--chat-accent)] transition-[height,opacity] duration-100",
          )}
          style={
            connecting
              ? { animationDelay: `${index * 95}ms` }
              : {
                height: `${muted ? 2 : Math.max(2, Math.round(2 + level * weight * 12))}px`,
                opacity: muted ? 0.3 : 0.42 + level * 0.58,
              }
          }
        />
      ))}
    </span>
  );
}

/**
 * Bar D: docked 1-row voice bar above the composer at rest, smoothly expanding
 * a thin 2nd `↳` activity line during lookups, surface looks, handoffs, or the
 * 10-second idle countdown.
 */
export function CodexVoiceBar({ voice }: { voice: CodexVoiceController }) {
  const elapsed = useElapsed(voice.startedAt);
  if (voice.phase === "idle") return null;

  const connecting = voice.phase === "connecting";
  const status = voice.speaking
    ? "Speaking"
    : voice.working
      ? "Working"
      : voice.muted
        ? "Muted"
        : "Listening";
  const level = voice.speaking ? 0.66 : voice.muted ? 0 : voice.micLevel;
  const newest = voice.captions[voice.captions.length - 1];
  const caption = newest?.text.trim() ?? "";

  const showSecondRow = Boolean(voice.activity) || voice.idleSecondsLeft != null;

  return (
    <div
      role="region"
      aria-label="Voice call"
      data-codex-voice-bar={voice.phase}
      data-voice-engine={voice.engine}
      data-connecting={connecting ? "true" : undefined}
      className="ade-voice-bar-shell flex flex-col font-sans"
    >
      {/* Row 1: crisp single-line resting voice bar */}
      <div className="flex items-center gap-2.5 px-3.5 py-2">
        <VoiceWaveform level={level} connecting={connecting} muted={voice.muted} />

        <div
          className="min-w-0 flex-1 truncate text-[length:calc(var(--chat-font-size)*11.5/14)] leading-snug"
          title={caption || undefined}
        >
          {connecting ? (
            <span className="text-muted-fg/65">
              {voice.engine === "daex" ? "Connecting to DAEX Voice…" : "Connecting to Codex…"}
            </span>
          ) : caption ? (
            <>
              {newest?.role === "user" ? <span className="text-muted-fg/50">You: </span> : null}
              <span className="text-fg/80">{caption}</span>
            </>
          ) : (
            <span className="text-muted-fg/45">Say something to start.</span>
          )}
        </div>

        {!connecting && voice.fallbackFrom ? (
          <SmartTooltip
            forceEnabled
            content={{
              label: voice.engine === "codex" ? "Using Codex fallback" : "Using DAEX Voice fallback",
              description: "Your preferred engine wasn't available. Click to open Settings → Voice.",
            }}
          >
            <button
              type="button"
              onClick={() => {
                window.location.hash = `#${settingsRouteFor("chat.voice-conversations")}`;
              }}
              className="shrink-0 rounded-full border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 text-[length:calc(var(--chat-font-size)*9.5/14)] font-medium text-amber-300/90 transition-colors hover:bg-amber-400/18"
            >
              {voice.engine === "codex" ? "Codex fallback" : "DAEX fallback"}
            </button>
          </SmartTooltip>
        ) : null}

        {!connecting ? (
          <>
            <span
              aria-live="polite"
              className="shrink-0 text-[length:calc(var(--chat-font-size)*10/14)] font-medium text-[var(--chat-accent)]"
            >
              {status}
            </span>
            <span className="shrink-0 font-mono text-[length:calc(var(--chat-font-size)*10/14)] tabular-nums text-muted-fg/45">
              {elapsed}
            </span>
          </>
        ) : null}

        {!connecting && voice.canLookAtSurface ? (
          <SmartTooltip
            forceEnabled
            content={{
              label: "Share a look at this surface",
              description: "Send one fresh read-only frame from your open browser or device surface into the call.",
            }}
          >
            <button
              type="button"
              onClick={voice.lookAtSurface}
              disabled={voice.lookingAtSurface}
              aria-label="Share a look at open surface"
              className={cn(
                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
                voice.lookingAtSurface
                  ? "bg-[color:color-mix(in_srgb,var(--chat-accent)_16%,transparent)] text-[var(--chat-accent)]"
                  : "text-muted-fg/55 hover:bg-fg/[0.06] hover:text-fg/85",
              )}
            >
              {voice.lookingAtSurface ? <SpinnerGap size={12} className="animate-spin" /> : <Eye size={13} />}
            </button>
          </SmartTooltip>
        ) : null}

        {!connecting ? (
          <SmartTooltip
            forceEnabled
            content={{
              label: voice.muted ? "Unmute" : "Mute",
              description: voice.muted ? "Let voice hear you again." : "Mute your microphone while keeping the call open.",
            }}
          >
            <button
              type="button"
              onClick={voice.toggleMute}
              className={cn(
                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
                voice.muted
                  ? "bg-amber-400/15 text-amber-300"
                  : "text-muted-fg/55 hover:bg-fg/[0.06] hover:text-fg/85",
              )}
              aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
              aria-pressed={voice.muted}
            >
              {voice.muted ? <MicrophoneSlash size={13} /> : <Microphone size={13} />}
            </button>
          </SmartTooltip>
        ) : null}

        <SmartTooltip forceEnabled content={{ label: connecting ? "Cancel" : "End call", description: connecting ? "Cancel connecting." : "End the voice call." }}>
          <button
            type="button"
            onClick={voice.stop}
            aria-label="End voice call"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-red-300/75 transition-colors hover:bg-red-500/15 hover:text-red-200"
          >
            <PhoneDisconnect size={13} weight="fill" />
          </button>
        </SmartTooltip>
      </div>

      {/* Row 2: thin expandable ↳ activity / idle countdown strip */}
      {showSecondRow ? (
        <div
          className="flex items-center gap-1.5 border-t border-fg/[0.05] px-3.5 py-1 text-[length:calc(var(--chat-font-size)*10.5/14)] text-muted-fg/65"
          aria-live="polite"
        >
          <ArrowBendDownRight size={11} className="shrink-0 text-muted-fg/40" aria-hidden />
          {voice.idleSecondsLeft != null && !voice.activity?.running ? (
            <button
              type="button"
              onClick={voice.stayOnCall}
              className="min-w-0 flex-1 truncate text-left text-amber-300/85 hover:text-amber-200"
            >
              Ending in <span className="font-mono tabular-nums">{voice.idleSecondsLeft}s</span> · Speak or click to stay
            </button>
          ) : voice.activity ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
              {voice.activity.running ? (
                <SpinnerGap size={11} className="shrink-0 animate-spin text-[var(--chat-accent)]" aria-hidden />
              ) : null}
              <span className={cn("truncate", voice.activity.ok === false ? "text-amber-300/80" : "text-fg/70")}>
                {voice.activity.label}
              </span>
              {voice.activity.detail ? (
                <>
                  <span className="text-muted-fg/35">·</span>
                  <span className="truncate text-muted-fg/55">{voice.activity.detail}</span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

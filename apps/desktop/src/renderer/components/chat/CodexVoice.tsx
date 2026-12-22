import { isWebClientMode } from "../../lib/webClientMode";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentChatCodexRealtimeCaption,
  AgentChatVoiceEndReason,
  OpenProjectBinding,
  VoiceSurfaceKind,
  VoiceUiAction,
} from "../../../shared/types";
import {
  codexPlanIncludesVoice,
  resolveVoiceEngine,
  type CodexVoicePreferences,
  type VoiceEngine,
} from "../../../shared/codexVoice";
import { peekAiStatusCached } from "../../lib/aiDiscoveryCache";
import { isDaexVoiceReady, useDaexVoiceStatus } from "../../lib/daexVoiceStatusCache";
import { plainErrorText } from "../../lib/plainError";
import { microphonePermissionGuidance } from "./microphonePermissionGuidance";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { playVoiceCue } from "./voiceCues";
import "../settings/VoiceSettingsSection.css";
import { connectGeminiVoiceWebRTC } from "./geminiVoiceTransport";
import {
  closeConnection,
  executeVoiceUiAction,
  logVoice,
  registerPendingVoiceAttempt,
  releaseMedia,
  retainMediaAcrossWindows,
  retainedInWindowCalls,
  retainedKey,
  sameCaptions,
  startConnectionLoops,
  type CodexMedia,
  type ExistingVoiceCall,
  type VoiceBarActivity,
  type VoiceConnection,
} from "./voiceCallConnection";

export { CodexVoiceBar, CodexVoiceButton } from "./VoiceCallBar";
export type { ExistingVoiceCall, VoiceBarActivity } from "./voiceCallConnection";

type Phase = "idle" | "connecting" | "live";

const LIVE_WATCH_INTERVAL_MS = 1_000;
const LIVE_WATCH_MAX_DURATION_MS = 5 * 60_000;
const LIVE_WATCH_MAX_CONSECUTIVE_ERRORS = 3;

function frameFingerprint(dataBase64: string): string {
  return `${dataBase64.length}:${dataBase64.slice(0, 48)}:${dataBase64.slice(-48)}`;
}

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
  watchingSurface: boolean;
  start: () => void;
  stop: () => void;
  toggleMute: () => void;
  stayOnCall: () => void;
  lookAtSurface: () => void;
  toggleWatchSurface: () => void;
  /** Pass the result in memory to CodexVoiceTransfer.Provider around the destination composer. */
  detach: () => ExistingVoiceCall | null;
};

export const CodexVoiceTransfer = React.createContext<ExistingVoiceCall | null>(null);

function cleanError(error: unknown): string {
  return plainErrorText(error, "voice isn't available right now.");
}

export function useCodexVoice({
  sessionId,
  laneId = null,
  provider,
  runtimePin,
  preferences,
  openSurfaces,
  onUiAction,
  onError,
}: {
  sessionId: string | null;
  laneId?: string | null;
  provider?: string;
  runtimePin: OpenProjectBinding | null;
  preferences: CodexVoicePreferences;
  openSurfaces?: VoiceSurfaceKind[];
  onUiAction?: (action: VoiceUiAction) => boolean;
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
    !isWebClientMode() && aiStatus?.availableProviders.codex === true
    && (!codexAccount || (codexAccount.authAvailable && (!codexAccount.signInState || codexAccount.signInState === "signed-in")))
    && codexPlanIncludesVoice(codexAccount?.accountPlan),
  );
  const daexStatus = useDaexVoiceStatus(preferences.enabled && Boolean(sessionId));
  const daexReady = isDaexVoiceReady(daexStatus) && Boolean(api.codex.geminiStart && window.ade?.voice?.mintSession);
  const canStart = preferences.enabled && (daexReady || codexReady);

  const machine = scout
    ? JSON.stringify([scope.modelCatalogScopeKey, scope.cloudMachine?.machineKey, scope.cloudMachine?.targetId])
    : pin?.key ?? "";
  const existingCall = React.useContext(CodexVoiceTransfer);

  const [phase, setPhase] = useState<Phase>("idle");
  const [activeEngine, setActiveEngine] = useState<VoiceEngine>(
    isWebClientMode() ? "daex" : (preferences.engine === "codex" ? "codex" : "daex"),
  );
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
  const [watchingSurface, setWatchingSurface] = useState(false);
  const [browserSurfaceOpen, setBrowserSurfaceOpen] = useState(false);

  const connectionRef = useRef<VoiceConnection | null>(null);
  const liveWatchRef = useRef<{
    active: boolean;
    timer: number | null;
    startedAt: number;
    lastFrameKey: string | null;
    consecutiveFailures: number;
    seq: number;
  }>({
    active: false,
    timer: null,
    startedAt: 0,
    lastFrameKey: null,
    consecutiveFailures: 0,
    seq: 0,
  });
  const pendingStreamRef = useRef<MediaStream | null>(null);
  const unregisterPendingRef = useRef<(() => void) | null>(null);
  const attemptRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onUiActionRef = useRef(onUiAction);
  onUiActionRef.current = onUiAction;
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const runtimePinRef = useRef(pin);
  runtimePinRef.current = pin;
  const laneIdRef = useRef(laneId);
  laneIdRef.current = laneId;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const openSurfacesRef = useRef<VoiceSurfaceKind[]>(openSurfaces ?? []);
  openSurfacesRef.current = openSurfaces ?? [];
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;

  const stopLiveWatch = useCallback((notifyModel = false) => {
    const watch = liveWatchRef.current;
    const wasActive = watch.active;
    watch.active = false;
    watch.seq += 1;
    watch.lastFrameKey = null;
    watch.consecutiveFailures = 0;
    if (watch.timer != null) {
      window.clearTimeout(watch.timer);
      watch.timer = null;
    }
    setWatchingSurface(false);
    if (wasActive && notifyModel) {
      const conn = connectionRef.current;
      if (conn && !conn.closed && conn.media?.kind === "daex") {
        void conn.media.handle.sendInput("silent", "[DAEX] Live watch paused.").catch(() => {});
      }
    }
  }, []);

  const resetUiState = useCallback(() => {
    stopLiveWatch(false);
    phaseRef.current = "idle";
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
  }, [stopLiveWatch]);

  const stopPendingStream = useCallback(() => {
    const stream = pendingStreamRef.current;
    pendingStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    unregisterPendingRef.current?.();
    unregisterPendingRef.current = null;
  }, []);

  const teardown = useCallback((
    notifyHost: boolean,
    endReason: AgentChatVoiceEndReason = "user",
    error: string | null = null,
    playCue = true,
  ) => {
    attemptRef.current += 1;
    stopPendingStream();
    const connection = connectionRef.current;
    connectionRef.current = null;
    if (sessionId) retainedInWindowCalls.delete(retainedKey(sessionId, machine));
    if (connection) {
      connection.onUiUpdate = undefined;
      closeConnection(connection, notifyHost, endReason, error, playCue && phaseRef.current === "live");
    }
    resetUiState();
  }, [machine, resetUiState, sessionId, stopPendingStream]);

  const attachConnectionUi = useCallback((conn: VoiceConnection) => {
    conn.onUiAction = (action) => executeVoiceUiAction(action, {
      sessionId: conn.sessionId,
      laneId: conn.laneId,
      pin: conn.pin,
      isRetained: () => retainedInWindowCalls.get(retainedKey(conn.sessionId, conn.machine)) === conn,
      onLocalAction: onUiActionRef.current,
    });
    conn.onUiUpdate = (patch) => {
      if (connectionRef.current !== conn) return;
      if (patch.captions !== undefined) {
        const nextCaptions = patch.captions;
        setCaptions((cur) => (sameCaptions(cur, nextCaptions) ? cur : nextCaptions));
      }
      if (patch.activity !== undefined) setActivity(patch.activity);
      if (patch.working !== undefined) setWorking(patch.working);
      if (patch.micLevel !== undefined) setMicLevel(patch.micLevel);
      if (patch.speaking !== undefined) setSpeaking(patch.speaking);
      if (patch.muted !== undefined) setMuted(patch.muted);
      if (patch.idleSecondsLeft !== undefined) setIdleSecondsLeft(patch.idleSecondsLeft);
      if (patch.ended) {
        connectionRef.current = null;
        resetUiState();
        if (patch.ended.error) onErrorRef.current?.(`Voice ended: ${patch.ended.error}`);
      }
    };
  }, [resetUiState]);

  const teardownRef = useRef(teardown);
  teardownRef.current = teardown;
  const attachConnectionUiRef = useRef(attachConnectionUi);
  attachConnectionUiRef.current = attachConnectionUi;

  // Persist live calls across tab/pane switches in this window while keeping
  // connection-owned heartbeats, idle/ceiling timers, and close hooks active!
  useEffect(() => {
    if (!sessionId) {
      resetUiState();
      return;
    }
    const key = retainedKey(sessionId, machine);
    const parked = retainedInWindowCalls.get(key);
    if (parked && !parked.closed && !connectionRef.current) {
      retainedInWindowCalls.delete(key);
      connectionRef.current = parked;
      attachConnectionUiRef.current(parked);
      setActiveEngine(parked.engine);
      setFallbackFrom(parked.fallbackFrom);
      setStartedAt(parked.startedAt);
      setWorking(parked.working);
      setCaptions(parked.captions);
      setActivity(parked.activity);
      phaseRef.current = "live";
      setPhase("live");
      if (parked.media) {
        const isMuted = parked.media.kind === "daex"
          ? parked.media.handle.isMuted()
          : !parked.media.stream.getAudioTracks().some((t) => t.enabled);
        setMuted(isMuted);
      }
    } else if (!connectionRef.current) {
      resetUiState();
    }
    return () => {
      const conn = connectionRef.current;
      if (!conn) {
        attemptRef.current += 1;
        stopPendingStream();
        return;
      }
      if (!conn.closed && conn.token && (conn.media || conn.remote)) {
        conn.onUiUpdate = undefined;
        // Rebind UI actions without closing over the unmounted/switched composer.
        conn.onUiAction = (action) => executeVoiceUiAction(action, {
          sessionId: conn.sessionId,
          laneId: conn.laneId,
          pin: conn.pin,
          isRetained: () => retainedInWindowCalls.get(retainedKey(conn.sessionId, conn.machine)) === conn,
        });
        retainedInWindowCalls.set(key, conn);
        connectionRef.current = null;
      } else {
        teardownRef.current(true, "user", null, false);
      }
    };
  }, [machine, resetUiState, sessionId, stopPendingStream]);

  const detach = useCallback((): ExistingVoiceCall | null => {
    const connection = connectionRef.current;
    if (!connection?.token || !startedAt) return null;
    const channel = connection.remote?.name ?? crypto.randomUUID();
    if (connection.endCallTimer != null) {
      window.clearTimeout(connection.endCallTimer);
      connection.endCallTimer = undefined;
    }
    connection.stopLoops?.();
    connection.stopLoops = undefined;
    const media = connection.media;
    connection.media = null;
    if (media) retainMediaAcrossWindows(connection, media, channel);
    if (connection.remote) {
      connection.remote.close();
      connection.remote = undefined;
    }
    connection.onUiUpdate = undefined;
    connection.onUiAction = undefined;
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

  const adopted = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId || !existingCall || adopted.current === existingCall.transferId || existingCall.sessionId !== sessionId || existingCall.machine !== machine) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || connectionRef.current) return;
      adopted.current = existingCall.transferId;
      const remote = new BroadcastChannel(existingCall.channel);
      const conn: VoiceConnection = {
        callId: existingCall.transferId,
        api,
        sessionId,
        machine,
        laneId: laneIdRef.current,
        provider: providerRef.current,
        pin: runtimePinRef.current,
        engine: existingCall.engine,
        fallbackFrom: existingCall.fallbackFrom,
        token: existingCall.token,
        startedAt: existingCall.startedAt,
        wentLive: true,
        media: null,
        remote,
        lastMediaAt: Date.now(),
        nextTranscriptSeq: 1,
        pendingTranscript: [],
        ackedOutboundSeq: 0,
        pendingUserSpokeText: null,
        pendingUserSpokeSeq: 0,
        pendingModelSpoke: false,
        pendingModelSpokeSeq: 0,
        lookupCount: 0,
        handoffCount: 0,
        soundCues: preferencesRef.current.soundCues,
        lastActivityAt: Date.now(),
        followingCallTurn: false,
        activity: null,
        captions: [],
        working: false,
        closed: false,
      };
      connectionRef.current = conn;
      attachConnectionUi(conn);
      remote.onmessage = ({ data }) => {
        if (connectionRef.current?.remote !== remote) return;
        if (data === "ended") {
          closeConnection(conn, false, "user", null, false);
        } else if (typeof data === "object" && data) {
          conn.lastMediaAt = Date.now();
          setMuted(data.muted);
          setMicLevel(data.micLevel);
          setSpeaking(data.speaking);
          if (data.speaking || data.micLevel > 0.18) {
            conn.lastActivityAt = Date.now();
          }
        }
      };
      remote.postMessage("attached");
      startConnectionLoops(conn);
      setActiveEngine(existingCall.engine);
      setFallbackFrom(existingCall.fallbackFrom);
      setStartedAt(existingCall.startedAt);
      setPhase("live");
    });
    return () => { cancelled = true; };
  }, [api, attachConnectionUi, existingCall, machine, sessionId]);

  const startCodexEngine = useCallback(async (
    activeSessionId: string,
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
    const cleanupPartialCodex = () => {
      pc.onconnectionstatechange = null;
      pc.ontrack = null;
      pc.close();
      audio.pause();
      audio.srcObject = null;
      void audioContext?.close().catch(() => {});
    };
    const media: CodexMedia = { kind: "codex", pc, stream, audio, audioContext, micAnalyser, speakerAnalyser: null };
    const now = Date.now();
    const connection: VoiceConnection = {
      callId: crypto.randomUUID(),
      api,
      sessionId: activeSessionId,
      machine,
      laneId: laneIdRef.current,
      provider: providerRef.current,
      pin: runtimePinRef.current,
      engine: "codex",
      fallbackFrom: fallbackSource,
      token: null,
      startedAt: now,
      wentLive: false,
      media,
      nextTranscriptSeq: 1,
      pendingTranscript: [],
      ackedOutboundSeq: 0,
      pendingUserSpokeText: null,
      pendingUserSpokeSeq: 0,
      pendingModelSpoke: false,
      pendingModelSpokeSeq: 0,
      lookupCount: 0,
      handoffCount: 0,
      soundCues: preferencesRef.current.soundCues,
      lastActivityAt: now,
      followingCallTurn: false,
      activity: null,
      captions: [],
      working: false,
      closed: false,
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
      if (pc.connectionState === "failed" && !connection.closed) {
        closeConnection(connection, true, "error", "Voice lost its connection to OpenAI.", true);
      }
    };

    try {
      for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
      pc.createDataChannel("oai-events");

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const result = await withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStart({
        sessionId: activeSessionId,
        sdp: offer.sdp ?? "",
        preferences: preferencesRef.current,
      }, chatPin));
      if (attemptRef.current !== attempt || connectionRef.current !== connection) {
        void withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStop({ sessionId: activeSessionId, token: result.token }, chatPin)).catch(() => {});
        releaseMedia(media);
        return false;
      }
      connection.token = result.token;
      await pc.setRemoteDescription({ type: "answer", sdp: result.sdp });
      await audioContext?.resume().catch(() => {});
      if (attemptRef.current !== attempt || connectionRef.current !== connection) {
        closeConnection(connection, true, "user", null, false);
        return false;
      }
    } catch (error) {
      // Release pc/audioContext while preserving shared `stream` for DAEX fallback.
      cleanupPartialCodex();
      if (connectionRef.current === connection) connectionRef.current = null;
      throw error;
    }

    // Transfer microphone stream ownership from startup attempt to the live connection.
    if (pendingStreamRef.current === stream) pendingStreamRef.current = null;
    unregisterPendingRef.current?.();
    unregisterPendingRef.current = null;
    const liveAt = Date.now();
    connection.startedAt = liveAt;
    connection.lastActivityAt = liveAt;
    startConnectionLoops(connection);
    setActiveEngine("codex");
    setFallbackFrom(fallbackSource);
    setStartedAt(liveAt);
    setPhase("live");
    playVoiceCue("connect", { enabled: connection.soundCues, muted: false });
    return true;
  }, [api, attachConnectionUi, machine]);

  const startDaexEngine = useCallback(async (
    activeSessionId: string,
    stream: MediaStream,
    attempt: number,
    fallbackSource: VoiceEngine | null,
  ): Promise<{ ok: true } | { ok: false; reason: string; allowFallback: boolean }> => {
    const geminiStart = api.codex.geminiStart;
    const geminiTool = api.codex.geminiTool;
    const geminiStop = api.codex.geminiStop;
    const voiceBridge = window.ade?.voice;
    if (!geminiStart || !geminiTool || !voiceBridge?.mintSession) {
      return { ok: false, reason: "DAEX Voice isn't available in this host.", allowFallback: true };
    }
    const startPin = runtimePinRef.current;
    const brainSession = await withChatPin(startPin, (chatPin) => geminiStart({
      sessionId: activeSessionId,
      preferences: preferencesRef.current,
      fallbackFrom: fallbackSource,
      openSurfaces: openSurfacesRef.current,
    }, chatPin));

    const stopBrainSession = () => {
      if (!geminiStop) return;
      void withChatPin(startPin, (chatPin) => geminiStop({
        sessionId: activeSessionId,
        token: brainSession.token,
      }, chatPin)).catch(() => {});
    };

    if (attemptRef.current !== attempt) {
      stopBrainSession();
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    const minted = await voiceBridge.mintSession({
      systemInstruction: brainSession.systemInstruction,
      tools: brainSession.tools,
      voice: brainSession.voice,
      language: brainSession.language,
      provider: providerRef.current,
      sessionId: activeSessionId,
    });
    if (!minted.ok) {
      logVoice("DAEX Voice mint failed", minted.message);
      stopBrainSession();
      return {
        ok: false,
        reason: minted.message,
        allowFallback: minted.code === "requires_paid_plan" || minted.code === "safety_cap" || minted.code === "not_configured" || minted.code === "signed_out",
      };
    }

    let revoked = false;
    const revokeMinted = (endReason: AgentChatVoiceEndReason = "user") => {
      if (revoked) return;
      revoked = true;
      void voiceBridge.revokeToken({
        interactionId: minted.interactionId,
        authToken: minted.authToken,
        source: minted.source,
      }).catch(() => {});
      // Settle zero usage on pre-live aborts so the Worker releases its admission
      // spend reservation without emitting a false ended-call analytics event.
      if (minted.source === "daex") {
        void voiceBridge.reportUsage({
          source: "daex",
          engine: "daex",
          interactionId: minted.interactionId,
          skipAnalytics: true,
          fallbackFrom: fallbackSource,
          endReason,
          durationSeconds: 0,
          lookupCount: 0,
          handoffCount: 0,
          inputAudioTokens: 0,
          inputVideoTokens: 0,
          inputTextTokens: 0,
          cachedInputTokens: 0,
          outputAudioTokens: 0,
          outputTextTokens: 0,
          provider: providerRef.current,
          sessionId: activeSessionId,
        }).catch(() => {});
      }
    };

    if (attemptRef.current !== attempt) {
      revokeMinted();
      stopBrainSession();
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    const now = Date.now();
    const connection: VoiceConnection = {
      callId: crypto.randomUUID(),
      api,
      sessionId: activeSessionId,
      machine,
      laneId: laneIdRef.current,
      provider: providerRef.current,
      pin: startPin,
      engine: "daex",
      fallbackFrom: fallbackSource,
      token: brainSession.token,
      startedAt: now,
      wentLive: false,
      media: null,
      nextTranscriptSeq: 1,
      pendingTranscript: [],
      ackedOutboundSeq: 0,
      pendingUserSpokeText: null,
      pendingUserSpokeSeq: 0,
      pendingModelSpoke: false,
      pendingModelSpokeSeq: 0,
      lookupCount: 0,
      handoffCount: 0,
      soundCues: preferencesRef.current.soundCues,
      lastActivityAt: now,
      followingCallTurn: false,
      activity: null,
      captions: [],
      working: brainSession.working,
      closed: false,
    };
    connectionRef.current = connection;
    attachConnectionUi(connection);

    if (isWebClientMode()) connection.cancelPendingMint = revokeMinted;
    let handle: Awaited<ReturnType<typeof connectGeminiVoiceWebRTC>>;
    try {
      handle = await connectGeminiVoiceWebRTC({
        interactionId: minted.interactionId,
        authToken: minted.authToken,
        stream,
        callbacks: {
          onCaptionUpdate: (nextCaptions) => {
            connection.lastActivityAt = Date.now();
            connection.captions = nextCaptions;
            connection.onUiUpdate?.({ captions: nextCaptions });
          },
          onFinalTranscriptLine: (line) => {
            connection.lastActivityAt = Date.now();
            const seq = connection.nextTranscriptSeq;
            connection.nextTranscriptSeq += 1;
            connection.pendingTranscript.push({ seq, role: line.role, text: line.text });
            if (line.role === "user") {
              connection.pendingUserSpokeText = line.text;
              connection.pendingUserSpokeSeq += 1;
            } else {
              connection.pendingModelSpoke = true;
              connection.pendingModelSpokeSeq += 1;
            }
          },
          onUserSpeechActivity: () => {
            connection.lastActivityAt = Date.now();
            if (!connection.pendingUserSpokeText) {
              connection.pendingUserSpokeText = " ";
              connection.pendingUserSpokeSeq += 1;
            }
          },
          onModelSpeechActivity: () => {
            connection.lastActivityAt = Date.now();
            connection.pendingModelSpoke = true;
            connection.pendingModelSpokeSeq += 1;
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
            const pendingActivity: VoiceBarActivity = {
              kind,
              label: pendingLabel,
              running: true,
              updatedAt: Date.now(),
            };
            connection.activity = pendingActivity;
            connection.onUiUpdate?.({ activity: pendingActivity });
            playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });

            const activeToken = connection.token;
            if (!activeToken) {
              return { isError: true, result: { error: "Voice session ended." } };
            }
            const toolRes = await withChatPin(connection.pin, (chatPin) => geminiTool({
              sessionId: connection.sessionId,
              token: activeToken,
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
            const finishedActivity: VoiceBarActivity = {
              kind,
              label: toolRes.lookup.label,
              detail: toolRes.lookup.detail,
              running: false,
              ok: toolRes.ok,
              updatedAt: Date.now(),
            };
            connection.activity = finishedActivity;
            connection.onUiUpdate?.({ activity: finishedActivity });
            if (toolRes.shouldEndCall) {
              connection.endCallTimer = window.setTimeout(() => {
                if (!connection.closed) {
                  closeConnection(connection, true, "voice", null, true);
                }
              }, 2_600);
            }
            return {
              isError: !toolRes.ok,
              result: toolRes.result,
              ...(toolRes.videoFrame ? { videoFrame: { mimeType: toolRes.videoFrame.mimeType, dataBase64: toolRes.videoFrame.dataBase64 } } : {}),
            };
          },
          onClosed: (err) => {
            if (!connection.closed) {
              closeConnection(connection, true, err ? "error" : "user", err, true);
            }
          },
        },
      });
    } catch (error) {
      logVoice("DAEX Voice WebRTC connect failed", error);
      revokeMinted("error");
      stopBrainSession();
      if (connectionRef.current === connection) connectionRef.current = null;
      return { ok: false, reason: cleanError(error), allowFallback: true };
    } finally {
      connection.cancelPendingMint = undefined;
    }

    if (attemptRef.current !== attempt || connectionRef.current !== connection) {
      void handle.close().catch(() => {});
      revokeMinted();
      stopBrainSession();
      return { ok: false, reason: "Cancelled.", allowFallback: false };
    }

    connection.media = {
      kind: "daex",
      handle,
      interactionId: minted.interactionId,
      authToken: minted.authToken,
      source: minted.source,
    };
    // Transfer microphone stream ownership from startup attempt to the live connection.
    if (pendingStreamRef.current === stream) pendingStreamRef.current = null;
    unregisterPendingRef.current?.();
    unregisterPendingRef.current = null;
    const liveAt = Date.now();
    connection.startedAt = liveAt;
    connection.lastActivityAt = liveAt;
    startConnectionLoops(connection);
    setActiveEngine("daex");
    setFallbackFrom(fallbackSource);
    setStartedAt(liveAt);
    setWorking(brainSession.working);
    setPhase("live");
    playVoiceCue("connect", { enabled: connection.soundCues, muted: false });
    return { ok: true };
  }, [api, attachConnectionUi, machine]);

  const start = useCallback(async () => {
    const activeSessionId = sessionId;
    if (!canStart || !activeSessionId || connectionRef.current || phaseRef.current !== "idle") return;
    // Close any retained background call on a different chat before starting a new one.
    for (const [key, conn] of [...retainedInWindowCalls]) {
      retainedInWindowCalls.delete(key);
      closeConnection(conn, true, "user", null, false);
    }

    attemptRef.current += 1;
    const attempt = attemptRef.current;
    phaseRef.current = "connecting";
    setPhase("connecting");
    setStartedAt(null);
    setFallbackFrom(null);

    unregisterPendingRef.current?.();
    unregisterPendingRef.current = registerPendingVoiceAttempt(() => {
      if (attemptRef.current === attempt) {
        teardownRef.current(true, "system_sleep", null, false);
      }
    }, runtimePinRef.current);

    const ensureAccess = isWebClientMode() ? undefined : window.ade?.transcription?.requestMicAccess;
    if (ensureAccess) {
      const access = await ensureAccess().catch(() => null);
      if (attemptRef.current !== attempt) return;
      if (access && access.status !== "granted") {
        stopPendingStream();
        resetUiState();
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
        stopPendingStream();
        resetUiState();
        onErrorRef.current?.(microphonePermissionGuidance());
      }
      return;
    }

    if (attemptRef.current !== attempt) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    pendingStreamRef.current = stream;

    const preferred = isWebClientMode() ? "daex" : preferencesRef.current.engine;
    const plan = resolveVoiceEngine(preferred, { daexReady, codexReady });
    const explicitFallbackSource = (from: VoiceEngine): VoiceEngine | null => (preferred === "auto" ? null : from);
    try {
      if (plan.primary === "daex") {
        const result = await startDaexEngine(
          activeSessionId,
          stream,
          attempt,
          plan.primaryIsExplicitFallback ? "codex" : null,
        );
        if (result.ok) return;
        if (!result.allowFallback || plan.fallback !== "codex" || attemptRef.current !== attempt) {
          stream.getTracks().forEach((track) => track.stop());
          if (attemptRef.current === attempt) {
            stopPendingStream();
            resetUiState();
            onErrorRef.current?.(`Voice could not start: ${result.reason}`);
          }
          return;
        }
        await startCodexEngine(activeSessionId, stream, attempt, explicitFallbackSource("daex"));
        return;
      }
      if (plan.primary === "codex") {
        try {
          await startCodexEngine(
            activeSessionId,
            stream,
            attempt,
            plan.primaryIsExplicitFallback ? "daex" : null,
          );
          return;
        } catch (codexErr) {
          if (plan.fallback !== "daex" || attemptRef.current !== attempt) throw codexErr;
          const fallbackRes = await startDaexEngine(activeSessionId, stream, attempt, explicitFallbackSource("codex"));
          if (fallbackRes.ok) return;
          throw codexErr;
        }
      }
      throw new Error("No voice backend is signed in or configured. Check Settings → Voice.");
    } catch (error) {
      logVoice("start failed", error);
      stream.getTracks().forEach((track) => track.stop());
      if (attemptRef.current !== attempt) return;
      teardown(true, "error", cleanError(error), false);
      onErrorRef.current?.(`Voice could not start: ${cleanError(error)}`);
    }
  }, [canStart, codexReady, daexReady, resetUiState, sessionId, startCodexEngine, startDaexEngine, stopPendingStream, teardown]);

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
    const geminiTool = connection?.api.codex.geminiTool;
    const activeToken = connection?.token;
    if (!connection || connection.engine !== "daex" || !activeToken || connection.media?.kind !== "daex" || !geminiTool) return;
    if (lookingAtSurface) return;
    setLookingAtSurface(true);
    connection.lastActivityAt = Date.now();
    const pending: VoiceBarActivity = { kind: "surface", label: "Looking at open surface…", running: true, updatedAt: Date.now() };
    connection.activity = pending;
    setActivity(pending);
    playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });
    try {
      const res = await withChatPin(connection.pin, (chatPin) => geminiTool({
        sessionId: connection.sessionId,
        token: activeToken,
        callId: `eye_${Date.now()}`,
        name: "look_at_surface",
        arguments: { surface: "auto" },
      }, chatPin));
      if (connection.closed || connectionRef.current !== connection) return;
      connection.lookupCount += 1;
      connection.lastActivityAt = Date.now();
      if (res.videoFrame && connection.media?.kind === "daex") {
        await connection.media.handle.sendVideoFrame({
          mimeType: res.videoFrame.mimeType,
          dataBase64: res.videoFrame.dataBase64,
        });
        if (connection.closed || connectionRef.current !== connection) return;
        await connection.media.handle.sendInput(
          "silent",
          `[DAEX] The user shared a fresh frame from ${res.videoFrame.surfaceLabel}. Briefly describe anything notable if they ask.`,
        );
      }
      if (connection.closed || connectionRef.current !== connection) return;
      const done: VoiceBarActivity = {
        kind: "surface",
        label: res.lookup.label,
        detail: res.lookup.detail,
        running: false,
        ok: res.ok,
        updatedAt: Date.now(),
      };
      connection.activity = done;
      setActivity(done);
    } catch (error) {
      if (connection.closed || connectionRef.current !== connection) return;
      const failed: VoiceBarActivity = {
        kind: "surface",
        label: "Surface look failed",
        detail: cleanError(error).slice(0, 48),
        running: false,
        ok: false,
        updatedAt: Date.now(),
      };
      connection.activity = failed;
      setActivity(failed);
    } finally {
      setLookingAtSurface(false);
    }
  }, [lookingAtSurface]);

  const toggleWatchSurface = useCallback(async () => {
    const watch = liveWatchRef.current;
    if (watch.active) {
      stopLiveWatch(true);
      const conn = connectionRef.current;
      if (conn && !conn.closed) {
        const paused: VoiceBarActivity = {
          kind: "surface",
          label: "Live watch paused",
          running: false,
          ok: true,
          updatedAt: Date.now(),
        };
        conn.activity = paused;
        setActivity(paused);
      }
      return;
    }

    const connection = connectionRef.current;
    const geminiTool = connection?.api.codex.geminiTool;
    const activeToken = connection?.token;
    if (!connection || connection.engine !== "daex" || !activeToken || connection.media?.kind !== "daex" || !geminiTool) return;
    if (lookingAtSurface) return;

    const seq = watch.seq + 1;
    watch.seq = seq;
    watch.active = true;
    watch.startedAt = Date.now();
    watch.lastFrameKey = null;
    watch.consecutiveFailures = 0;
    setWatchingSurface(true);
    setLookingAtSurface(true);
    connection.lastActivityAt = Date.now();
    const pending: VoiceBarActivity = { kind: "surface", label: "Starting live watch…", running: true, updatedAt: Date.now() };
    connection.activity = pending;
    setActivity(pending);
    playVoiceCue("lookup", { enabled: connection.soundCues, muted: mutedRef.current });

    const captureAndStream = async (firstTick: boolean): Promise<boolean> => {
      if (!watch.active || watch.seq !== seq) return false;
      const activeConn = connectionRef.current;
      if (!activeConn || activeConn.closed || activeConn !== connection || !activeConn.token || activeConn.media?.kind !== "daex") {
        stopLiveWatch(false);
        return false;
      }
      if (!firstTick && Date.now() - watch.startedAt >= LIVE_WATCH_MAX_DURATION_MS) {
        stopLiveWatch(true);
        const capped: VoiceBarActivity = {
          kind: "surface",
          label: "Live watch paused (5m cap)",
          running: false,
          ok: true,
          updatedAt: Date.now(),
        };
        activeConn.activity = capped;
        setActivity(capped);
        return false;
      }
      if (!firstTick && document.visibilityState === "hidden") {
        return true;
      }
      try {
        const res = await withChatPin(activeConn.pin, (chatPin) => geminiTool({
          sessionId: activeConn.sessionId,
          token: activeConn.token!,
          callId: firstTick ? `eye_${Date.now()}` : `eye_tick_${Date.now()}`,
          name: "look_at_surface",
          arguments: firstTick ? { surface: "auto" } : { surface: "auto", liveWatchTick: true },
        }, chatPin));
        if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
          return false;
        }
        if (res.videoFrame && activeConn.media?.kind === "daex") {
          watch.consecutiveFailures = 0;
          const key = frameFingerprint(res.videoFrame.dataBase64);
          if (firstTick || key !== watch.lastFrameKey) {
            watch.lastFrameKey = key;
            await activeConn.media.handle.sendVideoFrame({
              mimeType: res.videoFrame.mimeType,
              dataBase64: res.videoFrame.dataBase64,
            });
            if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
              return false;
            }
            if (firstTick) {
              activeConn.lookupCount += 1;
              activeConn.lastActivityAt = Date.now();
              await activeConn.media.handle.sendInput(
                "silent",
                `[DAEX] Live watch started on ${res.videoFrame.surfaceLabel}. Fresh frames will stream once per second when the screen changes.`,
              );
            }
          }
          if (firstTick) {
            const liveBanner: VoiceBarActivity = {
              kind: "surface",
              label: `Watching ${res.videoFrame.surfaceLabel}`,
              detail: "1 fps · click eye to stop",
              running: false,
              ok: true,
              updatedAt: Date.now(),
            };
            activeConn.activity = liveBanner;
            setActivity(liveBanner);
          }
          return true;
        }
        watch.consecutiveFailures += 1;
        if (firstTick || watch.consecutiveFailures >= LIVE_WATCH_MAX_CONSECUTIVE_ERRORS) {
          stopLiveWatch(false);
          const failed: VoiceBarActivity = {
            kind: "surface",
            label: res.lookup.label,
            detail: res.lookup.detail,
            running: false,
            ok: false,
            updatedAt: Date.now(),
          };
          activeConn.activity = failed;
          setActivity(failed);
          return false;
        }
        return true;
      } catch (error) {
        if (!watch.active || watch.seq !== seq || activeConn.closed || connectionRef.current !== activeConn) {
          return false;
        }
        watch.consecutiveFailures += 1;
        if (firstTick || watch.consecutiveFailures >= LIVE_WATCH_MAX_CONSECUTIVE_ERRORS) {
          stopLiveWatch(false);
          const failed: VoiceBarActivity = {
            kind: "surface",
            label: "Surface watch failed",
            detail: cleanError(error).slice(0, 48),
            running: false,
            ok: false,
            updatedAt: Date.now(),
          };
          activeConn.activity = failed;
          setActivity(failed);
          return false;
        }
        return true;
      }
    };

    const scheduleNext = () => {
      if (!watch.active || watch.seq !== seq) return;
      watch.timer = window.setTimeout(() => {
        watch.timer = null;
        void captureAndStream(false).then((keepGoing) => {
          if (keepGoing && watch.active && watch.seq === seq) scheduleNext();
        });
      }, LIVE_WATCH_INTERVAL_MS);
    };

    try {
      const ok = await captureAndStream(true);
      if (ok && watch.active && watch.seq === seq) {
        scheduleNext();
      }
    } finally {
      setLookingAtSurface(false);
    }
  }, [lookingAtSurface, stopLiveWatch]);

  // Stop live watch on unmount so no background timers outlive the composer.
  useEffect(() => () => stopLiveWatch(false), [stopLiveWatch]);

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
    watchingSurface,
    start: startVoice,
    stop,
    toggleMute,
    stayOnCall,
    lookAtSurface: () => void lookAtSurface(),
    toggleWatchSurface: () => void toggleWatchSurface(),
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
    toggleWatchSurface,
    watchingSurface,
    working,
  ]);
}

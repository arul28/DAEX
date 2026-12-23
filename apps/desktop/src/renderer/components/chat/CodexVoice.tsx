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
  VOICE_USER_ACTIVITY_MARK,
  type CodexVoicePreferences,
  type VoiceEngine,
} from "../../../shared/codexVoice";
import { DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS } from "../../../shared/daexVoiceProtocol";
import { peekAiStatusCached } from "../../lib/aiDiscoveryCache";
import { isDaexVoiceReady, useDaexVoiceStatus } from "../../lib/daexVoiceStatusCache";
import { plainErrorText } from "../../lib/plainError";
import { globalVoiceRecorder } from "../../services/globalVoiceRecorder";
import { microphonePermissionGuidance } from "./microphonePermissionGuidance";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { playVoiceCue } from "./voiceCues";
import { useLiveSurfaceWatch } from "./useLiveSurfaceWatch";
import "../settings/VoiceSettingsSection.css";
import { connectGeminiVoiceWebRTC } from "./geminiVoiceTransport";
import {
  cancelAllPendingAttempts,
  closeConnection,
  closeOtherLiveCalls,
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
  notice: string | null;
  idleSecondsLeft: number | null;
  /** What the bar says while it connects, when that is not the voice service itself. */
  connectingLabel?: string;
  canLookAtSurface: boolean;
  lookingAtSurface: boolean;
  watchingSurface: boolean;
  start: () => void;
  stop: () => void;
  toggleMute: () => void;
  stayOnCall: () => void;
  toggleWatchSurface: () => void;
  /** Pass the result in memory to CodexVoiceTransfer.Provider around the destination composer. */
  detach: () => ExistingVoiceCall | null;
};

export const CodexVoiceTransfer = React.createContext<ExistingVoiceCall | null>(null);

function cleanError(error: unknown): string {
  return plainErrorText(error, "voice isn't available right now.");
}

/** Only a refused microphone is a permission problem. */
function microphoneStartError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found. Connect one and try again.";
  if (name === "NotReadableError" || name === "AbortError") return "Your microphone could not start. Another app may be using it.";
  return microphonePermissionGuidance();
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
  const [notice, setNotice] = useState<string | null>(null);
  const [idleSecondsLeft, setIdleSecondsLeft] = useState<number | null>(null);
  const [browserSurfaceOpen, setBrowserSurfaceOpen] = useState(false);

  const connectionRef = useRef<VoiceConnection | null>(null);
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
  const authPinRef = useRef(authPin);
  authPinRef.current = authPin;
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

  const {
    lookingAtSurface,
    watchingSurface,
    toggleWatchSurface,
    stopLiveWatch,
  } = useLiveSurfaceWatch({
    connectionRef,
    mutedRef,
    onActivity: setActivity,
  });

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
    setNotice(null);
    setIdleSecondsLeft(null);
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
      if (patch.notice !== undefined) setNotice(patch.notice);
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
      // The watch belongs to this composer, not to the call that goes on.
      stopLiveWatch(true);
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
  }, [machine, resetUiState, sessionId, stopLiveWatch, stopPendingStream]);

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
          conn.muted = data.muted;
          if (data.heard) conn.notIdleAt = Date.now();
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
        fallbackFrom: fallbackSource,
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
      const { token } = connection;
      if (token) {
        void withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStop({ sessionId: activeSessionId, token }, chatPin)).catch(() => {});
      }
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
    closeOtherLiveCalls(connection);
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
  ): Promise<{ ok: true } | { ok: false; reason: string; allowFallback: boolean; notice?: string }> => {
    const geminiStart = api.codex.geminiStart;
    const geminiTool = api.codex.geminiTool;
    const geminiStop = api.codex.geminiStop;
    const voiceBridge = window.ade?.voice;
    if (!geminiStart || !geminiTool || !voiceBridge?.mintSession) {
      return { ok: false, reason: "DAEX Voice isn't available in this host.", allowFallback: true };
    }
    const startPin = runtimePinRef.current;
    let brainSession: Awaited<ReturnType<typeof geminiStart>>;
    try {
      brainSession = await withChatPin(startPin, (chatPin) => geminiStart({
        sessionId: activeSessionId,
        preferences: preferencesRef.current,
        fallbackFrom: fallbackSource,
        openSurfaces: openSurfacesRef.current,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, chatPin));
    } catch (error) {
      logVoice("DAEX Voice session start failed", error);
      return { ok: false, reason: cleanError(error), allowFallback: true };
    }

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

    // Counted on this computer's clock from before the mint, so a clock that is
    // wrong here can't end the call early or late.
    const expiresAt = Date.now() + DAEX_VOICE_AUTH_TOKEN_TTL_SECONDS * 1_000;
    let minted: Awaited<ReturnType<typeof voiceBridge.mintSession>>;
    try {
      minted = await voiceBridge.mintSession({
        systemInstruction: brainSession.systemInstruction,
        tools: brainSession.tools,
        voice: brainSession.voice,
        language: brainSession.language,
        provider: providerRef.current,
        sessionId: activeSessionId,
      });
    } catch (error) {
      logVoice("DAEX Voice mint failed", error);
      stopBrainSession();
      return { ok: false, reason: cleanError(error), allowFallback: true };
    }
    if (!minted.ok) {
      logVoice("DAEX Voice mint failed", minted.message);
      stopBrainSession();
      return {
        ok: false,
        reason: minted.message,
        allowFallback: true,
        // A refused saved key stays refused until the person fixes it, so a
        // fallback that works must not hide it.
        ...(minted.code === "byo_key_rejected" ? { notice: minted.message } : {}),
      };
    }
    const { interactionId, authToken, source } = minted;

    let revoked = false;
    const revokeMinted = (endReason: AgentChatVoiceEndReason = "user") => {
      if (revoked) return;
      revoked = true;
      void voiceBridge.revokeToken({ interactionId, authToken, source }).catch(() => {});
      // Mark a pre-live abort settled at zero usage. The Worker still holds the
      // reserved spend until it expires. A failed connect counts as a failed
      // call; a cancel is no call at all, so it sends no analytics event.
      const failed = endReason === "error";
      if (source === "daex" || failed) {
        void voiceBridge.reportUsage({
          source,
          engine: "daex",
          interactionId,
          skipAnalytics: !failed,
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
      expiresAt,
      closed: false,
    };
    connectionRef.current = connection;
    attachConnectionUi(connection);

    connection.cancelPendingMint = revokeMinted;
    let handle: Awaited<ReturnType<typeof connectGeminiVoiceWebRTC>>;
    try {
      handle = await connectGeminiVoiceWebRTC({
        interactionId,
        authToken,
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
              connection.pendingUserSpokeText = VOICE_USER_ACTIVITY_MARK;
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
            let toolRes: Awaited<ReturnType<typeof geminiTool>>;
            connection.runningLookups = (connection.runningLookups ?? 0) + 1;
            try {
              toolRes = await withChatPin(connection.pin, (chatPin) => geminiTool({
                sessionId: connection.sessionId,
                token: activeToken,
                callId: call.callId,
                name: call.name,
                arguments: call.arguments,
              }, chatPin));
            } catch (error) {
              const failedActivity: VoiceBarActivity = { ...pendingActivity, running: false, ok: false, updatedAt: Date.now() };
              connection.activity = failedActivity;
              connection.onUiUpdate?.({ activity: failedActivity });
              throw error;
            } finally {
              connection.runningLookups -= 1;
              connection.lastActivityAt = Date.now();
            }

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
          onReconnecting: (reconnecting) => {
            connection.reconnecting = reconnecting;
          },
          onClosed: (error) => {
            // The service can finish a call that the voice was asked to end
            // before this window does.
            const endedByVoice = connection.endCallTimer != null;
            closeConnection(connection, true, endedByVoice ? "voice" : "error", endedByVoice ? null : error, true);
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
      interactionId,
      authToken,
      source,
    };
    // Transfer microphone stream ownership from startup attempt to the live connection.
    if (pendingStreamRef.current === stream) pendingStreamRef.current = null;
    unregisterPendingRef.current?.();
    unregisterPendingRef.current = null;
    const liveAt = Date.now();
    connection.startedAt = liveAt;
    connection.lastActivityAt = liveAt;
    closeOtherLiveCalls(connection);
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
    // Another chat's live call goes on until this one is ready to take over
    // (`closeOtherLiveCalls`): a start that fails must not cost it.
    cancelAllPendingAttempts();
    globalVoiceRecorder.yieldToCall();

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
    }, authPinRef.current);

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
        onErrorRef.current?.(microphoneStartError(error));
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
        try {
          await startCodexEngine(activeSessionId, stream, attempt, explicitFallbackSource("daex"));
        } catch (codexErr) {
          throw result.notice ? new Error(result.notice) : codexErr;
        }
        if (result.notice) onErrorRef.current?.(result.notice);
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
    notice,
    idleSecondsLeft,
    canLookAtSurface,
    lookingAtSurface,
    watchingSurface,
    start: startVoice,
    stop,
    toggleMute,
    stayOnCall,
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
    lookingAtSurface,
    micLevel,
    muted,
    notice,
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

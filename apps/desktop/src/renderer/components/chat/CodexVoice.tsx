import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Microphone, MicrophoneSlash, PhoneDisconnect, Waveform } from "@phosphor-icons/react";
import type { AgentChatCodexRealtimeCaption, OpenProjectBinding } from "../../../shared/types";
import { codexPlanIncludesVoice, formatCodexVoiceDuration, type CodexVoicePreferences } from "../../../shared/codexVoice";
import { peekAiStatusCached } from "../../lib/aiDiscoveryCache";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import { microphonePermissionGuidance } from "./microphonePermissionGuidance";
import { useAgentChatApi, useChatPaneScope, type AgentChatApi } from "./agentChatApi";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { plainErrorText } from "../../lib/plainError";
import { useTicker } from "../../lib/ticker";

/**
 * Voice conversations: talk with any chat, carried by Codex voice.
 *
 * The renderer owns the WebRTC connection: it captures the microphone, plays
 * the model's audio, and sends only its SDP offer to the brain, which hands it
 * to a Codex app server (`thread/realtime/start`) and returns the answer. The
 * session runs on the user's ChatGPT sign-in: on a Codex chat's own thread, or
 * on a private voice host for any other chat (see codexVoiceSession.ts).
 *
 * The brain is the one on the chat's machine, not this window's: a chat on a
 * remote lane exists only in that machine's database, so every voice call
 * carries the chat's runtime pin. Audio still flows from this computer.
 *
 * Live state has two sources. Audio levels come from the local and remote
 * tracks, so the meter needs no IPC. Captions and "Codex is working" come from
 * the brain, read every `STATE_POLL_MS` while the session is live; the chat
 * itself gets one summary line when the session ends.
 */

// Push events from `agentChat.onEvent` trigger immediate state reads; this
// gentle fallback catches any non-event state transitions while cutting relay
// RPC traffic ~85% compared to 300ms unconditional polling.
const STATE_FALLBACK_POLL_MS = 2_000;
const LEVEL_TICK_MS = 80;
/** RMS above this counts as sound; below it is room noise. */
const SPEAKING_THRESHOLD = 0.035;
/** How long "Speaking" lingers after the model's audio drops, so it does not flicker between words. */
const SPEAKING_HOLD_MS = 450;

type Phase = "idle" | "connecting" | "live";

type VoiceConnection = {
  api: AgentChatApi;
  sessionId: string;
  /** The chat's machine at start; stop and state reads go to the same brain. */
  pin: OpenProjectBinding | null;
  token: string | null;
  media: VoiceMedia | null;
  remote?: BroadcastChannel;
  lastMediaAt?: number;
};

type VoiceMedia = {
  pc: RTCPeerConnection;
  stream: MediaStream;
  audio: HTMLAudioElement;
  audioContext: AudioContext | null;
  micAnalyser: AnalyserNode | null;
  speakerAnalyser: AnalyserNode | null;
};

export type CodexVoiceController = {
  canStart: boolean;
  phase: Phase;
  muted: boolean;
  startedAt: number | null;
  micLevel: number;
  speaking: boolean;
  working: boolean;
  captions: AgentChatCodexRealtimeCaption[];
  start: () => void;
  stop: () => void;
  toggleMute: () => void;
  /** Pass the result in memory to CodexVoiceTransfer.Provider around the destination composer. */
  detach: () => ExistingVoiceCall | null;
};

function logVoice(message: string, detail?: unknown): void {
  if (detail === undefined) console.info(`[codex-voice] ${message}`);
  else console.info(`[codex-voice] ${message}`, detail);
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
  // Read after "Voice could not start:", so the fallback is a reason, not a second "couldn't".
  return plainErrorText(error, "voice isn't available right now.");
}

/** A single-use transfer within this desktop. Never persist it or put it in a URL. */
export type ExistingVoiceCall = {
  transferId: string;
  sessionId: string;
  machine: string;
  token: string;
  startedAt: number;
  channel: string;
};
export const CodexVoiceTransfer = React.createContext<ExistingVoiceCall | null>(null);
const liveCalls = new Map<string, CodexVoiceController["detach"]>();

/** Call before unmounting the source composer. Keep the WebRTC owner window open. */
export function detachCodexVoiceCall(sessionId: string): ExistingVoiceCall | null {
  return liveCalls.get(sessionId)?.() ?? null;
}

function releaseMedia(media: VoiceMedia) {
  media.stream.getTracks().forEach((track) => track.stop());
  media.pc.close();
  media.audio.pause();
  media.audio.srcObject = null;
  void media.audioContext?.close().catch(() => {});
}

function stopCall(connection: VoiceConnection) {
  const { api, pin, sessionId, token } = connection;
  if (token) void withChatPin(pin, (chatPin) => api.codex.realtimeStop({ sessionId, token }, chatPin))
    .catch((error: unknown) => logVoice("stop failed", error));
}

function sampleLevels(media: VoiceMedia) {
  const buffer = new Float32Array(512);
  let lastSpokeAt = -Infinity;
  return () => {
    const muted = !media.stream.getAudioTracks().some((track) => track.enabled);
    const micLevel = muted ? 0 : Math.min(1, rms(media.micAnalyser, buffer) / 0.2);
    const now = performance.now();
    if (rms(media.speakerAnalyser, buffer) > SPEAKING_THRESHOLD) lastSpokeAt = now;
    return { muted, micLevel, speaking: now - lastSpokeAt < SPEAKING_HOLD_MS };
  };
}

// RTCPeerConnection cannot move between renderers. Keep its window alive while
// the destination owns the controls and polls the same session token. The
// media owner closes the mic if a transfer fails or the other window dies.
const TRANSFER_TIMEOUT_MS = 12_000;
function retainMedia(connection: VoiceConnection, media: VoiceMedia, channel: string) {
  const port = new BroadcastChannel(channel);
  const sample = sampleLevels(media);
  let lastRead = Date.now();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    window.clearInterval(timer);
    window.removeEventListener("pagehide", close);
    media.pc.onconnectionstatechange = null;
    releaseMedia(media);
    port.postMessage("ended");
    port.close();
    stopCall(connection);
  };
  const timer = window.setInterval(() => {
    if (Date.now() - lastRead > TRANSFER_TIMEOUT_MS) close();
    else port.postMessage(sample());
  }, LEVEL_TICK_MS);
  port.onmessage = ({ data }) => {
    if (data === "stop") close();
    if (data === "attached") lastRead = Date.now();
    if (data === "toggle") {
      const enabled = sample().muted;
      media.stream.getAudioTracks().forEach((track) => { track.enabled = enabled; });
    }
  };
  media.pc.onconnectionstatechange = () => { if (media.pc.connectionState === "failed") close(); };
  window.addEventListener("pagehide", close);
}

/**
 * One voice session for one chat. Pass `null` when voice does not apply (voice
 * is off, Codex is not signed in, or a grid tile); a live session then ends.
 */
export function useCodexVoice({
  sessionId,
  runtimePin,
  preferences,
  onError,
}: {
  sessionId: string | null;
  /** The machine that owns the chat; `null` is the tab's bound machine. */
  runtimePin: OpenProjectBinding | null;
  preferences: CodexVoicePreferences;
  onError?: (message: string) => void;
}): CodexVoiceController {
  const api = useAgentChatApi();
  const scope = useChatPaneScope();
  const scout = scope?.kind === "bot";
  const pin = chatApiPin(runtimePin, scout);
  // Recheck the exact machine's cache during a pane switch. The composer's
  // auth hook can still hold the previous machine's answer for one render.
  const authPin = scout ? api.codex.voiceSettingsPin : runtimePin;
  const status = sessionId && authPin ? peekAiStatusCached(authPin.rootPath, authPin) : null;
  const account = status?.providerConnections?.codex;
  const canStart = preferences.enabled && status?.availableProviders.codex === true
    && (!account || (account.authAvailable && (!account.signInState || account.signInState === "signed-in")))
    && codexPlanIncludesVoice(account?.accountPlan);
  const machine = scout
    ? JSON.stringify([scope.modelCatalogScopeKey, scope.cloudMachine?.machineKey, scope.cloudMachine?.targetId])
    : pin?.key ?? "";
  const existingCall = React.useContext(CodexVoiceTransfer);
  const [phase, setPhase] = useState<Phase>("idle");
  const [muted, setMuted] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [speaking, setSpeaking] = useState(false);
  const [working, setWorking] = useState(false);
  const [captions, setCaptions] = useState<AgentChatCodexRealtimeCaption[]>([]);
  const connectionRef = useRef<VoiceConnection | null>(null);
  // Advanced by every start and every teardown. A start checks it after each
  // await, so End (or a chat switch) while the mic or the brain is still
  // answering cancels that start instead of letting it go live.
  const attemptRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // Read at start time; a settings change applies to the next conversation.
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const runtimePinRef = useRef(pin);
  runtimePinRef.current = pin;

  const teardown = useCallback((notifyBrain: boolean) => {
    attemptRef.current += 1;
    const connection = connectionRef.current;
    connectionRef.current = null;
    if (connection) {
      if (connection.media) releaseMedia(connection.media);
      connection.remote?.postMessage("stop");
      connection.remote?.close();
      if (notifyBrain && !connection.remote) stopCall(connection);
    }
    setPhase("idle");
    setMuted(false);
    setStartedAt(null);
    setMicLevel(0);
    setSpeaking(false);
    setWorking(false);
    setCaptions([]);
  }, []);

  // Switching chats, leaving voice-capable chats, or unmounting ends the call:
  // audio must not outlive the chat it belongs to.
  // Teardown also cancels a start that has no connection yet.
  // A chat moving to another machine ends it too.
  useEffect(() => () => teardown(true), [sessionId, machine, teardown]);

  const detach = useCallback((): ExistingVoiceCall | null => {
    const connection = connectionRef.current;
    if (!connection?.token || !startedAt) return null;
    const channel = connection.remote?.name ?? crypto.randomUUID();
    if (connection.media) retainMedia(connection, connection.media, channel);
    connection.remote?.close();
    connectionRef.current = null;
    teardown(false);
    return { transferId: crypto.randomUUID(), sessionId: connection.sessionId, machine, token: connection.token, startedAt, channel };
  }, [machine, startedAt, teardown]);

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
    // Defer adoption through Strict Mode's mount/cleanup probe.
    queueMicrotask(() => {
      if (cancelled || connectionRef.current) return;
      adopted.current = existingCall.transferId;
      const remote = new BroadcastChannel(existingCall.channel);
      connectionRef.current = { api, sessionId, pin: runtimePinRef.current, token: existingCall.token, media: null, remote, lastMediaAt: Date.now() };
      remote.onmessage = ({ data }) => {
        if (connectionRef.current?.remote !== remote) return;
        if (data === "ended") {
          remote.close();
          connectionRef.current = null;
          teardown(false);
        } else if (typeof data === "object" && data) {
          connectionRef.current.lastMediaAt = Date.now();
          setMuted(data.muted);
          setMicLevel(data.micLevel);
          setSpeaking(data.speaking);
        }
      };
      remote.postMessage("attached");
      setStartedAt(existingCall.startedAt);
      setPhase("live");
    });
    return () => { cancelled = true; };
  }, [api, canStart, existingCall, machine, sessionId, teardown]);

  // A closing window cannot run React cleanup; end the call on the way out.
  useEffect(() => {
    const onPageHide = () => teardown(true);
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [teardown]);

  const start = useCallback(async () => {
    if (!canStart || !sessionId || connectionRef.current) return;
    attemptRef.current += 1;
    const attempt = attemptRef.current;
    setPhase("connecting");
    setStartedAt(null);
    const startedAtMs = performance.now();
    // On macOS, Electron hands back a silent track instead of throwing when the
    // OS has not granted the microphone, so ask for system access first (the
    // same gate dictation uses) rather than opening a call that hears nothing.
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
      // Ended while the microphone was opening.
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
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
    } catch (error) {
      logVoice("level meter unavailable", error);
    }
    const media: VoiceMedia = { pc, stream, audio, audioContext, micAnalyser, speakerAnalyser: null };
    const connection: VoiceConnection = { api, sessionId, pin: runtimePinRef.current, token: null, media };
    connectionRef.current = connection;
    pc.ontrack = (event) => {
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      audio.srcObject = remote;
      if (audioContext) {
        try {
          const analyser = audioContext.createAnalyser();
          analyser.fftSize = 512;
          audioContext.createMediaStreamSource(remote).connect(analyser);
          media.speakerAnalyser = analyser;
        } catch (error) {
          logVoice("speaker meter unavailable", error);
        }
      }
    };
    pc.onconnectionstatechange = () => {
      logVoice(`connection ${pc.connectionState}`);
      if (pc.connectionState === "failed" && connectionRef.current === connection) {
        teardown(true);
        onErrorRef.current?.("Voice lost its connection to OpenAI.");
      }
    };
    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
    // OpenAI's realtime endpoint expects this data channel in the offer.
    pc.createDataChannel("oai-events");
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const result = await withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeStart({
        sessionId,
        sdp: offer.sdp ?? "",
        preferences: preferencesRef.current,
      }, chatPin));
      if (connectionRef.current !== connection) {
        // Stopped while connecting: the brain session exists now, so end it.
        void withChatPin(connection.pin, (chatPin) => connection.api.codex
          .realtimeStop({ sessionId, token: result.token }, chatPin))
          .catch(() => {});
        return;
      }
      connection.token = result.token;
      await pc.setRemoteDescription({ type: "answer", sdp: result.sdp });
      await audioContext?.resume().catch(() => {});
      if (connectionRef.current !== connection) return;
      logVoice(`live on thread ${result.threadId} after ${Math.round(performance.now() - startedAtMs)}ms`);
      setStartedAt(Date.now());
      setPhase("live");
    } catch (error) {
      logVoice("start failed", error);
      if (connectionRef.current !== connection) return;
      teardown(true);
      onErrorRef.current?.(`Voice could not start: ${cleanError(error)}`);
    }
  }, [api, canStart, sessionId, teardown]);

  const stop = useCallback(() => teardown(true), [teardown]);
  const startVoice = useCallback(() => void start(), [start]);

  const toggleMute = useCallback(() => {
    const connection = connectionRef.current;
    if (!connection) return;
    if (connection.remote) return connection.remote.postMessage("toggle");
    const tracks = connection.media?.stream.getAudioTracks() ?? [];
    const next = tracks.some((track) => track.enabled);
    tracks.forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }, []);

  useEffect(() => {
    const media = connectionRef.current?.media;
    if (phase !== "live" || !media) return;
    const sample = sampleLevels(media);
    const timer = window.setInterval(() => {
      const levels = sample();
      setMicLevel(levels.micLevel);
      setSpeaking(levels.speaking);
    }, LEVEL_TICK_MS);
    return () => window.clearInterval(timer);
  }, [phase]);

  // Captions and work status from the brain.
  useEffect(() => {
    if (phase !== "live") return;
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      const connection = connectionRef.current;
      if (!connection?.token) return;
      if (connection.lastMediaAt != null && Date.now() - connection.lastMediaAt > TRANSFER_TIMEOUT_MS) {
        // The media window disappeared without a pagehide event.
        stopCall(connection);
        teardown(false);
        return;
      }
      if (inFlight) return;
      inFlight = true;
      const token = connection.token;
      try {
        const state = await withChatPin(connection.pin, (chatPin) => connection.api.codex.realtimeState({
          sessionId: connection.sessionId,
          token,
        }, chatPin));
        if (cancelled || connectionRef.current !== connection) return;
        connection.remote?.postMessage("attached");
        if (state.status === "ended") {
          teardown(false);
          if (state.error) onErrorRef.current?.(`Voice ended: ${state.error}`);
          return;
        }
        setWorking(state.working);
        setCaptions((current) => (
          sameCaptions(current, state.captions) ? current : state.captions
        ));
      } catch (error) {
        logVoice("state read failed", error);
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
    const timer = window.setInterval(() => void poll(), STATE_FALLBACK_POLL_MS);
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
  }, [phase, teardown]);

  // One object per change, so the voice bar and button skip the composer's
  // renders (every keystroke) while nothing about the call moved.
  return useMemo(() => ({
    canStart,
    phase,
    muted,
    startedAt,
    micLevel,
    speaking,
    working,
    captions,
    start: startVoice,
    stop,
    toggleMute,
    detach,
  }), [canStart, captions, detach, micLevel, muted, phase, speaking, startVoice, startedAt, stop, toggleMute, working]);
}

/** The toolbar control: starts voice, and ends it while a session is live. */
export function CodexVoiceButton({ voice, className }: { voice: CodexVoiceController; className?: string }) {
  const active = voice.phase !== "idle";
  if (!active && !voice.canStart) return null;
  return (
    <SmartTooltip
      forceEnabled
      content={{
        label: active ? "End voice" : "Talk to this chat",
        description: active
          ? "End the voice conversation."
          : "Talk with this chat by voice. Runs on your Codex (ChatGPT) plan at about $0.05 a minute of its usage.",
      }}
    >
      <button
        type="button"
        onClick={() => (active ? voice.stop() : voice.start())}
        className={cn(
          "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all",
          active
            ? "bg-[color:color-mix(in_srgb,var(--chat-accent)_18%,transparent)] text-[var(--chat-accent)]"
            : "text-muted-fg/35 hover:bg-[color:color-mix(in_srgb,var(--chat-accent)_10%,transparent)] hover:text-[var(--chat-accent)]",
          voice.phase === "connecting" ? "ade-stepped-pulse" : "",
          className,
        )}
        aria-label={active ? "End voice" : "Talk to this chat"}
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

/** The waveform's resting shape, so it still reads as a waveform when nothing is happening. */
const WAVE_WEIGHTS = [0.4, 0.7, 1, 0.76, 0.48, 0.84];
const WAVE_WIDTH = 24;

/**
 * The live level, drawn as a waveform rather than a meter. It is the one thing
 * on the strip that moves, so it carries the state: dim and barely moving while
 * connecting or muted, reactive to whoever is talking otherwise.
 */
function VoiceWaveform({ level, still }: { level: number; still: boolean }) {
  return (
    <span
      aria-hidden
      style={{ width: WAVE_WIDTH }}
      className={cn("flex h-4 shrink-0 items-center justify-between", still && "ade-stepped-pulse")}
    >
      {WAVE_WEIGHTS.map((weight, index) => (
        <span
          key={index}
          className="w-[2px] rounded-full bg-[var(--chat-accent)] transition-[height,opacity] duration-100"
          style={{
            height: `${Math.max(2, Math.round(2 + level * weight * 12))}px`,
            opacity: 0.4 + level * 0.6,
          }}
        />
      ))}
    </span>
  );
}

/** Docked above the composer while voice is connecting or live. */
export function CodexVoiceBar({ voice }: { voice: CodexVoiceController }) {
  const elapsed = useElapsed(voice.startedAt);
  if (voice.phase === "idle") return null;

  const connecting = voice.phase === "connecting";
  const status = connecting
    ? "Connecting"
    : voice.speaking
      ? "Speaking"
      : voice.working
        ? "Working"
        : voice.muted
          ? "Muted"
          : "Listening";
  // The model's voice drives the waveform while it talks; otherwise the user's.
  const level = connecting ? 0.12 : voice.speaking ? 0.66 : voice.muted ? 0 : voice.micLevel;
  const newest = voice.captions[voice.captions.length - 1];
  const caption = newest?.text.trim() ?? "";

  // One line, drawn as the composer's own top row: the words take the space,
  // and everything the user does not need while listening is small and to the
  // right of them.
  return (
    <div
      role="region"
      aria-label="Voice conversation"
      data-codex-voice-bar={voice.phase}
      className="flex items-center gap-2.5 px-3.5 py-2 font-sans"
    >
      <VoiceWaveform level={level} still={connecting || voice.muted} />

      <div
        className="min-w-0 flex-1 truncate text-[length:calc(var(--chat-font-size)*11.5/14)] leading-snug"
        title={caption || undefined}
      >
        {caption ? (
          <>
            {newest?.role === "user" ? <span className="text-muted-fg/50">You: </span> : null}
            <span className="text-fg/78">{caption}</span>
          </>
        ) : (
          <span className="text-muted-fg/40">
            {connecting ? "Opening the microphone…" : "Say something to start."}
          </span>
        )}
      </div>

      <span
        aria-live="polite"
        className="shrink-0 text-[length:calc(var(--chat-font-size)*10/14)] font-medium text-[var(--chat-accent)]"
      >
        {status}
      </span>
      <span className="shrink-0 font-mono text-[length:calc(var(--chat-font-size)*10/14)] tabular-nums text-muted-fg/45">
        {elapsed}
      </span>

      <SmartTooltip
        forceEnabled
        content={{
          label: voice.muted ? "Unmute" : "Mute",
          description: voice.muted ? "Let Codex hear you again." : "Stop sending your microphone. Codex keeps talking.",
        }}
      >
        <button
          type="button"
          onClick={voice.toggleMute}
          disabled={connecting}
          className={cn(
            "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
            voice.muted
              ? "bg-amber-400/15 text-amber-300"
              : "text-muted-fg/50 hover:bg-fg/[0.06] hover:text-fg/80",
            connecting ? "cursor-not-allowed opacity-40" : "",
          )}
          aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={voice.muted}
        >
          {voice.muted ? <MicrophoneSlash size={13} /> : <Microphone size={13} />}
        </button>
      </SmartTooltip>

      <SmartTooltip forceEnabled content={{ label: "End voice", description: "End the voice conversation." }}>
        <button
          type="button"
          onClick={voice.stop}
          aria-label="End voice"
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-red-300/75 transition-colors hover:bg-red-500/15 hover:text-red-200"
        >
          <PhoneDisconnect size={13} weight="fill" />
        </button>
      </SmartTooltip>
    </div>
  );
}

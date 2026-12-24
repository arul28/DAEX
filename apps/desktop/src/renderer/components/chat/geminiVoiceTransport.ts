import { isWebClientMode } from "../../lib/webClientMode";
// ---------------------------------------------------------------------------
// Gemini Live 1 WebRTC transport for DAEX Voice (`@google/genai/web`).
//
// Consumes the official pinned `@google/genai` SDK's `InteractionWebRTCTransport`
// directly over an ephemeral `auth_tokens/...` credential minted by Desktop Main
// or `account-directory`. Audio flows directly between Electron's Chromium
// renderer and Google — zero API key in the renderer, zero audio proxying.
// ---------------------------------------------------------------------------

import type { AgentChatCodexRealtimeCaption } from "../../../shared/types";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { logVoice } from "./voiceCallConnection";

export type GeminiVoiceUsageCounters = {
  inputAudioTokens: number;
  inputVideoTokens: number;
  inputTextTokens: number;
  cachedInputTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
  /** Google searches the voice ran. Google bills each one. */
  groundedSearches: number;
};

export type GeminiVoiceToolInvocation = {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type GeminiVoiceTransportCallbacks = {
  onCaptionUpdate: (captions: AgentChatCodexRealtimeCaption[]) => void;
  onFinalTranscriptLine: (line: { role: "user" | "assistant"; text: string }) => void;
  onUserSpeechActivity: () => void;
  onModelSpeechActivity: () => void;
  onToolCall: (call: GeminiVoiceToolInvocation) => Promise<{
    isError: boolean;
    result: Record<string, unknown>;
    videoFrame?: { mimeType: "image/jpeg" | "image/png"; dataBase64: string };
  }>;
  /** The audio link dropped and is being set up again (true), or is back (false). */
  onReconnecting: (reconnecting: boolean) => void;
  /** The call ended without `close()`: the service ended it, or the link could not be set up again. */
  onClosed: (error: string) => void;
};

export type GeminiVoiceLiveHandle = {
  stream: MediaStream;
  audio: HTMLAudioElement;
  audioContext: AudioContext | null;
  micAnalyser: AnalyserNode | null;
  getSpeakerAnalyser: () => AnalyserNode | null;
  setMuted: (muted: boolean) => void;
  isMuted: () => boolean;
  /** Sends a text input over the live DataChannel; returns false if reconnecting or closed so callers can retain it. */
  sendInput: (mode: "queue" | "silent" | "immediate", text: string) => Promise<boolean>;
  /** `shouldSend` is asked again after compression, which can outlast the watch that captured the frame. */
  sendVideoFrame: (
    frame: { mimeType: "image/jpeg" | "image/png"; dataBase64: string },
    shouldSend?: () => boolean,
  ) => Promise<boolean>;
  getUsage: () => GeminiVoiceUsageCounters;
  close: () => Promise<void>;
};

const CAPTION_LIMIT = 4;
const MAX_DATACHANNEL_JPEG_BYTES = 44 * 1024;
/** Reconnects in a row before the call ends. The Worker allows six connects per call, the first included. */
const RECONNECT_ATTEMPTS = 4;
const RECONNECT_BACKOFF_MS = 2_000;
/** A connection that lasted this long was a good one, so the next drop starts the count again. */
const STABLE_CONNECTION_MS = 30_000;

const SERVICE_ENDED_MESSAGE = "The voice service ended the call. Call again to continue.";
const LINK_LOST_MESSAGE = "Voice lost its connection. Check your network and call again.";

function isNormalLiveCloseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const closeCode = (error as { closeCode?: unknown }).closeCode
    ?? (error as { code?: unknown }).code;
  if (closeCode === 1000) return true;
  if (error instanceof Error && /\bclosed with code 1000\b/i.test(error.message)) return true;
  return false;
}

function closeConnectionQuietly(
  conn: { detach?: () => void; close?: () => Promise<void> | void } | null | undefined,
): void {
  if (!conn) return;
  try {
    if (typeof conn.detach === "function") {
      conn.detach();
    } else if (typeof conn.close === "function") {
      void Promise.resolve(conn.close()).catch(() => {});
    }
  } catch {
    // Ignore connection teardown errors.
  }
}

const zeroUsage = (): GeminiVoiceUsageCounters => ({
  inputAudioTokens: 0,
  inputVideoTokens: 0,
  inputTextTokens: 0,
  cachedInputTokens: 0,
  outputAudioTokens: 0,
  outputTextTokens: 0,
  groundedSearches: 0,
});

type ModalityEntry = { modality?: unknown; tokens?: unknown };

function accumulateUsage(target: GeminiVoiceUsageCounters, rawUsage: unknown, cumulative: boolean): void {
  if (!rawUsage || typeof rawUsage !== "object") return;
  const u = rawUsage as Record<string, unknown>;

  const sumModality = (list: unknown, targetModality: "audio" | "video" | "text"): number => {
    if (!Array.isArray(list)) return 0;
    let total = 0;
    for (const item of list as ModalityEntry[]) {
      const mod = typeof item?.modality === "string" ? item.modality.toLowerCase() : "";
      const tokens = typeof item?.tokens === "number" && Number.isFinite(item.tokens) ? Math.max(0, Math.floor(item.tokens)) : 0;
      if (!tokens) continue;
      if (targetModality === "audio" && mod.includes("audio")) total += tokens;
      else if (targetModality === "video" && (mod.includes("video") || mod.includes("image"))) total += tokens;
      else if (targetModality === "text" && (mod.includes("text") || mod.includes("thought") || !mod)) total += tokens;
    }
    return total;
  };

  const inAudio = sumModality(u.input_tokens_by_modality, "audio");
  const inVideo = sumModality(u.input_tokens_by_modality, "video");
  const inText = sumModality(u.input_tokens_by_modality, "text")
    || (inAudio === 0 && inVideo === 0 && typeof u.total_input_tokens === "number" ? Math.max(0, Math.floor(u.total_input_tokens)) : 0);
  const cached = typeof u.total_cached_tokens === "number" && Number.isFinite(u.total_cached_tokens)
    ? Math.max(0, Math.floor(u.total_cached_tokens))
    : sumModality(u.cached_tokens_by_modality, "audio")
      + sumModality(u.cached_tokens_by_modality, "video")
      + sumModality(u.cached_tokens_by_modality, "text");
  const outAudio = sumModality(u.output_tokens_by_modality, "audio");
  const outText = sumModality(u.output_tokens_by_modality, "text")
    + (typeof u.total_thought_tokens === "number" && Number.isFinite(u.total_thought_tokens) ? Math.max(0, Math.floor(u.total_thought_tokens)) : 0)
    || (outAudio === 0 && typeof u.total_output_tokens === "number" ? Math.max(0, Math.floor(u.total_output_tokens)) : 0);
  const searches = (Array.isArray(u.grounding_tool_count) ? u.grounding_tool_count as Array<{ count?: unknown; type?: unknown }> : [])
    .reduce((total, entry) => total + (
      entry?.type === "google_search" && typeof entry.count === "number" && Number.isFinite(entry.count)
        ? Math.max(0, Math.floor(entry.count))
        : 0
    ), 0);

  if (cumulative) {
    target.inputAudioTokens = Math.max(target.inputAudioTokens, inAudio);
    target.inputVideoTokens = Math.max(target.inputVideoTokens, inVideo);
    target.inputTextTokens = Math.max(target.inputTextTokens, inText);
    target.cachedInputTokens = Math.max(target.cachedInputTokens, cached);
    target.outputAudioTokens = Math.max(target.outputAudioTokens, outAudio);
    target.outputTextTokens = Math.max(target.outputTextTokens, outText);
    target.groundedSearches = Math.max(target.groundedSearches, searches);
  } else {
    target.inputAudioTokens += inAudio;
    target.inputVideoTokens += inVideo;
    target.inputTextTokens += inText;
    target.cachedInputTokens += cached;
    target.outputAudioTokens += outAudio;
    target.outputTextTokens += outText;
    target.groundedSearches += searches;
  }
}

/**
 * Downscales and JPEG-encodes an image frame in the Chromium renderer so
 * screenshots from headless Node brains (where Electron `nativeImage` is absent)
 * stay strictly below 44 KiB before crossing the WebRTC DataChannel.
 */
export async function compressFrameToJpegBase64(
  frame: { mimeType: "image/jpeg" | "image/png"; dataBase64: string },
  maxBytes = MAX_DATACHANNEL_JPEG_BYTES,
): Promise<string | null> {
  const cleaned = frame.dataBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!cleaned) return null;
  const approxBytes = Math.floor((cleaned.length * 3) / 4);
  if (frame.mimeType === "image/jpeg" && approxBytes <= maxBytes) return cleaned;

  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: frame.mimeType });
    const bitmap = await createImageBitmap(blob);
    try {
      for (const [maxW, quality] of [[1024, 0.72], [768, 0.64], [640, 0.54], [480, 0.45]] as const) {
        const scale = bitmap.width > maxW ? maxW / bitmap.width : 1;
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(bitmap, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/i, "");
        if (base64 && Math.floor((base64.length * 3) / 4) <= maxBytes) {
          return base64;
        }
      }
    } finally {
      bitmap.close();
    }
  } catch {
    // Canvas compression unavailable; drop oversized frame safely rather than blowing DataChannel.
  }
  return null;
}

export async function connectGeminiVoiceWebRTC(args: {
  interactionId: string;
  authToken: string;
  stream: MediaStream;
  callbacks: GeminiVoiceTransportCallbacks;
}): Promise<GeminiVoiceLiveHandle> {
  const { GoogleGenAI, InteractionWebRTCTransport } = await import("@google/genai/web");

  const audio = new Audio();
  audio.autoplay = true;
  let audioContext: AudioContext | null = null;
  let micAnalyser: AnalyserNode | null = null;
  let speakerAnalyser: AnalyserNode | null = null;
  let remoteSourceNode: MediaStreamAudioSourceNode | null = null;
  let muted = !args.stream.getAudioTracks().some((track) => track.enabled);

  try {
    audioContext = new AudioContext();
    micAnalyser = audioContext.createAnalyser();
    micAnalyser.fftSize = 512;
    audioContext.createMediaStreamSource(args.stream).connect(micAnalyser);
  } catch {
    // Level meter is best-effort.
  }

  const detachRemoteMeter = () => {
    try {
      remoteSourceNode?.disconnect();
    } catch {
      // Ignore disconnect errors on torn-down AudioContext.
    }
    remoteSourceNode = null;
    speakerAnalyser = null;
  };

  const attachRemoteMeter = (remoteStream: MediaStream | undefined) => {
    if (!audioContext || !remoteStream) return;
    detachRemoteMeter();
    try {
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      const source = audioContext.createMediaStreamSource(remoteStream);
      source.connect(analyser);
      remoteSourceNode = source;
      speakerAnalyser = analyser;
    } catch {
      // Speaker meter is best-effort.
    }
  };

  // Signal through desktop main or the account Worker so the
  // renderer's strict CSP stays untouched and CORS never interferes. Media tracks
  // and the `"events"` DataChannel still run 100% directly peer-to-peer to Google.
  const mainSignalingBridge = window.ade?.voice?.exchangeWebRtcSdp;
  if (isWebClientMode() && !mainSignalingBridge) throw new Error("Voice signaling unavailable.");
  const signalingFetch: typeof fetch | undefined = mainSignalingBridge
    ? async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(":webrtc") && typeof init?.body === "string") {
        let offerSdp = "";
        try {
          const parsed = JSON.parse(init.body) as { offer_sdp?: unknown };
          offerSdp = typeof parsed.offer_sdp === "string" ? parsed.offer_sdp : "";
        } catch {
          offerSdp = "";
        }
        const res = await mainSignalingBridge({
          interactionId: args.interactionId,
          authToken: args.authToken,
          offerSdp,
        });
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (isWebClientMode()) throw new Error("Unexpected voice request.");
      return fetch(input, init);
    }
    : undefined;

  const ai = new GoogleGenAI({
    apiKey: args.authToken,
    httpOptions: {
      apiVersion: "v1beta",
      ...(signalingFetch ? { fetch: signalingFetch } : {}),
    },
  });

  // Autoplay can be refused after the async offer exchange. Retry on the next user gesture.
  const resumePlayback = () => {
    if (!audio.srcObject) return;
    void audioContext?.resume().catch(() => {});
    void audio.play().catch(() => {});
  };
  const gestures = new AbortController();
  if (isWebClientMode()) {
    for (const event of ["pointerup", "keydown"]) {
      window.addEventListener(event, resumePlayback, { signal: gestures.signal });
    }
  }
  const makeTransport = () => new InteractionWebRTCTransport({
    mediaStream: args.stream,
    audioElement: audio,
    onPeerConnection: (pc) => {
      pc.addEventListener("track", (event) => {
        const remote = event.streams?.[0] ?? (event.track ? new MediaStream([event.track as MediaStreamTrack]) : undefined);
        attachRemoteMeter(remote);
      });
    },
  });

  let transport = makeTransport();
  let connection: Awaited<ReturnType<typeof ai.interactions.connect>>;
  try {
    connection = await ai.interactions.connect(args.interactionId, { transport });
  } catch (error) {
    try { transport.close(); } catch { /* ignore */ }
    detachRemoteMeter();
    void audioContext?.close().catch(() => {});
    gestures.abort();
    logVoice("webrtc connect failed", error);
    if (!isWebClientMode()) {
      captureError(error, {
        fingerprint: ["daex_voice", "webrtc_connect_failed"],
        tags: { area: "daex_voice" },
        handled: true,
      });
    }
    throw new Error("the voice service did not answer. Check your network and try again.");
  }
  transport.setAudioEnabled(!muted);
  attachRemoteMeter(transport.remoteMediaStream as MediaStream | undefined);
  await audioContext?.resume().catch(() => {});

  // The running total can arrive before the update for the same step, so the
  // two are counted apart. Added together they would count that step twice.
  const summedUsage = zeroUsage();
  const cumulativeUsage = zeroUsage();
  let hasFinalUsage = false;
  const getUsage = (): GeminiVoiceUsageCounters => {
    const total = { ...cumulativeUsage };
    // A dropped call never got its final total: keep the steps after the last one.
    if (!hasFinalUsage) {
      for (const key of Object.keys(total) as Array<keyof GeminiVoiceUsageCounters>) {
        total[key] = Math.max(total[key], summedUsage[key]);
      }
    }
    return total;
  };

  let loopEnded = false;
  /** Set by `close()`: the last events may still arrive, nothing more goes out. */
  let closing = false;
  let resourcesCleaned = false;
  let notifiedClosed = false;
  let reconnecting = false;
  let resolveTerminal: (() => void) | null = null;
  const terminalPromise = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });
  const markTerminal = () => {
    resolveTerminal?.();
    resolveTerminal = null;
  };
  const captions: AgentChatCodexRealtimeCaption[] = [];
  const transcriptRoles = new Map<string, "user" | "assistant">();
  const transcriptBuffers = new Map<string, string>();
  /** Function results the dropped link did not take, sent again once it is back. */
  const unsentResults: Array<Record<string, unknown>> = [];

  const cleanupResources = () => {
    if (resourcesCleaned) return;
    resourcesCleaned = true;
    gestures.abort();
    detachRemoteMeter();
    closeConnectionQuietly(connection);
    try {
      transport.close();
    } catch {
      // Ignore transport close errors.
    }
    args.stream.getTracks().forEach((track) => track.stop());
    audio.pause();
    audio.srcObject = null;
    void audioContext?.close().catch(() => {});
  };

  const notifyClosedOnce = (error: string) => {
    if (notifiedClosed) return;
    notifiedClosed = true;
    cleanupResources();
    args.callbacks.onClosed(error);
  };

  const pushCaptions = () => {
    args.callbacks.onCaptionUpdate(captions.map((c) => ({ ...c })));
  };

  const upsertCaption = (id: string, role: "user" | "assistant", text: string, final: boolean) => {
    let entry = captions.find((c) => c.id === id);
    if (!entry) {
      entry = { id, role, text: "", final: false };
      captions.push(entry);
      if (captions.length > CAPTION_LIMIT) {
        captions.splice(0, captions.length - CAPTION_LIMIT);
      }
    }
    entry.text = text;
    if (final) entry.final = true;
    pushCaptions();
  };

  const trySend = async (event: Record<string, unknown>): Promise<"sent" | "too_large" | "failed"> => {
    if (closing || loopEnded || resourcesCleaned || reconnecting) return "failed";
    try {
      await connection.send(event as never);
      return "sent";
    } catch (error) {
      // The SDK throws RangeError only for a message over the channel's limit.
      // Anything else is a drop during reconnect or close.
      return error instanceof RangeError ? "too_large" : "failed";
    }
  };
  const safeSend = async (event: Record<string, unknown>): Promise<boolean> => await trySend(event) === "sent";

  const sendFunctionResult = async (event: Record<string, unknown>): Promise<void> => {
    let outcome = await trySend(event);
    if (outcome === "too_large") {
      event = { ...event, is_error: true, result: { error: "That result was too long. Ask for something narrower." } };
      outcome = await trySend(event);
    }
    if (outcome !== "sent") unsentResults.push(event);
  };

  const sendCompressedFrame = async (
    frame: { mimeType: "image/jpeg" | "image/png"; dataBase64: string },
    shouldSend?: () => boolean,
  ): Promise<boolean> => {
    const jpegBase64 = await compressFrameToJpegBase64(frame);
    if (!jpegBase64 || shouldSend?.() === false) return false;
    return await safeSend({
      event_type: "input.video.append",
      mime_type: "image/jpeg",
      data: jpegBase64,
    });
  };

  const handleServerEvent = (raw: unknown): "continue" | "reconnect" | "terminal" => {
    if (!raw || typeof raw !== "object") return "continue";
    const event = raw as Record<string, unknown>;
    const type = typeof event.event_type === "string" ? event.event_type : "";

    switch (type) {
      case "output.transcript.start": {
        const id = typeof event.transcript_id === "string" ? event.transcript_id : `tr_${Date.now()}`;
        const role: "user" | "assistant" = event.source === "user" ? "user" : "assistant";
        transcriptRoles.set(id, role);
        transcriptBuffers.set(id, "");
        if (role === "user") args.callbacks.onUserSpeechActivity();
        else args.callbacks.onModelSpeechActivity();
        return "continue";
      }
      case "output.transcript.delta": {
        const id = typeof event.transcript_id === "string" ? event.transcript_id : "";
        if (!id) return "continue";
        const role = transcriptRoles.get(id) ?? "assistant";
        const delta = typeof event.text === "string" ? event.text : "";
        if (event.transcription_type === "interim") {
          const base = transcriptBuffers.get(id) ?? "";
          upsertCaption(id, role, `${base}${delta}`.trim(), false);
        } else {
          const next = (transcriptBuffers.get(id) ?? "") + delta;
          transcriptBuffers.set(id, next);
          if (next.trim()) upsertCaption(id, role, next.trim(), false);
        }
        if (role === "user") args.callbacks.onUserSpeechActivity();
        else args.callbacks.onModelSpeechActivity();
        return "continue";
      }
      case "output.transcript.stop": {
        const id = typeof event.transcript_id === "string" ? event.transcript_id : "";
        const role = transcriptRoles.get(id) ?? "assistant";
        const text = (transcriptBuffers.get(id) ?? "").trim();
        transcriptRoles.delete(id);
        transcriptBuffers.delete(id);
        if (id && text) {
          upsertCaption(id, role, text, true);
          args.callbacks.onFinalTranscriptLine({ role, text });
        }
        return "continue";
      }
      case "output.interrupted": {
        args.callbacks.onUserSpeechActivity();
        return "continue";
      }
      case "output.audio.start":
      case "output.audio.append": {
        args.callbacks.onModelSpeechActivity();
        return "continue";
      }
      case "function_call": {
        const callId = typeof event.call_id === "string" ? event.call_id : `call_${Date.now()}`;
        const name = typeof event.name === "string" ? event.name : "";
        const toolArgs = event.arguments && typeof event.arguments === "object" && !Array.isArray(event.arguments)
          ? event.arguments as Record<string, unknown>
          : {};
        if (!name || closing) return "continue";
        // Execute async so we never block receiving barge-in / subsequent events!
        void args.callbacks.onToolCall({ callId, name, arguments: toolArgs }).then(async (res) => {
          if (loopEnded || resourcesCleaned) return;
          if (res.videoFrame) {
            await sendCompressedFrame(res.videoFrame);
          }
          await sendFunctionResult({
            event_type: "function_result",
            call_id: callId,
            name,
            is_error: res.isError,
            result: res.result,
          });
        }).catch(async (err) => {
          if (loopEnded || resourcesCleaned) return;
          await sendFunctionResult({
            event_type: "function_result",
            call_id: callId,
            name,
            is_error: true,
            result: { error: err instanceof Error ? err.message : String(err) },
          });
        });
        return "continue";
      }
      case "usage_update": {
        accumulateUsage(summedUsage, event.usage ?? event, false);
        return "continue";
      }
      case "interaction.status_update": {
        if (event.usage) accumulateUsage(cumulativeUsage, event.usage, true);
        return "continue";
      }
      case "interaction.requires_reconnection": {
        return "reconnect";
      }
      case "interaction.completed":
      case "interaction.cancelled": {
        if (event.usage) {
          accumulateUsage(cumulativeUsage, event.usage, true);
          hasFinalUsage = Object.values(cumulativeUsage).some((count) => count > 0);
        }
        return "terminal";
      }
      case "error": {
        const errObj = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : null;
        const msg = typeof errObj?.message === "string" ? errObj.message : (typeof event.message === "string" ? event.message : "Gemini Live error.");
        const code = typeof errObj?.code === "string" || typeof errObj?.code === "number" ? String(errObj.code) : "unknown";
        if (!isWebClientMode()) captureProblem("daex_voice_live_server_error", {
          fingerprint: ["daex_voice", "live_server_error", code],
          tags: { area: "daex_voice", code },
          level: "warning",
        });
        logVoice("live server error", msg);
        loopEnded = true;
        notifyClosedOnce(SERVICE_ENDED_MESSAGE);
        return "terminal";
      }
      default:
        return "continue";
    }
  };

  /** Replaces the dropped connection. False when the call ended meanwhile; throws when it could not connect. */
  const reconnect = async (): Promise<boolean> => {
    // Detach the previous connection and close its transport BEFORE
    // connecting its replacement so closing the old peer cannot fail
    // `receive()` with code 1000 or clear `audio.srcObject` after the
    // new peer attaches its remote stream.
    closeConnectionQuietly(connection);
    try { transport.close(); } catch { /* ignore */ }
    const nextTransport = makeTransport();
    let nextConn: typeof connection;
    try {
      nextConn = await ai.interactions.connect(args.interactionId, { transport: nextTransport });
    } catch (error) {
      try { nextTransport.close(); } catch { /* ignore */ }
      throw error;
    }
    if (loopEnded || resourcesCleaned || notifiedClosed) {
      closeConnectionQuietly(nextConn);
      try { nextTransport.close(); } catch { /* ignore */ }
      return false;
    }
    transport = nextTransport;
    connection = nextConn;
    transport.setAudioEnabled(!muted);
    const remoteStream = transport.remoteMediaStream as MediaStream | undefined;
    if (remoteStream && audio.srcObject !== remoteStream) {
      audio.srcObject = remoteStream;
      void audio.play().catch(() => {});
    }
    attachRemoteMeter(remoteStream);
    return true;
  };

  // Continuous receive + reconnection loop. The service asks for a new
  // connection from time to time, and a changed or lost network drops one: both
  // go through the same bounded reconnect, because the interaction lives on.
  void (async () => {
    let failures = 0;
    let connectedAt = Date.now();
    let lastError: unknown = null;
    try {
      while (!loopEnded) {
        let shouldReconnect = false;
        try {
          for await (const event of connection.receive()) {
            if (loopEnded) break;
            const action = handleServerEvent(event);
            if (action === "continue") continue;
            shouldReconnect = action === "reconnect";
            break;
          }
        } catch (error) {
          if (!isNormalLiveCloseError(error)) {
            shouldReconnect = true;
            lastError = error;
          }
        }
        if (loopEnded || notifiedClosed || !shouldReconnect) break;

        reconnecting = true;
        args.callbacks.onReconnecting(true);
        if (Date.now() - connectedAt >= STABLE_CONNECTION_MS) failures = 0;
        while (reconnecting && !loopEnded && !notifiedClosed) {
          if (failures >= RECONNECT_ATTEMPTS) {
            if (lastError && !isWebClientMode()) captureError(lastError, {
              fingerprint: ["daex_voice", "webrtc_receive_failed"],
              tags: { area: "daex_voice" },
              handled: true,
            });
            loopEnded = true;
            notifyClosedOnce(LINK_LOST_MESSAGE);
            return;
          }
          if (failures > 0) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, RECONNECT_BACKOFF_MS * 2 ** (failures - 1)));
            if (loopEnded || notifiedClosed) return;
          }
          failures += 1;
          try {
            if (!await reconnect()) return;
            reconnecting = false;
          } catch (error) {
            lastError = error;
          }
        }
        if (reconnecting) return;
        connectedAt = Date.now();
        args.callbacks.onReconnecting(false);
        for (const event of unsentResults.splice(0)) await sendFunctionResult(event);
      }
      loopEnded = true;
      notifyClosedOnce(SERVICE_ENDED_MESSAGE);
    } finally {
      markTerminal();
      cleanupResources();
    }
  })();

  return {
    stream: args.stream,
    audio,
    audioContext,
    micAnalyser,
    getSpeakerAnalyser: () => speakerAnalyser,
    setMuted: (nextMuted: boolean) => {
      muted = nextMuted;
      transport.setAudioEnabled(!nextMuted);
      args.stream.getAudioTracks().forEach((track) => { track.enabled = !nextMuted; });
    },
    isMuted: () => muted,
    sendInput: async (mode, text) => {
      const clean = text.trim();
      if (!clean) return true;
      return await safeSend({
        event_type: "input",
        mode,
        content: [{ type: "text", text: clean }],
      });
    },
    sendVideoFrame: sendCompressedFrame,
    getUsage,
    close: async () => {
      notifiedClosed = true;
      closing = true;
      // The words on screen belong in the transcript, even when the call ends
      // in the middle of them. Runs before the caller sends its last lines.
      for (const [id, role] of transcriptRoles) {
        const text = (captions.find((caption) => caption.id === id)?.text ?? transcriptBuffers.get(id) ?? "").trim();
        if (text) args.callbacks.onFinalTranscriptLine({ role, text });
      }
      transcriptRoles.clear();
      transcriptBuffers.clear();
      // Stop microphone & audio output immediately on hangup while keeping the
      // data channel open briefly (~400ms max) to absorb `interaction.completed`
      // final token counters from `connection.complete()`.
      args.stream.getTracks().forEach((track) => track.stop());
      audio.pause();
      if (!loopEnded && !resourcesCleaned && !reconnecting) {
        try {
          await connection.complete();
        } catch {
          // Ignore if already closed.
        }
        await Promise.race([
          terminalPromise,
          new Promise<void>((resolve) => window.setTimeout(resolve, 400)),
        ]);
      }
      loopEnded = true;
      markTerminal();
      cleanupResources();
    },
  };
}

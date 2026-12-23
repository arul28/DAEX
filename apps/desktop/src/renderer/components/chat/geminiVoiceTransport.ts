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

export type GeminiVoiceUsageCounters = {
  inputAudioTokens: number;
  inputVideoTokens: number;
  inputTextTokens: number;
  cachedInputTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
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
  onClosed: (error: string | null) => void;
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
  sendVideoFrame: (frame: { mimeType: "image/jpeg" | "image/png"; dataBase64: string }) => Promise<boolean>;
  getUsage: () => GeminiVoiceUsageCounters;
  close: () => Promise<void>;
};

const CAPTION_LIMIT = 4;
const MAX_DATACHANNEL_JPEG_BYTES = 44 * 1024;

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

  if (cumulative) {
    target.inputAudioTokens = Math.max(target.inputAudioTokens, inAudio);
    target.inputVideoTokens = Math.max(target.inputVideoTokens, inVideo);
    target.inputTextTokens = Math.max(target.inputTextTokens, inText);
    target.cachedInputTokens = Math.max(target.cachedInputTokens, cached);
    target.outputAudioTokens = Math.max(target.outputAudioTokens, outAudio);
    target.outputTextTokens = Math.max(target.outputTextTokens, outText);
  } else {
    target.inputAudioTokens += inAudio;
    target.inputVideoTokens += inVideo;
    target.inputTextTokens += inText;
    target.cachedInputTokens += cached;
    target.outputAudioTokens += outAudio;
    target.outputTextTokens += outText;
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
    if (isWebClientMode()) throw new Error("Voice could not connect.");
    captureError(error, {
      fingerprint: ["daex_voice", "webrtc_connect_failed"],
      tags: { area: "daex_voice" },
      handled: true,
    });
    throw error;
  }
  transport.setAudioEnabled(!muted);
  attachRemoteMeter(transport.remoteMediaStream as MediaStream | undefined);
  await audioContext?.resume().catch(() => {});

  const usage: GeminiVoiceUsageCounters = {
    inputAudioTokens: 0,
    inputVideoTokens: 0,
    inputTextTokens: 0,
    cachedInputTokens: 0,
    outputAudioTokens: 0,
    outputTextTokens: 0,
  };

  let loopEnded = false;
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

  const notifyClosedOnce = (error: string | null) => {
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

  const safeSend = async (event: Record<string, unknown>): Promise<boolean> => {
    if (loopEnded || resourcesCleaned || reconnecting) return false;
    try {
      await connection.send(event as never);
      return true;
    } catch {
      // Transient drop during reconnect or close.
      return false;
    }
  };

  const sendCompressedFrame = async (
    frame: { mimeType: "image/jpeg" | "image/png"; dataBase64: string },
  ): Promise<boolean> => {
    const jpegBase64 = await compressFrameToJpegBase64(frame);
    if (!jpegBase64 || loopEnded || resourcesCleaned) return false;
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
        if (!name) return "continue";
        // Execute async so we never block receiving barge-in / subsequent events!
        void args.callbacks.onToolCall({ callId, name, arguments: toolArgs }).then(async (res) => {
          if (loopEnded || resourcesCleaned) return;
          if (res.videoFrame) {
            await sendCompressedFrame(res.videoFrame);
          }
          await safeSend({
            event_type: "function_result",
            call_id: callId,
            name,
            is_error: res.isError,
            result: res.result,
          });
        }).catch(async (err) => {
          if (loopEnded || resourcesCleaned) return;
          await safeSend({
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
        accumulateUsage(usage, event.usage ?? event, false);
        return "continue";
      }
      case "interaction.status_update": {
        if (event.usage) accumulateUsage(usage, event.usage, true);
        return "continue";
      }
      case "interaction.requires_reconnection": {
        return "reconnect";
      }
      case "interaction.completed":
      case "interaction.cancelled": {
        if (event.usage) accumulateUsage(usage, event.usage, true);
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
        loopEnded = true;
        notifyClosedOnce(isWebClientMode() ? "Voice connection interrupted." : msg);
        return "terminal";
      }
      default:
        return "continue";
    }
  };

  // Continuous receive + clean reconnection loop.
  void (async () => {
    let reconnectCount = 0;
    try {
      while (!loopEnded) {
        let shouldReconnect = false;
        let sawTerminal = false;
        for await (const event of connection.receive()) {
          if (loopEnded) break;
          const action = handleServerEvent(event);
          if (action === "reconnect") {
            shouldReconnect = true;
            break;
          }
          if (action === "terminal") {
            sawTerminal = true;
            break;
          }
        }
        if (loopEnded || sawTerminal) break;
        if (shouldReconnect && reconnectCount < 4) {
          reconnectCount += 1;
          reconnecting = true;
          const prevConnection = connection;
          const prevTransport = transport;
          // Detach the previous connection and close its transport BEFORE
          // connecting its replacement so closing the old peer cannot fail
          // `receive()` with code 1000 or clear `audio.srcObject` after the
          // new peer attaches its remote stream.
          closeConnectionQuietly(prevConnection);
          try { prevTransport.close(); } catch { /* ignore */ }
          if (loopEnded || resourcesCleaned || notifiedClosed) break;
          const nextTransport = makeTransport();
          const nextConn = await ai.interactions.connect(args.interactionId, { transport: nextTransport });
          if (loopEnded || resourcesCleaned || notifiedClosed) {
            closeConnectionQuietly(nextConn);
            try { nextTransport.close(); } catch { /* ignore */ }
            break;
          }
          transport = nextTransport;
          connection = nextConn;
          reconnecting = false;
          transport.setAudioEnabled(!muted);
          const remoteStream = transport.remoteMediaStream as MediaStream | undefined;
          if (remoteStream && audio.srcObject !== remoteStream) {
            audio.srcObject = remoteStream;
            void audio.play().catch(() => {});
          }
          attachRemoteMeter(remoteStream);
          continue;
        }
        break;
      }
      if (!loopEnded) {
        loopEnded = true;
        notifyClosedOnce(null);
      }
    } catch (error) {
      if (loopEnded || notifiedClosed || isNormalLiveCloseError(error)) {
        loopEnded = true;
        notifyClosedOnce(null);
      } else {
        if (!isWebClientMode()) captureError(error, {
          fingerprint: ["daex_voice", "webrtc_receive_failed"],
          tags: { area: "daex_voice" },
          handled: true,
        });
        loopEnded = true;
        notifyClosedOnce(!isWebClientMode() && error instanceof Error ? error.message : "Lost connection to DAEX Voice.");
      }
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
    getUsage: () => ({ ...usage }),
    close: async () => {
      notifiedClosed = true;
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

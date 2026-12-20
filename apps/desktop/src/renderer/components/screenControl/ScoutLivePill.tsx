import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEventHandler,
  type RefObject,
} from "react";
import {
  ArrowsOutSimple,
  Microphone,
  MicrophoneSlash,
  Stop,
  X,
} from "@phosphor-icons/react";
import { botColorById, type BotAvatarState, type BotLook } from "../../../shared/types/bots";
import type { LiveScreenState } from "../../../shared/types/screenControl";
import { downsampleToInt16 } from "../../services/globalVoiceRecorder";
import workletUrl from "../../services/dictationCapture.worklet.js?url&no-inline";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { liveScreenStatusLabel } from "./screenControlCopy";
import "./scoutLivePill.css";

const FALLBACK_LOOK: BotLook = { animal: "fox", color: "indigo", skin: "natural" };
const TARGET_SAMPLE_RATE = 16_000;
const MAX_UTTERANCE_SAMPLES = TARGET_SAMPLE_RATE * 18;
const MIN_UTTERANCE_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.25);
const SPEECH_START_RMS = 0.018;
const SPEECH_KEEP_RMS = 0.012;
const END_OF_SPEECH_SILENCE_MS = 750;
const PRE_ROLL_CHUNKS = 6;
const REPLY_TOAST_DURATION_MS = 6_000;
const DONE_ONESHOT_MS = 2_100;

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}
interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}
interface BrowserSpeechRecognitionEvent {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    [index: number]: BrowserSpeechRecognitionResult | undefined;
  };
}
interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}
type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getBrowserSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function concatInt16(chunks: readonly Int16Array[], totalLength: number): Int16Array {
  const out = new Int16Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    const remaining = totalLength - offset;
    if (remaining <= 0) break;
    if (chunk.length <= remaining) {
      out.set(chunk, offset);
      offset += chunk.length;
    } else {
      out.set(chunk.subarray(0, remaining), offset);
      offset += remaining;
    }
  }
  return out;
}

function encodePcm16WavBase64(pcm: Int16Array, sampleRate: number): string {
  const dataBytes = pcm.byteLength;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  new Uint8Array(buf, 44).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));

  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
  }
  return btoa(binary);
}

function applyEqualizerLevels(el: HTMLSpanElement | null, level: number): void {
  if (!el) return;
  const clamped = Math.max(0, Math.min(1, level));
  const a = 0.22 + clamped * 0.62;
  const b = 0.28 + clamped * 0.72;
  const c = 0.2 + clamped * 0.56;
  el.style.setProperty("--eq-a", a.toFixed(3));
  el.style.setProperty("--eq-b", b.toFixed(3));
  el.style.setProperty("--eq-c", c.toFixed(3));
}

function useLiveMicCapture({
  active,
  muted,
  allowUtterance,
  onUtterance,
  eqRef,
}: {
  active: boolean;
  muted: boolean;
  allowUtterance: boolean;
  onUtterance: (text: string, audioBase64?: string) => void;
  eqRef: RefObject<HTMLSpanElement | null>;
}): { micReady: boolean; speaking: boolean; interimText: string; micNotice: string | null } {
  const [micReady, setMicReady] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [interimText, setInterimText] = useState("");
  const [micNotice, setMicNotice] = useState<string | null>(null);

  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const allowUtteranceRef = useRef(allowUtterance);
  allowUtteranceRef.current = allowUtterance;
  const onUtteranceRef = useRef(onUtterance);
  onUtteranceRef.current = onUtterance;
  const mediaRef = useRef<MediaStream | null>(null);
  const speakingRef = useRef(false);
  const smoothLevelRef = useRef(0);

  // Instant zero-teardown mute toggle on the live MediaStream tracks.
  useEffect(() => {
    const stream = mediaRef.current;
    if (stream) {
      for (const track of stream.getAudioTracks()) track.enabled = !muted;
    }
    if (muted) {
      smoothLevelRef.current = 0;
      applyEqualizerLevels(eqRef.current, 0);
      if (speakingRef.current) {
        speakingRef.current = false;
        setSpeaking(false);
      }
      setInterimText("");
    }
  }, [muted, eqRef]);

  // Primary Web Audio mic level + Electron local Parakeet VAD/STT capture.
  useEffect(() => {
    if (!active) {
      setMicReady(false);
      setSpeaking(false);
      setInterimText("");
      setMicNotice(null);
      return undefined;
    }

    let disposed = false;
    const eqNode = () => eqRef.current;
    let context: AudioContext | null = null;
    let stream: MediaStream | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let worklet: AudioWorkletNode | null = null;
    let analyser: AnalyserNode | null = null;
    let rafId = 0;
    let quietSince = 0;
    let speechChunks: Int16Array[] = [];
    let speechSampleCount = 0;
    let inSpeech = false;
    let hotStreak = 0;
    let lastSpeechAt = 0;
    let preRoll: Int16Array[] = [];
    let transcribing = false;
    let useLocalStt = false;

    const resetVad = () => {
      speechChunks = [];
      speechSampleCount = 0;
      inSpeech = false;
      hotStreak = 0;
      lastSpeechAt = 0;
      preRoll = [];
    };

    const updateSpeaking = (rms: number, now: number) => {
      const targetLevel = Math.min(1, rms * 11);
      const nextSmooth = smoothLevelRef.current * 0.62 + targetLevel * 0.38;
      smoothLevelRef.current = nextSmooth < 0.005 ? 0 : nextSmooth;
      applyEqualizerLevels(eqNode(), smoothLevelRef.current);

      if (rms >= SPEECH_START_RMS) {
        quietSince = 0;
        if (!speakingRef.current) {
          speakingRef.current = true;
          setSpeaking(true);
        }
      } else if (speakingRef.current) {
        if (!quietSince) quietSince = now;
        else if (now - quietSince > 420) {
          speakingRef.current = false;
          quietSince = 0;
          setSpeaking(false);
        }
      }
    };

    const flushSpeech = () => {
      if (disposed || transcribing) {
        resetVad();
        return;
      }
      if (speechSampleCount < MIN_UTTERANCE_SAMPLES || !allowUtteranceRef.current || mutedRef.current) {
        resetVad();
        return;
      }
      const transcribe = window.ade?.transcription?.transcribe;
      if (!transcribe) {
        resetVad();
        return;
      }
      const pcm = concatInt16(speechChunks, Math.min(speechSampleCount, MAX_UTTERANCE_SAMPLES));
      resetVad();
      transcribing = true;
      const copy = new Int16Array(pcm.length);
      copy.set(pcm);
      const audioBase64 = encodePcm16WavBase64(copy, TARGET_SAMPLE_RATE);
      void transcribe(copy.buffer, { sampleRate: TARGET_SAMPLE_RATE, format: "int16" })
        .then((result) => {
          if (disposed || mutedRef.current) return;
          const text = (result?.cleaned || result?.raw || "").trim();
          if (text) onUtteranceRef.current(text, audioBase64);
        })
        .catch(() => {
          // Local STT hiccup: user still has click/slash text input.
        })
        .finally(() => {
          transcribing = false;
        });
    };

    const handlePcmFrame = (samples: Float32Array, sampleRate: number) => {
      if (disposed || !samples.length) return;
      if (mutedRef.current) {
        if (inSpeech || preRoll.length > 0) resetVad();
        return;
      }
      let sum = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const s = samples[i]!;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / samples.length);
      const now = performance.now();
      updateSpeaking(rms, now);

      if (!useLocalStt || !allowUtteranceRef.current) {
        if (inSpeech) resetVad();
        return;
      }

      const pcm16 = downsampleToInt16(samples, sampleRate);
      if (!inSpeech) {
        preRoll.push(pcm16);
        if (preRoll.length > PRE_ROLL_CHUNKS) preRoll.shift();
        if (rms >= SPEECH_START_RMS) {
          hotStreak += 1;
          if (hotStreak >= 2) {
            inSpeech = true;
            lastSpeechAt = now;
            speechChunks = [...preRoll];
            speechSampleCount = speechChunks.reduce((acc, c) => acc + c.length, 0);
            preRoll = [];
          }
        } else {
          hotStreak = 0;
        }
        return;
      }

      speechChunks.push(pcm16);
      speechSampleCount += pcm16.length;
      if (rms >= SPEECH_KEEP_RMS) lastSpeechAt = now;
      if (speechSampleCount >= MAX_UTTERANCE_SAMPLES || now - lastSpeechAt >= END_OF_SPEECH_SILENCE_MS) {
        flushSpeech();
      }
    };

    void (async () => {
      const transcriptionApi = window.ade?.transcription;
      if (transcriptionApi?.requestMicAccess) {
        const permission = await transcriptionApi.requestMicAccess().catch(() => null);
        if (disposed) return;
        if (permission?.status !== "granted") {
          setMicNotice("Mic blocked — press / to type");
          return;
        }
      }
      if (transcriptionApi?.status) {
        const sttStatus = await transcriptionApi.status().catch(() => null);
        if (disposed) return;
        if (sttStatus?.installed && sttStatus?.modelInstalled) {
          useLocalStt = true;
          setMicNotice(null);
          transcriptionApi.prepare?.();
        } else {
          setMicNotice("Voice model missing — press / to type");
        }
      }
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return;

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch {
        if (!disposed) setMicNotice("Mic unavailable — press / to type");
        return;
      }
      if (disposed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      mediaRef.current = stream;
      for (const track of stream.getAudioTracks()) track.enabled = !mutedRef.current;

      const AudioCtx = typeof AudioContext !== "undefined" ? AudioContext : null;
      if (!AudioCtx) return;

      context = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);

      let workletLoaded = false;
      if (context.audioWorklet) {
        try {
          await context.audioWorklet.addModule(workletUrl);
          workletLoaded = !disposed;
        } catch {
          workletLoaded = false;
        }
      }
      if (disposed) return;

      if (workletLoaded) {
        const node = new AudioWorkletNode(context, "dictation-capture", { numberOfOutputs: 0 });
        const rate = context.sampleRate;
        node.port.onmessage = (event: MessageEvent<Float32Array | null>) => {
          if (event.data) handlePcmFrame(event.data, rate);
        };
        source.connect(node);
        worklet = node;
      } else {
        // Pure AnalyserNode metering fallback when AudioWorklet isn't available.
        analyser = context.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.65;
        source.connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        const tick = () => {
          if (disposed || !analyser) return;
          if (!mutedRef.current) {
            analyser.getFloatTimeDomainData(buf);
            let sum = 0;
            for (let i = 0; i < buf.length; i += 1) {
              const s = buf[i]!;
              sum += s * s;
            }
            updateSpeaking(Math.sqrt(sum / buf.length), performance.now());
          }
          rafId = window.requestAnimationFrame(tick);
        };
        rafId = window.requestAnimationFrame(tick);
      }

      await context.resume().catch(() => undefined);
      if (!disposed) setMicReady(true);
    })();

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      resetVad();
      if (worklet) {
        worklet.port.onmessage = null;
        try { worklet.disconnect(); } catch { /* ignore */ }
      }
      if (analyser) {
        try { analyser.disconnect(); } catch { /* ignore */ }
      }
      if (source) {
        try { source.disconnect(); } catch { /* ignore */ }
      }
      if (context) void context.close().catch(() => undefined);
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
      if (mediaRef.current === stream) mediaRef.current = null;
      speakingRef.current = false;
      smoothLevelRef.current = 0;
      applyEqualizerLevels(eqNode(), 0);
    };
  }, [active, eqRef]);

  // Browser Web SpeechRecognition fallback when running outside Electron's local STT bridge.
  useEffect(() => {
    if (!active || muted || !allowUtterance) {
      setInterimText("");
      return undefined;
    }
    // Electron desktop builds use the local Parakeet bridge above; browser preview uses Web SpeechRecognition.
    if (typeof window.ade?.transcription?.transcribe === "function") return undefined;
    const RecognitionCtor = getBrowserSpeechRecognitionCtor();
    if (!RecognitionCtor) return undefined;

    let cancelled = false;
    let recognition: BrowserSpeechRecognition | null = null;
    try {
      recognition = new RecognitionCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = navigator.language || "en-US";
      recognition.onresult = (event) => {
        if (cancelled || mutedRef.current) return;
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const res = event.results[i];
          const text = res?.[0]?.transcript?.trim() ?? "";
          if (!text) continue;
          if (res?.isFinal) {
            setInterimText("");
            onUtteranceRef.current(text);
          } else {
            interim = interim ? `${interim} ${text}` : text;
          }
        }
        if (interim) setInterimText(interim);
      };
      recognition.onerror = () => {
        setInterimText("");
      };
      recognition.onend = () => {
        if (!cancelled && !mutedRef.current && allowUtteranceRef.current) {
          try { recognition?.start(); } catch { /* ignore */ }
        }
      };
      recognition.start();
    } catch {
      return undefined;
    }

    return () => {
      cancelled = true;
      setInterimText("");
      try { recognition?.abort(); } catch { /* ignore */ }
    };
  }, [active, muted, allowUtterance]);

  return { micReady, speaking, interimText, micNotice };
}

export type ScoutLivePillProps = {
  /** The Scout's display name. */
  name: string;
  /** The Scout's look (`animal`, `color`, `skin`). */
  look?: BotLook | null;
  /** Live Screen state from `useScreenControl`. */
  live: LiveScreenState;
  onToggleMute: () => void;
  onStopAction: () => void;
  onOpenChat: () => void;
  onEndLive: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onResume: () => void;
  onSendUtterance: (text: string, audioBase64?: string) => void;
  onContextMenu?: MouseEventHandler<HTMLElement>;
};

/**
 * Redesigned Scout-personalized floating Live Screen capsule (`~320-380 × 44 px`).
 * Pairs DAEX's dark frosted liquid-glass surface with the Scout's real animated
 * `BotAvatar` (28 px, no disc), crisp single-line status or inline quick-command
 * input, subtle 3-bar audio equalizer, four minimal icon controls, and an
 * ephemeral attached toast for confirmations, mouse hand-brake pauses, and replies.
 */
export function ScoutLivePill({
  name,
  look,
  live,
  onToggleMute,
  onStopAction,
  onOpenChat,
  onEndLive,
  onConfirm,
  onCancel,
  onResume,
  onSendUtterance,
  onContextMenu,
}: ScoutLivePillProps) {
  const resolvedLook = look ?? FALLBACK_LOOK;
  const accent = useMemo(() => botColorById(resolvedLook.color), [resolvedLook.color]);

  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const eqRef = useRef<HTMLSpanElement | null>(null);

  // Track one-shot sprite keys: "starting" -> signature, "error" -> failed, new lastReply -> done.
  const [startSeq, setStartSeq] = useState(1);
  const prevPhaseRef = useRef(live.phase);
  useEffect(() => {
    if (live.phase === "starting" && prevPhaseRef.current !== "starting") {
      setStartSeq((n) => n + 1);
    }
    prevPhaseRef.current = live.phase;
  }, [live.phase]);

  const [errorSeq, setErrorSeq] = useState(0);
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null);
  const errorKey = live.phase === "error" && live.error ? live.error : null;
  const prevErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (errorKey && errorKey !== prevErrorRef.current) {
      setErrorSeq((n) => n + 1);
      setDismissedErrorKey(null);
    }
    prevErrorRef.current = errorKey;
  }, [errorKey]);

  const [doneBanner, setDoneBanner] = useState<{ seq: number; text: string } | null>(null);
  const [showingDoneAnim, setShowingDoneAnim] = useState(false);
  const [replyHovered, setReplyHovered] = useState(false);
  const lastReplyRef = useRef<string | null>(live.lastReply ?? null);
  const replySeqRef = useRef(0);

  useEffect(() => {
    const nextReply = live.lastReply?.trim() || null;
    if (nextReply && nextReply !== lastReplyRef.current) {
      replySeqRef.current += 1;
      const seq = replySeqRef.current;
      setDoneBanner({ seq, text: nextReply });
      setShowingDoneAnim(true);
    }
    lastReplyRef.current = nextReply;
  }, [live.lastReply]);

  // Clear one-shot "done" animation cleanly after the 2s sprite sheet finishes or when work resumes.
  useEffect(() => {
    if (!showingDoneAnim) return undefined;
    if (live.phase === "acting" || live.phase === "handoff" || live.phase === "starting" || live.phase === "error") {
      setShowingDoneAnim(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowingDoneAnim(false), DONE_ONESHOT_MS);
    return () => window.clearTimeout(timer);
  }, [showingDoneAnim, live.phase]);

  // Auto-fade short reply toast after 6 s (paused while hovered; cleared on next command).
  useEffect(() => {
    if (!doneBanner) return undefined;
    if (live.phase === "acting" || live.phase === "starting" || live.phase === "confirm" || live.phase === "paused" || live.phase === "error") {
      setDoneBanner(null);
      return undefined;
    }
    if (replyHovered) return undefined;
    const timer = window.setTimeout(() => setDoneBanner(null), REPLY_TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [doneBanner, live.phase, replyHovered]);

  const allowUtterance = live.active && live.phase !== "paused" && live.phase !== "off";
  const { micReady, speaking, interimText, micNotice } = useLiveMicCapture({
    active: live.active,
    muted: live.muted,
    allowUtterance,
    onUtterance: onSendUtterance,
    eqRef,
  });

  // Focus inline command input when opened.
  useEffect(() => {
    if (typing) inputRef.current?.focus();
  }, [typing]);

  // Keyboard shortcuts: `/` opens inline command input; `Escape` dismisses input/toast/confirm.
  const showConfirmToast = live.phase === "confirm" && live.confirm != null;
  const showPausedToast = live.phase === "paused";
  const showErrorToast = !showConfirmToast && !showPausedToast && errorKey != null && dismissedErrorKey !== errorKey;
  const showReplyToast = !showConfirmToast && !showPausedToast && !showErrorToast && doneBanner != null;

  useEffect(() => {
    if (!live.active) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (typing) {
          event.preventDefault();
          setTyping(false);
          setDraft("");
          return;
        }
        if (showConfirmToast) {
          event.preventDefault();
          onCancel();
          return;
        }
        if (showErrorToast && errorKey) {
          event.preventDefault();
          setDismissedErrorKey(errorKey);
          return;
        }
        if (showReplyToast) {
          event.preventDefault();
          setDoneBanner(null);
        }
        return;
      }
      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
        event.preventDefault();
        setTyping(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [errorKey, live.active, onCancel, showConfirmToast, showErrorToast, showReplyToast, typing]);

  const handleSubmitDraft = useCallback((event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    setTyping(false);
    setDraft("");
    if (trimmed) onSendUtterance(trimmed);
  }, [draft, onSendUtterance]);

  // Map Live Screen phase to real BotAvatar compositor sprite state.
  let avatarState: BotAvatarState;
  let avatarPlayKey: string | number | undefined;
  if (live.phase === "starting") {
    avatarState = "signature";
    avatarPlayKey = `start:${startSeq}`;
  } else if (live.phase === "acting" || live.phase === "handoff") {
    avatarState = "thinking";
  } else if (live.phase === "error") {
    avatarState = "failed";
    avatarPlayKey = `err:${errorSeq}`;
  } else if (showingDoneAnim && live.phase === "listening") {
    avatarState = "done";
    avatarPlayKey = `done:${replySeqRef.current}`;
  } else if (live.phase === "listening") {
    avatarState = live.muted ? "still" : "idle";
  } else {
    avatarState = "still";
  }

  const isActing = live.phase === "acting";
  const isBusy = live.phase === "starting" || live.phase === "acting" || live.phase === "handoff";
  const pillTone = live.phase === "paused" || live.phase === "error"
    ? "danger"
    : live.phase === "confirm" || live.muted
      ? "warn"
      : isBusy
        ? "acting"
        : "active";

  const showEqualizer = !typing && !live.muted && !micNotice && live.phase === "listening" && (speaking || micReady);
  const statusDisplay = (!live.muted && live.phase === "listening" && interimText)
    ? interimText
    : (!live.muted && live.phase === "listening" && micNotice)
      ? micNotice
      : liveScreenStatusLabel(live, name);

  const rootStyle = useMemo(
    () => ({
      "--scout-live-accent": accent.dark,
      "--scout-live-accent-light": accent.light,
    }) as CSSProperties,
    [accent.dark, accent.light],
  );

  return (
    <div
      className="ade-scout-live-pill"
      style={rootStyle}
      data-live-tone={pillTone}
      data-live-phase={live.phase}
      data-testid="scout-live-pill"
    >
      {showConfirmToast && live.confirm ? (
        <div
          className="ade-popout-float ade-scout-live-toast ade-liquid-glass"
          data-toast-tone="warn"
          role="alertdialog"
          aria-label="Confirm action"
          data-testid="scout-live-confirm"
        >
          <div className="ade-scout-live-toast-body">
            <p className="ade-scout-live-toast-title">{live.confirm.prompt}</p>
            {live.confirm.summary && live.confirm.summary !== live.confirm.prompt ? (
              <p className="ade-scout-live-toast-sub">{live.confirm.summary}</p>
            ) : null}
          </div>
          <div className="ade-scout-live-toast-actions">
            <button
              type="button"
              className="ade-scout-live-toast-btn"
              data-variant="primary"
              onClick={onConfirm}
              data-testid="scout-live-confirm-allow"
            >
              Allow
            </button>
            <button
              type="button"
              className="ade-scout-live-toast-btn"
              onClick={onCancel}
              data-testid="scout-live-confirm-cancel"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {showPausedToast ? (
        <div
          className="ade-popout-float ade-scout-live-toast ade-liquid-glass"
          data-toast-tone="danger"
          role="status"
          data-testid="scout-live-paused"
        >
          <div className="ade-scout-live-toast-body">
            <p className="ade-scout-live-toast-title">Paused — you have the mouse</p>
          </div>
          <div className="ade-scout-live-toast-actions">
            <button
              type="button"
              className="ade-scout-live-toast-btn"
              data-variant="primary"
              onClick={onResume}
              data-testid="scout-live-paused-resume"
            >
              Resume
            </button>
            <button
              type="button"
              className="ade-scout-live-toast-btn"
              onClick={onEndLive}
              data-testid="scout-live-paused-end"
            >
              End
            </button>
          </div>
        </div>
      ) : null}

      {showErrorToast && errorKey ? (
        <div
          className="ade-popout-float ade-scout-live-toast ade-liquid-glass"
          data-toast-tone="danger"
          role="alert"
          data-testid="scout-live-error"
        >
          <div className="ade-scout-live-toast-body">
            <p className="ade-scout-live-toast-title">{errorKey}</p>
          </div>
          <button
            type="button"
            className="ade-scout-live-toast-dismiss"
            aria-label="Dismiss error"
            onClick={() => setDismissedErrorKey(errorKey)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      ) : null}

      {showReplyToast && doneBanner ? (
        <div
          className="ade-popout-float ade-scout-live-toast ade-liquid-glass"
          data-toast-tone="reply"
          role="status"
          data-testid="scout-live-reply"
          onMouseEnter={() => setReplyHovered(true)}
          onMouseLeave={() => setReplyHovered(false)}
        >
          <div className="ade-scout-live-toast-body">
            <span className="ade-scout-live-toast-eyebrow">{name}</span>
            <p className="ade-scout-live-toast-reply">{doneBanner.text}</p>
          </div>
          <button
            type="button"
            className="ade-scout-live-toast-dismiss"
            aria-label="Dismiss reply"
            onClick={() => setDoneBanner(null)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      ) : null}

      <header
        className="ade-scout-live-capsule ade-liquid-glass"
        data-live-tone={pillTone}
        data-testid="popout-header"
        onContextMenu={onContextMenu}
      >
        <div className="ade-scout-live-avatar" title={`${name} — Live Screen`}>
          <BotAvatar
            look={resolvedLook}
            size={28}
            state={avatarState}
            playKey={avatarPlayKey}
            hoverPlays
            playbackGroup="scout-live-pill"
          />
        </div>

        <div className="ade-scout-live-center">
          {typing ? (
            <form className="ade-scout-live-form" onSubmit={handleSubmitDraft}>
              <input
                ref={inputRef}
                type="text"
                className="ade-scout-live-input"
                value={draft}
                placeholder={`Tell ${name} what to do…`}
                aria-label={`Command for ${name}`}
                data-testid="scout-live-input"
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => {
                  if (!draft.trim()) setTyping(false);
                }}
              />
            </form>
          ) : (
            <button
              type="button"
              className="ade-scout-live-status"
              data-interim={interimText ? "true" : undefined}
              title={`${statusDisplay} — click or press / to type a command`}
              onClick={() => setTyping(true)}
              data-testid="scout-live-status"
            >
              <span className="ade-scout-live-status-text">{statusDisplay}</span>
            </button>
          )}
        </div>

        {showEqualizer ? (
          <span
            ref={eqRef}
            className="ade-scout-live-eq"
            data-speaking={speaking ? "true" : undefined}
            aria-hidden
          >
            <span />
            <span />
            <span />
          </span>
        ) : null}

        <div className="ade-scout-live-controls">
          <button
            type="button"
            className="ade-scout-live-btn"
            data-muted={live.muted ? "true" : undefined}
            aria-pressed={live.muted}
            aria-label={live.muted ? "Unmute microphone" : "Mute microphone"}
            title={live.muted ? "Unmute microphone" : "Mute microphone"}
            onClick={onToggleMute}
            data-testid="scout-live-mute"
          >
            {live.muted ? <MicrophoneSlash size={14} weight="bold" aria-hidden /> : <Microphone size={14} aria-hidden />}
          </button>

          <button
            type="button"
            className="ade-scout-live-btn"
            data-stop-active={isActing ? "true" : undefined}
            disabled={!isActing}
            aria-label="Stop current action"
            title={isActing ? "Stop current action" : "No action running"}
            onClick={onStopAction}
            data-testid="scout-live-stop"
          >
            <Stop size={13} weight={isActing ? "fill" : "regular"} aria-hidden />
          </button>

          <button
            type="button"
            className="ade-scout-live-btn"
            aria-label={`Open ${name} chat`}
            title={`Open ${name} chat`}
            onClick={onOpenChat}
            data-testid="popout-size"
          >
            <ArrowsOutSimple size={13} aria-hidden />
          </button>

          <button
            type="button"
            className="ade-scout-live-btn"
            data-end="true"
            aria-label="End Live Screen"
            title="End Live Screen"
            onClick={onEndLive}
            data-testid="scout-live-end"
          >
            <X size={13} aria-hidden />
          </button>
        </div>

        {isBusy ? (
          <span className="ade-scout-live-progress" aria-hidden><span /></span>
        ) : null}
      </header>
    </div>
  );
}

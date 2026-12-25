import { create } from "zustand";
import type { VoiceCaptureState } from "../../shared/voiceCapture";
import { microphonePermissionGuidance } from "../components/chat/microphonePermissionGuidance";
import { BRAND } from "../../shared/brand";
import { showToast } from "../components/app/toast/toastStore";
import { DictationStream } from "./dictationStream";
import workletUrl from "./dictationCapture.worklet.js?url&no-inline";

const TARGET_SAMPLE_RATE = 16_000;

export type GlobalVoiceRecorderError =
  | "already_recording"
  | "mic_denied"
  | "mic_unavailable"
  | "no_audio"
  | "model_not_installed"
  | "engine_unsupported"
  | "transcribe_failed";

const TRANSCRIPTION_ERROR_PREFIXES: ReadonlyArray<readonly [string, GlobalVoiceRecorderError]> = [
  ["model_not_installed:", "model_not_installed"],
  ["engine_unsupported:", "engine_unsupported"],
  ["empty_audio:", "no_audio"],
];

function messageForError(error: GlobalVoiceRecorderError): string {
  switch (error) {
    case "already_recording":
      return "Dictation is active in another window.";
    case "mic_denied":
      return microphonePermissionGuidance();
    case "mic_unavailable":
      return "Could not start the microphone.";
    case "no_audio":
      return "Didn't catch anything there, try again please.";
    case "model_not_installed":
      return "Voice model not installed.";
    case "engine_unsupported":
      return "Voice dictation needs a CPU with AVX2 (Intel 2013 / AMD 2015 or newer).";
    case "transcribe_failed":
    default:
      return "Transcription failed. Try again.";
  }
}

type InsertedListener = (targetId: string) => void;

/**
 * Downsample mono Float32 PCM from `sourceRate` to 16 kHz and quantize to Int16.
 * Parakeet expects 16 kHz mono PCM, so we decode it here rather than shipping a
 * webm/MediaRecorder blob the main process would have to transcode.
 */
export function downsampleToInt16(input: Float32Array, sourceRate: number): Int16Array {
  if (sourceRate === TARGET_SAMPLE_RATE) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    // Average the source window that maps to this output sample to avoid aliasing.
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += input[j]!;
      count += 1;
    }
    const sample = count > 0 ? sum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

export type DictationTarget = {
  id: string;
  origin: string;
  insert: (text: string, inline: boolean) => void;
  focus: () => void;
  onError: (message: string) => void;
  returnToDraft?: () => void;
  saveDraft?: (text: string) => boolean;
};

type LiveState = {
  capture: VoiceCaptureState | null;
  targetId: string | null;
  preview: string;
  inline: boolean;
};

const idle: LiveState = { capture: null, targetId: null, preview: "", inline: false };
// Kept separate from project and app state. In particular, the meter writes
// directly to the animation, without notifying any React subscribers.
export const useDictation = create<LiveState>(() => idle);

type Session = {
  state: VoiceCaptureState;
  target: DictationTarget;
  stream: DictationStream;
  claimed: boolean;
  finishing: boolean;
  lastSound: number;
  context?: AudioContext;
  media?: MediaStream;
  processor?: AudioWorkletNode | ScriptProcessorNode;
  timer?: number;
  flush?: () => void;
};

class GlobalVoiceRecorder {
  private session: Session | null = null;
  private remote: VoiceCaptureState | null = null;
  private readonly targets = new Map<string, DictationTarget>();
  private readonly insertedListeners = new Set<InsertedListener>();
  private lastEndedId: string | null = null;
  /** Set by the voice calls of this window. A call and a dictation would record each other. */
  callInProgress: () => boolean = () => false;
  level = 0;

  register(target: DictationTarget) {
    this.targets.set(target.id, target);
    // A tab can unmount its composer entirely. Reattach only to that same
    // draft and question, never to a second live composer with a similar key.
    const session = this.session;
    if (session && !this.targets.has(session.target.id) && session.target.origin === target.origin) {
      session.target = target;
      useDictation.setState({ targetId: target.id });
    }
    return () => {
      if (this.targets.get(target.id) === target) this.targets.delete(target.id);
    };
  }

  onTranscriptInserted(listener: InsertedListener) {
    this.insertedListeners.add(listener);
    return () => { this.insertedListeners.delete(listener); };
  }

  // Connect once per window, including pop-outs without a top bar. Others get
  // the timer and controls; PCM and partial text stay in the owning window.
  connect() {
    const api = window.ade?.transcription;
    const offState = api?.onCaptureState?.((capture) => {
      // A different window can win while our own claim is in flight.
      // Retain its last broadcast even if it is already recording by then.
      if (capture && capture.id === this.lastEndedId) return;
      this.remote = capture && capture.id !== this.session?.state.id ? capture : null;
      if (!this.session) useDictation.setState({ ...idle, capture });
    });
    const offControl = api?.onCaptureControl?.((id, action) => {
      if (id === this.session?.state.id) this.control(action);
    });
    return () => { offState?.(); offControl?.(); };
  }

  control(action: "focus" | "cancel" | "finish") {
    const { capture } = useDictation.getState();
    if (!capture) return;
    const session = this.session;
    if (!session) {
      window.ade.transcription.controlCapture(capture.id, action);
    } else if (action === "cancel") {
      this.reset(session);
    } else if (action === "finish") {
      void this.finish();
    } else {
      const target = this.targets.get(session.target.id);
      if (target && useDictation.getState().inline) target.focus();
      else session.target.returnToDraft?.();
    }
  }

  private update(session: Session, patch: Partial<VoiceCaptureState>) {
    session.state = { ...session.state, ...patch };
    useDictation.setState({ capture: session.state });
    window.ade.transcription.updateCapture(session.state);
  }

  private teardown(session: Session) {
    clearInterval(session.timer);
    session.timer = undefined;
    session.media?.getTracks().forEach((track) => track.stop());
    session.media = undefined;
    session.processor?.disconnect();
    session.processor = undefined;
    if (session.context && session.context.state !== "closed") void session.context.close().catch(() => {});
    session.context = undefined;
    session.flush?.();
    session.flush = undefined;
    session.stream.stop();
    this.level = 0;
  }

  private reset(session: Session, error?: GlobalVoiceRecorderError) {
    if (this.session !== session) return;
    this.lastEndedId = session.state.id;
    this.session = null;
    this.teardown(session);
    useDictation.setState({ ...idle, capture: this.remote });
    const api = window.ade;
    if (session.claimed) api.transcription.updateCapture(null);
    api.app?.reportVoiceDictationActive?.(false);
    if (error) {
      const target = this.targets.get(session.target.id);
      const message = messageForError(error);
      if (target) target.onError(message);
      else showToast({ title: message, tone: "error" });
    }
  }

  async start(target: DictationTarget) {
    if (this.session || useDictation.getState().capture) return;
    if (this.callInProgress()) {
      target.onError("End the voice call before you dictate.");
      return;
    }
    const api = window.ade.transcription;
    const id = crypto.randomUUID();
    const session: Session = {
      target, claimed: false, finishing: false, lastSound: 0,
      state: { id, phase: "starting", startedAt: 0, silent: false },
      stream: new DictationStream((pcm) => api.preview(pcm), (preview) => {
        if (this.session === session && !session.finishing) useDictation.setState({ preview });
      }),
    };
    this.session = session;
    useDictation.setState({ ...idle, capture: session.state, targetId: target.id, inline: true });
    window.ade.app?.reportVoiceDictationActive?.(true);
    try {
      // Acquire the OS device and prepare audio processing independently of
      // model loading. Do not open the microphone on hover or keep it hot.
      const claim = api.claimCapture(id).then((claimed) => {
        session.claimed = claimed;
        if (claimed && !this.session) api.updateCapture(null);
        return claimed;
      });
      const access = api.requestMicAccess();
      const context = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: "interactive" });
      session.context = context;
      let workletReady = false;
      void context.audioWorklet?.addModule(workletUrl).then(() => { workletReady = true; }, () => {});
      api.prepare();
      const [claimed, permission] = await Promise.all([claim, access]);
      if (this.session !== session) return;
      if (!claimed) return this.reset(session, "already_recording");
      if (permission.status !== "granted") return this.reset(session, "mic_denied");

      const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (this.session !== session) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      session.media = media;
      const source = context.createMediaStreamSource(media);
      const receive = (samples: Float32Array) => {
        if (this.session !== session || !session.processor || !samples.length) return;
        let sum = 0;
        for (const v of samples) sum += v * v;
        const rms = Math.sqrt(sum / samples.length);
        this.level = Math.min(1, rms * 9);
        if (rms > 0.006) session.lastSound = Date.now();
        if (!session.state.startedAt) {
          session.lastSound = Date.now();
          this.update(session, { phase: "recording", startedAt: session.lastSound });
        }
        const full = session.stream.append(downsampleToInt16(samples, context.sampleRate), rms > 0.003);
        if (full && !session.finishing) void this.finish();
      };
      if (workletReady) {
        const processor = new AudioWorkletNode(context, "dictation-capture", { numberOfOutputs: 0 });
        processor.port.onmessage = (event: MessageEvent<Float32Array | null>) => {
          if (event.data) receive(event.data);
          else session.flush?.();
        };
        processor.onprocessorerror = () => this.reset(session, "mic_unavailable");
        session.processor = processor;
      } else {
        // Don't lose the first words waiting on a cold worklet load.
        const processor = context.createScriptProcessor(512, 1, 1);
        processor.onaudioprocess = (event) => receive(event.inputBuffer.getChannelData(0));
        processor.connect(context.destination);
        session.processor = processor;
      }
      source.connect(session.processor);
      media.getAudioTracks()[0]?.addEventListener("ended", () => {
        if (this.session !== session || session.finishing) return;
        if (session.state.startedAt) void this.finish();
        else this.reset(session, "mic_unavailable");
      });
      const wired = Date.now();
      session.timer = window.setInterval(() => {
        if (!session.state.startedAt) {
          if (Date.now() - wired > 5000) this.reset(session, "mic_unavailable");
          return;
        }
        const silent = Date.now() - session.lastSound >= 30_000;
        if (silent !== session.state.silent) this.update(session, { silent });
      }, 1000);
      await context.resume();
    } catch (error) {
      this.reset(session, error instanceof DOMException && error.name === "NotAllowedError" ? "mic_denied" : "mic_unavailable");
    }
  }

  /** A call needs the microphone: what was said so far is kept in the draft. */
  yieldToCall() {
    const session = this.session;
    if (session?.state.phase === "starting") this.reset(session);
    else void this.finish();
  }

  async finish() {
    const session = this.session;
    if (!session || session.finishing || session.state.phase !== "recording") return;
    session.finishing = true;
    this.update(session, { phase: "transcribing", silent: false });
    try {
      const processor = session.processor;
      if (processor && "port" in processor) {
        // Include the last partial block even when Done bisects an audio frame.
        await new Promise<void>((resolve) => {
          const timeout = window.setTimeout(resolve, 100);
          session.flush = () => { clearTimeout(timeout); resolve(); };
          processor.port.postMessage("flush");
        });
      }
      if (this.session !== session) return;
      this.teardown(session);
      const result = await session.stream.finish((pcm) => window.ade.transcription.transcribe(pcm, {
        sampleRate: TARGET_SAMPLE_RATE, format: "int16",
      }));
      if (this.session !== session) return;
      const text = result.cleaned.trim();
      if (!text) return this.reset(session, result.raw.trim() ? undefined : "no_audio");
      const target = this.targets.get(session.target.id);
      // Never let navigation retarget spoken text. A closed composer saves to
      // its original draft key. Keep the existing clipboard recovery path.
      const copied = navigator.clipboard?.writeText(text).then(() => true, () => false);
      if (target) {
        const inline = useDictation.getState().inline;
        target.insert(text, inline);
        if (inline) {
          target.focus();
          for (const notify of this.insertedListeners) notify(target.id);
        } else {
          showToast({ title: "Dictation added to the original draft", tone: "info" });
        }
      } else if (session.target.saveDraft?.(text)) {
        showToast({ title: "Dictation saved to the original draft", tone: "info" });
      } else if (await copied) {
        showToast({ title: "Dictation copied to clipboard", tone: "info" });
      } else {
        showToast({ title: "Couldn’t save dictation. Copy your text here.", message: text, tone: "error", replayMask: { message: true }, durationMs: 0 });
      }
      this.reset(session);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      this.reset(session, TRANSCRIPTION_ERROR_PREFIXES.find(([prefix]) => raw.includes(prefix))?.[1] ?? "transcribe_failed");
    }
  }
}

export const globalVoiceRecorder = new GlobalVoiceRecorder();

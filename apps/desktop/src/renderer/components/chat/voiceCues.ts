// ---------------------------------------------------------------------------
// Subtle WebAudio micro-earcons for DAEX Voice calls.
//
// Synthesized in-memory with gentle sine envelopes (zero audio asset files,
// zero latency, instant cleanup). Respects mute, user preference, and reduced
// motion / audio-context availability.
// ---------------------------------------------------------------------------

export type VoiceCueKind = "connect" | "lookup" | "ending" | "disconnect";

let sharedCtx: AudioContext | null = null;
let suspendTimer: number | null = null;
/** Longer than any cue below. */
const CUE_END_MS = 1_000;

/**
 * A running context keeps the computer's audio output open and fed in small
 * steps, also with nothing to play. That can make other sound crackle, so it
 * only runs while a cue does.
 */
function suspendAfterCue(ctx: AudioContext): void {
  if (suspendTimer !== null) window.clearTimeout(suspendTimer);
  suspendTimer = window.setTimeout(() => {
    suspendTimer = null;
    if (ctx.state === "running") void ctx.suspend().catch(() => {});
  }, CUE_END_MS);
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    try {
      sharedCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (sharedCtx.state === "suspended") {
    void sharedCtx.resume().catch(() => {});
  }
  return sharedCtx;
}

function playTone(
  ctx: AudioContext,
  freqHz: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number,
): void {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freqHz, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.01);
}

/** Plays a subtle earcon unless cues are disabled or the user is muted. */
export function playVoiceCue(
  kind: VoiceCueKind,
  options: { enabled: boolean; muted?: boolean },
): void {
  if (!options.enabled || options.muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  suspendAfterCue(ctx);
  try {
    if (kind === "connect") {
      // Warm ascending fifth: A4 -> E5
      playTone(ctx, 440, 0, 0.11, 0.036);
      playTone(ctx, 659.25, 0.075, 0.14, 0.042);
    } else if (kind === "lookup") {
      // Soft single tactile tick: G5
      playTone(ctx, 783.99, 0, 0.055, 0.022);
    } else if (kind === "ending") {
      // One soft tone: the call is about to end by itself. Short enough that the
      // microphone does not take it for speech (`sampleLevels`).
      playTone(ctx, 587.33, 0, 0.16, 0.026);
    } else if (kind === "disconnect") {
      // Calm descending fifth: E5 -> A4
      playTone(ctx, 659.25, 0, 0.09, 0.032);
      playTone(ctx, 440, 0.065, 0.14, 0.032);
    }
  } catch {
    // Audio playback is strictly best-effort.
  }
}

import React from "react";
import {
  ArrowBendDownRight,
  Eye,
  Microphone,
  MicrophoneSlash,
  PhoneDisconnect,
  SpinnerGap,
  Waveform,
} from "@phosphor-icons/react";
import { formatCodexVoiceDuration } from "../../../shared/codexVoice";
import { useTicker } from "../../lib/ticker";
import { settingsRouteFor } from "../settings/settingsManifest";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";
import type { CodexVoiceController } from "./CodexVoice";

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
          : "Start a live DAEX Voice call with this chat. Configure backend and voices in Settings → Voice.",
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
 * a thin 2nd `↳` activity line during lookups, surface looks, handoffs, the
 * 10-second idle countdown, or a notice about the call itself.
 */
export function CodexVoiceBar({ voice }: { voice: CodexVoiceController }) {
  const elapsed = useElapsed(voice.startedAt);
  const shell = React.useRef<HTMLDivElement>(null);
  const shown = voice.phase !== "idle";
  const { setBarOnScreen } = voice;
  // A chat behind another tab stays mounted, so only the bar itself knows.
  React.useEffect(() => {
    if (!shown || !shell.current) return;
    const observer = new IntersectionObserver((entries) => setBarOnScreen(entries.at(-1)!.isIntersecting));
    observer.observe(shell.current);
    return () => {
      observer.disconnect();
      setBarOnScreen(false);
    };
  }, [setBarOnScreen, shown]);
  if (!shown) return null;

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

  const showSecondRow = Boolean(voice.activity) || Boolean(voice.notice) || voice.idleSecondsLeft != null;

  return (
    <div
      ref={shell}
      role="region"
      aria-label="Voice call"
      data-codex-voice-bar={voice.phase}
      data-voice-engine={voice.engine}
      data-connecting={connecting ? "true" : undefined}
      className="ade-voice-bar-shell flex flex-col font-sans"
    >
      <div className="flex items-center gap-2.5 px-3.5 py-2">
        <VoiceWaveform level={level} connecting={connecting} muted={voice.muted} />

        <div
          className="min-w-0 flex-1 truncate text-[length:calc(var(--chat-font-size)*11.5/14)] leading-snug"
          title={caption || undefined}
        >
          {connecting ? (
            <span className="text-muted-fg/65">
              {voice.connectingLabel ?? "Connecting to DAEX Voice…"}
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
              label: voice.engine === "codex" ? "Using ChatGPT backend" : "Using Gemini backend",
              description: "Your selected backend wasn't available. Click to open Settings → Voice.",
            }}
          >
            <button
              type="button"
              onClick={() => {
                window.location.hash = `#${settingsRouteFor("chat.voice-conversations")}`;
              }}
              className="shrink-0 rounded-full border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 text-[length:calc(var(--chat-font-size)*9.5/14)] font-medium text-amber-300/90 transition-colors hover:bg-amber-400/18"
            >
              {voice.engine === "codex" ? "ChatGPT backend" : "Gemini backend"}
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
              {voice.limitSecondsLeft == null ? elapsed : `Ends in ${voice.limitSecondsLeft}s`}
            </span>
          </>
        ) : null}

        {!connecting && voice.canLookAtSurface ? (
          <SmartTooltip
            forceEnabled
            content={voice.watchingSurface
              ? {
                  label: "Stop live watch (1 fps)",
                  description: "Streaming changed frames from your open preview into the call. Click to pause.",
                }
              : {
                  label: "Watch open preview live (1 fps)",
                  description: "Stream frames from your open browser or device preview while you talk. Click again to stop.",
                }}
          >
            <button
              type="button"
              onClick={voice.toggleWatchSurface}
              disabled={voice.lookingAtSurface && !voice.watchingSurface}
              aria-label={voice.watchingSurface ? "Stop watching open surface" : "Watch open surface live"}
              aria-pressed={voice.watchingSurface}
              className={cn(
                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
                voice.watchingSurface
                  ? "bg-[color:color-mix(in_srgb,var(--chat-accent)_20%,transparent)] text-[var(--chat-accent)] ring-1 ring-[color:color-mix(in_srgb,var(--chat-accent)_40%,transparent)]"
                  : voice.lookingAtSurface
                    ? "bg-[color:color-mix(in_srgb,var(--chat-accent)_16%,transparent)] text-[var(--chat-accent)]"
                    : "text-muted-fg/55 hover:bg-fg/[0.06] hover:text-fg/85",
              )}
            >
              {voice.lookingAtSurface && !voice.watchingSurface ? (
                <SpinnerGap size={12} className="animate-spin" />
              ) : (
                <Eye size={13} weight={voice.watchingSurface ? "fill" : "regular"} />
              )}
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
              Ending in <span className="font-mono tabular-nums">{voice.idleSecondsLeft}s</span> · {voice.muted ? "Unmute or click to stay" : "Speak or click to stay"}
            </button>
          ) : voice.notice ? (
            <span className="min-w-0 flex-1 truncate tabular-nums text-amber-300/85">{voice.notice}</span>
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

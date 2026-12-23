import { Microphone, MicrophoneSlash, PhoneDisconnect } from "@phosphor-icons/react";
import { formatCodexVoiceDuration } from "../../../shared/codexVoice";
import { useTicker } from "../../lib/ticker";
import { closeConnection, returnToCall, toggleCallMute, type LiveVoiceCall } from "../chat/voiceCallConnection";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";

/** The live call while its own call bar is off screen. */
export function VoiceCallPill({ call }: { call: LiveVoiceCall }) {
  const now = useTicker(1_000, true);
  const name = call.name ?? "Voice call";
  return (
    <div
      className="inline-flex h-6 w-full min-w-0 items-center gap-1 whitespace-nowrap rounded-full border border-fg/10 bg-fg/[0.045] pl-2 pr-0.5 text-[11px] font-medium text-fg/85"
      role="group"
      aria-label="Voice call"
    >
      <SmartTooltip content={{ label: "Return to the call", description: name }} wrapperClassName="flex min-w-0">
        <button
          type="button"
          aria-label={`Return to the call: ${name}`}
          onClick={() => returnToCall(call.connection)}
          className="inline-flex min-w-0 items-center gap-1.5 hover:text-fg"
        >
          <span className="max-w-[140px] truncate">{name}</span>
          <span className="shrink-0 tabular-nums">{formatCodexVoiceDuration(now - call.startedAt)}</span>
        </button>
      </SmartTooltip>
      <SmartTooltip
        content={{
          label: call.muted ? "Unmute" : "Mute",
          description: call.muted ? "Let voice hear you again." : "Mute your microphone while keeping the call open.",
        }}
        wrapperClassName="shrink-0"
      >
        <button
          type="button"
          aria-label={call.muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={call.muted}
          onClick={() => toggleCallMute(call.connection)}
          className={cn(
            "grid h-5 w-5 place-items-center rounded-full",
            call.muted ? "bg-amber-400/15 text-amber-300" : "text-muted-fg hover:bg-fg/10 hover:text-fg",
          )}
        >
          {call.muted ? <MicrophoneSlash size={12} /> : <Microphone size={12} />}
        </button>
      </SmartTooltip>
      <SmartTooltip content={{ label: "End call", description: "End the voice call." }} wrapperClassName="shrink-0">
        <button
          type="button"
          aria-label="End voice call"
          onClick={() => closeConnection(call.connection, true, "user", null, true)}
          className="grid h-5 w-5 place-items-center rounded-full text-red-300/75 hover:bg-red-500/15 hover:text-red-200"
        >
          <PhoneDisconnect size={12} weight="fill" />
        </button>
      </SmartTooltip>
    </div>
  );
}

import React, { useEffect, useState } from "react";
import { ArrowSquareOut, Check, CircleNotch, X } from "@phosphor-icons/react";
import { globalVoiceRecorder, useDictation } from "../../services/globalVoiceRecorder";
import { formatVoiceCaptureTimer } from "../../../shared/voiceCapture";
import { cn } from "../ui/cn";
import { SmartTooltip } from "../ui/SmartTooltip";

export function RecordingPill({ compact = false }: { compact?: boolean }) {
  const capture = useDictation((state) => state.capture);
  const [now, setNow] = useState(Date.now);
  const startedAt = capture?.startedAt;
  useEffect(() => {
    if (!startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (!capture) return null;
  const timer = formatVoiceCaptureTimer(capture.startedAt, now);
  const recording = capture.phase === "recording";
  const status = recording ? timer : capture.phase === "starting" ? "Opening mic…" : "Finishing…";
  const label = (
    <>
      {recording
        ? <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
        : <CircleNotch className="motion-safe:animate-spin" size={12} />}
      <span className="tabular-nums">{status}</span>
      {capture.silent && <span role="status" className="text-fg/70">No speech</span>}
    </>
  );
  return (
    <div className={cn(
      "inline-flex shrink-0 items-center gap-1 rounded-full border border-fg/10 bg-fg/[0.045] pr-0.5 text-[11px] font-medium text-fg/85",
      compact ? "h-6 pl-2" : "h-7 pl-2.5",
    )} role="group" aria-label="Voice dictation">
      {compact ? (
        <SmartTooltip content={{ label: "Return to dictation", description: "Show the original composer." }}>
          <button type="button" aria-label="Return to dictation" onClick={() => globalVoiceRecorder.control("focus")}
            className="inline-flex items-center gap-1.5 hover:text-fg">
            {label}<ArrowSquareOut size={12} />
          </button>
        </SmartTooltip>
      ) : <span className="inline-flex items-center gap-1.5" role="status">{label}</span>}
      <SmartTooltip content={{ label: "Discard recording", description: "Leave the draft unchanged." }}>
        <button type="button" aria-label="Cancel recording" onClick={() => globalVoiceRecorder.control("cancel")}
          className="grid h-5 w-5 place-items-center rounded-full text-muted-fg hover:bg-fg/10 hover:text-fg">
          <X size={12} weight="bold" />
        </button>
      </SmartTooltip>
      {recording && (
        <SmartTooltip content={{ label: "Finish dictation", description: "Insert into the original draft." }}>
          <button type="button" aria-label="Finish recording and insert transcript"
            onClick={() => globalVoiceRecorder.control("finish")}
            className={cn("grid place-items-center rounded-full bg-fg text-bg hover:opacity-85", compact ? "h-5 w-5" : "h-[22px] w-[22px]")}>
            <Check size={13} weight="bold" />
          </button>
        </SmartTooltip>
      )}
    </div>
  );
}

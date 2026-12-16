import React, { useEffect } from "react";
import { globalVoiceRecorder, useDictation } from "../../services/globalVoiceRecorder";
import { RecordingPill } from "./RecordingPill";

export function GlobalVoiceCaptureIndicator() {
  useEffect(() => globalVoiceRecorder.connect(), []);
  const show = useDictation((s) => Boolean(s.capture && !s.inline));
  if (!show) return null;
  return (
    <div className="shrink-0" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
      <RecordingPill compact />
    </div>
  );
}

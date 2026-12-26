import React from "react";
import { useDictation } from "../../services/globalVoiceRecorder";
import { useLiveVoiceCall } from "../chat/voiceCallConnection";
import { RecordingPill } from "./RecordingPill";
import { VoiceCallPill } from "./VoiceCallPill";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

/** The microphone while what uses it is off screen: a dictation, or a call. A call ends dictation, so never both. */
export function GlobalVoiceCaptureIndicator() {
  const dictating = useDictation((s) => Boolean(s.capture && !s.inline));
  const call = useLiveVoiceCall((s) => (s.call?.barOnScreen === false ? s.call : null));
  if (call) return <div className="min-w-[112px]" style={NO_DRAG}><VoiceCallPill call={call} /></div>;
  if (!dictating) return null;
  return <div className="shrink-0" style={NO_DRAG}><RecordingPill compact /></div>;
}

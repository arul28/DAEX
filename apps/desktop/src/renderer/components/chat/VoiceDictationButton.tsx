import React, { useEffect, useState } from "react";
import { GearSix, Microphone } from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { ContextMenu, type ContextMenuState } from "../ui/ContextMenu";
import { openSettingsLink, settingsLinkTarget } from "../ui/MenuSettingsFooter";
import { SmartTooltip } from "../ui/SmartTooltip";
import {
  globalVoiceRecorder, useDictation, type DictationTarget,
  type GlobalVoiceRecorderError,
} from "../../services/globalVoiceRecorder";
import { RecordingPill } from "../voice/RecordingPill";
import { microphonePermissionGuidance } from "./microphonePermissionGuidance";
import { BRAND } from "../../../shared/brand";

const DICTATION_SETTINGS_ENTRY_ID = "agents.dictation";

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

export function VoiceDictationButton({ target, onError }: {
  target: DictationTarget;
  onError: (message: string) => void;
}) {
  const busy = useDictation((s) => Boolean(s.capture));
  const owner = useDictation((s) => s.targetId === target.id);
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const settingsReachable = settingsLinkTarget(DICTATION_SETTINGS_ENTRY_ID) != null;
  const pill = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!owner || !pill.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (useDictation.getState().targetId === target.id) useDictation.setState({ inline: entry.isIntersecting });
    });
    observer.observe(pill.current);
    return () => {
      observer.disconnect();
      if (useDictation.getState().targetId === target.id) useDictation.setState({ inline: false });
    };
  }, [owner, target.id]);
  useEffect(() => {
    if (!owner) return;
    return globalVoiceRecorder.onError((error) => onError(messageForError(error)));
  }, [owner, onError]);

  if (owner) return <div className="inline-flex" ref={pill}><RecordingPill /></div>;
  const prepare = () => {
    if (!busy) window.ade.transcription.prepare?.();
  };
  const start = () => {
    if (busy) globalVoiceRecorder.control("focus");
    else void globalVoiceRecorder.start(target);
  };

  return (
    <>
      <SmartTooltip
        forceEnabled
        content={{
          label: busy ? "Return to dictation" : "Voice input",
          description: `Dictate a prompt. ${BRAND.NAME} transcribes on-device and inserts cleaned text at the cursor.${
            settingsReachable ? " Right-click for settings." : ""
          }`,
        }}
      >
        <button
          type="button"
          onPointerEnter={prepare}
          onFocus={prepare}
          onPointerDown={(event) => {
            // Start opening the device on press. Keyboard activation still
            // uses click. Right-click must only open settings.
            if (event.button === 0 && event.isPrimary && !event.ctrlKey && !busy) {
              event.preventDefault();
              start();
            }
          }}
          onClick={start}
          onContextMenu={settingsReachable ? (event) => {
            event.preventDefault();
            setMenu({ x: event.clientX, y: event.clientY });
          } : undefined}
          className={cn(
            "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-all",
            "text-muted-fg/35 hover:bg-[color:color-mix(in_srgb,var(--chat-accent)_10%,transparent)] hover:text-[var(--chat-accent)]",
          )}
          aria-label={busy ? "Return to dictation" : "Start voice input"}
        >
          <Microphone size={14} weight="regular" />
        </button>
      </SmartTooltip>
      {menu ? (
        <ContextMenu
          portal
          menu={menu}
          label="Voice input"
          onClose={() => setMenu(null)}
          entries={[{
            kind: "item",
            key: "voice-settings",
            label: "Voice input settings…",
            icon: GearSix,
            onSelect: () => { openSettingsLink(DICTATION_SETTINGS_ENTRY_ID); },
          }]}
        />
      ) : null}
    </>
  );
}

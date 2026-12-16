import React, { useEffect, useState } from "react";
import { GearSix, Microphone } from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { ContextMenu, type ContextMenuState } from "../ui/ContextMenu";
import { openSettingsLink, settingsLinkTarget } from "../ui/MenuSettingsFooter";
import { SmartTooltip } from "../ui/SmartTooltip";
import {
  globalVoiceRecorder, useDictation, type DictationTarget,
} from "../../services/globalVoiceRecorder";
import { RecordingPill } from "../voice/RecordingPill";
import { BRAND } from "../../../shared/brand";

const DICTATION_SETTINGS_ENTRY_ID = "agents.dictation";

export function VoiceDictationButton({ target }: { target: DictationTarget }) {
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
  const warmup = React.useRef<number | undefined>(undefined);
  const cancelWarmup = () => window.clearTimeout(warmup.current);
  useEffect(() => cancelWarmup, [busy]);

  if (owner) return <div className="inline-flex" ref={pill}><RecordingPill /></div>;
  const prepare = () => {
    cancelWarmup();
    if (!busy) warmup.current = window.setTimeout(() => window.ade.transcription.prepare?.(), 250);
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
          onPointerLeave={cancelWarmup}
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

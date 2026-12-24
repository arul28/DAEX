import { isWebClientMode } from "../../lib/webClientMode";
import React, { useEffect, useState } from "react";
import { Microphone, Waveform } from "@phosphor-icons/react";
import { useLocation } from "react-router-dom";
import { resolveVoiceEngine } from "../../../shared/codexVoice";
import { useAppStore } from "../../state/appStore";
import { useVoiceModelInstall } from "../../hooks/useVoiceModelInstall";
import { isDaexVoiceReady, useDaexVoiceStatus } from "../../lib/daexVoiceStatusCache";
import { decodeSettingsHash } from "./settingsHash";
import { roveButtons, SettingsColumn } from "./primitives";
import { VoiceConversationSection } from "./VoiceConversationSection";
import { DictationSection } from "./DictationSection";
import { useCodexVoiceReady } from "./useCodexVoiceReady";
import "./VoiceSettingsSection.css";

type VoiceMode = "calls" | "dictation";

const CALLS_ANCHOR = "voice-conversations";
const DICTATION_ANCHOR = "voice-input";

function modeFromHash(hash: string): VoiceMode | null {
  const anchor = decodeSettingsHash(hash);
  if (anchor === DICTATION_ANCHOR) return "dictation";
  if (anchor === CALLS_ANCHOR) return "calls";
  return null;
}

type CardStatus = { tag: string; tone: "ok" | "warn" | "off"; detail: string };

function ModeCard({
  anchor,
  mode,
  active,
  icon,
  title,
  status,
  onSelect,
}: {
  anchor: string;
  mode: VoiceMode;
  active: boolean;
  icon: React.ReactNode;
  title: string;
  status: CardStatus;
  onSelect: (mode: VoiceMode) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      id={anchor}
      data-settings-anchor={anchor}
      aria-selected={active}
      aria-controls={`${anchor}-panel`}
      tabIndex={active ? 0 : -1}
      className="ade-voice-mode"
      data-active={active}
      onClick={() => onSelect(mode)}
    >
      <span className="ade-voice-mode-glyph" aria-hidden>{icon}</span>
      <span className="ade-voice-mode-body">
        <span className="ade-voice-mode-title">{title}</span>
        <span className="ade-voice-mode-detail">{status.detail}</span>
      </span>
      <span className="kit-tag ade-voice-mode-tag" data-tone={status.tone === "off" ? undefined : status.tone}>
        {status.tone === "off" ? null : <i aria-hidden />}
        {status.tag}
      </span>
    </button>
  );
}

/**
 * Settings → Voice: two option cards up top (Voice calls, Dictation), and only
 * the picked feature's settings below, so neither is ever a scroll away.
 * `#voice-conversations` and `#voice-input` land on (and pick) their card.
 */
export function VoiceSettingsSection() {
  if (isWebClientMode()) {
    return <SettingsColumn><div className="ade-voice-page" id={CALLS_ANCHOR}><VoiceConversationSection /></div></SettingsColumn>;
  }
  return <DesktopVoiceSettings />;
}

function DesktopVoiceSettings() {
  const location = useLocation();
  const [mode, setMode] = useState<VoiceMode>(() => modeFromHash(location.hash) ?? "calls");

  // A deep link (the composer mic, settings search) picks its card, also when
  // the same link is followed again after the other card was picked.
  useEffect(() => {
    const next = modeFromHash(location.hash);
    if (next) setMode(next);
  }, [location.hash, location.key]);

  const voice = useAppStore((s) => s.codexVoice);
  const daexStatus = useDaexVoiceStatus(true);
  const codexReady = useCodexVoiceReady();
  const voiceInputEnabled = useAppStore((s) => s.voiceInputEnabled);
  // Even with the mic off, a downloaded model can still be removed.
  const install = useVoiceModelInstall();

  const callsStatus: CardStatus = (() => {
    if (!voice.enabled) return { tag: "Off", tone: "off", detail: "Talk live with any chat" };
    const ready = isDaexVoiceReady(daexStatus);
    const detail = voice.engine === "codex"
      ? "ChatGPT (Codex) · GPT-Live-1.2"
      : voice.engine === "daex"
        ? `Gemini Live 1 · ${voice.geminiVoice}`
        : ready ? `Auto · Gemini Live 1 · ${voice.geminiVoice}` : "Auto · ChatGPT (Codex) or Gemini";
    // Say what a call will do only once both sign-ins were read.
    if (codexReady === null || (!ready && (!daexStatus || daexStatus.unknown))) {
      return { tag: "On", tone: "ok", detail };
    }
    const plan = resolveVoiceEngine(voice.engine, { daexReady: ready, codexReady });
    if (!plan.primary) return { tag: "Needs setup", tone: "warn", detail };
    if (plan.primaryIsExplicitFallback) {
      return { tag: "On", tone: "ok", detail: `Uses ${plan.primary === "codex" ? "ChatGPT (Codex)" : "Gemini Live 1"} for now` };
    }
    return { tag: "On", tone: "ok", detail: voice.engine === "auto" && !ready ? "Auto · ChatGPT (Codex)" : detail };
  })();

  const dictationStatus: CardStatus = (() => {
    if (!voiceInputEnabled) return { tag: "Off", tone: "off", detail: "On-device, into any composer" };
    if (install.phase === "removing") return { tag: "Removing", tone: "warn", detail: "Removing speech model" };
    if (install.phase === "downloading") {
      const pct = install.totalBytes ? Math.min(100, Math.round((install.receivedBytes / install.totalBytes) * 100)) : null;
      return { tag: install.warmingUp ? "Setting up" : pct != null ? `${pct}%` : "Starting", tone: "warn", detail: "Downloading speech model" };
    }
    if (install.modelInstalled) return { tag: "On", tone: "ok", detail: "Speech model installed" };
    return { tag: "Needs model", tone: "warn", detail: "Speech model not downloaded" };
  })();

  return (
    <SettingsColumn>
      <div className="ade-voice-page">
        <div
          className="ade-voice-modes"
          role="tablist"
          aria-label="Voice features"
          onKeyDown={(event) => roveButtons(event, "tab")}
        >
          <ModeCard
            anchor={CALLS_ANCHOR}
            mode="calls"
            active={mode === "calls"}
            icon={<Waveform size={16} weight={mode === "calls" ? "bold" : "regular"} />}
            title="DAEX Voice"
            status={callsStatus}
            onSelect={setMode}
          />
          <ModeCard
            anchor={DICTATION_ANCHOR}
            mode="dictation"
            active={mode === "dictation"}
            icon={<Microphone size={16} weight={mode === "dictation" ? "bold" : "regular"} />}
            title="Dictation"
            status={dictationStatus}
            onSelect={setMode}
          />
        </div>
        <div
          key={mode}
          role="tabpanel"
          id={`${mode === "calls" ? CALLS_ANCHOR : DICTATION_ANCHOR}-panel`}
          aria-labelledby={mode === "calls" ? CALLS_ANCHOR : DICTATION_ANCHOR}
          className="ade-voice-panel"
        >
          {mode === "calls" ? <VoiceConversationSection /> : <DictationSection install={install} />}
        </div>
      </div>
    </SettingsColumn>
  );
}

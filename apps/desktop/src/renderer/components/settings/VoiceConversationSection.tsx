import { BRAND } from "../../../shared/brand";
import { isWebClientMode } from "../../lib/webClientMode";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, SpinnerGap } from "@phosphor-icons/react";
import { useAppStore } from "../../state/appStore";
import {
  CODEX_VOICE_NAMES,
  DEFAULT_CODEX_VOICE_NAME,
  GEMINI_VOICE_NAMES,
  resolveVoiceEngine,
  type CodexVoiceCatalog,
  type CodexVoicePersonality,
  type CodexVoiceUpdateLevel,
  type GeminiVoiceName,
  type VoiceEngine,
  type VoiceEnginePreference,
} from "../../../shared/codexVoice";
import {
  beginDaexVoiceByoVerification,
  isDaexVoiceReady,
  patchDaexVoiceByoStatus,
  setDaexVoiceByoVerification,
  useDaexVoiceByoVerification,
  useDaexVoiceStatus,
  useDaexVoiceStatusPending,
} from "../../lib/daexVoiceStatusCache";
import { plainErrorText } from "../../lib/plainError";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { VoiceArt } from "./art/VoiceArt";
import {
  ModernRow,
  ModernRows,
  ModernSection,
  roveButtons,
  SettingsLead,
  SettingsMore,
  SettingsMoreRow,
  SettingsSegmented,
  SettingsTextField,
  SettingsToggle,
  type SegmentedOption,
} from "./primitives";
import { useCodexVoiceReady } from "./useCodexVoiceReady";
import {
  AllVoicesPopover,
  useVoiceSamplePreview,
  VoicePlayGlyph,
  voicePreviewLabel,
  type VoiceCatalogOption,
} from "./VoiceSampleAndPicker";

const ENGINE_LABELS: Record<VoiceEnginePreference, string> = {
  auto: "Auto",
  daex: `${BRAND.NAME} (Gemini)`,
  codex: "ChatGPT (Codex)",
};

const ENGINE_HINTS: Record<VoiceEnginePreference, string> = {
  auto: `Gemini Live 1 on a paid ${BRAND.NAME} plan or with your Gemini key, and your ChatGPT sign-in otherwise.`,
  daex: `Gemini Live 1: fast workspace lookups, control of ${BRAND.NAME} and live preview watch.`,
  codex: `GPT-Live-1.2 on your ChatGPT Plus or Pro sign-in, at no ${BRAND.NAME} cost. It hands work to the chat, with no workspace lookups or preview watch.`,
};

const ENGINE_OPTIONS: readonly SegmentedOption<VoiceEnginePreference>[] = (["auto", "daex", "codex"] as const)
  .map((value) => ({ value, label: ENGINE_LABELS[value] }));

/** Why a call's controls are dimmed while calls are off. */
const CALLS_OFF = "Turn on voice calls first.";

const PERSONALITY_OPTIONS: readonly SegmentedOption<CodexVoicePersonality>[] = [
  { value: "playful", label: "Playful" },
  { value: "calm", label: "Calm" },
  { value: "focused", label: "Focused" },
  { value: "coach", label: "Coach" },
  { value: "custom", label: "Custom" },
];

const UPDATE_OPTIONS: readonly SegmentedOption<CodexVoiceUpdateLevel>[] = [
  { value: "chatty", label: "Often" },
  { value: "balanced", label: "Sometimes" },
  { value: "quiet", label: "Only results" },
];

const PLAN_LABELS: Record<"free" | "plus" | "pro" | "max", string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
};

const PERSONALITY_LABELS: Record<CodexVoicePersonality, string> = {
  playful: "Playful",
  calm: "Calm",
  focused: "Focused",
  coach: "Coach",
  custom: "Custom",
};

const UPDATE_LABELS: Record<CodexVoiceUpdateLevel, string> = {
  chatty: "Frequent updates",
  balanced: "Balanced updates",
  quiet: "Results only",
};

const PERSONALITY_HINTS: Record<CodexVoicePersonality, string> = {
  playful: "Friendly and easy to talk to.",
  calm: "A warm tone at an easy pace.",
  focused: "The fewest words that answer.",
  coach: "Explains why, and suggests a next step.",
  custom: "How you describe it.",
};

const UPDATE_HINTS: Record<CodexVoiceUpdateLevel, string> = {
  chatty: "Says what the agent does, and why, as it works.",
  balanced: "Says the notable things and skips routine steps.",
  quiet: "Speaks when there is a result or a question.",
};

/** Concise one-word character hints for Gemini Live 1 voices. */
const GEMINI_VOICE_TONES: Record<GeminiVoiceName, string> = {
  Fola: "Warm · Default",
  Puck: "Upbeat",
  Kore: "Crisp",
  Charon: "Deep",
  Aoede: "Breezy",
  Fenrir: "Bold",
  Zephyr: "Bright",
  Leda: "Youthful",
  Orus: "Firm",
  Callirrhoe: "Easygoing",
  Autonoe: "Clear",
  Enceladus: "Breathy",
  Iapetus: "Grounded",
  Umbriel: "Relaxed",
  Algieba: "Smooth",
  Despina: "Polished",
  Erinome: "Clean",
  Algenib: "Gravelly",
  Rasalgethi: "Informative",
  Laomedeia: "Lively",
  Achernar: "Soft",
  Alnilam: "Steady",
  Schedar: "Even",
  Gacrux: "Mature",
  Pulcherrima: "Forward",
  Achird: "Friendly",
  Zubenelgenubi: "Casual",
  Vindemiatrix: "Gentle",
  Sadachbia: "Vibrant",
  Sadaltager: "Thoughtful",
  Sulafat: "Warm",
};

const FEATURED_GEMINI_VOICES: readonly GeminiVoiceName[] = [
  "Fola",
  "Puck",
  "Kore",
  "Charon",
  "Aoede",
  "Fenrir",
];

const voiceLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/**
 * A text field that saves on blur, so each keystroke does not write the
 * preference. It also saves when it goes away: closing its line unmounts it.
 */
function DraftTextField({
  value,
  onCommit,
  placeholder,
  ariaLabel,
  disabled,
  width,
}: {
  value: string;
  onCommit: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  disabled: boolean;
  width?: number;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft.trim() !== value) onCommit(draft);
  };
  const commitRef = useRef(commit);
  useEffect(() => {
    commitRef.current = commit;
  });
  useEffect(() => () => commitRef.current(), []);
  return (
    <SettingsTextField
      value={draft}
      onChange={setDraft}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
      disabled={disabled}
      style={width ? { width, maxWidth: "100%" } : undefined}
    />
  );
}

/**
 * Settings → Voice, the voice calls: the lead with the switch and what a call
 * uses now, the voices with their previews, and the closed lines for the
 * engine, the Gemini key and the style. `dictation` and `moreLines` are the
 * other feature's parts, so the page reads as one list.
 */
export function VoiceConversationSection({ dictation, moreLines }: { dictation: React.ReactNode; moreLines?: React.ReactNode }) {
  const web = isWebClientMode();
  const saved = useAppStore((s) => s.codexVoice);
  const preferences = web ? { ...saved, engine: "daex" as const } : saved;
  const update = useAppStore((s) => s.setCodexVoicePreferences);
  const daexStatus = useDaexVoiceStatus(true);
  const daexStatusPending = useDaexVoiceStatusPending();
  const codexReady = useCodexVoiceReady();

  const [catalog, setCatalog] = useState<CodexVoiceCatalog | null>(null);
  const [byoEditing, setByoEditing] = useState(false);
  const [byoDraft, setByoDraft] = useState("");
  const [byoBusy, setByoBusy] = useState<"idle" | "saving" | "verifying" | "removing">("idle");
  const byoVerified = useDaexVoiceByoVerification();
  const [byoError, setByoError] = useState<string | null>(null);
  const byoInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [allVoicesOpen, setAllVoicesOpen] = useState(false);

  const canUseDaexSample = Boolean(
    window.ade?.voice?.sample
    && (daexStatus?.hasByoKey || (daexStatus?.eligible && daexStatus?.configured)),
  );

  const {
    sampleVoiceKey,
    sampleState,
    sampleError,
    clearSampleError,
    stopSample,
    handleSampleVoice,
  } = useVoiceSamplePreview({
    canUseDaexSample,
  });

  const daexReady = isDaexVoiceReady(daexStatus);
  const isAuto = !web && preferences.engine === "auto";
  const effectiveEngine: VoiceEngine = web
    ? "daex"
    : preferences.engine === "auto"
      ? (daexReady ? "daex" : "codex")
      : preferences.engine;

  // Close the portaled voice picker and cancel any active preview whenever
  // effective `enabled` or `engine` changes (including via account sync).
  useEffect(() => {
    if (!preferences.enabled) {
      setAllVoicesOpen(false);
      stopSample();
    }
  }, [preferences.enabled, stopSample]);

  useEffect(() => {
    setAllVoicesOpen(false);
    stopSample();
  }, [preferences.engine, effectiveEngine, stopSample]);

  const isDaex = effectiveEngine === "daex";
  const off = !preferences.enabled;

  // Fetch Codex voice catalog when the active backend uses ChatGPT/Codex.
  useEffect(() => {
    if (web || !preferences.enabled || effectiveEngine !== "codex") return;
    let stale = false;
    void window.ade.agentChat.codex.listVoices?.().then((result) => {
      if (!stale) setCatalog(result);
    }).catch((error) => console.warn("[codex-voice] Using built-in voices", error));
    return () => { stale = true; };
  }, [web, preferences.enabled, effectiveEngine]);

  // Quietly warm the disk/memory cache for the active Gemini voice when ready.
  useEffect(() => {
    if (web || !preferences.enabled || effectiveEngine !== "daex" || !canUseDaexSample) return;
    void window.ade?.voice?.sample(preferences.geminiVoice).catch(() => {});
  }, [web, canUseDaexSample, preferences.enabled, effectiveEngine, preferences.geminiVoice]);

  const handleSaveByoKey = useCallback(async () => {
    const trimmed = byoDraft.trim();
    if (byoInFlightRef.current || trimmed.length < 10) return;
    byoInFlightRef.current = true;
    setByoBusy("saving");
    setByoError(null);
    try {
      const saved = await window.ade.voice?.saveByoKey(trimmed);
      if (saved) {
        patchDaexVoiceByoStatus(saved, saved.liveModelConfirmed ? "live" : "gemini_only");
      }
      if (!mountedRef.current) return;
      setByoDraft("");
      setByoEditing(false);
    } catch (error) {
      if (mountedRef.current) {
        setByoError(plainErrorText(error, "Could not verify Gemini API key."));
      }
    } finally {
      byoInFlightRef.current = false;
      if (mountedRef.current) setByoBusy("idle");
    }
  }, [byoDraft]);

  const handleVerifySavedKey = useCallback(async () => {
    if (byoInFlightRef.current || !window.ade?.voice?.verifyByoKey) return;
    byoInFlightRef.current = true;
    const verificationEpoch = beginDaexVoiceByoVerification();
    const expectedHint = daexStatus?.byoKeyHint ?? null;
    setByoBusy("verifying");
    setByoError(null);
    try {
      const res = await window.ade.voice.verifyByoKey();
      if (!mountedRef.current) return;
      if (res.ok) {
        setDaexVoiceByoVerification(
          res.liveModelConfirmed ? "live" : "gemini_only",
          expectedHint,
          verificationEpoch,
        );
      } else {
        setDaexVoiceByoVerification("none", null, verificationEpoch);
        setByoError(res.message);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setDaexVoiceByoVerification("none", null, verificationEpoch);
      setByoError(plainErrorText(error, "Could not verify Gemini API key."));
    } finally {
      byoInFlightRef.current = false;
      if (mountedRef.current) setByoBusy("idle");
    }
  }, [daexStatus?.byoKeyHint]);

  const handleRemoveByoKey = useCallback(async () => {
    if (byoInFlightRef.current) return;
    byoInFlightRef.current = true;
    const confirmed = await confirmDialog({
      title: "Remove your Gemini key?",
      message: `Voice calls stop using it, and ${BRAND.NAME} deletes its copy on this computer. To use it again, paste it again.`,
      confirmLabel: "Remove key",
      destructive: true,
    }).catch(() => false);
    if (!confirmed || !mountedRef.current) {
      byoInFlightRef.current = false;
      return;
    }
    setByoBusy("removing");
    setByoError(null);
    try {
      const removed = await window.ade.voice?.removeByoKey();
      if (removed) patchDaexVoiceByoStatus(removed, "none");
      if (mountedRef.current) setByoEditing(false);
    } catch (error) {
      if (mountedRef.current) {
        setByoError(plainErrorText(error, "Could not remove Gemini API key."));
      }
    } finally {
      byoInFlightRef.current = false;
      if (mountedRef.current) setByoBusy("idle");
    }
  }, []);

  const canPreviewVoice = isDaex && canUseDaexSample;

  const visibleGeminiVoices = useMemo<GeminiVoiceName[]>(() => {
    const selected = preferences.geminiVoice;
    if (FEATURED_GEMINI_VOICES.includes(selected)) {
      return [...FEATURED_GEMINI_VOICES];
    }
    return [...FEATURED_GEMINI_VOICES.slice(0, 5), selected];
  }, [preferences.geminiVoice]);

  const geminiPickerOptions = useMemo<VoiceCatalogOption[]>(
    () => GEMINI_VOICE_NAMES.map((name) => ({ id: name, name, tone: GEMINI_VOICE_TONES[name] })),
    [],
  );

  const codexNames: readonly string[] = catalog?.voices ?? CODEX_VOICE_NAMES;
  const codexPickerOptions = useMemo<VoiceCatalogOption[]>(() => [
    { id: "", name: "ChatGPT", tone: catalog?.selected ? `Follows ${voiceLabel(catalog.selected)}` : "Account default" },
    ...codexNames.map((name) => ({ id: name, name: voiceLabel(name), tone: "Codex" })),
  ], [catalog?.selected, codexNames]);

  // Always show a saved explicit Codex voice in the 6-tile grid even if it sits
  // past the first 5 voices in the catalog.
  const codexVisibleVoices = useMemo<VoiceCatalogOption[]>(() => {
    const base = codexPickerOptions.slice(0, 6);
    if (!preferences.voiceExplicit) return base;
    if (base.some((item) => item.id === preferences.voice)) return base;
    const saved = codexPickerOptions.find((item) => item.id === preferences.voice)
      ?? { id: preferences.voice, name: voiceLabel(preferences.voice), tone: "Codex" };
    return [...base.slice(0, 5), saved];
  }, [codexPickerOptions, preferences.voice, preferences.voiceExplicit]);

  // Whether a call can start now. Nothing is said about setup before the
  // relevant sign-ins were read.
  const needsCodexCheck = !web && preferences.engine !== "daex";
  const callState = (() => {
    if (off) return "off" as const;
    if (resolveVoiceEngine(preferences.engine, { daexReady, codexReady: codexReady === true }).primary) return "ready" as const;
    if ((needsCodexCheck && codexReady === null) || (!daexStatus && daexStatusPending)) return "checking" as const;
    if (!daexStatus || daexStatus.unknown) return "unknown" as const;
    if (daexStatus.signedIn && daexStatus.eligible) {
      if (daexStatus.configured && daexStatus.capped) return "busy" as const;
      if (web && !daexStatus.configured) return "unavailable" as const;
    }
    if (daexStatus.signedIn && daexStatus.reason === "account_blocked") return "blocked" as const;
    return "setup" as const;
  })();
  const fact = {
    off: "Voice calls are off",
    ready: "Voice calls are on",
    checking: "Checking your plan…",
    unknown: "Couldn't check your plan",
    busy: "Voice calls are busy",
    unavailable: "Voice calls aren't available now",
    blocked: `${BRAND.NAME} voice is turned off`,
    setup: "Voice calls need setup",
  }[callState];

  // What a call uses now, or the one thing that is missing.
  const statusDisplay = ((): { text: string; showUpgrade: boolean } => {
    const say = (text: string, showUpgrade = false) => ({ text, showUpgrade });
    if (callState === "off") return say("Turn them on to talk live with any chat.");
    if (callState === "checking") return say(web || preferences.engine === "daex" ? "This takes a moment." : "Reading your plan and your ChatGPT sign-in.");
    if (!web && preferences.engine === "codex") {
      if (codexReady === false && daexReady) return say(`ChatGPT needs a Plus or Pro sign-in, so calls use ${ENGINE_LABELS.daex} for now.`);
      if (codexReady === false) return say("Sign in to ChatGPT Plus or Pro to start a call.");
      return say("Calls use your ChatGPT Plus or Pro sign-in.");
    }
    if (daexStatus?.hasByoKey) {
      return say(byoVerified === "gemini_only"
        ? "Calls use your Gemini key, but Google didn't confirm Gemini Live 1 for it."
        : "Calls use Gemini Live 1 with your Gemini key.");
    }
    if (daexStatus?.eligible && daexStatus.configured) {
      if (!daexStatus.capped) return say(`Calls use Gemini Live 1, included in your ${PLAN_LABELS[daexStatus.planId]} plan.`);
      return say(codexReady ? `${BRAND.NAME} voice is busy, so calls use ChatGPT (Codex) for now.` : "Try again later.");
    }
    if (!daexStatus || (daexStatus.unknown && !daexStatus.eligible)) {
      return say(codexReady
        ? `Calls use ChatGPT (Codex) until ${BRAND.NAME} can check your plan.`
        : `${BRAND.NAME} tries again by itself.`);
    }
    if (daexStatus?.signedIn && daexStatus.reason === "account_blocked") {
      if (web) return say(`${BRAND.NAME} Voice is turned off for this account. Contact support.`);
      return say(codexReady
        ? `${BRAND.NAME} Voice is turned off for this account. Calls use ChatGPT (Codex) for now.`
        : `${BRAND.NAME} Voice is turned off for this account. Contact support, or use ChatGPT or your own Gemini key.`);
    }
    if (isAuto && !daexStatus.eligible) {
      if (codexReady) return say("Calls use your ChatGPT sign-in, with no workspace lookups or preview watch.", daexStatus.signedIn);
      return daexStatus.signedIn
        ? say(`Sign in to ChatGPT Plus or Pro, add a Gemini key, or upgrade ${BRAND.NAME}.`, true)
        : say(`Sign in to a ${BRAND.NAME} account on a paid plan or to ChatGPT Plus or Pro, or add a Gemini key.`);
    }
    if (!daexStatus.signedIn) {
      if (web) return say(`${BRAND.NAME} voice needs a ${BRAND.NAME} account on a paid plan.`);
      return say(codexReady
        ? `${BRAND.NAME} voice needs a ${BRAND.NAME} account, so calls use ChatGPT (Codex) for now.`
        : `${BRAND.NAME} voice needs a ${BRAND.NAME} account on a paid plan, or your Gemini key.`);
    }
    if (!daexStatus.configured) {
      if (web) return say("Try again later.");
      return say(codexReady
        ? `${BRAND.NAME} voice isn't available now, so calls use ChatGPT (Codex).`
        : `${BRAND.NAME} voice isn't available now, so add a Gemini key or use ChatGPT (Codex).`);
    }
    if (web) return say("Voice calls come with Plus, Pro and Max.", true);
    return say(codexReady
      ? `Your plan has no ${BRAND.NAME} voice, so calls use ChatGPT (Codex) for now.`
      : "Upgrade to Plus, Pro or Max, or add a Gemini key.", true);
  })();

  const tuningSummary = [
    PERSONALITY_LABELS[preferences.personality],
    UPDATE_LABELS[preferences.updates],
    preferences.soundCues ? "Sound cues on" : "Sound cues muted",
    preferences.language.trim() ? preferences.language.trim() : null,
  ].filter(Boolean).join(" · ");

  const keyBusy = byoBusy !== "idle";
  const hasKey = Boolean(daexStatus?.hasByoKey);
  const showKeyInput = !hasKey || byoEditing;
  const keyValue = hasKey
    ? byoVerified === "live" ? "Verified" : "Saved"
    : !daexStatus && daexStatusPending ? "Checking…" : "Not set";

  const renderTile = ({
    id,
    name,
    tone,
    selected,
    sampleKey,
    onSelect,
    onPreview,
  }: {
    id: string;
    name: string;
    tone: string;
    selected: boolean;
    sampleKey: string;
    onSelect: () => void;
    onPreview: () => void;
  }) => {
    const playing = sampleVoiceKey === sampleKey && sampleState === "playing";
    return (
      <div key={id} className="ade-voice-tile" data-selected={selected}>
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          tabIndex={selected ? 0 : -1}
          disabled={off}
          className="ade-voice-tile-select"
          onClick={onSelect}
        >
          <span className="ade-voice-tile-name">{name}</span>
          <span className="ade-voice-tile-tone">{tone}</span>
        </button>
        {canPreviewVoice ? (
          <button
            type="button"
            className="ade-voice-tile-play"
            data-playing={playing}
            disabled={off}
            aria-label={playing ? `Stop ${name} preview` : voicePreviewLabel(name)}
            title={playing ? "Stop preview" : voicePreviewLabel(name)}
            onClick={onPreview}
          >
            <VoicePlayGlyph active={sampleVoiceKey === sampleKey} state={sampleState} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div id="voice-conversations" data-settings-anchor="voice-conversations">
        <SettingsLead
          window={<VoiceArt state={callState === "off" || callState === "ready" || callState === "setup" ? callState : "checking"} />}
          fact={fact}
          sub={statusDisplay.text}
          action={(
            <>
              {statusDisplay.showUpgrade ? (
                <button type="button" className="ade-modern-btn" onClick={() => openCloudPlanSettings()}>Upgrade</button>
              ) : null}
              <SettingsToggle
                label="Voice calls"
                checked={preferences.enabled}
                onChange={(enabled) => {
                  if (!enabled) stopSample();
                  update({ enabled });
                }}
              />
            </>
          )}
        />
      </div>

      <ModernSection
        group="Voice"
        title="Call voice"
        hint={off
          ? CALLS_OFF
          : !isDaex
            ? "Follows your ChatGPT voice until you pick one. ChatGPT voices have no preview."
            : canPreviewVoice
              ? "Press play to hear one."
              : web ? "Sign in on a paid plan to hear them." : "Sign in on a paid plan or add a Gemini key to hear them."}
        actions={(
          <AllVoicesPopover
            open={allVoicesOpen}
            disabled={off}
            onOpenChange={setAllVoicesOpen}
            engine={effectiveEngine}
            options={isDaex ? geminiPickerOptions : codexPickerOptions}
            selectedId={isDaex ? preferences.geminiVoice : (preferences.voiceExplicit ? preferences.voice : "")}
            canPreview={canPreviewVoice}
            sampleVoiceKey={sampleVoiceKey}
            sampleState={sampleState}
            onSelect={(id) => {
              if (isDaex) update({ geminiVoice: id as GeminiVoiceName });
              else update({ voice: id || DEFAULT_CODEX_VOICE_NAME, voiceExplicit: Boolean(id) });
            }}
            onPreview={(id) => {
              if (isDaex) void handleSampleVoice(id, "daex");
              else void handleSampleVoice(id || "default", "codex");
            }}
          />
        )}
      >
        <div
          className="ade-voice-grid"
          role="radiogroup"
          aria-label={isDaex ? "Gemini voices" : "ChatGPT voices"}
          data-dim={off ? "true" : undefined}
          title={off ? CALLS_OFF : undefined}
          onKeyDown={(event) => roveButtons(event, "radio")}
        >
          {isDaex
            ? visibleGeminiVoices.map((name) => renderTile({
              id: name,
              name,
              tone: GEMINI_VOICE_TONES[name],
              selected: preferences.geminiVoice === name,
              sampleKey: `daex:${name}`,
              onSelect: () => update({ geminiVoice: name }),
              onPreview: () => {
                void handleSampleVoice(name, "daex");
              },
            }))
            : codexVisibleVoices.map((item) => renderTile({
              id: item.id || "default",
              name: item.name,
              tone: item.tone,
              selected: item.id === ""
                ? !preferences.voiceExplicit
                : Boolean(preferences.voiceExplicit) && preferences.voice === item.id,
              sampleKey: `codex:${item.id || "default"}`,
              onSelect: () => update({ voice: item.id || DEFAULT_CODEX_VOICE_NAME, voiceExplicit: Boolean(item.id) }),
              onPreview: () => {
                void handleSampleVoice(item.id || "default", "codex");
              },
            }))}
        </div>
        {sampleError ? (
          <Banner
            layout="inline"
            model={{
              id: "daex-voice-sample-error",
              tone: "error",
              title: "Couldn't play voice preview",
              detail: sampleError,
              dismiss: { onDismiss: clearSampleError },
              report: { surface: "daex_voice_sample", technicalDetail: sampleError },
            }}
          />
        ) : null}
      </ModernSection>

      {dictation}

      <SettingsMore>
        {web ? null : (
          <SettingsMoreRow title="Who runs the call" value={ENGINE_LABELS[preferences.engine]}>
            <ModernRows>
              <ModernRow
                title={ENGINE_LABELS[preferences.engine]}
                hint={off ? CALLS_OFF : ENGINE_HINTS[preferences.engine]}
                control={(
                  <SettingsSegmented
                    ariaLabel="Who runs the call"
                    value={preferences.engine}
                    options={ENGINE_OPTIONS}
                    disabled={off}
                    onChange={(engine) => {
                      stopSample();
                      setAllVoicesOpen(false);
                      setByoError(null);
                      clearSampleError();
                      update({ engine, engineExplicit: true });
                    }}
                  />
                )}
              />
            </ModernRows>
          </SettingsMoreRow>
        )}

        {web ? null : (
          <SettingsMoreRow title="Gemini API key" value={keyValue}>
            <div className="ade-voice-key-body">
              <p className="ade-modern-muted">
                {off && !hasKey
                  ? CALLS_OFF
                  : hasKey && !byoEditing
                    ? <><span className="ade-modern-code">{daexStatus?.byoKeyHint ?? "Saved"}</span> is saved in this computer's credential store. Calls use it when {ENGINE_LABELS.daex} runs them.</>
                    : `Optional. Google checks the key before ${BRAND.NAME} saves it in this computer's credential store.`}
              </p>
              {showKeyInput ? (
                <>
                  <div className="ade-voice-key-row">
                    <input
                      type="password"
                      value={byoDraft}
                      onChange={(event) => {
                        setByoDraft(event.target.value);
                        setByoError(null);
                      }}
                      placeholder="AIza…"
                      aria-label="Gemini API key for voice calls"
                      disabled={off}
                      autoComplete="off"
                      spellCheck={false}
                      className="ade-modern-field ade-voice-key-input"
                      data-mono="true"
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleSaveByoKey();
                      }}
                    />
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-tone="primary"
                      disabled={off || keyBusy || byoDraft.trim().length < 10}
                      onClick={() => void handleSaveByoKey()}
                    >
                      {byoBusy === "saving" ? (
                        <>
                          <SpinnerGap size={12} className="animate-spin motion-reduce:animate-none" />
                          Verifying…
                        </>
                      ) : (
                        "Verify & save"
                      )}
                    </button>
                    {byoEditing ? (
                      <button
                        type="button"
                        className="ade-modern-btn"
                        data-variant="ghost"
                        disabled={keyBusy}
                        onClick={() => {
                          setByoEditing(false);
                          setByoDraft("");
                          setByoError(null);
                        }}
                      >
                        Cancel
                      </button>
                    ) : null}
                  </div>
                  {byoError ? <div className="ade-voice-error" role="alert">{byoError}</div> : null}
                </>
              ) : (
                <>
                  <div className="ade-voice-key-row">
                    {byoVerified !== "none" ? (
                      <span className="kit-tag ade-voice-verified" data-tone={byoVerified === "live" ? "ok" : "warn"}>
                        <Check size={10} weight="bold" style={{ marginRight: 4 }} />
                        {byoVerified === "live" ? "Verified" : "Key valid"}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      disabled={off || keyBusy}
                      title={off ? CALLS_OFF : undefined}
                      onClick={() => void handleVerifySavedKey()}
                    >
                      {byoBusy === "verifying" ? (
                        <>
                          <SpinnerGap size={11} className="animate-spin motion-reduce:animate-none" />
                          Testing…
                        </>
                      ) : (
                        "Test key"
                      )}
                    </button>
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      disabled={off || keyBusy}
                      title={off ? CALLS_OFF : undefined}
                      onClick={() => {
                        setByoEditing(true);
                        setByoError(null);
                      }}
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-size="sm"
                      data-tone="danger"
                      disabled={keyBusy}
                      onClick={() => void handleRemoveByoKey()}
                    >
                      {byoBusy === "removing" ? "Removing…" : "Remove"}
                    </button>
                  </div>
                  {byoError ? (
                    <Banner
                      layout="inline"
                      model={{
                        id: "daex-voice-byo-error",
                        tone: "error",
                        title: "Gemini API key check failed",
                        detail: byoError,
                        dismiss: { onDismiss: () => setByoError(null) },
                        report: { surface: "daex_voice_byo_key", technicalDetail: byoError },
                      }}
                    />
                  ) : null}
                </>
              )}
            </div>
          </SettingsMoreRow>
        )}

        <SettingsMoreRow title="Style and behavior" value={tuningSummary}>
          <ModernRows>
            <ModernRow
              title="Personality"
              hint={off ? CALLS_OFF : PERSONALITY_HINTS[preferences.personality]}
              control={(
                <SettingsSegmented
                  ariaLabel="Voice personality"
                  value={preferences.personality}
                  options={PERSONALITY_OPTIONS}
                  disabled={off}
                  onChange={(personality) => update({ personality })}
                />
              )}
            >
              {preferences.personality === "custom" ? (
                <DraftTextField
                  value={preferences.customPersonality}
                  onCommit={(customPersonality) => update({ customPersonality })}
                  placeholder="For example: dry British humour, short answers"
                  ariaLabel="Custom voice personality"
                  disabled={off}
                />
              ) : null}
            </ModernRow>
            <ModernRow
              title="Progress updates"
              hint={off ? CALLS_OFF : UPDATE_HINTS[preferences.updates]}
              control={(
                <SettingsSegmented
                  ariaLabel="Progress updates"
                  value={preferences.updates}
                  options={UPDATE_OPTIONS}
                  disabled={off}
                  onChange={(updates) => update({ updates })}
                />
              )}
            />
            <ModernRow
              title="Sound cues"
              hint={off ? CALLS_OFF : "Quiet chimes when a call connects, looks something up or ends."}
              control={(
                <SettingsToggle
                  label="Sound cues"
                  checked={preferences.soundCues}
                  disabled={off}
                  onChange={(soundCues) => update({ soundCues })}
                />
              )}
            />
            <ModernRow
              title="Call me"
              hint={off ? CALLS_OFF : "The name the voice uses for you."}
              control={(
                <DraftTextField
                  value={preferences.preferredName}
                  onCommit={(preferredName) => update({ preferredName })}
                  placeholder="Your name"
                  ariaLabel="What voice calls you"
                  disabled={off}
                  width={180}
                />
              )}
            />
            <ModernRow
              title="Language"
              hint={off ? CALLS_OFF : "Leave it empty to answer in the language you speak."}
              control={(
                <DraftTextField
                  value={preferences.language}
                  onCommit={(language) => update({ language })}
                  placeholder="Auto-detect"
                  ariaLabel="Voice language"
                  disabled={off}
                  width={180}
                />
              )}
            />
          </ModernRows>
        </SettingsMoreRow>

        {moreLines}
      </SettingsMore>
    </>
  );
}

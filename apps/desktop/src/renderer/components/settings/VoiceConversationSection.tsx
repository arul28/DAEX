import { BRAND } from "../../../shared/brand";
import { isWebClientMode } from "../../lib/webClientMode";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaretRight, Check, SpinnerGap } from "@phosphor-icons/react";
import { selectActiveProjectRoot, useAppStore } from "../../state/appStore";
import {
  CODEX_VOICE_NAMES,
  DEFAULT_CODEX_VOICE_NAME,
  GEMINI_VOICE_NAMES,
  codexPlanIncludesVoice,
  type CodexVoiceCatalog,
  type CodexVoicePersonality,
  type CodexVoiceUpdateLevel,
  type GeminiVoiceName,
  type VoiceEngine,
  type VoiceEnginePreference,
} from "../../../shared/codexVoice";
import type { AiSettingsStatus } from "../../../shared/types";
import {
  AI_STATUS_CACHE_INVALIDATED_EVENT,
  AI_STATUS_CACHE_UPDATED_EVENT,
  aiStatusRootMatches,
  aiStatusUpdatedRoot,
  getAiStatusCached,
  peekAiStatusCached,
  type AiStatusCacheInvalidatedEventDetail,
} from "../../lib/aiDiscoveryCache";
import {
  beginDaexVoiceByoVerification,
  isDaexVoiceReady,
  patchDaexVoiceByoStatus,
  setDaexVoiceByoVerification,
  useDaexVoiceByoVerification,
  useDaexVoiceStatus,
  useDaexVoiceStatusPending,
} from "../../lib/daexVoiceStatusCache";
import { openCloudPlanSettings } from "../remoteTargets/openCloudPlanSettings";
import { Banner } from "../ui/notice";
import {
  ModernRow,
  ModernRows,
  roveButtons,
  SettingsTextField,
  SettingsToggle,
  type SegmentedOption,
} from "./primitives";
import {
  AllVoicesPopover,
  useVoiceSamplePreview,
  VoicePlayGlyph,
  type VoiceCatalogOption,
} from "./VoiceSampleAndPicker";

const ENGINE_OPTIONS: readonly SegmentedOption<VoiceEnginePreference>[] = [
  {
    value: "auto",
    label: "Auto",
    hint: "Uses DAEX (Gemini Live 1) on paid plans or with a Gemini key, and your ChatGPT sub on Free",
  },
  {
    value: "daex",
    label: "DAEX (Gemini)",
    hint: "Gemini Live 1 — fast workspace lookups, UI control, and live preview watch",
  },
  {
    value: "codex",
    label: "ChatGPT (Codex)",
    hint: "GPT-Live-1.2 via your signed-in ChatGPT Plus or Pro account ($0 DAEX usage)",
  },
];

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

/** A text field that saves on blur, so each keystroke does not write the preference. */
function DraftTextField({
  value,
  onCommit,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onCommit: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <SettingsTextField
      value={draft}
      onChange={setDraft}
      onBlur={() => {
        if (draft.trim() !== value) onCommit(draft);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
    />
  );
}

/** A sentence-case segmented radio strip in the surface-kit style. */
function SegRadio<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
}: {
  ariaLabel: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      className="kit-seg"
      data-case="sentence"
      role="radiogroup"
      aria-label={ariaLabel}
      style={{ flexWrap: "wrap" }}
      onKeyDown={(event) => roveButtons(event, "radio")}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          title={option.hint}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Settings → Voice → Voice calls: the master switch, engine and live status,
 * the Gemini key with live verification, a curated voice grid (plus every
 * Gemini Live / Codex voice in a portaled, never-clipped picker with previews),
 * and a collapsible Style & behavior group.
 */
export function VoiceConversationSection() {
  const web = isWebClientMode();
  const saved = useAppStore((s) => s.codexVoice);
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const projectBindingKey = projectBinding?.key ?? null;
  const projectBindingRef = useRef(projectBinding);
  projectBindingRef.current = projectBinding;
  const preferences = web ? { ...saved, engine: "daex" as const } : saved;
  const update = useAppStore((s) => s.setCodexVoicePreferences);
  const daexStatus = useDaexVoiceStatus(true);
  const daexStatusPending = useDaexVoiceStatusPending();
  const [aiStatus, setAiStatus] = useState<AiSettingsStatus | null>(() => (
    web ? null : peekAiStatusCached(projectRoot, projectBinding)
  ));

  useEffect(() => {
    if (web) return;
    let disposed = false;
    let reqSeq = 0;
    const pin = projectBindingRef.current;
    setAiStatus(peekAiStatusCached(projectRoot, pin));
    const refresh = (revalidate = false) => {
      const seq = ++reqSeq;
      void getAiStatusCached({ projectRoot, pin, ...(revalidate ? { revalidate: true } : {}) }).then((next) => {
        if (!disposed && seq === reqSeq) setAiStatus(peekAiStatusCached(projectRoot, pin) ?? next);
      }).catch(() => undefined);
    };
    refresh(false);
    const onUpdated = (event: Event) => {
      if (!aiStatusRootMatches(aiStatusUpdatedRoot(event), projectRoot)) return;
      const latest = peekAiStatusCached(projectRoot, pin);
      if (latest && !disposed) {
        reqSeq += 1;
        setAiStatus(latest);
      }
    };
    const onInvalidated = (event: Event) => {
      const detail = (event as CustomEvent<AiStatusCacheInvalidatedEventDetail | undefined>).detail;
      if (detail && !detail.allProjects && !aiStatusRootMatches(detail.projectRoot, projectRoot)) return;
      refresh(false);
    };
    const onFocus = () => { refresh(true); };
    window.addEventListener(AI_STATUS_CACHE_UPDATED_EVENT, onUpdated);
    window.addEventListener(AI_STATUS_CACHE_INVALIDATED_EVENT, onInvalidated);
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener(AI_STATUS_CACHE_UPDATED_EVENT, onUpdated);
      window.removeEventListener(AI_STATUS_CACHE_INVALIDATED_EVENT, onInvalidated);
      window.removeEventListener("focus", onFocus);
    };
  }, [projectBindingKey, projectRoot, web]);

  const codexAccount = aiStatus?.providerConnections?.codex;
  const codexReady = Boolean(
    !web
    && aiStatus?.availableProviders.codex === true
    && (!codexAccount || (codexAccount.authAvailable && (!codexAccount.signInState || codexAccount.signInState === "signed-in")))
    && codexPlanIncludesVoice(codexAccount?.accountPlan),
  );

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

  const [tuningOpen, setTuningOpen] = useState(false);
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
  }, [preferences.engine, stopSample]);

  const daexReady = isDaexVoiceReady(daexStatus);
  const isAuto = !web && preferences.engine === "auto";
  const effectiveEngine: VoiceEngine = web
    ? "daex"
    : preferences.engine === "auto"
      ? (daexReady ? "daex" : "codex")
      : preferences.engine;
  const isDaex = effectiveEngine === "daex";
  const showGeminiKeyRow = !web && (preferences.engine === "daex" || preferences.engine === "auto");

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
        setByoError(error instanceof Error ? error.message : "Could not verify Gemini API key.");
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
      setByoError(error instanceof Error ? error.message : "Could not verify Gemini API key.");
    } finally {
      byoInFlightRef.current = false;
      if (mountedRef.current) setByoBusy("idle");
    }
  }, [daexStatus?.byoKeyHint]);

  const handleRemoveByoKey = useCallback(async () => {
    if (byoInFlightRef.current) return;
    byoInFlightRef.current = true;
    setByoBusy("removing");
    setByoError(null);
    try {
      const removed = await window.ade.voice?.removeByoKey();
      if (removed) patchDaexVoiceByoStatus(removed, "none");
      if (mountedRef.current) setByoEditing(false);
    } catch (error) {
      if (mountedRef.current) {
        setByoError(error instanceof Error ? error.message : "Could not remove Gemini API key.");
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

  const statusDisplay = (() => {
    if (!web && preferences.engine === "codex") {
      return {
        tone: "neutral" as const,
        text: "GPT-Live-1.2 via your ChatGPT Plus or Pro sign-in · Chat handoff only (no workspace lookups or preview watch)",
        showUpgrade: false,
      };
    }
    // No advice to sign in or upgrade before the plan is known.
    if (!daexStatus && daexStatusPending) return { tone: "neutral" as const, text: "Checking your plan…", showUpgrade: false };
    if (daexStatus?.hasByoKey) {
      if (byoVerified === "gemini_only") {
        return {
          tone: "amber" as const,
          text: isAuto ? "Auto · Gemini key verified · Live 1 unconfirmed" : "Gemini key verified · Live 1 unconfirmed",
          showUpgrade: false,
        };
      }
      return {
        tone: "ready" as const,
        text: byoVerified === "live"
          ? `${isAuto ? "Auto · " : ""}Ready · Gemini key verified · Live 1`
          : `${isAuto ? "Auto · " : ""}Ready on your Gemini key · Live 1`,
        showUpgrade: false,
      };
    }
    if (daexStatus?.eligible && daexStatus?.configured) {
      if (daexStatus.capped) {
        return {
          tone: "amber" as const,
          text: web ? "Temporarily busy. Try again later." : "Temporarily busy — uses ChatGPT (Codex) or your Gemini key",
          showUpgrade: false,
        };
      }
      return {
        tone: "ready" as const,
        text: `${isAuto ? "Auto · " : ""}Included on ${PLAN_LABELS[daexStatus.planId]} · Gemini Live 1`,
        showUpgrade: false,
      };
    }
    if (isAuto) {
      if (codexReady) {
        return {
          tone: "ready" as const,
          text: "Auto · Uses your ChatGPT sub (GPT-Live-1.2) on Free — upgrade or add a Gemini key for workspace tools & preview watch",
          showUpgrade: Boolean(daexStatus?.signedIn),
        };
      }
      return {
        tone: "neutral" as const,
        text: "Auto · Sign in with ChatGPT Plus/Pro (Codex), add a Gemini key, or upgrade DAEX to start voice calls",
        showUpgrade: Boolean(daexStatus?.signedIn),
      };
    }
    if (daexStatus && !daexStatus.signedIn) {
      return {
        tone: "neutral" as const,
        text: web ? "Sign in on a paid plan" : "Sign in on a paid plan, or add a Gemini key",
        showUpgrade: false,
      };
    }
    if (daexStatus && daexStatus.signedIn && !daexStatus.configured) {
      return {
        tone: "amber" as const,
        text: web ? "Voice is currently unavailable" : "Server not live yet — add a Gemini key or switch to ChatGPT (Codex)",
        showUpgrade: false,
      };
    }
    return {
      tone: "neutral" as const,
      text: web ? "Included on Plus, Pro, and Max" : "Included on Plus, Pro, and Max — or add a Gemini key",
      showUpgrade: true,
    };
  })();

  const tuningSummary = [
    PERSONALITY_LABELS[preferences.personality],
    UPDATE_LABELS[preferences.updates],
    preferences.soundCues ? "Sound cues on" : "Sound cues muted",
    preferences.language.trim() ? preferences.language.trim() : null,
  ].filter(Boolean).join(" · ");

  const keyBusy = byoBusy !== "idle";
  const showKeyInput = showGeminiKeyRow && (!daexStatus?.hasByoKey || byoEditing);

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
            aria-label={playing ? `Stop ${name} preview` : `Preview ${name}`}
            title={playing ? "Stop preview" : `Preview ${name}`}
            onClick={onPreview}
          >
            <VoicePlayGlyph active={sampleVoiceKey === sampleKey} state={sampleState} />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <section data-settings-group="Voice" className="ade-voice-section">
      <p className="ade-voice-lede">Talk live with any chat. Quick workspace lookups stay off your main thread.</p>
      <ModernRows>
        <ModernRow
          title="Voice button in chats"
          hint="Start a live call from any chat's composer."
          control={(
            <SettingsToggle
              label="Show the voice button in chats"
              checked={preferences.enabled}
              onChange={(enabled) => {
                if (!enabled) stopSample();
                update({ enabled });
              }}
            />
          )}
        />

        <div
          className="ade-voice-collapse"
          data-open={preferences.enabled}
          aria-hidden={!preferences.enabled}
          ref={(el) => { if (el) el.inert = !preferences.enabled; }}
        >
          <div className="ade-voice-collapse-inner">
            <ModernRow
              title="Backend"
              hint={(
                <span className="ade-voice-status">
                  <span className="ade-voice-status-dot" data-tone={statusDisplay.tone} aria-hidden />
                  <span>{statusDisplay.text}</span>
                  {statusDisplay.showUpgrade ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-variant="link"
                      onClick={() => openCloudPlanSettings()}
                    >
                      Upgrade
                    </button>
                  ) : null}
                </span>
              )}
              control={web ? <span>{BRAND.NAME} Voice</span> : (
                <SegRadio
                  ariaLabel="DAEX Voice backend"
                  value={preferences.engine}
                  options={ENGINE_OPTIONS}
                  onChange={(engine) => {
                    stopSample();
                    setAllVoicesOpen(false);
                    setByoError(null);
                    clearSampleError();
                    update({ engine });
                  }}
                />
              )}
            />

            {showGeminiKeyRow ? (
              <ModernRow
                title="Gemini API key"
                hint={
                  daexStatus?.hasByoKey && !byoEditing ? (
                    <span className="ade-voice-status">
                      <span className="ade-modern-code">{daexStatus.byoKeyHint ?? "Saved"}</span>
                      <span>Saved in your OS credential store</span>
                    </span>
                  ) : (
                    "Optional. Stored in macOS Keychain, Windows DPAPI, or Linux keyring and verified with Google before saving."
                  )
                }
                control={
                  daexStatus?.hasByoKey && !byoEditing ? (
                    <>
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
                        disabled={keyBusy}
                        onClick={() => void handleVerifySavedKey()}
                      >
                        {byoBusy === "verifying" ? (
                          <>
                            <SpinnerGap size={11} className="animate-spin" />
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
                        disabled={keyBusy}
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
                    </>
                  ) : null
                }
              >
                {showKeyInput || byoError ? (
                  <div className="ade-voice-key-body">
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
                            aria-label="Gemini API key for DAEX Voice"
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
                            disabled={keyBusy || byoDraft.trim().length < 10}
                            onClick={() => void handleSaveByoKey()}
                          >
                            {byoBusy === "saving" ? (
                              <>
                                <SpinnerGap size={12} className="animate-spin" />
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
                    ) : byoError ? (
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
                  </div>
                ) : null}
              </ModernRow>
            ) : null}

            <ModernRow
              title="Voice"
              hint={
                isDaex
                  ? (canPreviewVoice
                    ? "Pick a voice. Press play to hear it."
                    : web ? "Sign in on a paid plan to preview voices." : "Pick a voice. Sign in on a paid plan or add a Gemini key to preview voices.")
                  : "Uses your ChatGPT voice unless you pick one. Voice previews aren't available on the ChatGPT backend."
              }
              control={(
                <AllVoicesPopover
                  open={allVoicesOpen}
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
                aria-label={isDaex ? "DAEX Voice (Gemini)" : "DAEX Voice (ChatGPT)"}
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
                <div style={{ marginTop: 8 }}>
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
                </div>
              ) : null}
            </ModernRow>

            <button
              type="button"
              className="ade-voice-disclosure"
              aria-expanded={tuningOpen}
              onClick={() => setTuningOpen((open) => !open)}
            >
              <span className="ade-voice-disclosure-title">
                <CaretRight size={11} weight="bold" className="ade-voice-disclosure-chevron" />
                Style & behavior
              </span>
              <span className="ade-voice-disclosure-summary">{tuningSummary}</span>
            </button>

            <div
              className="ade-voice-collapse"
              data-open={tuningOpen}
              aria-hidden={!tuningOpen}
              ref={(el) => { if (el) el.inert = !tuningOpen; }}
            >
              <div className="ade-voice-collapse-inner">
                <div className="ade-voice-tuning">
                  <div className="ade-voice-tuning-row">
                    <div>
                      <div className="ade-ap-rowtitle">Personality</div>
                      <div className="ade-ap-rowhint">How the voice talks to you.</div>
                    </div>
                    <SegRadio
                      ariaLabel="Voice personality"
                      value={preferences.personality}
                      options={PERSONALITY_OPTIONS}
                      onChange={(personality) => update({ personality })}
                    />
                  </div>
                  {preferences.personality === "custom" ? (
                    <DraftTextField
                      value={preferences.customPersonality}
                      onCommit={(customPersonality) => update({ customPersonality })}
                      placeholder="For example: dry British humour, short answers"
                      ariaLabel="Custom voice personality"
                    />
                  ) : null}
                  <div className="ade-voice-tuning-row">
                    <div>
                      <div className="ade-ap-rowtitle">Progress updates</div>
                      <div className="ade-ap-rowhint">How often it reports while the agent works.</div>
                    </div>
                    <SegRadio
                      ariaLabel="Progress updates"
                      value={preferences.updates}
                      options={UPDATE_OPTIONS}
                      onChange={(updates) => update({ updates })}
                    />
                  </div>
                  <div className="ade-voice-tuning-row">
                    <div>
                      <div className="ade-ap-rowtitle">Sound cues</div>
                      <div className="ade-ap-rowhint">Subtle chimes on connect, lookup, and hang up.</div>
                    </div>
                    <SettingsToggle
                      label="Play subtle voice sound cues"
                      checked={preferences.soundCues}
                      onChange={(soundCues) => update({ soundCues })}
                    />
                  </div>
                  <div className="ade-voice-fields">
                    <label className="ade-ap-field">
                      <span className="ade-voice-field-label">Call me</span>
                      <DraftTextField
                        value={preferences.preferredName}
                        onCommit={(preferredName) => update({ preferredName })}
                        placeholder="Your name"
                        ariaLabel="What voice calls you"
                      />
                    </label>
                    <label className="ade-ap-field">
                      <span className="ade-voice-field-label">Language</span>
                      <DraftTextField
                        value={preferences.language}
                        onCommit={(language) => update({ language })}
                        placeholder="Auto-detect"
                        ariaLabel="Voice language"
                      />
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </ModernRows>
    </section>
  );
}

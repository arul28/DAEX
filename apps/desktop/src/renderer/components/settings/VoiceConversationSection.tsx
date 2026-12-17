import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  CaretDown,
  CaretRight,
  Check,
  MagnifyingGlass,
  Play,
  SpinnerGap,
} from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { useAppStore } from "../../state/appStore";
import {
  CODEX_VOICE_NAMES,
  DEFAULT_CODEX_VOICE_NAME,
  GEMINI_VOICE_NAMES,
  type CodexVoiceCatalog,
  type CodexVoicePersonality,
  type CodexVoiceUpdateLevel,
  type GeminiVoiceName,
  type VoiceEngine,
} from "../../../shared/codexVoice";
import { invalidateDaexVoiceStatus, useDaexVoiceStatus } from "../../lib/daexVoiceStatusCache";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import {
  ModernRow,
  ModernRows,
  SettingsTextField,
  SettingsToggle,
  type SegmentedOption,
} from "./primitives";

const ENGINE_OPTIONS: readonly SegmentedOption<VoiceEngine>[] = [
  { value: "daex", label: "DAEX Voice", hint: "Gemini Live 1 with fast workspace lookups and surface eyes" },
  { value: "codex", label: "Codex", hint: "Uses your signed-in ChatGPT Plus or Pro account" },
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
        if (event.key === "Enter") (event.currentTarget as HTMLInputElement).blur();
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
    <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label={ariaLabel} style={{ flexWrap: "wrap" }}>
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
 * Gemini Live voice in a portaled, never-clipped picker with inline previews),
 * and a collapsible Style & behavior group.
 */
export function VoiceConversationSection() {
  const navigate = useNavigate();
  const preferences = useAppStore((s) => s.codexVoice);
  const update = useAppStore((s) => s.setCodexVoicePreferences);
  const daexStatus = useDaexVoiceStatus(true);

  const [catalog, setCatalog] = useState<CodexVoiceCatalog | null>(null);
  const [byoEditing, setByoEditing] = useState(false);
  const [byoDraft, setByoDraft] = useState("");
  const [byoBusy, setByoBusy] = useState<"idle" | "saving" | "verifying" | "removing">("idle");
  const [byoVerified, setByoVerified] = useState(false);
  const [byoError, setByoError] = useState<string | null>(null);

  const [tuningOpen, setTuningOpen] = useState(false);
  const [allVoicesOpen, setAllVoicesOpen] = useState(false);
  const [voiceQuery, setVoiceQuery] = useState("");
  const portalContainer = usePortalContainer();

  // Per-voice preview playback with generation guard so rapid clicks never race.
  const [sampleVoiceKey, setSampleVoiceKey] = useState<string | null>(null);
  const [sampleState, setSampleState] = useState<"idle" | "loading" | "playing">("idle");
  const [sampleError, setSampleError] = useState<string | null>(null);
  const sampleAudioRef = useRef<HTMLAudioElement | null>(null);
  const sampleReqSeqRef = useRef(0);

  const stopSample = useCallback(() => {
    sampleReqSeqRef.current += 1;
    if (sampleAudioRef.current) {
      sampleAudioRef.current.pause();
      sampleAudioRef.current.src = "";
      sampleAudioRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore synthesis cancel errors.
      }
    }
    setSampleVoiceKey(null);
    setSampleState("idle");
  }, []);

  useEffect(() => () => stopSample(), [stopSample]);

  // Fetch Codex voice catalog when Codex engine is active.
  useEffect(() => {
    if (!preferences.enabled || preferences.engine !== "codex") return;
    let stale = false;
    void window.ade.agentChat.codex.listVoices?.().then((result) => {
      if (!stale) setCatalog(result);
    }).catch((error) => console.warn("[codex-voice] Using built-in voices", error));
    return () => { stale = true; };
  }, [preferences.enabled, preferences.engine]);

  // Quietly warm the disk/memory cache for the active Gemini voice when ready
  // so clicking its play button is instant.
  const canUseDaexSample = Boolean(
    window.ade?.voice?.sample
    && (daexStatus?.hasByoKey || (daexStatus?.eligible && daexStatus?.configured)),
  );
  useEffect(() => {
    if (!preferences.enabled || preferences.engine !== "daex" || !canUseDaexSample) return;
    void window.ade?.voice?.sample(preferences.geminiVoice).catch(() => {});
  }, [canUseDaexSample, preferences.enabled, preferences.engine, preferences.geminiVoice]);

  const handleSaveByoKey = useCallback(async () => {
    const trimmed = byoDraft.trim();
    if (!trimmed) return;
    setByoBusy("saving");
    setByoError(null);
    setByoVerified(false);
    try {
      await window.ade.voice?.saveByoKey(trimmed);
      setByoDraft("");
      setByoEditing(false);
      setByoVerified(true);
      invalidateDaexVoiceStatus();
    } catch (error) {
      setByoError(error instanceof Error ? error.message : "Could not verify Gemini API key.");
    } finally {
      setByoBusy("idle");
    }
  }, [byoDraft]);

  const handleVerifySavedKey = useCallback(async () => {
    if (!window.ade?.voice?.verifyByoKey) return;
    setByoBusy("verifying");
    setByoError(null);
    setByoVerified(false);
    try {
      const res = await window.ade.voice.verifyByoKey();
      if (res.ok) {
        setByoVerified(true);
      } else {
        setByoError(res.message);
      }
    } catch (error) {
      setByoError(error instanceof Error ? error.message : "Could not verify Gemini API key.");
    } finally {
      setByoBusy("idle");
    }
  }, []);

  const handleRemoveByoKey = useCallback(async () => {
    setByoBusy("removing");
    setByoError(null);
    setByoVerified(false);
    try {
      await window.ade.voice?.removeByoKey();
      setByoEditing(false);
      invalidateDaexVoiceStatus();
    } catch (error) {
      setByoError(error instanceof Error ? error.message : "Could not remove Gemini API key.");
    } finally {
      setByoBusy("idle");
    }
  }, []);

  const handleSampleVoice = useCallback(async (targetVoice: string, engine: VoiceEngine) => {
    const key = `${engine}:${targetVoice}`;
    if (sampleVoiceKey === key && (sampleState === "loading" || sampleState === "playing")) {
      stopSample();
      return;
    }
    stopSample();
    const seq = sampleReqSeqRef.current;
    setSampleError(null);
    setSampleVoiceKey(key);

    if (engine === "daex" && window.ade?.voice?.sample && canUseDaexSample) {
      setSampleState("loading");
      try {
        const res = await window.ade.voice.sample(targetVoice);
        if (sampleReqSeqRef.current !== seq) return;
        const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
        sampleAudioRef.current = audio;
        audio.onended = () => {
          if (sampleReqSeqRef.current === seq) {
            sampleAudioRef.current = null;
            setSampleVoiceKey(null);
            setSampleState("idle");
          }
        };
        audio.onerror = () => {
          if (sampleReqSeqRef.current === seq) {
            sampleAudioRef.current = null;
            setSampleVoiceKey(null);
            setSampleState("idle");
            setSampleError("Could not play voice preview.");
          }
        };
        setSampleState("playing");
        await audio.play();
        return;
      } catch (error) {
        if (sampleReqSeqRef.current !== seq) return;
        setSampleVoiceKey(null);
        setSampleState("idle");
        setSampleError(error instanceof Error ? error.message : "Voice preview unavailable.");
        return;
      }
    }

    // Instant local browser fallback when Codex is chosen or DAEX Voice isn't ready yet.
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      const utter = new SpeechSynthesisUtterance(
        `Hey${preferences.preferredName ? ` ${preferences.preferredName}` : ""}, ready whenever you are.`,
      );
      utter.onend = () => {
        if (sampleReqSeqRef.current === seq) {
          setSampleVoiceKey(null);
          setSampleState("idle");
        }
      };
      utter.onerror = () => {
        if (sampleReqSeqRef.current === seq) {
          setSampleVoiceKey(null);
          setSampleState("idle");
        }
      };
      setSampleState("playing");
      window.speechSynthesis.speak(utter);
    } else {
      setSampleVoiceKey(null);
      setSampleState("idle");
      setSampleError("Voice preview isn't available on this platform.");
    }
  }, [canUseDaexSample, preferences.preferredName, sampleState, sampleVoiceKey, stopSample]);

  const isDaex = preferences.engine === "daex";

  // Keep the 6-tile curated grid tidy: always show the user's selected voice
  // even if they picked one of the other 24 catalog voices!
  const visibleGeminiVoices = useMemo<GeminiVoiceName[]>(() => {
    const selected = preferences.geminiVoice;
    if (FEATURED_GEMINI_VOICES.includes(selected)) {
      return [...FEATURED_GEMINI_VOICES];
    }
    return [...FEATURED_GEMINI_VOICES.slice(0, 5), selected];
  }, [preferences.geminiVoice]);

  const filteredGeminiVoices = useMemo(() => {
    const q = voiceQuery.trim().toLowerCase();
    if (!q) return [...GEMINI_VOICE_NAMES];
    return GEMINI_VOICE_NAMES.filter((name) =>
      name.toLowerCase().includes(q) || GEMINI_VOICE_TONES[name].toLowerCase().includes(q),
    );
  }, [voiceQuery]);

  const codexNames: readonly string[] = catalog?.voices ?? CODEX_VOICE_NAMES;
  const codexVisibleVoices = useMemo(() => {
    const base = [
      { id: "", name: "ChatGPT", tone: catalog?.selected ? `Follows ${voiceLabel(catalog.selected)}` : "Account default" },
      ...codexNames.slice(0, 5).map((name) => ({ id: name, name: voiceLabel(name), tone: "Codex" })),
    ];
    return base.slice(0, 6);
  }, [catalog?.selected, codexNames]);

  const statusDisplay = (() => {
    if (!isDaex) {
      return {
        tone: "neutral" as const,
        text: "Uses your ChatGPT Plus or Pro sign-in",
        showUpgrade: false,
      };
    }
    if (daexStatus?.hasByoKey) {
      return {
        tone: "ready" as const,
        text: byoVerified ? "Ready · Gemini key verified · Live 1" : "Ready on your Gemini key · Live 1",
        showUpgrade: false,
      };
    }
    if (daexStatus?.eligible && daexStatus?.configured) {
      if (daexStatus.capped) {
        return {
          tone: "amber" as const,
          text: "Temporarily busy — falls back to Codex or your key",
          showUpgrade: false,
        };
      }
      return {
        tone: "ready" as const,
        text: `Included on ${PLAN_LABELS[daexStatus.planId]} · Live 1`,
        showUpgrade: false,
      };
    }
    if (daexStatus && !daexStatus.signedIn) {
      return {
        tone: "neutral" as const,
        text: "Sign in on a paid plan, or add a Gemini key",
        showUpgrade: false,
      };
    }
    if (daexStatus && daexStatus.signedIn && !daexStatus.configured) {
      return {
        tone: "amber" as const,
        text: "Server not live yet — add a Gemini key or switch to Codex",
        showUpgrade: false,
      };
    }
    return {
      tone: "neutral" as const,
      text: "Included on Plus, Pro, and Max — or add a Gemini key",
      showUpgrade: true,
    };
  })();

  const tuningSummary = [
    PERSONALITY_LABELS[preferences.personality],
    UPDATE_LABELS[preferences.updates],
    preferences.soundCues ? "Sound cues on" : "Sound cues muted",
    preferences.language.trim() ? preferences.language.trim() : null,
  ].filter(Boolean).join(" · ");

  const renderPlayGlyph = (key: string) => {
    const active = sampleVoiceKey === key;
    if (active && sampleState === "loading") {
      return <SpinnerGap size={11} className="animate-spin" />;
    }
    if (active && sampleState === "playing") {
      return (
        <span className="ade-voice-eq" aria-hidden>
          <span />
          <span />
          <span />
        </span>
      );
    }
    return <Play size={10} weight="fill" style={{ marginLeft: 1 }} />;
  };

  const keyBusy = byoBusy !== "idle";
  const showKeyInput = isDaex && (!daexStatus?.hasByoKey || byoEditing);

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
        <button
          type="button"
          className="ade-voice-tile-play"
          data-playing={playing}
          aria-label={playing ? `Stop ${name} preview` : `Preview ${name}`}
          title={playing ? "Stop preview" : `Preview ${name}`}
          onClick={onPreview}
        >
          {renderPlayGlyph(sampleKey)}
        </button>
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

        <div className="ade-voice-collapse" data-open={preferences.enabled} aria-hidden={!preferences.enabled}>
          <div className="ade-voice-collapse-inner">
            <ModernRow
              title="Engine"
              hint={(
                <span className="ade-voice-status">
                  <span className="ade-voice-status-dot" data-tone={statusDisplay.tone} aria-hidden />
                  <span>{statusDisplay.text}</span>
                  {statusDisplay.showUpgrade ? (
                    <button
                      type="button"
                      className="ade-modern-btn"
                      data-variant="link"
                      onClick={() => navigate("/settings?tab=ade-cloud")}
                    >
                      Upgrade
                    </button>
                  ) : null}
                </span>
              )}
              control={(
                <SegRadio
                  ariaLabel="Voice call engine"
                  value={preferences.engine}
                  options={ENGINE_OPTIONS}
                  onChange={(engine) => {
                    stopSample();
                    setAllVoicesOpen(false);
                    setByoError(null);
                    update({ engine });
                  }}
                />
              )}
            />

            {isDaex ? (
              <ModernRow
                title="Gemini API key"
                hint={
                  daexStatus?.hasByoKey && !byoEditing ? (
                    <span className="ade-voice-status">
                      <span className="ade-modern-code">{daexStatus.byoKeyHint ?? "Saved"}</span>
                      <span>Saved in your OS keychain</span>
                    </span>
                  ) : (
                    "Optional. Stored in macOS Keychain / Windows DPAPI and verified with Google before saving."
                  )
                }
                control={
                  daexStatus?.hasByoKey && !byoEditing ? (
                    <>
                      {byoVerified ? (
                        <span className="kit-tag ade-voice-verified" data-tone="ok">
                          <Check size={10} weight="bold" style={{ marginRight: 4 }} />
                          Verified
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
                          setByoVerified(false);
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
                          tabIndex={preferences.enabled ? 0 : -1}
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
                    ) : null}
                    {byoError ? <div className="ade-voice-error" role="alert">{byoError}</div> : null}
                  </div>
                ) : null}
              </ModernRow>
            ) : null}

            <ModernRow
              title="Voice"
              hint={isDaex ? "Pick a voice. Press play to hear it." : "Codex speaks with your ChatGPT voice unless you pick one."}
              control={isDaex ? (
                <Popover.Root
                  open={allVoicesOpen}
                  onOpenChange={(open) => {
                    setAllVoicesOpen(open);
                    if (open) setVoiceQuery("");
                  }}
                >
                  <Popover.Trigger asChild>
                    <button type="button" className="ade-modern-btn" data-size="sm" tabIndex={preferences.enabled ? 0 : -1}>
                      All {GEMINI_VOICE_NAMES.length} voices
                      <CaretDown size={10} weight="bold" className="ade-voice-caret" />
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal container={portalContainer ?? undefined}>
                    <Popover.Content
                      side="bottom"
                      align="end"
                      sideOffset={6}
                      collisionPadding={12}
                      className="ade-voice-picker"
                      style={{ zIndex: Z_LAYERS.popover }}
                      aria-label="All Gemini Live voices"
                    >
                      <div className="ade-voice-picker-search">
                        <MagnifyingGlass size={13} aria-hidden />
                        <input
                          type="text"
                          className="ade-voice-picker-input"
                          value={voiceQuery}
                          onChange={(e) => setVoiceQuery(e.target.value)}
                          placeholder="Search 31 voices"
                          aria-label="Search voices"
                          spellCheck={false}
                        />
                      </div>
                      <div className="ade-voice-picker-list" role="listbox" aria-label="Gemini Live voices">
                        {filteredGeminiVoices.map((name) => {
                          const selected = preferences.geminiVoice === name;
                          const key = `daex:${name}`;
                          const playing = sampleVoiceKey === key && sampleState === "playing";
                          return (
                            <div key={name} className="ade-voice-picker-item" data-selected={selected}>
                              <button
                                type="button"
                                role="option"
                                aria-selected={selected}
                                className="ade-voice-picker-select"
                                onClick={() => {
                                  update({ geminiVoice: name });
                                  setAllVoicesOpen(false);
                                }}
                              >
                                <span className="ade-voice-picker-check" aria-hidden>
                                  {selected ? <Check size={11} weight="bold" /> : null}
                                </span>
                                <span className="ade-voice-picker-name">{name}</span>
                                <span className="ade-voice-picker-tone">{GEMINI_VOICE_TONES[name]}</span>
                              </button>
                              <button
                                type="button"
                                className="ade-voice-tile-play"
                                data-playing={playing}
                                aria-label={playing ? `Stop ${name} sample` : `Preview ${name}`}
                                onClick={() => void handleSampleVoice(name, "daex")}
                              >
                                {renderPlayGlyph(key)}
                              </button>
                            </div>
                          );
                        })}
                        {filteredGeminiVoices.length === 0 ? (
                          <div className="ade-voice-picker-empty">No matching voices.</div>
                        ) : null}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              ) : null}
            >
              <div className="ade-voice-grid" role="radiogroup" aria-label={isDaex ? "DAEX Voice" : "Codex voice"}>
                {isDaex
                  ? visibleGeminiVoices.map((name) => renderTile({
                    id: name,
                    name,
                    tone: GEMINI_VOICE_TONES[name],
                    selected: preferences.geminiVoice === name,
                    sampleKey: `daex:${name}`,
                    onSelect: () => update({ geminiVoice: name }),
                    onPreview: () => {
                      update({ geminiVoice: name });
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
                    onSelect: () => update({ voice: item.id || DEFAULT_CODEX_VOICE_NAME, voiceExplicit: !!item.id }),
                    onPreview: () => {
                      update({ voice: item.id || DEFAULT_CODEX_VOICE_NAME, voiceExplicit: !!item.id });
                      void handleSampleVoice(item.id || "default", "codex");
                    },
                  }))}
              </div>
              {sampleError ? <div className="ade-voice-error" role="alert" style={{ marginTop: 8 }}>{sampleError}</div> : null}
            </ModernRow>

            <button
              type="button"
              className="ade-voice-disclosure"
              aria-expanded={tuningOpen}
              tabIndex={preferences.enabled ? 0 : -1}
              onClick={() => setTuningOpen((open) => !open)}
            >
              <span className="ade-voice-disclosure-title">
                <CaretRight size={11} weight="bold" className="ade-voice-disclosure-chevron" />
                Style & behavior
              </span>
              <span className="ade-voice-disclosure-summary">{tuningSummary}</span>
            </button>

            <div className="ade-voice-collapse" data-open={tuningOpen} aria-hidden={!tuningOpen}>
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

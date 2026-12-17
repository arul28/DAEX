import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDown, Check, MagnifyingGlass, Play, SpinnerGap } from "@phosphor-icons/react";
import type { VoiceEngine } from "../../../shared/codexVoice";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";

export type VoiceCatalogOption = {
  id: string;
  name: string;
  tone: string;
};

/** Per-voice preview playback with generation guard so rapid clicks never race. */
export function useVoiceSamplePreview({
  canUseDaexSample,
  preferredName,
}: {
  canUseDaexSample: boolean;
  preferredName: string;
}) {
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

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      const utter = new SpeechSynthesisUtterance(
        `Hey${preferredName ? ` ${preferredName}` : ""}, ready whenever you are.`,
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
  }, [canUseDaexSample, preferredName, sampleState, sampleVoiceKey, stopSample]);

  return {
    sampleVoiceKey,
    sampleState,
    sampleError,
    clearSampleError: () => setSampleError(null),
    stopSample,
    handleSampleVoice,
  };
}

export function VoicePlayGlyph({
  active,
  state,
}: {
  active: boolean;
  state: "idle" | "loading" | "playing";
}) {
  if (active && state === "loading") {
    return <SpinnerGap size={11} className="animate-spin" />;
  }
  if (active && state === "playing") {
    return (
      <span className="ade-voice-eq" aria-hidden>
        <span />
        <span />
        <span />
      </span>
    );
  }
  return <Play size={10} weight="fill" style={{ marginLeft: 1 }} />;
}

/**
 * Portaled, viewport-clamped searchable voice picker used by BOTH DAEX Voice
 * (all 31 Gemini Live voices) and Codex (all 25+ Codex realtime voices).
 */
export function AllVoicesPopover({
  open,
  onOpenChange,
  engine,
  options,
  selectedId,
  sampleVoiceKey,
  sampleState,
  onSelect,
  onPreview,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  engine: VoiceEngine;
  options: readonly VoiceCatalogOption[];
  selectedId: string;
  sampleVoiceKey: string | null;
  sampleState: "idle" | "loading" | "playing";
  onSelect: (id: string) => void;
  onPreview: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const portalContainer = usePortalContainer();

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((opt) =>
      opt.name.toLowerCase().includes(q) || opt.tone.toLowerCase().includes(q),
    );
  }, [options, query]);

  const countLabel = engine === "daex"
    ? options.length
    : Math.max(0, options.filter((o) => o.id !== "").length);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (next) setQuery("");
      }}
    >
      <Popover.Trigger asChild>
        <button type="button" className="ade-modern-btn" data-size="sm">
          All {countLabel} voices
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
          aria-label={engine === "daex" ? "All Gemini Live voices" : "All Codex voices"}
        >
          <div className="ade-voice-picker-search">
            <MagnifyingGlass size={13} aria-hidden />
            <input
              type="text"
              className="ade-voice-picker-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${countLabel} voices`}
              aria-label="Search voices"
              spellCheck={false}
            />
          </div>
          <div className="ade-voice-picker-list" role="listbox" aria-label={engine === "daex" ? "Gemini Live voices" : "Codex voices"}>
            {filtered.map((opt) => {
              const selected = opt.id === selectedId;
              const sampleKey = `${engine}:${opt.id || "default"}`;
              const playing = sampleVoiceKey === sampleKey && sampleState === "playing";
              return (
                <div key={opt.id || "default"} className="ade-voice-picker-item" data-selected={selected}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="ade-voice-picker-select"
                    onClick={() => {
                      onSelect(opt.id);
                      onOpenChange(false);
                    }}
                  >
                    <span className="ade-voice-picker-check" aria-hidden>
                      {selected ? <Check size={11} weight="bold" /> : null}
                    </span>
                    <span className="ade-voice-picker-name">{opt.name}</span>
                    <span className="ade-voice-picker-tone">{opt.tone}</span>
                  </button>
                  <button
                    type="button"
                    className="ade-voice-tile-play"
                    data-playing={playing}
                    aria-label={playing ? `Stop ${opt.name} sample` : `Preview ${opt.name}`}
                    onClick={() => onPreview(opt.id)}
                  >
                    <VoicePlayGlyph active={sampleVoiceKey === sampleKey} state={sampleState} />
                  </button>
                </div>
              );
            })}
            {filtered.length === 0 ? (
              <div className="ade-voice-picker-empty">No matching voices.</div>
            ) : null}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

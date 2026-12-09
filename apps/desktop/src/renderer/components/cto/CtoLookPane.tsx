import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "@phosphor-icons/react";
import {
  CTO_AVATAR_EYES,
  CTO_AVATAR_SHAPES,
  CTO_PERSONALITIES,
  type CtoAvatarEyes,
  type CtoAvatarLook,
  type CtoAvatarShape,
  type CtoAvatarState,
  type CtoIdentity,
  type CtoPersonality,
} from "../../../shared/types";
import {
  ModernPage,
  ModernRow,
  ModernRows,
  ModernSection,
  SavedFlash,
  SettingsSegmented,
  useSavedFlash,
} from "../settings/primitives";
import { ipcErrorMessage } from "../../lib/format";
import { CtoAvatar, CTO_AVATAR_BLIP_MS } from "./avatar/CtoAvatar";
import { CTO_AVATAR_SWATCHES, normalizeHexColor, resolveCtoAvatarLook } from "./avatar/ctoAvatarLook";
import { CTO_SETTINGS_GROUP } from "./ctoSettingsUi";
import { BRAND } from "../../../shared/brand";
import type { BotLook, BotSummary } from "../../../shared/types/bots";
import { botLookToLegacyAvatar } from "../../../shared/botRegistry";
import { BotLookSettingsCard } from "../bots/avatar/BotLookPicker";
import { writeBotLook } from "../bots/avatar/botLookRegistry";
import type { CtoIdentityPatch, CtoSettingsPageProps } from "./CtoSettingsPage";

/**
 * Settings › Look for the CTO and every scout: the scout's look (animal and
 * colour) or the CTO's drawn avatar, the name and the personality. Saves are
 * queued and debounced (`useQueuedIdentitySave`, `useQueuedBotLookSave`).
 */

const SHAPE_LABELS: Record<CtoAvatarShape, string> = {
  pebble: "Pebble", bean: "Bean", spark: "Spark", chip: "Chip", drop: "Drop", cloud: "Cloud", hex: "Hex",
};
const EYE_LABELS: Record<CtoAvatarEyes, string> = {
  caret: "Caret", round: "Round", visor: "Visor", pixel: "Pixel",
};
const PERSONALITY_COPY: Record<CtoPersonality, { title: string; example: string }> = {
  focused: {
    title: "Focused",
    example: "Fixed. A race in the login test; fix is on auth-fix.",
  },
  friendly: {
    title: "Friendly",
    example: "Good news: the login flake was a race. The fix is ready.",
  },
  playful: {
    title: "Playful",
    example: "Caught it! A sneaky race in the login test. Fix is up.",
  },
};
const PREVIEW_STATES: ReadonlyArray<{ state: CtoAvatarState; label: string }> = [
  { state: "idle", label: "Idle" },
  { state: "working", label: "Working" },
  { state: "thinking", label: "Thinking" },
  { state: "waiting", label: "Waiting" },
  { state: "asleep", label: "Asleep" },
  { state: "happy", label: "Happy" },
  { state: "error", label: "Error" },
];
const LOOK_SAVE_DELAY_MS = 450;

/* ── Look ── */

/**
 * Patches queued from several controls, sent together once the person stops
 * for a moment. `pending` is true while anything is queued or in flight, so
 * an identity echo cannot overwrite a choice that has not landed yet.
 */
function useQueuedIdentitySave(onIdentityChange: CtoSettingsPageProps["onIdentityChange"]) {
  const queuedRef = useRef<CtoIdentityPatch>({});
  const timerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const { state, flash, fail } = useSavedFlash();

  const flush = useCallback(async () => {
    timerRef.current = null;
    if (inFlightRef.current) {
      timerRef.current = window.setTimeout(() => void flush(), LOOK_SAVE_DELAY_MS);
      return;
    }
    const patch = queuedRef.current;
    queuedRef.current = {};
    if (Object.keys(patch).length === 0) return;
    inFlightRef.current = true;
    try {
      await onIdentityChange(patch);
      flash();
    } catch (err) {
      fail(ipcErrorMessage(err) || "Couldn't save.");
    } finally {
      inFlightRef.current = false;
    }
  }, [fail, flash, onIdentityChange]);

  const queue = useCallback((patch: CtoIdentityPatch) => {
    queuedRef.current = { ...queuedRef.current, ...patch };
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void flush(), LOOK_SAVE_DELAY_MS);
  }, [flush]);

  useEffect(() => () => {
    // Leaving the pane sends what is queued rather than dropping it.
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      void flush();
    }
  }, [flush]);

  const isPending = () => timerRef.current != null || inFlightRef.current;
  return { queue, state, isPending };
}

function LookTile({
  active,
  label,
  onSelect,
  children,
}: {
  active: boolean;
  label: string;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className="ade-ap-choice"
      data-active={active ? "true" : undefined}
      aria-pressed={active}
      onClick={onSelect}
    >
      <span className="flex items-center justify-center pb-1 pt-3">{children}</span>
      <span className="pb-2.5 text-center text-[11.5px] font-medium text-[var(--kit-text-2)]">{label}</span>
    </button>
  );
}

const TILE_GRID: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(78px, 1fr))",
  gap: 8,
  marginTop: 10,
};

/**
 * An animal look's save: the scout's registry record first (what every
 * client draws), then the old avatar mapped from it, so an older client that
 * draws only shapes shows the nearest shape and colour, and the page accent
 * follows. Queued like the other Look changes.
 */
function useQueuedBotLookSave(bot: BotSummary | null | undefined, queueIdentity: (patch: CtoIdentityPatch) => void, baseAvatar: CtoAvatarLook | null | undefined) {
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<BotLook | null>(null);
  const botRef = useRef(bot);
  botRef.current = bot;
  const { state, flash, fail } = useSavedFlash();
  const flush = useCallback(async () => {
    timerRef.current = null;
    const look = pendingRef.current;
    const current = botRef.current;
    pendingRef.current = null;
    if (!look || !current) return;
    try {
      await writeBotLook(current, look);
      flash();
    } catch (err) {
      fail(ipcErrorMessage(err) || "Couldn't save.");
    }
  }, [fail, flash]);
  const save = useCallback((look: BotLook) => {
    pendingRef.current = look;
    queueIdentity({ avatar: botLookToLegacyAvatar(look, baseAvatar) });
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => void flush(), LOOK_SAVE_DELAY_MS);
  }, [baseAvatar, flush, queueIdentity]);
  useEffect(() => () => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current);
      void flush();
    }
  }, [flush]);
  return { save, state };
}

export function LookPane({
  identity,
  bot,
  nameOverride,
  onIdentityChange,
}: {
  identity: CtoIdentity | null;
  bot?: BotSummary | null;
  /** A scout's registry name: shown and followed instead of the identity's. */
  nameOverride?: string | null;
  onIdentityChange: CtoSettingsPageProps["onIdentityChange"];
}) {
  const storedName = nameOverride ?? identity?.name ?? "";
  const { queue, state: saveState, isPending } = useQueuedIdentitySave(onIdentityChange);
  const botSave = useQueuedBotLookSave(bot, queue, identity?.avatar);
  const [botLook, setBotLook] = useState<BotLook | null>(bot?.look ?? null);
  const botLookKey = bot ? `${bot.look.animal}:${bot.look.color}:${bot.look.skin ?? "natural"}` : "";
  useEffect(() => {
    setBotLook(bot?.look ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the look's values
  }, [botLookKey]);
  const [look, setLook] = useState<CtoAvatarLook>(() => resolveCtoAvatarLook(identity?.avatar));
  const [name, setName] = useState(storedName);
  const [personality, setPersonality] = useState<CtoPersonality>(bot?.personality ?? identity?.personality ?? "focused");
  const isSwatch = CTO_AVATAR_SWATCHES.some((swatch) => swatch.color === look.color);
  const [hexDraft, setHexDraft] = useState(isSwatch ? "" : look.color);
  const [preview, setPreview] = useState<{ state: CtoAvatarState; key: number }>({ state: "idle", key: 0 });

  // Follow the stored identity (another device, the CTO itself) unless a
  // change made here has not landed yet.
  const avatarKey = JSON.stringify(identity?.avatar ?? null);
  const resolvedPersonality = bot?.personality ?? identity?.personality ?? "focused";
  useEffect(() => {
    if (isPending()) return;
    const next = resolveCtoAvatarLook(identity?.avatar);
    setLook(next);
    setPersonality(resolvedPersonality);
    setName((current) => (document.activeElement?.id === "cto-name" ? current : storedName));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the identity's values
  }, [avatarKey, resolvedPersonality, storedName]);

  // The two once-only states hand back to idle after they play.
  useEffect(() => {
    if (preview.state !== "happy" && preview.state !== "error") return undefined;
    const timer = window.setTimeout(() => setPreview((current) => ({ ...current, state: "idle" })), CTO_AVATAR_BLIP_MS);
    return () => window.clearTimeout(timer);
  }, [preview]);

  const changeLook = (patch: Partial<CtoAvatarLook>) => {
    const next = { ...look, ...patch };
    setLook(next);
    queue({ avatar: next });
  };

  const displayName = name.trim() || (nameOverride != null ? BRAND.BOT_NOUN : "CTO");
  const activeSaveState = botLook && botSave.state.kind !== "idle" ? botSave.state : saveState;

  return (
    <ModernPage>
      <ModernSection
        group={CTO_SETTINGS_GROUP}
        anchor="cto.look"
        title="Appearance"
        hint={botLook ? "Name, animal face and tint" : "Name, shape, colour and eyes"}
        actions={<SavedFlash state={activeSaveState} />}
      >
        {botLook ? (
          <BotLookSettingsCard
            look={botLook}
            onChange={(next) => {
              setBotLook(next);
              botSave.save(next);
            }}
            name={name}
            onNameChange={(next) => {
              setName(next);
              const trimmed = next.trim();
              if (trimmed) queue({ name: trimmed });
            }}
            namePlaceholder={nameOverride != null ? BRAND.BOT_NOUN : "CTO"}
          />
        ) : (
        <ModernRows>
        <div
          className="flex flex-col items-center gap-4 px-4 pb-5 pt-7"
          style={{
            background: `radial-gradient(ellipse 60% 70% at 50% 62%, color-mix(in srgb, ${look.color} 13%, transparent), transparent 70%)`,
          }}
        >
          <CtoAvatar
            key={preview.key}
            look={look}
            state={preview.state}
            size={120}
            motion="live"
            title={`${displayName}, ${preview.state}`}
          />
          <div className="max-w-full truncate text-[15px] font-semibold text-fg">{displayName}</div>
          <div className="kit-seg max-w-full overflow-x-auto" data-case="sentence" role="group" aria-label="Play a state">
            {PREVIEW_STATES.map((entry) => (
              <button
                key={entry.state}
                type="button"
                aria-pressed={preview.state === entry.state}
                onClick={() => setPreview((current) => ({ state: entry.state, key: current.key + 1 }))}
              >
                {entry.label}
              </button>
            ))}
          </div>
        </div>

          <ModernRow
            title="Name"
            control={
              <input
                id="cto-name"
                className="kit-input"
                style={{ width: 200 }}
                value={name}
                placeholder="CTO"
                aria-label="Name"
                maxLength={40}
                onChange={(event) => {
                  setName(event.target.value);
                  const trimmed = event.target.value.trim();
                  if (trimmed) queue({ name: trimmed });
                }}
              />
            }
          />
          <ModernRow title="Shape">
            <div style={TILE_GRID} role="group" aria-label="Shape">
              {CTO_AVATAR_SHAPES.map((shape) => (
                <LookTile key={shape} active={look.shape === shape} label={SHAPE_LABELS[shape]} onSelect={() => changeLook({ shape })}>
                  <CtoAvatar look={{ ...look, shape }} state="idle" size={44} motion="static" />
                </LookTile>
              ))}
            </div>
          </ModernRow>
          <ModernRow title="Colour">
            <div className="mt-2.5 flex flex-wrap items-center gap-2.5" role="group" aria-label="Colour">
              {CTO_AVATAR_SWATCHES.map((swatch) => {
                const selected = swatch.color === look.color;
                return (
                  <button
                    key={swatch.color}
                    type="button"
                    title={swatch.name}
                    aria-label={swatch.name}
                    aria-pressed={selected}
                    onClick={() => {
                      setHexDraft("");
                      changeLook({ color: swatch.color });
                    }}
                    className="h-[26px] w-[26px] rounded-full transition-transform hover:scale-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg/60 motion-reduce:transition-none motion-reduce:hover:scale-100"
                    style={{
                      background: swatch.color,
                      boxShadow: selected ? `0 0 0 2px var(--color-bg), 0 0 0 4px ${swatch.color}` : undefined,
                    }}
                  />
                );
              })}
              <input
                className="kit-input kit-num ml-1"
                data-size="sm"
                style={{ width: 92 }}
                value={hexDraft}
                placeholder="#hex"
                aria-label="Custom colour (hex)"
                aria-invalid={hexDraft.trim() && !normalizeHexColor(hexDraft) ? true : undefined}
                spellCheck={false}
                onChange={(event) => {
                  setHexDraft(event.target.value);
                  const color = normalizeHexColor(event.target.value);
                  if (color) changeLook({ color });
                }}
              />
            </div>
          </ModernRow>
          <ModernRow title="Eyes">
            <div style={TILE_GRID} role="group" aria-label="Eyes">
              {CTO_AVATAR_EYES.map((eyes) => (
                <LookTile key={eyes} active={look.eyes === eyes} label={EYE_LABELS[eyes]} onSelect={() => changeLook({ eyes })}>
                  <CtoAvatar look={{ ...look, eyes }} state="idle" size={44} motion="static" />
                </LookTile>
              ))}
            </div>
          </ModernRow>
          <ModernRow
            title="Energy"
            hint="How much it moves"
            control={
              <SettingsSegmented
                ariaLabel="Energy"
                value={look.energy}
                options={[{ value: "calm", label: "Calm" }, { value: "lively", label: "Lively" }]}
                onChange={(energy) => {
                  changeLook({ energy });
                  setPreview((current) => ({ state: "working", key: current.key + 1 }));
                }}
              />
            }
          />
        </ModernRows>
        )}
      </ModernSection>

      <ModernSection
        group={CTO_SETTINGS_GROUP}
        anchor="cto.personality"
        title="Personality"
        hint={`How ${displayName} talks`}
      >
        <div className="ade-ap-grid3" role="radiogroup" aria-label="Personality">
          {CTO_PERSONALITIES.map((value) => {
            const copy = PERSONALITY_COPY[value];
            const selected = personality === value;
            return (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={selected}
                className="ade-ap-choice"
                data-active={selected ? "true" : undefined}
                onClick={() => {
                  setPersonality(value);
                  queue({ personality: value });
                }}
              >
                <span className="ade-modern-choice-body">
                  <span className="ade-scout-personality-head">
                    <span className="ade-modern-choice-title">{copy.title}</span>
                    {selected ? <Check size={14} weight="bold" className="ade-ap-check" /> : null}
                  </span>
                  <span className="ade-modern-choice-hint">“{copy.example}”</span>
                </span>
              </button>
            );
          })}
        </div>
      </ModernSection>
    </ModernPage>
  );
}


import { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { CaretDown, Lightning } from "@phosphor-icons/react";
import { usesCodexNamedEffortLabels, type ModelDescriptor } from "../../../../shared/modelRegistry";
import { harnessEffortTiers, type HarnessPresetBody } from "../../../../shared/harnessPresets";
import { cn } from "../../ui/cn";
import { toneText } from "../../lanes/laneDesignTokens";
import { usePortalContainer } from "../../ui/portalContainer";
import { Z_LAYERS } from "../../ui/zLayers";
import { resolveModelDescriptorWithRuntimeCatalog } from "./modelCatalog";
import { DEFAULT_RUNTIME_CATALOG_SCOPE, getSharedRuntimeCatalog } from "./runtimeCatalogCache";
import { capitalizeWord } from "./modelFacts";
import { useReasoningByFamily } from "./useReasoningByFamily";
import type { AgentChatCopilotAutoTier } from "../../../../shared/types/chat";
import { copilotAutoTierIsMultiPass, copilotAutoTierLabel, copilotAutoTierPickerOptions, normalizeCopilotAutoTier } from "../../../../shared/copilotAutoTier";
import { openExternalUrl } from "../../../lib/openExternal";
import {
  MESSAGE_ACTION_ICONS,
  MessageActionChips,
  messageActionTextColor,
  namedMessageAction,
  type MessageActionChipId,
  type PickerMessageActions,
} from "./MessageActionChips";

export type ReasoningEffortPickerProps = {
  modelId: string;
  reasoningEffort: string | null;
  onChange: (effort: string | null) => void;
  /**
   * The levels the source model advertised when the active preset was saved.
   * Overrides the runtime catalog's ladder, which may describe the harness
   * rather than a routed source model — or may not be loaded yet.
   */
  reasoningTiers?: readonly string[];
  /**
   * The harness that will send this level. Filters the ladder to what that
   * harness can express, so a source tier such as `none` or `ultra` is not
   * offered to Claude Code’s SDK. Omitted for a plain chat, whose descriptor
   * already belongs to its harness.
   */
  harness?: HarnessPresetBody | null;
  /** When false, each picker uses only its explicit value (no shared per-family defaults). */
  useFamilyDefaults?: boolean;
  /**
   * When false, an unset value shows as Auto instead of the family's
   * remembered effort; a pick is still remembered for the family. For a chat
   * that already exists: its own level (or the model default) is what its
   * turns run on, and the family's memory is another chat's pick.
   */
  showFamilyDefault?: boolean;
  /**
   * True while the open chat's own level is not known yet. The trigger then
   * names the control ("Effort"), not a level the chat may not run on: "Auto"
   * there read as the chat's level, then changed by itself.
   */
  effortLoading?: boolean;
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  triggerClassName?: string;
  /**
   * Binding key of the machine whose runtime catalog describes `modelId`.
   * Thinking levels come from that catalog's `reasoningEfforts`, so a composer
   * targeting another machine must read the tiers that machine reported, not
   * the bound machine's. Omitted means the bound machine.
   */
  catalogScopeKey?: string;
  /** Prefer saved account descriptors over cached pre-sleep runtime descriptors. */
  preferAccount?: boolean;
  /**
   * Bumped by the owner when that catalog arrives. The picker is memoized and
   * resolves its model once, so without this a model the catalog alone
   * describes (a Copilot SDK model) kept the static row's empty levels.
   */
  catalogRevision?: number;
  /**
   * The agent's per-message actions (`shared/composerMessageActions.ts`,
   * with Claude's Ultrathink first): chips under the levels. Each adds its
   * command or keyword to the draft, so the draft is their only state.
   */
  messageActions?: PickerMessageActions | null;
  /**
   * Codex Daybreak (broader access for authorized cybersecurity work), shown
   * under the levels only for a model the signed-in account may use it on.
   * It is a chat setting, not a level, so it stacks on any effort.
   */
  daybreak?: {
    active: boolean;
    onChange: (active: boolean) => void;
    /** Codex says the account must enroll first, or the model has no Daybreak (`codexDaybreakBlocked`). */
    blocked?: { reason: "enrollmentRequired" | "unavailableForModel"; enrollUrl: string | null } | null;
  } | null;
  /**
   * Copilot Auto's profile (Fusion Standard, High, Max, or Intelligence). The
   * options come from the catalog's Auto row (`copilotAutoTiers`, what this
   * machine's Copilot account may pick); a saved `balance` reads as Standard.
   */
  copilotAutoTier?: AgentChatCopilotAutoTier | "balance" | "efficiency" | null;
  onCopilotAutoTierChange?: (tier: AgentChatCopilotAutoTier) => void;
  copilotAutoTierPending?: boolean;
  /**
   * Space is tight (a hint chip sits beside the picker): below a wide
   * composer the trigger shows only its bars and caret, no level name.
   */
  squeezed?: boolean;
};

export function reasoningChipLabel(
  effort: string | null | undefined,
  useCodex56Labels = false,
): string | null {
  if (!effort) return null;
  const lower = effort.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "minimal") return "Min";
  if (lower === "low") return useCodex56Labels ? "Light" : "Low";
  if (lower === "medium") return "Med";
  if (lower === "high") return "High";
  if (lower === "xhigh") return "XHigh";
  if (lower === "max") return "Max";
  if (lower === "ultra") return "Ultra";
  if (lower === "ultracode") return "Ultra";
  if (lower === "persistent") return "∞";
  return capitalizeWord(lower.slice(0, 3));
}

function tierLabel(tier: string, useCodex56Labels = false): string {
  if (useCodex56Labels && tier === "low") return "Light";
  if (tier === "xhigh") return "Extra High";
  if (tier === "max") return "Max";
  if (tier === "ultra") return "Ultra";
  if (tier === "ultracode") return "Ultracode";
  if (tier === "persistent") return "∞ Persistent";
  return capitalizeWord(tier);
}

/** The footer's effort label for a tier, so a chip can show the same word. */
export function reasoningEffortTierLabel(tier: string, useCodex56Labels = false): string {
  return tierLabel(tier, useCodex56Labels);
}

/** The footer's colour for an effort on a model's tiers, so a chip can match it. */
export function reasoningEffortToneColor(effort: string | null, tiers: readonly string[]): string {
  const linearTiers = tiers.filter((tier) => tier !== "persistent");
  const index = effort ? linearTiers.indexOf(effort) : -1;
  return REASONING_TONE_STYLES[reasoningToneKeyForTier(effort, index, linearTiers.length)].color;
}

/** The same tone as space-separated RGB, for tinted fills (`rgba(var / a)`). */
export function reasoningEffortToneRgb(effort: string | null, tiers: readonly string[]): string {
  const linearTiers = tiers.filter((tier) => tier !== "persistent");
  const index = effort ? linearTiers.indexOf(effort) : -1;
  return REASONING_TONE_STYLES[reasoningToneKeyForTier(effort, index, linearTiers.length)].rgb;
}

type ReasoningToneKey = "auto" | "low" | "steady" | "smart" | "deep" | "max" | "ultra" | "persistent";

const REASONING_TONE_STYLES: Record<
  ReasoningToneKey,
  {
    color: string;
    rgb: string;
  }
> = {
  auto: {
    color: "#A1A1AA",
    rgb: "161 161 170",
  },
  low: {
    color: "#6EE7B7",
    rgb: "52 211 153",
  },
  steady: {
    color: "#67E8F9",
    rgb: "34 211 238",
  },
  smart: {
    color: "#93C5FD",
    rgb: "96 165 250",
  },
  deep: {
    color: "#C4B5FD",
    rgb: "167 139 250",
  },
  max: {
    color: "#D8B4FE",
    rgb: "192 132 252",
  },
  ultra: {
    color: "#F5D0FE",
    rgb: "232 121 249",
  },
  persistent: {
    color: "#FCD34D",
    rgb: "251 191 36",
  },
};

/**
 * A ladder to place an effort on when the model's own is unknown (its
 * machine's catalog has not been read) or does not list it, so a chat's saved
 * level still reads as a level, in a tone, instead of "Auto".
 */
const COMMON_EFFORT_LADDER: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_RANK: Readonly<Record<string, number>> = {
  none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6, ultra: 7, ultracode: 7,
};

/** Where `effort` sits on `ladder`: the highest rung at or below it, or -1. */
function nearestLadderIndex(ladder: readonly string[], effort: string): number {
  const rank = EFFORT_RANK[effort];
  if (rank === undefined) return -1;
  let index = -1;
  ladder.forEach((tier, at) => {
    const tierRank = EFFORT_RANK[tier];
    if (tierRank !== undefined && tierRank <= rank) index = at;
  });
  return index;
}

function reasoningToneKeyForIndex(index: number, total: number): ReasoningToneKey {
  if (index < 0) return "auto";
  if (total <= 1) return "max";
  const ratio = index / (total - 1);
  if (ratio <= 0.12) return "low";
  if (ratio <= 0.38) return "steady";
  if (ratio <= 0.52) return "smart";
  if (ratio < 1) return "deep";
  return "max";
}

/** The effort track and its sliding indicator; Copilot Fusion's profile track uses the same look. */
const SLIDER_TRACK_CLASS = "ade-reasoning-slider-track relative flex h-9 select-none items-stretch rounded-full bg-black/25 p-[3px] shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]";
const SLIDER_THUMB_CLASS = "ade-reasoning-slider-thumb pointer-events-none absolute inset-y-[3px] rounded-full";

/** As in ModelPicker: focus that moved elsewhere stays; focus that fell to the page goes back to the trigger. */
function keepFocusMovedElsewhere(event: Event): void {
  const active = document.activeElement;
  if (active && active !== document.body) event.preventDefault();
}

/** Where the sliding indicator starts, as a fraction of the track, for a tier. */
function segmentFraction(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(index, total - 1)) / total;
}

function pointerPercent(clientX: number, rect: DOMRect): number {
  const ratio = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
  return Math.max(0, Math.min(100, ratio * 100));
}

/** The segment under the pointer. */
function segmentIndexAt(percent: number, total: number): number {
  if (total <= 1) return 0;
  return Math.max(0, Math.min(total - 1, Math.floor((percent / 100) * total)));
}

/** While dragging, the indicator is centred on the pointer, clamped to the track. */
function dragFraction(percent: number, total: number): number {
  if (total <= 0) return 0;
  const half = 0.5 / total;
  return Math.max(0, Math.min((total - 1) / total, percent / 100 - half));
}

/**
 * The indicator is one segment wide and sits at the track's left inset; it
 * moves by `translateX(offset * 100%)`, where `offset` is in segments. A
 * transform keeps the slide on the compositor — animating `left` would lay the
 * popover out on every frame of the move and of a drag.
 */
function segmentOffset(fraction: number, total: number): string {
  return (fraction * Math.max(1, total)).toFixed(4);
}

function setIndicatorPosition(track: HTMLDivElement, fraction: number, total: number): void {
  track.style.setProperty("--reasoning-slider-thumb-position", segmentOffset(fraction, total));
}

/**
 * Short words for a crowded track (more than four levels); the accessible
 * name and the header keep the full one. Shared with the model chip's list.
 */
export function reasoningEffortTrackLabel(tier: string, total: number, fullLabel: string): string {
  if (total <= 4) return fullLabel;
  if (tier === "minimal") return "Min";
  if (tier === "medium") return "Med";
  if (tier === "xhigh") return "XHigh";
  if (tier === "ultracode") return "Ultra";
  return fullLabel;
}

function reasoningToneKeyForTier(tier: string | null | undefined, index: number, total: number): ReasoningToneKey {
  if (tier === "persistent") return "persistent";
  if (tier === "ultra" || tier === "ultracode") return "ultra";
  if (tier === "max") return "max";
  return reasoningToneKeyForIndex(index, total);
}

const POINTER_DRAG_THRESHOLD_PX = 3;

type ActivePointerGesture = {
  pointerId: number;
  startClientX: number;
  startedOnRidge: boolean;
  moved: boolean;
  captured: boolean;
};

export const ReasoningEffortPicker = memo(function ReasoningEffortPicker({
  modelId,
  reasoningEffort,
  onChange,
  reasoningTiers,
  harness,
  useFamilyDefaults = true,
  showFamilyDefault = true,
  effortLoading = false,
  compact = false,
  disabled = false,
  className,
  triggerClassName,
  catalogScopeKey,
  preferAccount = false,
  catalogRevision = 0,
  messageActions,
  daybreak,
  copilotAutoTier,
  onCopilotAutoTierChange,
  copilotAutoTierPending = false,
  squeezed = false,
}: ReasoningEffortPickerProps) {
  const portalContainer = usePortalContainer();
  const [open, setOpen] = useState(false);
  const activePointerGestureRef = useRef<ActivePointerGesture | null>(null);
  const suppressTierClickRef = useRef(false);
  const suppressTierClickTimerRef = useRef<number | null>(null);
  const copilotOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const { rememberReasoning, getReasoningForFamily } = useReasoningByFamily();
  useEffect(() => {
    if (open) return;
    activePointerGestureRef.current = null;
    suppressTierClickRef.current = false;
    if (suppressTierClickTimerRef.current != null) {
      window.clearTimeout(suppressTierClickTimerRef.current);
      suppressTierClickTimerRef.current = null;
    }
  }, [open]);
  useEffect(() => () => {
    if (suppressTierClickTimerRef.current != null) {
      window.clearTimeout(suppressTierClickTimerRef.current);
    }
  }, []);

  const descriptor = useMemo<ModelDescriptor | undefined>(
    () => resolveModelDescriptorWithRuntimeCatalog(modelId, catalogScopeKey, preferAccount),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision is the catalog's arrival
    [catalogScopeKey, catalogRevision, modelId, preferAccount],
  );

  const tiers = useMemo(() => {
    const source = reasoningTiers !== undefined
      ? reasoningTiers
      : descriptor?.reasoningTiers ?? [];
    return harnessEffortTiers(harness, source) ?? [];
  }, [harness, reasoningTiers, descriptor?.reasoningTiers]);
  const hasPersistent = tiers.includes("persistent");
  const sliderTiers = useMemo(
    () => (hasPersistent ? tiers.filter((tier) => tier !== "persistent") : tiers),
    [hasPersistent, tiers],
  );
  const family = descriptor?.family;
  const useCodex56Labels = usesCodexNamedEffortLabels(descriptor?.providerModelId);

  const displayedEffort = useMemo<string | null>(() => effortLoading ? null : resolveDisplayedReasoningEffort({
    tiers,
    explicitEffort: reasoningEffort,
    rememberedForFamily: useFamilyDefaults && showFamilyDefault && family ? getReasoningForFamily(family) ?? null : null,
    modelDefault: descriptor?.defaultReasoningEffort ?? null,
  }), [descriptor?.defaultReasoningEffort, effortLoading, family, getReasoningForFamily, reasoningEffort, showFamilyDefault, tiers, useFamilyDefaults]);

  const savedEffort = !effortLoading && !showFamilyDefault && reasoningEffort?.trim() ? reasoningEffort.trim() : null;
  const savedEffortOffLadder = savedEffort && !tiers.includes(savedEffort) ? savedEffort : null;
  const isPersistentActive = (savedEffortOffLadder ?? displayedEffort) === "persistent";
  const lastLinearEffortRef = useRef<{ modelId: string | null | undefined; effort: string } | null>(null);
  useEffect(() => {
    if (lastLinearEffortRef.current && lastLinearEffortRef.current.modelId !== modelId) {
      lastLinearEffortRef.current = null;
    }
    if (displayedEffort && displayedEffort !== "persistent" && sliderTiers.includes(displayedEffort)) {
      lastLinearEffortRef.current = { modelId, effort: displayedEffort };
    }
  }, [displayedEffort, modelId, sliderTiers]);

  const activeIndex = displayedEffort && !isPersistentActive
    ? sliderTiers.findIndex((tier) => tier === displayedEffort)
    : -1;
  // With no ladder at all, the control shows only while the catalog that
  // would supply one is still missing; a loaded model with no levels has none.
  const ladderUnknown = useMemo(
    () => !getSharedRuntimeCatalog(catalogScopeKey ?? DEFAULT_RUNTIME_CATALOG_SCOPE),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the revision is the catalog's arrival
    [catalogScopeKey, catalogRevision],
  );
  const meterTiers = sliderTiers.length === 0 && savedEffortOffLadder ? COMMON_EFFORT_LADDER : sliderTiers;
  const meterIndex = isPersistentActive
    ? Math.max(0, meterTiers.length - 1)
    : savedEffortOffLadder
      ? nearestLadderIndex(meterTiers, savedEffortOffLadder)
      : activeIndex;
  const previousActiveIndexRef = useRef(activeIndex);
  const effortTransitionDirection = activeIndex > previousActiveIndexRef.current
    ? "up"
    : activeIndex < previousActiveIndexRef.current
      ? "down"
      : "idle";
  useEffect(() => {
    previousActiveIndexRef.current = activeIndex;
  }, [activeIndex]);
  const activeTone = REASONING_TONE_STYLES[
    savedEffortOffLadder
      ? reasoningToneKeyForTier(
        savedEffortOffLadder,
        nearestLadderIndex(COMMON_EFFORT_LADDER, savedEffortOffLadder),
        COMMON_EFFORT_LADDER.length,
      )
      : reasoningToneKeyForTier(displayedEffort, activeIndex, sliderTiers.length)
  ];
  const activeLabel = effortLoading
    ? "Loading…"
    : savedEffortOffLadder
    ? tierLabel(savedEffortOffLadder, useCodex56Labels)
    : isPersistentActive
      ? tierLabel("persistent", useCodex56Labels)
      : activeIndex >= 0 ? tierLabel(sliderTiers[activeIndex]!, useCodex56Labels) : "Auto";
  const isUltraActive = displayedEffort === "ultra" || displayedEffort === "ultracode";
  const thumbLeft = segmentOffset(segmentFraction(Math.max(0, activeIndex), sliderTiers.length), sliderTiers.length);

  const commitEffort = useCallback(
    (tier: string | null) => {
      const next = tier;
      if (useFamilyDefaults && family && next !== "persistent") rememberReasoning(family, next);
      onChange(next);
    },
    [family, onChange, rememberReasoning, useFamilyDefaults],
  );

  // A click picks its level, also the level already shown: clicking it again
  // used to clear the level, which read as "Auto" and silently sent no level
  // (the provider's own default) from then on.
  const handleSelect = useCallback(
    (tier: string) => {
      commitEffort(tier);
    },
    [commitEffort],
  );

  const handlePersistentToggle = useCallback(
    (nextActive: boolean) => {
      if (nextActive) {
        commitEffort("persistent");
        return;
      }
      const remembered = lastLinearEffortRef.current;
      const rememberedLinear = remembered
        && remembered.modelId === modelId
        && sliderTiers.includes(remembered.effort)
        ? remembered.effort
        : null;
      const fallback = rememberedLinear
        ?? (descriptor?.defaultReasoningEffort && sliderTiers.includes(descriptor.defaultReasoningEffort)
          ? descriptor.defaultReasoningEffort
          : sliderTiers[0] ?? null);
      commitEffort(fallback);
    },
    [commitEffort, descriptor?.defaultReasoningEffort, modelId, sliderTiers],
  );

  const restoreTrackPosition = useCallback(
    (track: HTMLDivElement) => {
      track.removeAttribute("data-dragging");
      track.style.setProperty("--reasoning-slider-thumb-position", thumbLeft);
    },
    [thumbLeft],
  );

  const releasePointerCapture = useCallback((track: HTMLDivElement, pointerId: number) => {
    if (typeof track.releasePointerCapture !== "function") return;
    if (typeof track.hasPointerCapture === "function" && !track.hasPointerCapture(pointerId)) return;
    track.releasePointerCapture(pointerId);
  }, []);

  const suppressTrailingTierClick = useCallback(() => {
    suppressTierClickRef.current = true;
    if (suppressTierClickTimerRef.current != null) {
      window.clearTimeout(suppressTierClickTimerRef.current);
    }
    suppressTierClickTimerRef.current = window.setTimeout(() => {
      suppressTierClickRef.current = false;
      suppressTierClickTimerRef.current = null;
    }, 0);
  }, []);

  const handleTrackClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressTierClickRef.current) return;
    suppressTierClickRef.current = false;
    if (suppressTierClickTimerRef.current != null) {
      window.clearTimeout(suppressTierClickTimerRef.current);
      suppressTierClickTimerRef.current = null;
    }
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleTrackPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || sliderTiers.length === 0) return;
      const target = event.target as Element | null;
      const startedOnRidge = Boolean(target?.closest?.("[data-reasoning-slider-segment]"));
      if (event.button !== 0 || activePointerGestureRef.current != null) return;
      const gesture: ActivePointerGesture = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startedOnRidge,
        moved: false,
        captured: false,
      };
      activePointerGestureRef.current = gesture;
      if (startedOnRidge) return;
      event.preventDefault();
      event.currentTarget.dataset.dragging = "true";
      if (typeof event.currentTarget.setPointerCapture === "function") {
        event.currentTarget.setPointerCapture(event.pointerId);
        gesture.captured = true;
      }
      setIndicatorPosition(
        event.currentTarget,
        dragFraction(pointerPercent(event.clientX, event.currentTarget.getBoundingClientRect()), sliderTiers.length),
        sliderTiers.length,
      );
    },
    [disabled, sliderTiers.length],
  );

  const handleTrackPointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = activePointerGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (!gesture.moved) {
      if (Math.abs(event.clientX - gesture.startClientX) < POINTER_DRAG_THRESHOLD_PX) return;
      gesture.moved = true;
    }
    event.preventDefault();
    event.currentTarget.dataset.dragging = "true";
    if (!gesture.captured && typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
      gesture.captured = true;
    }
    setIndicatorPosition(
      event.currentTarget,
      dragFraction(pointerPercent(event.clientX, event.currentTarget.getBoundingClientRect()), sliderTiers.length),
      sliderTiers.length,
    );
  }, [sliderTiers.length]);

  const handleTrackPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = activePointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      const moved = gesture.moved
        || Math.abs(event.clientX - gesture.startClientX) >= POINTER_DRAG_THRESHOLD_PX;
      activePointerGestureRef.current = null;
      if (gesture.startedOnRidge && !moved) {
        restoreTrackPosition(event.currentTarget);
        return;
      }
      event.preventDefault();
      const percent = pointerPercent(event.clientX, event.currentTarget.getBoundingClientRect());
      const nextIndex = segmentIndexAt(percent, sliderTiers.length);
      event.currentTarget.removeAttribute("data-dragging");
      setIndicatorPosition(event.currentTarget, segmentFraction(nextIndex, sliderTiers.length), sliderTiers.length);
      if (gesture.captured) releasePointerCapture(event.currentTarget, event.pointerId);
      if (gesture.startedOnRidge) suppressTrailingTierClick();
      commitEffort(sliderTiers[nextIndex] ?? null);
    },
    [commitEffort, releasePointerCapture, restoreTrackPosition, sliderTiers, suppressTrailingTierClick],
  );

  const handleTrackPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = activePointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      activePointerGestureRef.current = null;
      restoreTrackPosition(event.currentTarget);
      if (gesture.captured) releasePointerCapture(event.currentTarget, event.pointerId);
    },
    [releasePointerCapture, restoreTrackPosition],
  );

  const handleTrackLostPointerCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const gesture = activePointerGestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      activePointerGestureRef.current = null;
      restoreTrackPosition(event.currentTarget);
    },
    [restoreTrackPosition],
  );

  const handleSliderKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (disabled || sliderTiers.length === 0) return;
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight" || event.key === "ArrowUp") {
        nextIndex = Math.min(sliderTiers.length - 1, activeIndex < 0 ? 0 : activeIndex + 1);
      } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
        nextIndex = Math.max(0, activeIndex < 0 ? 0 : activeIndex - 1);
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = sliderTiers.length - 1;
      }
      if (nextIndex == null) return;
      event.preventDefault();
      commitEffort(sliderTiers[nextIndex] ?? null);
    },
    [activeIndex, commitEffort, disabled, sliderTiers],
  );

  const usableActions = Boolean(messageActions?.items.some((item) => !item.unavailableReason));
  const namedAction = namedMessageAction(messageActions);
  const copilotAuto = descriptor?.family === "github-copilot" && descriptor.providerModelId === "auto";
  if (copilotAuto && onCopilotAutoTierChange) {
    // The account's tiers when its machine reported them; else Standard. A
    // saved tier the list lacks stays shown, so it is not lost. Drawn as the
    // effort picker is (meter, tone, sliding track): Copilot Fusion's
    // profiles are its effort levels.
    const selected = normalizeCopilotAutoTier(copilotAutoTier) ?? "standard";
    const listed = copilotAutoTierPickerOptions(descriptor?.copilotAutoTiers);
    const options = listed.some((option) => option.tier === selected)
      ? listed
      : [...listed, { tier: selected, label: copilotAutoTierLabel(selected), enabled: true, multiPass: copilotAutoTierIsMultiPass(selected) }];
    const optionTiers = options.map((option) => option.tier);
    const selectedIndex = Math.max(0, optionTiers.indexOf(selected));
    const selectedOption = options[selectedIndex];
    const selectedLabel = selectedOption?.label ?? copilotAutoTierLabel(selected);
    const selectedMultiPass = selectedOption?.multiPass === true;
    // Standard reads as a steady level; High and Max climb the same tones as effort.
    const toneKeys: ReasoningToneKey[] = options.length >= 3 ? ["steady", "deep", "max", "ultra"] : ["steady", "deep"];
    const toneOf = (index: number) => REASONING_TONE_STYLES[toneKeys[Math.min(index, toneKeys.length - 1)] ?? "steady"];
    const copilotTone = toneOf(selectedIndex);
    const refused = options.filter((option) => !option.enabled);
    const pick = (option: (typeof options)[number]) => {
      if (!option.enabled) return;
      onCopilotAutoTierChange(option.tier);
    };
    const handleOptionKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
      const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
      if (!step) return;
      event.preventDefault();
      for (let index = selectedIndex + step; index >= 0 && index < options.length; index += step) {
        const next = options[index];
        if (next?.enabled) {
          pick(next);
          copilotOptionRefs.current[index]?.focus();
          return;
        }
      }
    };
    return (
      <PickerPopover
        open={open}
        onOpenChange={(next) => setOpen(disabled ? false : next)}
        portalContainer={portalContainer}
        trigger={
          <ReasoningEffortTrigger
            label={selectedLabel}
            shortLabel={selectedLabel}
            tone={copilotTone}
            tiers={optionTiers}
            activeIndex={selectedIndex}
            compact={compact}
            disabled={disabled}
            open={open}
            ultra={false}
            squeezed={squeezed}
            action={namedAction}
            className={cn(triggerClassName, className)}
            aria-label="Copilot Fusion profile"
            title={selectedMultiPass ? "Several passes per message; each counts toward your Copilot usage." : "Copilot Fusion profile"}
          />
        }
      >
            <div
              data-copilot-fusion-picker-content="true"
              className={cn("ade-reasoning-effort-content", PICKER_BOX_CLASS, messageActions?.items.length ? "w-[328px]" : "w-[288px]")}
              role="radiogroup"
              aria-label="Copilot Fusion profile"
              style={{ "--reasoning-fill-rgb": copilotTone.rgb } as React.CSSProperties}
            >
              <div className="flex items-center justify-between gap-3 px-1 pb-2.5 pt-0.5">
                <div className="flex min-w-0 items-center gap-2 whitespace-nowrap font-sans text-[12px] leading-none text-muted-fg/72">
                  <EffortMeter tiers={optionTiers} activeIndex={selectedIndex} color={copilotTone.color} />
                  <span>Copilot Fusion</span>
                  <span className="font-semibold" style={{ color: toneText(copilotTone.color) }}>{selectedLabel}</span>
                </div>
                <span className="shrink-0 font-sans text-[10px] leading-none text-muted-fg/50">One model → Several</span>
              </div>
              <div className={SLIDER_TRACK_CLASS}>
                <div
                  className={SLIDER_THUMB_CLASS}
                  style={{
                    left: 3,
                    transform: `translateX(${selectedIndex * 100}%)`,
                    width: `calc((100% - 6px) / ${options.length})`,
                  }}
                  aria-hidden
                />
                {options.map((option, index) => {
                  const isActive = index === selectedIndex;
                  return (
                    <button
                      key={option.tier}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      aria-disabled={!option.enabled || undefined}
                      aria-label={option.enabled ? option.label : `${option.label}, not available`}
                      title={option.enabled ? option.description : option.reason ?? "Not available on this Copilot account."}
                      ref={(el) => { copilotOptionRefs.current[index] = el; }}
                      tabIndex={isActive ? 0 : -1}
                      onKeyDown={handleOptionKeyDown}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (!option.enabled) return;
                        pick(option);
                        setOpen(false);
                      }}
                      className={cn(
                        "relative z-[1] min-w-0 flex-1 rounded-full px-1 text-center font-sans text-[11px] font-medium leading-none outline-none transition-colors duration-200",
                        "focus-visible:ring-1 focus-visible:ring-fg/25",
                        option.enabled ? "cursor-pointer" : "cursor-not-allowed text-muted-fg/35 line-through decoration-fg/20",
                        option.enabled && (isActive ? "text-fg" : "text-muted-fg/65 hover:text-fg/90"),
                      )}
                      style={isActive ? { color: toneText(copilotTone.color) } : undefined}
                    >
                      <span className="block truncate">{option.label}</span>
                    </button>
                  );
                })}
              </div>
              <p className="mt-2.5 px-1 font-sans text-[10px] leading-4 text-muted-fg/60">
                {selectedMultiPass
                  ? "Several models and passes per message (draft, review, fix); each pass counts toward your Copilot usage."
                  : selectedOption?.description ?? "Copilot picks one model for each message."}
              </p>
              {refused.map((option) => (
                <p key={option.tier} className="mt-1.5 px-1 font-sans text-[10px] leading-4 text-muted-fg/45">
                  <span className="font-medium text-muted-fg/60">{option.label}:</span> {option.reason ?? "Not available on this Copilot account."}
                </p>
              ))}
              {copilotAutoTierPending ? (
                <p role="status" className="mt-2 px-1 font-sans text-[10px] leading-4 text-muted-fg/60">
                  Applies from the next message
                </p>
              ) : null}
              {messageActions?.items.length ? <MessageActionChips actions={messageActions} disabled={disabled} /> : null}
            </div>
      </PickerPopover>
    );
  }
  // A model with no levels (Antigravity puts effort in the model's name)
  // still gets its agent's actions: the same box, without the levels. Only
  // when one of them can be used: a lone greyed Goal is not worth a button.
  if (tiers.length === 0 && messageActions && usableActions && !(savedEffortOffLadder && ladderUnknown)) {
    const ActionIcon = namedAction ? MESSAGE_ACTION_ICONS[namedAction.id] : Lightning;
    return (
      <PickerPopover
        open={open}
        onOpenChange={(next) => setOpen(disabled ? false : next)}
        portalContainer={portalContainer}
        trigger={
          <ReasoningEffortTrigger
            data-reasoning-actions-trigger="true"
            label={namedAction?.label ?? "Actions"}
            shortLabel={namedAction?.label ?? "Actions"}
            labelColor={namedAction ? messageActionTextColor(namedAction.id) : undefined}
            leading={<ActionIcon size={compact ? 10 : 12} weight={namedAction ? "fill" : "regular"} aria-hidden className="shrink-0" />}
            tone={activeTone}
            tiers={meterTiers}
            activeIndex={meterIndex}
            compact={compact}
            disabled={disabled}
            open={open}
            ultra={false}
            squeezed={squeezed}
            aria-label="Actions for this message"
            className={cn(triggerClassName, className)}
          />
        }
      >
        <div
          data-reasoning-effort-picker-content="true"
          className={cn(PICKER_BOX_CLASS, messageActions.items.length >= 5 ? "w-[328px]" : "w-[288px]")}
        >
          <MessageActionChips actions={messageActions} disabled={disabled} bare />
        </div>
      </PickerPopover>
    );
  }
  if (tiers.length === 0) {
    if (!savedEffortOffLadder || !ladderUnknown) return null;
    // The saved level, shown until this machine's catalog brings the ladder.
    // There is nothing to pick from yet, so it does not open.
    return (
      <ReasoningEffortTrigger
        label={activeLabel}
        shortLabel={reasoningChipLabel(savedEffortOffLadder, useCodex56Labels) ?? activeLabel}
        tone={activeTone}
        tiers={meterTiers}
        activeIndex={meterIndex}
        compact={compact}
        disabled={false}
        open={false}
        ultra={false}
        squeezed={squeezed}
        aria-disabled
        className={cn(triggerClassName, className, "cursor-default")}
      />
    );
  }

  const shortLabel = effortLoading
    ? "Effort"
    : reasoningChipLabel(savedEffortOffLadder ?? displayedEffort, useCodex56Labels) ?? "Auto";
  return (
    // Inside a dialog, portal into it: a modal dialog blocks pointer events
    // and focus everywhere outside its content.
    <PickerPopover
      open={open}
      onOpenChange={(next) => setOpen(disabled ? false : next)}
      portalContainer={portalContainer}
      trigger={
        <ReasoningEffortTrigger
          label={effortLoading ? "Effort" : activeLabel}
          shortLabel={shortLabel}
          tone={activeTone}
          tiers={meterTiers}
          activeIndex={meterIndex}
          compact={compact}
          disabled={disabled}
          open={open}
          ultra={isUltraActive}
          squeezed={squeezed}
          action={namedAction}
          className={cn(triggerClassName, className)}
        />
      }
    >
          <div
            data-reasoning-effort-picker-content="true"
            className={cn(
              "ade-reasoning-effort-content",
              PICKER_BOX_CLASS,
              sliderTiers.length > 4 || (messageActions?.items.length ?? 0) >= 5 ? "w-[328px]" : "w-[288px]",
              isUltraActive && "ade-reasoning-effort-content-ultra",
            )}
            data-reasoning-ultra={isUltraActive ? "true" : undefined}
            style={{
              "--reasoning-fill-rgb": activeTone.rgb,
            } as React.CSSProperties}
          >
            <div className="flex items-center justify-between gap-3 px-1 pb-2.5 pt-0.5">
              <div className="flex min-w-0 items-center gap-2 font-sans text-[12px] leading-none text-muted-fg/72">
                <EffortMeter tiers={meterTiers} activeIndex={meterIndex} color={activeTone.color} />
                <span>Effort</span>
                <span
                  key={displayedEffort ?? "auto"}
                  className="ade-reasoning-effort-word font-semibold"
                  data-direction={effortTransitionDirection}
                  style={{ color: toneText(activeTone.color) }}
                >
                  {activeLabel}
                </span>
              </div>
              <span className="shrink-0 font-sans text-[10px] leading-none text-muted-fg/50">
                Faster → Smarter
              </span>
            </div>
            {sliderTiers.length > 0 ? (
              <div
                data-reasoning-slider-track
                className={cn(
                  SLIDER_TRACK_CLASS,
                  "touch-none transition-opacity duration-150",
                  isPersistentActive && "opacity-50 hover:opacity-85",
                )}
                onPointerDown={handleTrackPointerDown}
                onPointerMove={handleTrackPointerMove}
                onPointerUp={handleTrackPointerUp}
                onPointerCancel={handleTrackPointerCancel}
                onLostPointerCapture={handleTrackLostPointerCapture}
                onClickCapture={handleTrackClickCapture}
                role="radiogroup"
                aria-label="Reasoning effort"
                style={{
                  "--reasoning-slider-thumb-position": thumbLeft,
                } as React.CSSProperties}
              >
                <div
                  data-reasoning-slider-thumb
                  className={cn(
                    SLIDER_THUMB_CLASS,
                    activeIndex < 0 && "opacity-0",
                  )}
                  style={{
                    left: 3,
                    transform: "translateX(calc(var(--reasoning-slider-thumb-position) * 100%))",
                    width: `calc((100% - 6px) / ${sliderTiers.length})`,
                  }}
                  aria-hidden
                />
                {sliderTiers.map((tier, index) => {
                  const isActive = displayedEffort === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      aria-label={tierLabel(tier, useCodex56Labels)}
                      tabIndex={isActive || (activeIndex < 0 && index === 0) ? 0 : -1}
                      data-reasoning-slider-segment
                      onClick={(event) => {
                        event.stopPropagation();
                        handleSelect(tier);
                      }}
                      onKeyDown={handleSliderKeyDown}
                      className={cn(
                        "relative z-[1] min-w-0 flex-1 cursor-pointer rounded-full px-1 text-center font-sans text-[11px] font-medium leading-none outline-none transition-colors duration-200",
                        "focus-visible:ring-1 focus-visible:ring-fg/25",
                        isActive ? "text-fg" : "text-muted-fg/65 hover:text-fg/90",
                      )}
                      style={isActive ? { color: toneText(activeTone.color) } : undefined}
                    >
                      <span className="block truncate">{reasoningEffortTrackLabel(tier, sliderTiers.length, tierLabel(tier, useCodex56Labels))}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {isUltraActive ? (
              <p
                className="ade-reasoning-ultra-warning mt-2.5 px-1 font-sans text-[10px] leading-4 text-fuchsia-100/75"
                data-reasoning-ultra-warning="true"
              >
                Automatically delegates work across multiple agents and can consume task limits faster.
              </p>
            ) : null}
            {hasPersistent ? (
              <PickerSwitchRow
                label="Persistent"
                leadingGlyph="∞"
                leadingGlyphColor={isPersistentActive ? toneText(REASONING_TONE_STYLES.persistent.color) : undefined}
                description="Keep working autonomously on long-running tasks (up to 24h)."
                tone="persistent"
                dataAttr="data-reasoning-persistent-switch"
                active={isPersistentActive}
                disabled={disabled}
                onChange={handlePersistentToggle}
              />
            ) : null}
            {messageActions?.items.length ? <MessageActionChips actions={messageActions} disabled={disabled} /> : null}
            {daybreak ? (
              <PickerSwitchRow
                label="Daybreak"
                description={daybreak.blocked?.reason === "enrollmentRequired"
                  ? "Your OpenAI account needs to enroll in Daybreak before this chat can use it."
                  : daybreak.blocked?.reason === "unavailableForModel"
                    ? "Daybreak isn't available for this model."
                    : "Broader access for authorized cybersecurity work in this chat."}
                tone="daybreak"
                dataAttr="data-reasoning-daybreak-switch"
                active={daybreak.active}
                disabled={disabled || Boolean(daybreak.blocked)}
                onChange={daybreak.onChange}
              />
            ) : null}
            {daybreak?.blocked?.enrollUrl ? (
              <button
                type="button"
                data-reasoning-daybreak-enroll="true"
                onClick={() => openExternalUrl(daybreak.blocked!.enrollUrl!)}
                className="mt-1 self-start rounded-md px-1 py-1 font-sans text-[11px] font-semibold text-fg/80 underline-offset-2 outline-none hover:underline focus-visible:ring-1 focus-visible:ring-fg/25"
              >
                Enroll in Daybreak
              </button>
            ) : null}
          </div>
    </PickerPopover>
  );
});

/** The box every picker popover draws. */
const PICKER_BOX_CLASS =
  "relative isolate flex flex-col overflow-hidden rounded-2xl border border-fg/[0.08] bg-(color:--work-popover-bg) p-2.5 shadow-[0_18px_48px_rgba(0,0,0,0.58)] backdrop-blur-md";

/** A picker's trigger and its popover above it, portalled into a dialog when inside one. */
function PickerPopover({
  open,
  onOpenChange,
  portalContainer,
  trigger,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  portalContainer: HTMLElement | null | undefined;
  trigger: React.ReactElement;
  children: React.ReactNode;
}) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          avoidCollisions
          className="outline-none"
          style={{ zIndex: Z_LAYERS.popover }}
          onCloseAutoFocus={keepFocusMovedElsewhere}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/**
 * Shared switch row shown under the linear effort slider (Codex Persistent mode
 * and Daybreak).
 */
function PickerSwitchRow({
  label,
  leadingGlyph,
  leadingGlyphColor,
  description,
  tone,
  dataAttr,
  active,
  disabled,
  onChange,
}: {
  label: string;
  leadingGlyph?: string;
  leadingGlyphColor?: string;
  description: string;
  tone: "persistent" | "daybreak";
  dataAttr: "data-reasoning-persistent-switch" | "data-reasoning-daybreak-switch";
  active: boolean;
  disabled: boolean;
  onChange: (active: boolean) => void;
}) {
  const dataProps = { [dataAttr]: "true" };
  return (
    <>
      <div className="mx-0.5 mt-2.5 h-px bg-fg/[0.06]" />
      <button
        type="button"
        role="switch"
        aria-checked={active}
        disabled={disabled}
        {...dataProps}
        onClick={(event) => {
          event.stopPropagation();
          onChange(!active);
        }}
        className="mt-1.5 flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-1 py-1.5 text-left outline-none transition-colors hover:bg-fg/[0.04] focus-visible:ring-1 focus-visible:ring-fg/25 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent"
      >
        <span className="flex min-w-0 flex-col gap-1">
          <span className="flex items-center gap-1.5 self-start font-sans text-[12px] font-semibold leading-none text-fg/85">
            {leadingGlyph ? (
              <span aria-hidden style={leadingGlyphColor ? { color: leadingGlyphColor } : undefined}>
                {leadingGlyph}
              </span>
            ) : null}
            <span>{label}</span>
          </span>
          <span className="font-sans text-[10px] leading-4 text-muted-fg/60">{description}</span>
        </span>
        <span aria-hidden className="ade-picker-switch" data-tone={tone} data-on={active ? "true" : "false"} />
      </button>
    </>
  );
}

type TriggerProps = {
  label: string;
  shortLabel: string;
  tone: (typeof REASONING_TONE_STYLES)[ReasoningToneKey];
  tiers: readonly string[];
  activeIndex: number;
  compact: boolean;
  disabled: boolean;
  open: boolean;
  ultra: boolean;
  squeezed: boolean;
  /** A per-message action that is on, named after the level in its colour. */
  action?: { id: MessageActionChipId; label: string } | null;
  /** In place of the effort bars (the actions-only trigger's icon). */
  leading?: React.ReactNode;
  /** The label's colour when it is not the effort's tone. */
  labelColor?: string;
  className?: string;
};

const ReasoningEffortTrigger = memo(
  forwardRef<HTMLButtonElement, TriggerProps & React.ButtonHTMLAttributes<HTMLButtonElement>>(
    function ReasoningEffortTrigger(
      { label, shortLabel, tone, tiers, activeIndex, compact, disabled, open, ultra, squeezed, action, leading, labelColor, className, "aria-label": ariaLabel, title, ...rest },
      ref,
    ) {
      const name = ariaLabel ?? "Reasoning effort";
      return (
        <button
          {...rest}
          ref={ref}
          type="button"
          data-state={open ? "open" : "closed"}
          data-reasoning-effort-picker-trigger="true"
          data-reasoning-ultra={ultra ? "true" : undefined}
          disabled={disabled}
          aria-label={name}
          title={title ?? (squeezed ? `${name}: ${label}` : name)}
          aria-haspopup="dialog"
          aria-expanded={open}
          className={cn(
            "inline-flex min-w-0 items-center rounded-md border font-sans transition-colors duration-150",
            compact
              ? "h-6 gap-1.5 px-1.5 text-[9px]"
              : "h-8 gap-2 px-2.5 text-[11px] sm:text-[12px]",
            "border-fg/[0.06] bg-fg/[0.03] text-fg/80 hover:border-fg/[0.12] hover:bg-fg/[0.06]",
            ultra && "ade-reasoning-effort-trigger-ultra",
            open && "border-fg/[0.12] bg-fg/[0.06]",
            disabled && "cursor-not-allowed opacity-60 hover:border-fg/[0.06] hover:bg-fg/[0.03]",
            className,
          )}
        >
          {leading ?? <EffortMeter tiers={tiers} activeIndex={activeIndex} color={tone.color} compact={compact} />}
          <span
            data-reasoning-chip="true"
            className={cn(
              "shrink-0 font-medium leading-none",
              compact ? "text-[9px]" : "text-[11px] sm:text-[12px]",
            )}
            style={{ color: labelColor ?? toneText(tone.color) }}
          >
            {squeezed ? (
              <span className="hidden @3xl:inline">{label}</span>
            ) : (
              <>
                <span className="hidden @sm:inline">{label}</span>
                <span className="@sm:hidden">{shortLabel}</span>
              </>
            )}
          </span>
          {action ? (
            // "· Swarm" where there is room, else a dot in the action's colour.
            <span
              data-reasoning-action={action.label}
              className={cn("shrink-0 font-medium leading-none", compact ? "text-[9px]" : "text-[11px] sm:text-[12px]")}
              style={{ color: messageActionTextColor(action.id) }}
            >
              <span className={squeezed ? "hidden @3xl:inline" : "hidden @sm:inline"}>· {action.label}</span>
              <span
                aria-hidden
                className={cn("inline-block h-1.5 w-1.5 rounded-full align-middle", squeezed ? "@3xl:hidden" : "@sm:hidden")}
                style={{ backgroundColor: messageActionTextColor(action.id) }}
              />
            </span>
          ) : null}
          <CaretDown
            size={compact ? 9 : 10}
            weight="bold"
            className={cn(
              "shrink-0 text-muted-fg/60 transition-transform duration-150",
              open && "rotate-180 text-fg/80",
            )}
          />
        </button>
      );
    },
  ),
);

/**
 * Rising bars, one per tier, lit up to the current effort in its tone. It says
 * "how hard will it think" at a glance, before the label is read.
 */
export const EffortMeter = memo(function EffortMeter({
  tiers,
  activeIndex,
  color,
  compact = false,
}: {
  tiers: readonly string[];
  activeIndex: number;
  color: string;
  compact?: boolean;
}) {
  const total = Math.max(1, tiers.length);
  const minHeight = compact ? 3 : 4;
  const maxHeight = compact ? 10 : 12;
  return (
    <span aria-hidden data-reasoning-meter="true" className="inline-flex shrink-0 items-end gap-[2px]">
      {tiers.map((tier, index) => {
        const height = total <= 1
          ? maxHeight
          : minHeight + ((maxHeight - minHeight) * index) / (total - 1);
        const lit = activeIndex >= 0 && index <= activeIndex;
        return (
          <span
            key={tier}
            className={cn(
              "w-[3px] rounded-full transition-colors duration-200",
              !lit && "bg-fg/[0.16]",
            )}
            style={{ height, ...(lit ? { backgroundColor: toneText(color) } : {}) }}
          />
        );
      })}
    </span>
  );
});

/**
 * The effort this control WOULD display for a model when no explicit value is
 * set: the remembered effort for that model's family, validated against the
 * model's own tiers.
 *
 * Exported so the owner of the value can resolve it BEFORE sending. The picker
 * used to display this fallback while the send path read the unset value, so
 * the trigger said "High" and the request went out on the model default. The
 * fix belongs here, not in an effect that writes its parent's state on mount —
 * this control renders at a dozen call sites, several of which persist every
 * onChange straight to the backend.
 */
export function resolveDisplayedReasoningEffort(args: {
  tiers: readonly string[];
  explicitEffort: string | null;
  rememberedForFamily: string | null;
  modelDefault: string | null;
}): string | null {
  const validModelDefault = args.modelDefault && args.tiers.includes(args.modelDefault)
    ? args.modelDefault
    : null;
  if (args.explicitEffort) {
    return args.tiers.includes(args.explicitEffort) ? args.explicitEffort : validModelDefault;
  }
  if (args.rememberedForFamily) {
    return args.tiers.includes(args.rememberedForFamily) ? args.rememberedForFamily : validModelDefault;
  }
  // Nothing set: the model's own default when its ladder lists one, so a model
  // with no "Auto" level (Claude) shows the level it runs on, and an owner
  // that sends this value sends that level rather than none. Null only for a
  // model that names no default: there the provider's own choice runs (Auto).
  return validModelDefault;
}

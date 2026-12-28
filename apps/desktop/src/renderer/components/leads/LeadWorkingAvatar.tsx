import React, { useEffect, useRef, useState } from "react";
import {
  ArrowsClockwise,
  ArrowsInSimple,
  Brain,
  Eye,
  Flask,
  MagnifyingGlass,
  PencilSimple,
  UsersThree,
} from "@phosphor-icons/react";
import {
  DEFAULT_LEAD_AVATAR_COLOR,
  normalizeLeadHexColor,
  type SessionLeadConfig,
} from "../../../shared/lead";
import {
  resolveLeadTurnPhase,
  type LeadActivityBucket,
  type LeadTurnPhase,
} from "../../../shared/leadOperationalState";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";
import { usePaneOffScreen } from "../../lib/parkedSurface";
import { useAppearanceStore } from "../../state/appearanceStore";
import { cn } from "../ui/cn";
import type { DaexActivityKind } from "../ui/daexActivityGlyph";
import { LeadAvatar } from "./LeadAvatar";

export const FOOTER_AVATAR_SIZE = 28;

/**
 * Calm, authoritative activity symbol shown when a Lead's own turn is active:
 * 6 high-level phases (thinking, checking, editing, testing, reviewing,
 * delegating) plus system states (compacting, retrying).
 */
export type LeadActivitySymbolKind = LeadTurnPhase;

/**
 * Resolve the calm semantic activity symbol for a Lead's own live turn from
 * real SDK/tool indicator signals and the host `sessionActivityDetector`.
 */
export function resolveLeadActivitySymbolKind(args: {
  indicatorKind: DaexActivityKind;
  detectedBucket?: LeadActivityBucket | null;
  compacting?: boolean;
}): LeadActivitySymbolKind {
  return resolveLeadTurnPhase(args);
}

/** Relative sRGB luminance (0..1) used to keep pale/yellow Lead colors legible on light surfaces. */
export function leadColorLuminance(hex: string): number {
  const normalized = normalizeLeadHexColor(hex, DEFAULT_LEAD_AVATAR_COLOR).slice(1);
  const full = normalized.length === 3
    ? `${normalized[0]}${normalized[0]}${normalized[1]}${normalized[1]}${normalized[2]}${normalized[2]}`
    : normalized;
  const r = Number.parseInt(full.slice(0, 2), 16) / 255;
  const g = Number.parseInt(full.slice(2, 4), 16) / 255;
  const b = Number.parseInt(full.slice(4, 6), 16) / 255;
  const linear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function leadContrastTone(hex: string): "pale" | "bright" | "dark" | "normal" {
  const lum = leadColorLuminance(hex);
  if (lum >= 0.78) return "pale";
  if (lum >= 0.52) return "bright";
  if (lum <= 0.11) return "dark";
  return "normal";
}

function ActivitySymbolIcon({ kind }: { kind: LeadActivitySymbolKind }) {
  const size = 20;
  switch (kind) {
    case "checking":
      return <MagnifyingGlass size={size} weight="bold" aria-hidden />;
    case "editing":
      return <PencilSimple size={size} weight="bold" aria-hidden />;
    case "testing":
      return <Flask size={size} weight="bold" aria-hidden />;
    case "reviewing":
      return <Eye size={size} weight="bold" aria-hidden />;
    case "delegating":
      return <UsersThree size={size} weight="bold" aria-hidden />;
    case "compacting":
      return <ArrowsInSimple size={size} weight="bold" aria-hidden />;
    case "retrying":
      return <ArrowsClockwise size={size} weight="bold" aria-hidden />;
    case "thinking":
    default:
      return <Brain size={size} weight="bold" aria-hidden />;
  }
}

export type LeadWorkingAvatarMode =
  /** Lead's own turn is active: filled avatar smoothly morphs into the Lead-colored activity symbol. */
  | "activity"
  /** Lead is idle while helpers work: familiar Lead avatar with calm working pose. */
  | "helpers"
  /** Blocked on user or unresolved failure: still tilted/attentive Lead avatar. */
  | "blocked"
  /** Still/quiet avatar (reduced motion or resting). */
  | "still";

/** How long a cross-fading outgoing activity icon stays mounted during a symbol swap. */
const SYMBOL_SWAP_MS = 200;

/**
 * Clean, restrained filled-shape transition for the Lead thread status line.
 *
 * - Zero outline tracing, zero internal wireframe strokes, zero sweeping light.
 * - Fixed `28×28` slot: zero jump, zero clipping, zero layout shift across all
 *   Lead shapes (including cutouts and multi-subpath silhouettes).
 * - Preserves the Lead's color and character with theme-aware contrast safety
 *   for both light and dark surfaces.
 * - Compositor-only CSS transforms/opacities on HTML wrappers (zero per-frame
 *   JS rAF loop, pauses automatically when parked/off-screen or reduced motion).
 */
export const LeadWorkingAvatar = React.memo(function LeadWorkingAvatar({
  lead,
  seed,
  mode,
  activitySymbol = "thinking",
}: {
  lead: SessionLeadConfig;
  seed: string;
  mode: LeadWorkingAvatarMode;
  activitySymbol?: LeadActivitySymbolKind;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const offScreen = usePaneOffScreen(rootRef, { parked: true });
  const systemReduced = usePrefersReducedMotion();
  const reducedMotion = useAppearanceStore((s) => s.interfacePreferences.reduceMotion) || systemReduced;

  const color = normalizeLeadHexColor(lead.avatar?.color, DEFAULT_LEAD_AVATAR_COLOR);
  const contrastTone = leadContrastTone(color);

  // When a Lead turn starts, hold the filled Lead avatar for a brief recognition
  // beat before morphing into the activity symbol so the filled-shape transition
  // reads clearly on entry, then stays morphed across activity switches.
  const [activityEngaged, setActivityEngaged] = useState(() => mode === "activity" && reducedMotion);
  useEffect(() => {
    if (mode !== "activity") {
      setActivityEngaged(false);
      return undefined;
    }
    if (reducedMotion || offScreen) {
      setActivityEngaged(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setActivityEngaged(true), 220);
    return () => window.clearTimeout(timer);
  }, [mode, reducedMotion, offScreen]);

  const morphed = mode === "activity" && activityEngaged;

  // Smoothly cross-fade between activity symbols without remounting the vessel.
  const [symbolSlot, setSymbolSlot] = useState<{
    current: LeadActivitySymbolKind;
    previous: LeadActivitySymbolKind | null;
    version: number;
  }>({ current: activitySymbol, previous: null, version: 0 });

  useEffect(() => {
    if (activitySymbol === symbolSlot.current) return undefined;
    if (reducedMotion) {
      setSymbolSlot({ current: activitySymbol, previous: null, version: symbolSlot.version + 1 });
      return undefined;
    }
    setSymbolSlot((prev) => ({
      current: activitySymbol,
      previous: prev.current,
      version: prev.version + 1,
    }));
    const timer = window.setTimeout(() => {
      setSymbolSlot((prev) => (prev.previous ? { ...prev, previous: null } : prev));
    }, SYMBOL_SWAP_MS);
    return () => window.clearTimeout(timer);
  }, [activitySymbol, reducedMotion, symbolSlot.current, symbolSlot.version]);

  const avatarState = mode === "helpers" ? "working" : mode === "blocked" ? "blocked" : "idle";
  const avatarStill = mode !== "helpers" || reducedMotion || offScreen;
  const animatePulse = morphed && !reducedMotion && !offScreen;

  return (
    <div
      ref={rootRef}
      data-testid="lead-working-avatar"
      data-lead-avatar-mode={mode}
      data-lead-activity-symbol={morphed ? activitySymbol : undefined}
      data-lead-contrast={contrastTone}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      style={{
        width: FOOTER_AVATAR_SIZE,
        height: FOOTER_AVATAR_SIZE,
        "--ade-lead-color": color,
      } as React.CSSProperties}
      className={cn(
        "ade-lead-morph-slot relative inline-flex shrink-0 items-center justify-center",
        morphed && "ade-lead-morph-slot--activity",
      )}
      aria-hidden
    >
      {/* Filled Lead avatar layer: visible when helpers work / blocked / transitioning. */}
      <span className="ade-lead-morph-face">
        <LeadAvatar
          lead={lead}
          seed={seed}
          size={FOOTER_AVATAR_SIZE}
          state={avatarState}
          still={avatarStill}
          followPointer={false}
          generating={false}
        />
      </span>

      {/* Filled Lead-colored activity emblem layer: blooms smoothly from the same center. */}
      <span
        className={cn(
          "ade-lead-morph-emblem",
          animatePulse && "ade-lead-morph-emblem--alive",
        )}
        data-loop-clock={animatePulse ? "off" : undefined}
      >
        {symbolSlot.previous ? (
          <span
            key={`out-${symbolSlot.version}-${symbolSlot.previous}`}
            className="ade-lead-morph-icon ade-lead-morph-icon--out"
          >
            <ActivitySymbolIcon kind={symbolSlot.previous} />
          </span>
        ) : null}
        <span
          key={`in-${symbolSlot.version}-${symbolSlot.current}`}
          className={cn(
            "ade-lead-morph-icon",
            symbolSlot.version > 0 && !reducedMotion && "ade-lead-morph-icon--in",
          )}
        >
          <ActivitySymbolIcon kind={symbolSlot.current} />
        </span>
      </span>
    </div>
  );
});

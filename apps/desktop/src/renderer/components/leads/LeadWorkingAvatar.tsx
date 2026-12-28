import React from "react";
import {
  DEFAULT_LEAD_AVATAR_COLOR,
  normalizeLeadHexColor,
  type SessionLeadConfig,
} from "../../../shared/lead";
import { usePrefersReducedMotion } from "../../hooks/usePrefersReducedMotion";
import { useAppearanceStore } from "../../state/appearanceStore";
import { LeadAvatar } from "./LeadAvatar";

export const FOOTER_AVATAR_SIZE = 28;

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

export function leadContrastTone(hex: string): "pale" | "bright" | "dark" | "normal" {
  const lum = leadColorLuminance(hex);
  if (lum >= 0.78) return "pale";
  if (lum >= 0.34) return "bright";
  if (lum <= 0.14) return "dark";
  return "normal";
}

export type LeadWorkingAvatarMode =
  /** Lead is idle while helpers work: familiar Lead avatar with calm working pose. */
  | "helpers"
  /** Blocked on user or unresolved failure: still tilted/attentive Lead avatar. */
  | "blocked";

/**
 * Calm, recognizable Lead avatar for the thread status line.
 *
 * - Zero outline tracing, zero internal wireframe strokes, zero sweeping light.
 * - Fixed `28×28` slot: zero jump, zero clipping, zero layout shift.
 * - Preserves the Lead's color and character with reduced-motion support.
 */
export const LeadWorkingAvatar = React.memo(function LeadWorkingAvatar({
  lead,
  seed,
  mode,
}: {
  lead: SessionLeadConfig;
  seed: string;
  mode: LeadWorkingAvatarMode;
}) {
  const systemReduced = usePrefersReducedMotion();
  const reducedMotion = useAppearanceStore((s) => s.interfacePreferences.reduceMotion) || systemReduced;
  const state = mode === "helpers" ? "working" : "blocked";
  const still = mode !== "helpers" || reducedMotion;

  return (
    <div
      data-testid="lead-working-avatar"
      data-lead-avatar-mode={mode}
      style={{ width: FOOTER_AVATAR_SIZE, height: FOOTER_AVATAR_SIZE }}
      className="inline-flex shrink-0 items-center justify-center"
      aria-hidden
    >
      <LeadAvatar
        lead={lead}
        seed={seed}
        size={FOOTER_AVATAR_SIZE}
        state={state}
        still={still}
        followPointer={false}
        generating={false}
      />
    </div>
  );
});

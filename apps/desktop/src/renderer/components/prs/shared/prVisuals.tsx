import React from "react";
import { CircleNotch } from "@phosphor-icons/react";
import type { PrChecksStatus, PrReviewStatus, PrState } from "../../../../shared/types";
import { COLORS, SANS_FONT, inlineBadge } from "../../lanes/laneDesignTokens";

type PrBadgeSpec = {
  label: string;
  color: string;
  bg: string;
  border: string;
};

/** The tokens are CSS variables, so alpha goes through color-mix, not a hex suffix. */
function colorBadge(color: string) {
  return {
    color,
    bg: `color-mix(in srgb, ${color} 9%, transparent)`,
    border: `color-mix(in srgb, ${color} 19%, transparent)`,
  };
}

export function getPrStateBadge(state: PrState): PrBadgeSpec {
  if (state === "draft") return { label: "Draft", ...colorBadge(COLORS.accent) };
  if (state === "open") return { label: "Open", ...colorBadge(COLORS.info) };
  if (state === "merged") return { label: "Merged", ...colorBadge(COLORS.success) };
  return { label: "Closed", ...colorBadge(COLORS.textSecondary) };
}

export function getPrCiDotColor(args: {
  checksStatus: PrChecksStatus;
  ciRunning?: boolean;
}): string {
  if (args.ciRunning || args.checksStatus === "pending") return COLORS.info;
  if (args.checksStatus === "failing") return COLORS.danger;
  if (args.checksStatus === "passing") return COLORS.success;
  // `not_run`/`none`: nothing verified the commit, so it stays muted. Only an
  // explicit `passing` above earns green.
  return COLORS.textMuted;
}

export function getPrReviewDotColor(args: { reviewStatus: PrReviewStatus }): string {
  if (args.reviewStatus === "changes_requested") return COLORS.danger;
  if (args.reviewStatus === "approved") return COLORS.success;
  if (args.reviewStatus === "requested") return COLORS.warning;
  return COLORS.textMuted;
}

export function InlinePrBadge(props: { label: string; color: string; bg: string; border: string }) {
  const { label, color, bg, border } = props;
  return <span style={inlineBadge(color, { background: bg, border: `1px solid ${border}` })}>{label}</span>;
}

export function PrCiRunningIndicator(props: {
  showLabel?: boolean;
  label?: string;
  color?: string;
  size?: number;
  title?: string;
}) {
  const {
    showLabel = false,
    label = "Running",
    color = COLORS.warning,
    size = 10,
    title = "CI checks are still running",
  } = props;

  if (!showLabel) {
    return (
      <span
        aria-label="CI running"
        title={title}
        style={{ display: "inline-flex", alignItems: "center", color }}
      >
        <CircleNotch size={size} className="animate-spin" />
      </span>
    );
  }

  return (
    <span
      aria-label="CI running"
      title={title}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "2px 6px",
        borderRadius: 999,
        border: `1px solid color-mix(in srgb, ${color} 15%, transparent)`,
        background: `color-mix(in srgb, ${color} 7%, transparent)`,
        color,
        fontFamily: SANS_FONT,
        fontSize: 10,
        fontWeight: 500,
        lineHeight: 1,
      }}
    >
      <CircleNotch size={size} className="animate-spin" />
      <span>{label}</span>
    </span>
  );
}

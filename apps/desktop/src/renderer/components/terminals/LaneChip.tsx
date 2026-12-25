import type { ButtonHTMLAttributes, HTMLAttributes } from "react";
import { cn } from "../ui/cn";
import { LaneIcon } from "../ui/vcsIcons";
import { LaneNamingLabel } from "./LaneNamingLabel";
import { toneText } from "../lanes/laneDesignTokens";

// The theme text colour, not white, so an uncoloured lane still reads on a
// light page.
const DEFAULT_LANE_COLOR = "var(--color-fg)";

export function laneDisplayColor(laneColor?: string | null): string {
  const trimmed = laneColor?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_LANE_COLOR;
}

export function LaneLogoMark({
  color,
  size = 10,
}: {
  color: string;
  size?: number;
}) {
  return <LaneIcon size={size} weight="regular" className="shrink-0" style={{ color: toneText(color) }} />;
}

export type LaneChipProps = {
  laneName: string;
  laneColor?: string | null;
  /** Cap for the name. A number is px; a string is used verbatim (e.g. "100%"). */
  maxWidth?: number | string;
  compact?: boolean;
  naming?: boolean;
  className?: string;
  onClick?: () => void;
} & Omit<HTMLAttributes<HTMLElement>, "onClick" | "children">;

export function LaneChip({
  laneName,
  laneColor,
  maxWidth = 140,
  compact = false,
  naming = false,
  className,
  onClick,
  style,
  ...rest
}: LaneChipProps) {
  const color = laneDisplayColor(laneColor);
  const chipClassName = cn(
    "inline-flex min-w-0 items-center gap-1 font-medium leading-none select-none",
    compact ? "text-[9px]" : "text-[10px]",
    onClick ? "cursor-pointer transition-opacity hover:opacity-80" : null,
    className,
  );
  const chipStyle = {
    maxWidth,
    color: toneText(color),
    ...style,
  };
  const displayedName = naming ? "Naming lane…" : laneName;
  const label = (
    <>
      <LaneLogoMark color={color} size={compact ? 9 : 10} />
      <span className="overflow-hidden text-ellipsis whitespace-nowrap">
        <LaneNamingLabel laneName={laneName} naming={naming} />
      </span>
    </>
  );

  if (onClick) {
    return (
      <button
        {...(rest as ButtonHTMLAttributes<HTMLButtonElement>)}
        type="button"
        onClick={onClick}
        className={chipClassName}
        style={chipStyle}
        title={displayedName}
      >
        {label}
      </button>
    );
  }

  return (
    <span
      {...rest}
      className={chipClassName}
      style={chipStyle}
      title={displayedName}
    >
      {label}
    </span>
  );
}

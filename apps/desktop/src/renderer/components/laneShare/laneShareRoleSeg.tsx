import React from "react";
import { ChatCircleText, Eye, SlidersHorizontal, UsersThree, type IconWeight } from "@phosphor-icons/react";
import { LANE_SHARE_ROLES, type LaneShareRole } from "./laneShareIdentity";
import "./laneShare.css";

/**
 * The role is the one thread that runs through every sharing surface: the
 * same icon and the same quiet tone (neutral for View, the DAEX accent for
 * Feedback, amber for Collaborate) on the sliding level control, the role chip
 * of a row and the crest of the share link dialog. Motion here only ever
 * answers a click: the thumb springs to the picked level, a check draws once.
 */

export function LaneShareRoleIcon({ role, size = 13, weight = "regular" }: { role: LaneShareRole | "custom"; size?: number; weight?: IconWeight }) {
  switch (role) {
    case "view": return <Eye size={size} weight={weight} aria-hidden />;
    case "feedback": return <ChatCircleText size={size} weight={weight} aria-hidden />;
    case "collaborate": return <UsersThree size={size} weight={weight} aria-hidden />;
    default: return <SlidersHorizontal size={size} weight={weight} aria-hidden />;
  }
}

/**
 * View | Feedback | Collaborate, with a thumb that springs between them.
 * `pressed` buttons for a picker that acts at once (the Share panel),
 * `radio` for a form value (Settings › Default access). A custom set of
 * rights adds a fourth, disabled "Custom" slot so the thumb still says where
 * the rights stand.
 */
export function LaneShareRoleSeg({
  value,
  onPick,
  disabled = false,
  semantics = "pressed",
  ariaLabel,
  showCustom = false,
  testId,
  buttonTestId,
  className,
}: {
  value: LaneShareRole | "custom";
  onPick: (role: LaneShareRole) => void;
  disabled?: boolean;
  semantics?: "pressed" | "radio";
  ariaLabel: string;
  /** Show a "Custom" slot when the value is custom. */
  showCustom?: boolean;
  testId?: string;
  buttonTestId?: (role: LaneShareRole) => string;
  className?: string;
}) {
  const custom = value === "custom" && showCustom;
  const count = LANE_SHARE_ROLES.length + (custom ? 1 : 0);
  const index = value === "custom" ? (custom ? LANE_SHARE_ROLES.length : -1) : LANE_SHARE_ROLES.findIndex((option) => option.role === value);
  const radio = semantics === "radio";
  const radioRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  // When `value === "custom"` (none of the 3 radios is checked), keep the first
  // radio tabbable so keyboard users can still enter the radiogroup.
  const activeRadioIndex = index >= 0 && index < LANE_SHARE_ROLES.length ? index : 0;

  const handleRadioKeyDown = (optionIndex: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!radio || disabled) return;
    const total = LANE_SHARE_ROLES.length;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (optionIndex + 1) % total;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (optionIndex - 1 + total) % total;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = total - 1;
    }
    if (nextIndex == null) return;
    event.preventDefault();
    onPick(LANE_SHARE_ROLES[nextIndex]!.role);
    radioRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      className={className ? `ade-ls-seg ${className}` : "ade-ls-seg"}
      role={radio ? "radiogroup" : "group"}
      aria-label={ariaLabel}
      data-role={value}
      data-disabled={disabled || undefined}
      style={{ "--seg-n": count, "--seg-idx": Math.max(index, 0) } as React.CSSProperties}
      data-testid={testId}
    >
      <span className="ade-ls-seg-thumb" data-hidden={index < 0 || undefined} aria-hidden />
      {LANE_SHARE_ROLES.map((option, optionIndex) => {
        const on = value === option.role;
        return (
          <button
            key={option.role}
            ref={(el) => { radioRefs.current[optionIndex] = el; }}
            type="button"
            className="ade-ls-seg-opt"
            data-role={option.role}
            data-on={on || undefined}
            {...(radio ? { role: "radio", "aria-checked": on, tabIndex: optionIndex === activeRadioIndex ? 0 : -1 } : { "aria-pressed": on })}
            title={option.hint}
            disabled={disabled}
            onClick={() => onPick(option.role)}
            onKeyDown={(event) => handleRadioKeyDown(optionIndex, event)}
            data-testid={buttonTestId?.(option.role)}
          >
            <LaneShareRoleIcon role={option.role} weight={on ? "fill" : "regular"} />
            <span className="ade-ls-seg-label">{option.label}</span>
          </button>
        );
      })}
      {custom ? (
        <button type="button" className="ade-ls-seg-opt" data-role="custom" data-on {...(radio ? { role: "radio", "aria-checked": true, tabIndex: -1 } : { "aria-pressed": true })} disabled>
          <LaneShareRoleIcon role="custom" weight="fill" />
          <span className="ade-ls-seg-label">Custom</span>
        </button>
      ) : null}
    </div>
  );
}

/** A role as a small tinted chip: its icon and its word. */
export function LaneShareRoleChip({ role, label, title, className }: { role: LaneShareRole | "custom"; label: string; title?: string; className?: string }) {
  return (
    <span className={className ? `ade-ls-chip ${className}` : "ade-ls-chip"} data-role={role} title={title}>
      <LaneShareRoleIcon role={role} size={11} weight="bold" />
      <span className="ade-ls-chip-text">{label}</span>
    </span>
  );
}

/**
 * A check that draws itself once (stroke-dashoffset), with an optional ring
 * drawn first. Re-keyed by its parent to draw again; nothing loops.
 */
export function LaneShareDrawnCheck({ size = 14, ring = false, className }: { size?: number; ring?: boolean; className?: string }) {
  return (
    <svg
      className={className ? `ade-ls-check ${className}` : "ade-ls-check"}
      data-ring={ring || undefined}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
    >
      {ring ? <circle className="ade-ls-check-ring" cx="12" cy="12" r="10.25" pathLength={1} /> : null}
      <path className="ade-ls-check-tick" d={ring ? "M7.6 12.4l3 3 5.8-6.4" : "M5 12.6l4.4 4.4L19 7.4"} pathLength={1} />
    </svg>
  );
}

/**
 * A note that opens and closes in place (grid rows 0fr to 1fr) rather than
 * jumping the layout. It keeps its content through the close, then drops it.
 */
export function LaneShareReveal({ open, children, className }: { open: boolean; children: React.ReactNode; className?: string }) {
  const [mounted, setMounted] = React.useState(open);
  React.useEffect(() => {
    if (open) { setMounted(true); return undefined; }
    const timer = window.setTimeout(() => setMounted(false), 240);
    return () => window.clearTimeout(timer);
  }, [open]);
  return (
    <div className={className ? `ade-ls-reveal ${className}` : "ade-ls-reveal"} data-open={open || undefined} aria-hidden={!open || undefined}>
      <div className="ade-ls-reveal-inner">{open || mounted ? children : null}</div>
    </div>
  );
}

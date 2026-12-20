import type { CSSProperties } from "react";
import { Monitor } from "@phosphor-icons/react";
import { botColorById, type BotLook } from "../../../shared/types/bots";
import type { ScreenControlMode, ScreenControlState } from "../../../shared/types/screenControl";
import {
  LIVE_SCREEN_NAME,
  liveScreenPillLabel,
  liveScreenStatusLabel,
  screenPhaseLine,
  screenTone,
} from "./screenControlCopy";
import "./screenControl.css";

export type ScreenControlPillProps = {
  state: ScreenControlState | null;
  blockedReason: string | null;
  /** Scout's look for subtle accent tinting while Live Screen is active. */
  look?: BotLook | null;
  /** Scout's display name for tooltips and accessibility labels. */
  scoutName?: string;
  /** Primary binary Live Screen toggle handler. */
  onToggle?: () => void;
  /** Legacy compatibility props (ignored — no 5-mode dropdown). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onPick?: (mode: ScreenControlMode) => void;
};

/**
 * Single sleek `Live Screen` toggle button in a Scout's header (and expanded
 * pop-out window header). Binary model: either Off or Live — zero mode menus.
 */
export function ScreenControlPill({
  state,
  blockedReason,
  look = null,
  scoutName,
  onToggle,
  onPick,
}: ScreenControlPillProps) {
  const blocked = blockedReason != null;
  const live = state?.live ?? null;
  const isLive = live?.active === true;
  const tone = blocked ? "" : screenTone(state);
  const isPulsing = !blocked && isLive && (
    live.phase === "starting"
    || (live.phase === "listening" && !live.muted)
    || live.phase === "acting"
    || live.phase === "handoff"
  );
  const accent = look ? botColorById(look.color) : null;
  const pillStyle = accent
    ? ({
        "--scout-accent": accent.dark,
        "--scout-accent-light": accent.light,
      } as CSSProperties)
    : undefined;

  const statusLine = isLive
    ? liveScreenStatusLabel(live, scoutName)
    : screenPhaseLine(state, scoutName);
  const label = blocked ? LIVE_SCREEN_NAME : liveScreenPillLabel(live);
  const tooltip = blockedReason
    ?? (isLive
      ? `${LIVE_SCREEN_NAME} — ${statusLine}. Click to stop.`
      : statusLine ?? `Start ${LIVE_SCREEN_NAME}`);

  return (
    <button
      type="button"
      className="ade-screen-pill"
      style={pillStyle}
      data-testid="screen-control-pill"
      data-tone={tone}
      data-live={isPulsing ? "" : undefined}
      aria-pressed={isLive && !blocked}
      aria-disabled={blocked || undefined}
      aria-label={blocked ? `${LIVE_SCREEN_NAME}: ${blockedReason}` : `${LIVE_SCREEN_NAME}: ${isLive ? statusLine : "Off"}`}
      title={tooltip}
      onClick={() => {
        if (blocked) return;
        if (onToggle) {
          onToggle();
        } else if (onPick) {
          onPick(isLive ? "off" : "assist");
        }
      }}
    >
      {isLive && !blocked ? (
        <span className="ade-screen-pill-dot" aria-hidden />
      ) : (
        <Monitor size={13} weight="regular" aria-hidden />
      )}
      <span className="ade-screen-pill-label">{label}</span>
    </button>
  );
}

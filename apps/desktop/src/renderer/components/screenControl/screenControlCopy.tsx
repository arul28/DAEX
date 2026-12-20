import { BRAND } from "../../../shared/brand";
import {
  screenControlShownMode,
  type LiveScreenState,
  type ScreenControlState,
} from "../../../shared/types/screenControl";
import type { BotHomeView } from "../bots/botHome";

/** Copy and tones for Scout Live Screen across headers, capsules, and popout edges. */

export const LIVE_SCREEN_NAME = "Live Screen";
export const SCREEN_CONTROL_NAME = LIVE_SCREEN_NAME;

/** Empty when off. CSS maps each tone to `--screen-tone` (`screenControl.css`). */
export type ScreenTone = "live" | "teach" | "background" | "act" | "review" | "takeover" | "";

export function screenTone(state: ScreenControlState | null): ScreenTone {
  const live = state?.live;
  if (live?.active) {
    if (live.phase === "paused" || live.phase === "error") return "takeover";
    if (live.phase === "confirm" || live.muted) return "review";
    return "live";
  }
  if (state?.phase === "takeover" || state?.phase === "review") return state.phase;
  const mode = screenControlShownMode(state);
  if (mode === "off") return "";
  return mode === "assist" || mode === "drive" ? "act" : mode;
}

/** Why this Scout has no Live Screen here; null when available. */
export function screenControlBlockedReason(home: Pick<BotHomeView, "kind">, state: ScreenControlState | null): string | null {
  if (home.kind !== "this") return `Only available on the computer this ${BRAND.BOT_NOUN.replace(/^./, (c) => c.toUpperCase())} runs on`;
  if (state && !state.supported) return "Only available on a Mac or on Windows";
  return null;
}

/** Single-line live status text for the floating capsule and tooltips. */
export function liveScreenStatusLabel(live: LiveScreenState | null, scoutName?: string): string {
  if (!live || !live.active) return LIVE_SCREEN_NAME;
  switch (live.phase) {
    case "starting":
      return live.statusText || "Starting…";
    case "paused":
      return "Paused — you have the mouse";
    case "confirm":
      return live.confirm?.prompt || live.statusText || "Confirm action";
    case "error":
      return live.error || live.statusText || "Live Screen error";
    case "handoff":
      return live.handoffText || (scoutName ? `Handed to ${scoutName}…` : "Handed to Scout…");
    case "acting":
      return live.statusText || "Working…";
    case "listening":
      if (live.muted) return "Muted";
      return live.statusText || "Listening…";
    default:
      return live.statusText || LIVE_SCREEN_NAME;
  }
}

/** Compact label for the header `Live Screen` toggle button. */
export function liveScreenPillLabel(live: LiveScreenState | null): string {
  if (!live?.active) return LIVE_SCREEN_NAME;
  switch (live.phase) {
    case "starting":
      return "Starting…";
    case "paused":
      return "Paused";
    case "confirm":
      return "Confirm";
    case "error":
      return "Live";
    case "handoff":
      return "Handed off";
    default:
      return live.muted ? "Live · Muted" : "Live";
  }
}

/** One line on what happens on the screen now; null when there is nothing to say. */
export function screenPhaseLine(state: ScreenControlState | null, scoutName?: string): string | null {
  if (!state) return null;
  if (state.live?.active) return liveScreenStatusLabel(state.live, scoutName);
  if (state.problem) return state.problem;
  switch (state.phase) {
    case "takeover": return "Paused — you have the mouse";
    case "review": return "Needs your confirmation on the screen";
    case "acting": return "Using your screen";
    case "watching": return "Live on your screen";
    default: return null;
  }
}

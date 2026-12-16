import { AppWindow, CursorClick, HighlighterCircle, Lightning, Prohibit, type Icon } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import {
  screenControlShownMode,
  type ScreenControlMode,
  type ScreenControlState,
} from "../../../shared/types/screenControl";
import type { BotHomeView } from "../bots/botHome";

/** Every word and colour of Screen control, for the pill, its menu and the window's edge. */

export const SCREEN_CONTROL_NAME = "Screen control";

export const SCREEN_MODE_INFO: Record<ScreenControlMode, { label: string; pill: string; hint: string; icon: Icon }> = {
  off: { label: "Off", pill: "Screen", hint: "Stays off your screen", icon: Prohibit },
  teach: { label: "Show me", pill: "Screen: Show me", hint: "Draws highlights, arrows and notes. Never clicks.", icon: HighlighterCircle },
  background: { label: "Background", pill: "Background", hint: "Works inside a window without moving your mouse", icon: AppWindow },
  assist: { label: "Assist", pill: "Assist", hint: "Acts beside you, shows each step, and asks before risky ones", icon: CursorClick },
  drive: { label: "Drive", pill: "Drive", hint: "Full speed. Touch the mouse or a key to stop it.", icon: Lightning },
};

/** Empty when it is off. CSS gives each one its colour (`screenControl.css`). */
export type ScreenTone = "teach" | "background" | "act" | "review" | "takeover" | "";

export function screenTone(state: ScreenControlState | null): ScreenTone {
  if (state?.phase === "takeover" || state?.phase === "review") return state.phase;
  const mode = screenControlShownMode(state);
  if (mode === "off") return "";
  return mode === "assist" || mode === "drive" ? "act" : mode;
}

/** Why this Scout has no screen control here; null when it has. */
export function screenControlBlockedReason(home: Pick<BotHomeView, "kind">, state: ScreenControlState | null): string | null {
  if (home.kind !== "this") return `Only available on the computer this ${BRAND.BOT_NOUN.replace(/^./, (c) => c.toUpperCase())} runs on`;
  if (state && !state.supported) return "Only available on a Mac or on Windows";
  return null;
}

/** One line on what happens on the screen now; null when there is nothing to say. */
export function screenPhaseLine(state: ScreenControlState | null): string | null {
  if (!state) return null;
  if (state.problem) return state.problem;
  switch (state.phase) {
    case "takeover": return "You have the screen. Send a message or pick a mode to go on.";
    case "review": return "Waits for your answer on the screen";
    case "acting": return "Using your screen";
    case "watching": return state.session === "teach" ? "Can draw on your screen" : "Ready on your screen";
    default: return state.choice && state.choice !== "off" ? "Starts with your next message" : null;
  }
}

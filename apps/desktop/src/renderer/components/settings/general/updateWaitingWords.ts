import type { AutoUpdateSnapshot, UpdateWaitingFor } from "../../../../shared/types";
import { pluralCount } from "../../../../shared/formatting";

/**
 * Why a ready update has not installed yet, in one short sentence. Null when
 * nobody said. `where` is the computer it waits on, seen from this one.
 */
export function updateWaitingWords(waiting: UpdateWaitingFor | null | undefined, where: "this" | "other" = "this"): string | null {
  if (!waiting) return null;
  switch (waiting.reason) {
    case "agents":
      return waiting.count ? `Waiting for ${pluralCount(waiting.count, "agent")} to finish` : "Waiting for your agents to finish";
    case "terminals":
      return waiting.count ? `Waiting for ${pluralCount(waiting.count, "terminal")} to finish` : "Waiting for a terminal to finish";
    case "unsaved":
      return "Waiting for files you didn't save";
    case "typing":
      return where === "this" ? "Waiting until you stop using this computer" : "Waiting until nobody uses it";
    case "countdown":
      return "Restarts in a moment";
    case "manual":
      return "Restart when it suits you";
    case "paused":
      return where === "this" ? "Automatic updates are paused on this computer" : "Automatic updates are paused there";
    default:
      return "Waiting for a quiet moment";
  }
}

/** "Checked at 9:41", or null before the first check. */
export function lastCheckedWords(snapshot: Pick<AutoUpdateSnapshot, "lastCheckedAt">): string | null {
  if (!snapshot.lastCheckedAt) return null;
  const at = new Date(snapshot.lastCheckedAt);
  const time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === new Date().toDateString() ? `Checked at ${time}` : `Checked ${at.toLocaleDateString([], { month: "short", day: "numeric" })} at ${time}`;
}

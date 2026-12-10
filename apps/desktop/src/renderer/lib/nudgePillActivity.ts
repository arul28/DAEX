import { rootAppStoreApi } from "../state/appStore";
import { recordInvitePillMessageSent } from "./invitePill";
import {
  recordStarPillRecentError,
  starPillCountsMessages,
  starPillRecordTurnCompleted,
} from "./starPill";
import { isWebClientMode } from "./webClientMode";

/**
 * The user sent a chat message from this desktop app: counts toward the invite
 * pill while its count can still change it. The star pill only advances on
 * completed successful agent turns (`recordStarPillTurnCompleted`), never on a
 * raw send that may fail or time out.
 */
export function recordNudgeMessageSent(): void {
  if (typeof window === "undefined" || isWebClientMode()) return;
  recordInvitePillMessageSent();
}

/**
 * An agent turn completed successfully on this desktop app: advances the star
 * pill's completed-turn and active-day counters while they can still matter.
 */
export function recordStarPillTurnCompleted(now = Date.now()): void {
  if (typeof window === "undefined" || isWebClientMode()) return;
  const state = rootAppStoreApi.getState();
  if (starPillCountsMessages(state.starPill, now)) {
    state.updateStarPill((prev) => starPillRecordTurnCompleted(prev, now));
  }
}

/**
 * A user-facing error or failed turn occurred on this desktop app: suppresses
 * the star prompt for its cooldown window so we never ask for a star right
 * after an error.
 */
export function recordStarPillError(now = Date.now()): void {
  if (typeof window === "undefined" || isWebClientMode()) return;
  recordStarPillRecentError(now);
}

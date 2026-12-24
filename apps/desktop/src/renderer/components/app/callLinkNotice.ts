import type { AppNavigationTarget } from "../../../shared/types";
import { showToast } from "./toast/toastStore";

/** The web's rule too (`PENDING_CALL_TTL_MS`): by then nobody expects the microphone to open. */
export const HELD_CALL_TTL_MS = 60_000;

/** A target that waited `heldMs` behind sign-in or setup, without its call when that took too long. */
export function targetAfterHold(target: AppNavigationTarget, heldMs = 0): AppNavigationTarget {
  if (heldMs <= HELD_CALL_TTL_MS) return target;
  if (target.kind === "work" && target.startVoiceCall) {
    showCallNotStarted("slow");
    return { ...target, startVoiceCall: false };
  }
  if (target.kind === "route" && target.route.endsWith("?call=1")) {
    showCallNotStarted("slow");
    return { ...target, route: target.route.slice(0, -"?call=1".length) };
  }
  return target;
}

/**
 * A call link opened its page, but no call starts: the chat took too long to
 * open, or it shows from its saved copy while its computer is away.
 */
export function showCallNotStarted(reason: "slow" | "computer_away"): void {
  showToast({
    id: "call-link-not-started",
    tone: "info",
    title: "The call didn't start",
    message: reason === "slow"
      ? "The chat took too long to open. Once it's open, press Talk to this chat."
      : "This chat's computer isn't connected. Once it is, press Talk to this chat.",
  });
}

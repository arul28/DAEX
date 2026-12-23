import { showToast } from "./toast/toastStore";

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

import { BRAND } from "./brand";
import type { AgentChatEvent } from "./types/chat";

export const LAUNCH_DELIVERY_ERROR_METADATA_KEY = "launchDeliveryError";

/** For all that a launch had to send when it ended with its computer. It never says "wasn't sent": an answer from there can be lost. */
export const LAUNCH_CHECK_THE_CHAT = "Check the chat, and send it again if it isn't there.";
/** The same as a queued message's `deliveryError`: nothing sends that message again. */
export const LAUNCH_MESSAGE_LOST_SENTENCE = `The computer was deleted. ${LAUNCH_CHECK_THE_CHAT}`;
/** A queued message that went out with no answer, when nothing on its computer can tell a repeat any more. */
export const LAUNCH_MESSAGE_UNSURE_SENTENCE = `${BRAND.NAME} got no answer for this message. ${LAUNCH_CHECK_THE_CHAT}`;

/**
 * The `user_message.metadata` key of a message that is still on its way to the
 * chat's computer. Only the client that sent it sets it; no host writes it.
 */
export const OUTGOING_MESSAGE_METADATA_KEY = "outgoingMessage";

export type UserMessageStatusTone = "muted" | "warning" | "error";

export type UserMessageStatus = {
  kind:
    | "sending"
    | "steering"
    | "steered"
    | "sent_after_turn"
    | "steer_unprocessed"
    | "steer_failed"
    | "send_failed"
    | "launch_retrying"
    | "spoken";
  label: string;
  tone: UserMessageStatusTone;
  icon: "steer" | "clock" | "warning" | "microphone";
  title?: string;
};

type UserMessageEvent = Extract<AgentChatEvent, { type: "user_message" }>;

/**
 * A message sent into or behind a running turn. Muse stamps every message's
 * own turn id as its steer id (so a retracted turn can reclaim the bubble);
 * a message that opened its own turn is a plain send.
 */
export function isQueuedSteer(event: Pick<UserMessageEvent, "steerId" | "turnId">): boolean {
  const steerId = event.steerId?.trim();
  return Boolean(steerId) && steerId !== event.turnId?.trim();
}

/** The one-line delivery state shown next to a user message on every client. */
export function describeUserMessageStatus(event: UserMessageEvent): UserMessageStatus | null {
  const isSteer = isQueuedSteer(event);
  if (event.metadata?.[OUTGOING_MESSAGE_METADATA_KEY] === true) {
    return {
      kind: "sending",
      label: "Sending…",
      tone: "muted",
      icon: "clock",
      title: "On its way to the chat's computer.",
    };
  }
  switch (event.deliveryState) {
    case "failed": {
      const launchDeliveryError = event.metadata?.[LAUNCH_DELIVERY_ERROR_METADATA_KEY];
      if (launchDeliveryError === LAUNCH_MESSAGE_LOST_SENTENCE || launchDeliveryError === LAUNCH_MESSAGE_UNSURE_SENTENCE) {
        return { kind: "send_failed", label: LAUNCH_CHECK_THE_CHAT, tone: "warning", icon: "warning", title: launchDeliveryError };
      }
      if (typeof launchDeliveryError === "string" && launchDeliveryError.trim()) {
        return {
          kind: "launch_retrying",
          label: "Couldn't send — retrying",
          tone: "warning",
          icon: "warning",
          title: launchDeliveryError,
        };
      }
      return isSteer
        ? { kind: "steer_failed", label: "Steer failed", tone: "error", icon: "steer" }
        : { kind: "send_failed", label: "Couldn't send", tone: "error", icon: "warning" };
    }
    case "unconfirmed":
      return {
        kind: "steer_unprocessed",
        label: "Read status unknown",
        tone: "muted",
        icon: "steer",
        title: "Codex did not confirm reading this message. Check the reply before sending it again.",
      };
    case "unprocessed":
      return isSteer
        ? {
          kind: "steer_unprocessed",
          label: "Not steered — turn ended first",
          tone: "warning",
          icon: "steer",
          title: "The turn finished before the agent read this message.",
        }
        : {
          kind: "steer_unprocessed",
          label: "Stopped before the agent read it",
          tone: "warning",
          icon: "warning",
          title: "Stopped before the agent read this message.",
        };
    case "inline":
      return {
        kind: "steered",
        label: "Steered",
        tone: "muted",
        icon: "steer",
        title: "Sent into the running turn.",
      };
    case "processed":
      return {
        kind: "steered",
        label: "Steered",
        tone: "muted",
        icon: "steer",
        title: "The agent read this during the running turn.",
      };
    case "submitted":
      return { kind: "sending", label: "Sent", tone: "muted", icon: "steer", title: "Waiting for Codex to confirm acceptance." };
    case "accepted":
      return {
        kind: "steering",
        label: "Steering…",
        tone: "muted",
        icon: "steer",
        title: "Offered to the running turn; the agent has not read it yet.",
      };
    case "delivered":
      return isSteer
        ? {
          kind: "sent_after_turn",
          label: "Sent after turn",
          tone: "muted",
          icon: "clock",
          title: "Queued during a turn and sent when it finished.",
        }
        : null;
    case "queued":
      return null;
    case undefined:
      if (isSteer && event.processed === true) {
        return { kind: "steered", label: "Steered", tone: "muted", icon: "steer" };
      }
      return event.metadata?.voiceInput
        ? { kind: "spoken", label: "Spoken", tone: "muted", icon: "microphone", title: "Said in a voice conversation." }
        : null;
    default: {
      const _exhaustive: never = event.deliveryState;
      void _exhaustive;
      return null;
    }
  }
}

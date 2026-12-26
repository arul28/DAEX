/**
 * The messages the account's queue holds for an ADE Cloud chat, as the
 * chat's own sent bubbles and the working line under them.
 *
 * A send to a chat whose computer rests goes to the account's queue
 * (`useAdeCloudChatQueue`). The chat shows each waiting message as a sent
 * bubble (`cloudQueuedMessageEnvelope`) until its transcript has it, and the
 * working line says what the messages wait for (`cloudQueueWaitLine`). Account
 * level, by the chat's machine key: no pin, and nothing here wakes the computer.
 */

import { useCallback, useMemo, useRef } from "react";
import type { CloudChatQueuedMessage, CloudWakeOutcome } from "../../../../../account-directory/src/cloud/contract";
import { CLOUD_COMPUTER_CHANGE_LABEL, type CloudComputerChangeKind } from "../../../shared/cloudComputerChange";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import { cloudQueuedBubbleMessageId, cloudQueuedMessageEnvelope } from "./CloudQueuedMessages";
import { isWebClientMode } from "../../lib/webClientMode";
import { QUEUE_WAKE_FRESH_MS } from "../../state/adeCloudChatQueue";

const EMPTY_MESSAGES: CloudChatQueuedMessage[] = [];
const EMPTY_ENVELOPES: AgentChatEventEnvelope[] = [];
const EMPTY_IDS: ReadonlySet<string> = new Set();
/** A few sends' worth of bubble times; an older id only names a message long gone. */
const MAX_BUBBLE_TIMES = 50;

export function useCloudQueuedBubbles(args: {
  messages: CloudChatQueuedMessage[];
  /** The launch the send card follows: the card shows its messages, so they get no bubble. */
  followedLaunchId: string | null;
  /** The chat on screen, or null while the transcript and the selection disagree. */
  sessionId: string | null;
  /** The chat's committed transcript. */
  events: readonly AgentChatEventEnvelope[];
}): {
  /** The `clientSendId` of each user message in the transcript (empty while nothing is queued). */
  sentIds: ReadonlySet<string>;
  /** The messages that still wait, oldest first. One the transcript has already gives way to it. */
  open: CloudChatQueuedMessage[];
  envelopes: AgentChatEventEnvelope[];
  /**
   * A send went out with its own bubble at `timestamp`. If the queue takes it,
   * the queued bubble uses that time, so the row stays and plays no second entrance.
   */
  noteSendBubble: (clientSendId: string, timestamp: string) => void;
} {
  const { messages, followedLaunchId, sessionId, events } = args;
  const hasMessages = messages.length > 0;
  const { sentIds, shownIds } = useMemo(() => {
    if (!hasMessages) return { sentIds: EMPTY_IDS, shownIds: EMPTY_IDS };
    const sent = new Set<string>();
    const shown = new Set<string>();
    for (const { event } of events) {
      if (event.type !== "user_message" || !event.clientSendId) continue;
      shown.add(event.clientSendId);
      // DAEX Web: a bubble that still waits in this tab (a scout's first message) is not in the chat yet. It goes when the message is handed on, and the queue's row takes its place.
      if (isWebClientMode() && cloudQueuedBubbleMessageId(event) !== null) continue;
      sent.add(event.clientSendId);
    }
    return { sentIds: sent, shownIds: shown };
  }, [events, hasMessages]);
  const open = useMemo(() => {
    if (!hasMessages || !sessionId) return EMPTY_MESSAGES;
    const waiting = messages.filter((message) => (
      !(message.launchId && message.launchId === followedLaunchId) && !shownIds.has(message.messageId)
    ));
    return waiting.length ? waiting : EMPTY_MESSAGES;
  }, [followedLaunchId, hasMessages, messages, sessionId, shownIds]);
  const bubbleTimesRef = useRef(new Map<string, string>());
  const envelopes = useMemo(() => (
    sessionId && open.length
      ? open.map((message, index) => cloudQueuedMessageEnvelope(
        message,
        sessionId,
        bubbleTimesRef.current.get(message.messageId) ?? new Date(message.createdAt).toISOString(),
        heldBySignIn(open, index),
      ))
      : EMPTY_ENVELOPES
  ), [open, sessionId]);
  const noteSendBubble = useCallback((clientSendId: string, timestamp: string) => {
    const times = bubbleTimesRef.current;
    times.set(clientSendId, timestamp);
    for (const oldest of times.keys()) {
      if (times.size <= MAX_BUBBLE_TIMES) break;
      times.delete(oldest);
    }
  }, []);
  return { sentIds, open, envelopes, noteSendBubble };
}

/**
 * An earlier message of the chat waits for a sign-in: the computer sends a
 * chat's messages one at a time, in order (`cloudChatMessageQueue.ts` on the
 * brain), so this one waits for that sign-in too, awake computer or not.
 */
function heldBySignIn(open: readonly CloudChatQueuedMessage[], index: number): boolean {
  return open[index]!.state === "queued" && open.slice(0, index).some((message) => message.state === "waiting_for_sign_in");
}

/**
 * Shared wake/connect status label used by both `cloudQueueWaitLine` and
 * `AgentChatPane`'s waking indicator. Returns null for the default Linux
 * "Waking the computer…" label.
 */
export function cloudWakeWaitLabel(state: {
  connected: boolean;
  /** The planned change the computer goes through (`useCloudComputerChange`). */
  change?: CloudComputerChangeKind | null;
  computerUpdating?: boolean;
  computerAwake?: boolean;
  isMac?: boolean;
  agentLabel: string;
}): string | null {
  // First: a computer about to restart for a change can still be connected.
  if (state.change) return CLOUD_COMPUTER_CHANGE_LABEL[state.change];
  if (state.connected) return `Starting ${state.agentLabel}…`;
  if (state.computerUpdating) return CLOUD_COMPUTER_CHANGE_LABEL.update;
  if (state.computerAwake) return "Computer is awake · connecting…";
  if (state.isMac) return "Starting the Mac…";
  return null;
}

const FAILED_UPDATE_WAKE_FRESH_MS = 60_000;

/**
 * Deadline (ms since epoch) after which an asleep computer's queued-message
 * spinner should clear unless its state changes first, or null if no deadline
 * applies. Used to schedule one exact expiry timer in `AgentChatPane`.
 */
export function cloudQueueWaitExpiresAtMs(
  open: readonly CloudChatQueuedMessage[],
  state: {
    laneChange: "move" | "resize" | null;
    wake: CloudWakeOutcome["state"] | null | undefined;
    computerAwake?: boolean;
    computerUpdating?: boolean;
    computerAsleep?: boolean;
    computerUpdateFailed?: string | null;
    wakeRequestedAtMs?: number | null;
    connected: boolean;
  },
): number | null {
  if (open.length === 0 || open.some((message) => message.state === "waiting_for_sign_in")) return null;
  const isLaneMoveOrLaunch = state.laneChange === "move"
    || state.laneChange === "resize"
    || state.wake === "moving"
    || state.wake === "launching"
    || open.some((message) => message.launchId);
  const isDelivering = state.connected || open.some((message) => message.state === "sending" || message.state === "delivered");
  if (isLaneMoveOrLaunch || isDelivering || state.computerUpdating || state.computerAwake || !state.computerAsleep) {
    return null;
  }
  const latestAttemptAt = Math.max(state.wakeRequestedAtMs ?? 0, ...open.map((message) => message.createdAt));
  return latestAttemptAt + (state.computerUpdateFailed ? FAILED_UPDATE_WAKE_FRESH_MS : QUEUE_WAKE_FRESH_MS);
}

/**
 * What the working line says while queued messages wait, and since when (the
 * oldest). Null while none waits, or while a sign-in holds the chat (one
 * message waits for it, and every later one behind it): that needs the
 * person, and the bubbles say so. A null label is the line's own "Waking the
 * computer…".
 */
export function cloudQueueWaitLine(
  open: readonly CloudChatQueuedMessage[],
  state: {
    /** The lane's running move or size change, if any. */
    laneChange: "move" | "resize" | null;
    /** The planned change the computer goes through (`useCloudComputerChange`). */
    change?: CloudComputerChangeKind | null;
    wake: CloudWakeOutcome["state"] | null | undefined;
    /** The computer wakes for a queued message (`useAdeCloudChatQueue().waking`). */
    waking: boolean;
    /** The computer already reports `running` (matches the header popover's "Awake"). */
    computerAwake?: boolean;
    /** The computer is updating its image as part of waking. */
    computerUpdating?: boolean;
    /** The computer currently reports `asleep` or `stopped` (not waking/running). */
    computerAsleep?: boolean;
    /** The computer's last image update failed; non-null when `update.state === "failed"`. */
    computerUpdateFailed?: string | null;
    /** When this window last sent a message to wake the computer. */
    wakeRequestedAtMs?: number | null;
    /** Current wall-clock time (ms), injectable for deterministic tests. */
    nowMs?: number;
    /** A DAEX Cloud Mac starts rather than wakes. */
    isMac?: boolean;
    /** The chat's connection to its computer is up again. */
    connected: boolean;
    agentLabel: string;
  },
): { sinceMs: number; label: string | null } | null {
  if (open.length === 0 || open.some((message) => message.state === "waiting_for_sign_in")) return null;
  const now = state.nowMs ?? Date.now();
  const oldestCreatedAt = Math.min(...open.map((message) => message.createdAt));
  const expiresAt = cloudQueueWaitExpiresAtMs(open, state);
  // When the computer is confirmed asleep/stopped and not actively updating,
  // never show an endless "Waking the computer…" spinner hours after a failed
  // or stalled wake: clear the spinner once the wake window has elapsed (or
  // after 1 minute when the computer's update is already in a failed state).
  if (expiresAt != null && now >= expiresAt) return null;
  const isDelivering = state.connected || open.some((message) => message.state === "sending" || message.state === "delivered");
  const sinceMs = state.wakeRequestedAtMs != null && state.wakeRequestedAtMs > oldestCreatedAt
    ? state.wakeRequestedAtMs
    : oldestCreatedAt;
  let label: string | null;
  if (state.laneChange === "move" || state.wake === "moving") label = CLOUD_COMPUTER_CHANGE_LABEL.move;
  else if (state.laneChange === "resize") label = CLOUD_COMPUTER_CHANGE_LABEL[state.change === "grow" ? "grow" : "size"];
  else if (state.wake === "launching" || open.some((message) => message.launchId)) label = "Starting a new computer…";
  else if (isDelivering && !state.change) label = `Starting ${state.agentLabel}…`;
  else if (state.change || state.computerUpdating || state.computerAwake || state.waking) {
    label = cloudWakeWaitLabel({
      connected: false,
      change: state.change,
      computerUpdating: state.computerUpdating,
      computerAwake: state.computerAwake,
      isMac: state.isMac,
      agentLabel: state.agentLabel,
    });
  } else {
    label = "Waiting for the computer…";
  }
  return { sinceMs, label };
}

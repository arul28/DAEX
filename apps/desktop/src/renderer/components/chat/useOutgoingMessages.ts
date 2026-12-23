/** The chat pane's view of `outgoingMessages.ts`: what to draw, and where. */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import { OUTGOING_MESSAGE_METADATA_KEY } from "../../../shared/chatUserMessageStatus";
import {
  chatSendGoingOut,
  dropOutgoingMessages,
  openOutgoingMessages,
  outgoingMessageEnvelope,
  outgoingMessagesOf,
  patchOutgoingMessage,
  subscribeOutgoingMessages,
  waitingSteerOfSend,
  type OutgoingMessage,
} from "./outgoingMessages";

const NO_ENVELOPES: readonly AgentChatEventEnvelope[] = [];
const envelopeByMessage = new WeakMap<OutgoingMessage, AgentChatEventEnvelope>();

function envelopeOf(message: OutgoingMessage): AgentChatEventEnvelope {
  const known = envelopeByMessage.get(message);
  if (known) return known;
  const envelope = outgoingMessageEnvelope(message);
  envelopeByMessage.set(message, envelope);
  return envelope;
}

export function useOutgoingMessages(sessionId: string | null, events: readonly AgentChatEventEnvelope[]): {
  /** A message to this chat is still going out; the next one waits behind it. */
  goingOut: boolean;
  /** Not in the transcript yet, and answered by the chat's computer: their rows are on the way. */
  sentIds: readonly string[];
  /** The ones whose row is in the transcript. */
  shown: readonly OutgoingMessage[];
  /** The ones the list above the box shows, oldest first. */
  queued: readonly OutgoingMessage[];
  /** The bubbles for the conversation, for the transcript `events` as it is drawn now. */
  bubblesFor: (events: readonly AgentChatEventEnvelope[]) => readonly AgentChatEventEnvelope[];
} {
  const messages = useSyncExternalStore(subscribeOutgoingMessages, () => outgoingMessagesOf(sessionId));
  const goingOut = useSyncExternalStore(subscribeOutgoingMessages, () => chatSendGoingOut(sessionId));
  const open = useMemo(() => openOutgoingMessages(messages, events), [events, messages]);

  const bubblesFor = useCallback((shown: readonly AgentChatEventEnvelope[]) => {
    if (messages.length === 0) return NO_ENVELOPES;
    const bubbles = openOutgoingMessages(messages, shown)
      .filter((message) => message.place === "conversation" && !message.takenBackBy);
    return bubbles.length ? bubbles.map(envelopeOf) : NO_ENVELOPES;
  }, [messages]);

  return useMemo(() => ({
    goingOut,
    sentIds: open.flatMap((message) => (message.state === "sent" ? [message.clientSendId] : [])),
    shown: open === messages ? [] : messages.filter((message) => !open.includes(message)),
    queued: open.filter((message) => message.place === "queue" && !message.takenBackBy),
    bubblesFor,
  }), [bubblesFor, goingOut, messages, open]);
}

/** Finishes the messages whose row the chat shows. */
export function useShownOutgoingMessages(
  sessionId: string | null,
  shown: readonly OutgoingMessage[],
  events: readonly AgentChatEventEnvelope[],
  /** Takes a queued message back from the chat's computer. */
  cancelQueuedSteer: (sessionId: string, steerId: string) => unknown,
): void {
  // A chat that opens reads its history, and that holds every message its
  // computer took, perhaps above the part the chat loads. So none waits here.
  useEffect(() => {
    if (!sessionId) return;
    dropOutgoingMessages(sessionId, new Set(outgoingMessagesOf(sessionId)
      .flatMap((message) => (message.state === "sent" && !message.takenBackBy ? [message.clientSendId] : []))));
  }, [sessionId]);
  useEffect(() => {
    if (!sessionId) return;
    for (const message of shown) {
      // Taken back before its row came, and its call may never answer. The entry
      // stays until then: a send that still runs reads there that it is taken back.
      if (!message.takenBackBy || message.steerId) continue;
      const steerId = waitingSteerOfSend(events, message.clientSendId);
      if (!steerId) continue;
      patchOutgoingMessage(sessionId, message.clientSendId, { steerId });
      void cancelQueuedSteer(sessionId, steerId);
    }
    dropOutgoingMessages(sessionId, new Set(shown.flatMap((message) => (message.state === "sent" ? [message.clientSendId] : []))));
  }, [cancelQueuedSteer, events, sessionId, shown]);
}

/** A send this fast needs no note: it would only flash. */
const SLOW_SEND_MS = 1_500;

/** The bubble of a message that starts a turn, marked as sending once the chat's computer takes a while to answer. */
export function useSlowSendNote(bubble: AgentChatEventEnvelope | null, answered: boolean): AgentChatEventEnvelope | null {
  const [slow, setSlow] = useState<AgentChatEventEnvelope | null>(null);
  useEffect(() => {
    if (!bubble || answered) return undefined;
    const timer = window.setTimeout(() => setSlow(bubble), Math.max(0, Date.parse(bubble.timestamp) + SLOW_SEND_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [answered, bubble]);
  return useMemo(() => {
    if (!bubble || answered || slow !== bubble || bubble.event.type !== "user_message") return bubble;
    return {
      ...bubble,
      event: { ...bubble.event, metadata: { ...bubble.event.metadata, [OUTGOING_MESSAGE_METADATA_KEY]: true } },
    };
  }, [answered, bubble, slow]);
}

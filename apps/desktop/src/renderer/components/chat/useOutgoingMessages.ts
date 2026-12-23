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
  subscribeOutgoingMessages,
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
  /** The ones the list above the box shows, oldest first. */
  queued: readonly OutgoingMessage[];
  /** The bubbles for the conversation, for the transcript `events` as it is drawn now. */
  bubblesFor: (events: readonly AgentChatEventEnvelope[]) => readonly AgentChatEventEnvelope[];
} {
  const messages = useSyncExternalStore(subscribeOutgoingMessages, () => outgoingMessagesOf(sessionId));
  const goingOut = useSyncExternalStore(subscribeOutgoingMessages, () => chatSendGoingOut(sessionId));
  const open = useMemo(() => openOutgoingMessages(messages, events), [events, messages]);

  // The chat has them and shows them: nothing is left to do.
  useEffect(() => {
    if (!sessionId || open === messages) return;
    const stillOpen = new Set(open);
    const shown = messages.filter((message) => message.state === "sent" && !stillOpen.has(message));
    if (shown.length) dropOutgoingMessages(sessionId, new Set(shown.map((message) => message.clientSendId)));
  }, [messages, open, sessionId]);

  const bubblesFor = useCallback((shown: readonly AgentChatEventEnvelope[]) => {
    if (messages.length === 0) return NO_ENVELOPES;
    const bubbles = openOutgoingMessages(messages, shown)
      .filter((message) => message.place === "conversation" && !message.cancelled);
    return bubbles.length ? bubbles.map(envelopeOf) : NO_ENVELOPES;
  }, [messages]);

  return useMemo(() => ({
    goingOut,
    sentIds: open.flatMap((message) => (message.state === "sent" ? [message.clientSendId] : [])),
    queued: open.filter((message) => message.place === "queue" && !message.cancelled),
    bubblesFor,
  }), [bubblesFor, goingOut, open]);
}

/** A send this fast needs no note: it would only flash. */
const SLOW_SEND_MS = 1_500;

/** The bubble of a message that starts a turn, marked as sending once its row takes a while. */
export function useSlowSendNote(bubble: AgentChatEventEnvelope | null): AgentChatEventEnvelope | null {
  const [slow, setSlow] = useState<AgentChatEventEnvelope | null>(null);
  useEffect(() => {
    if (!bubble) return undefined;
    const timer = window.setTimeout(() => setSlow(bubble), Math.max(0, Date.parse(bubble.timestamp) + SLOW_SEND_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [bubble]);
  return useMemo(() => {
    if (!bubble || slow !== bubble || bubble.event.type !== "user_message") return bubble;
    return {
      ...bubble,
      event: { ...bubble.event, metadata: { ...bubble.event.metadata, [OUTGOING_MESSAGE_METADATA_KEY]: true } },
    };
  }, [bubble, slow]);
}

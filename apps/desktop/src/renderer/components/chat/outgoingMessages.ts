/**
 * Messages the person sent into a chat that is busy (its agent works, or an
 * earlier message is still going out), from Enter until the chat shows them.
 *
 * Such a message is a call to the chat's computer, and the chat drew it only
 * once that computer had written it and sent it back: seconds on a slow link,
 * and nothing on screen meanwhile. Here it shows at once, marked as sending,
 * and gives way to the real one by id: the first row carries the message's
 * `clientSendId`, and the call's answer names the steer (`steerId`).
 *
 * Kept outside the pane, by chat: one pane shows many chats, and a message
 * still on its way must be there again when the person comes back.
 */

import type {
  AgentChatContextAttachment,
  AgentChatDispatchSteerMode,
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatFileRef,
} from "../../../shared/types/chat";
import { flushSync } from "react-dom";
import { APP_WILL_QUIT_EVENT } from "../../../shared/appWillQuit";
import { isSettledSteerDeliveryState, steerReachedModel } from "../../../shared/chatTranscript";
import { OUTGOING_MESSAGE_METADATA_KEY } from "../../../shared/chatUserMessageStatus";
import { prependThreadReview } from "../../../shared/threadComments";
import { isAccountReadCurrent, onAccountScopeChange, type AccountReadStamp } from "../../state/accountScopedStorage";
import { userMessageVisibleText } from "./chatRuntimeState";

type UserMessageEvent = Extract<AgentChatEvent, { type: "user_message" }>;

/** The comments a message carries, as the block its chat gets, and the words typed beside them. */
export type OutgoingReview = { block: string; typed: string };

/** A bubble's words as its chat writes them: the comments ahead of what was typed (`takeThreadReviewForSend`). */
export function outgoingBubbleText(text: string, review: OutgoingReview | null | undefined): { text: string; displayText?: string } {
  if (!review) return { text };
  const typed = review.typed.trim();
  return { text: prependThreadReview(typed, review.block), ...(typed ? { displayText: typed } : {}) };
}

export type OutgoingMessage = {
  clientSendId: string;
  /** A personal send belongs to the account at Enter, even while it waits its turn. */
  personalAccount?: AccountReadStamp | null;
  sessionId: string;
  /** Enter, ISO 8601: the bubble's time. */
  timestamp: string;
  /**
   * Where the message shows once the chat has it: in the conversation (it
   * joins the running turn), or in the list above the box (it waits for the
   * turn's end). It shows there from the start, so it does not jump.
   */
  place: "conversation" | "queue";
  /** The words the person sees on it (used for matching & queued-strip previews). */
  text: string;
  /** Set when it carries thread comments. */
  review?: OutgoingReview | null;
  attachments: AgentChatFileRef[];
  contextAttachments: AgentChatContextAttachment[];
  /** The turn that ran at Enter. */
  turnId: string | null;
  /** `sent`: the chat's computer took it, and its row is on the way. */
  state: "sending" | "sent";
  steerId: string | null;
  /**
   * Taken back before the chat's computer answered: by its own X, which drops
   * it, or by Stop, which gives the words back unless the chat has them.
   */
  takenBackBy: "cancel" | "stop" | null;
};

const NONE: readonly OutgoingMessage[] = [];
const byChat = new Map<string, readonly OutgoingMessage[]>();
const listeners = new Set<() => void>();

function write(sessionId: string, next: readonly OutgoingMessage[]): void {
  if (next.length) byChat.set(sessionId, next);
  else byChat.delete(sessionId);
  for (const listener of listeners) listener();
}

// Session IDs alone cannot separate accounts. Remove the queued preview
// immediately, even if the earlier send blocking its dispatch never settles.
onAccountScopeChange(() => {
  for (const [id, messages] of byChat) {
    const kept = messages.filter((message) => !message.personalAccount || isAccountReadCurrent(message.personalAccount));
    if (kept.length !== messages.length) write(id, kept);
  }
});

export function subscribeOutgoingMessages(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function outgoingMessagesOf(sessionId: string | null | undefined): readonly OutgoingMessage[] {
  return (sessionId ? byChat.get(sessionId) : undefined) ?? NONE;
}

export function addOutgoingMessage(message: OutgoingMessage): void {
  if (message.personalAccount && !isAccountReadCurrent(message.personalAccount)) return;
  write(message.sessionId, [...outgoingMessagesOf(message.sessionId), message]);
}

export function patchOutgoingMessage(sessionId: string, clientSendId: string, patch: Partial<OutgoingMessage>): void {
  const current = outgoingMessagesOf(sessionId);
  if (!current.some((message) => message.clientSendId === clientSendId)) return;
  write(sessionId, current.map((message) => (message.clientSendId === clientSendId ? { ...message, ...patch } : message)));
}

/**
 * A send that repeats one still in doubt goes out under that one's id, so the
 * chat's computer sees one message. The list then holds one too: the earlier
 * one's entry goes, and that it was taken back does not count for this send.
 */
export function renameOutgoingMessage(sessionId: string, clientSendId: string, earlierId: string): void {
  const current = outgoingMessagesOf(sessionId);
  if (!current.some((message) => message.clientSendId === clientSendId || message.clientSendId === earlierId)) return;
  write(sessionId, current.flatMap((message) => {
    if (message.clientSendId === earlierId) return [];
    return [message.clientSendId === clientSendId ? { ...message, clientSendId: earlierId } : message];
  }));
}

/** Stop also clears the chat's queue, so what has not reached it yet is taken back too. */
export function takeBackSendingMessages(sessionId: string): void {
  const taken = new Set(outgoingMessagesOf(sessionId)
    .flatMap((message) => (message.state === "sending" && !message.takenBackBy ? [message.clientSendId] : [])));
  if (taken.size === 0) return;
  write(sessionId, outgoingMessagesOf(sessionId)
    .map((message) => (taken.has(message.clientSendId) ? { ...message, takenBackBy: "stop" } : message)));
  keepWaitingSends((clientSendId) => taken.has(clientSendId));
}

export function dropOutgoingMessages(sessionId: string, clientSendIds: ReadonlySet<string>): void {
  const current = outgoingMessagesOf(sessionId);
  const next = current.filter((message) => !clientSendIds.has(message.clientSendId));
  if (next.length !== current.length) write(sessionId, next);
}

/* ── One at a time, in order ── */

const lastSendByChat = new Map<string, Promise<void>>();

/** Whether a message to this chat is still going out: the next one waits behind it. */
export function chatSendGoingOut(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && lastSendByChat.has(sessionId));
}

/**
 * This send's place in its chat's line. `turn` settles when every earlier send
 * to the chat was answered or failed; `done` lets the next one go.
 */
export function takeChatSendTurn(sessionId: string): { turn: Promise<void>; done: () => void } {
  const turn = lastSendByChat.get(sessionId) ?? Promise.resolve();
  let release = (): void => {};
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const line = turn.then(() => mine);
  lastSendByChat.set(sessionId, line);
  for (const listener of listeners) listener();
  return {
    turn,
    done: () => {
      release();
      void line.then(() => {
        if (lastSendByChat.get(sessionId) !== line) return;
        lastSendByChat.delete(sessionId);
        for (const listener of listeners) listener();
      });
    },
  };
}

/* ── A send that waits for its turn, and then does not go ── */

/** By send id, oldest first. */
const waitingSends = new Map<string, () => void>();
let watchesWindow = false;

function keepWaitingSends(which: (clientSendId: string) => boolean): void {
  for (const [clientSendId, keep] of [...waitingSends]) {
    if (!which(clientSendId)) continue;
    waitingSends.delete(clientSendId);
    // Each one joins the draft the last one left: the box draws it before the next.
    flushSync(keep);
  }
}

/**
 * A send that waits for its turn is in this window only. `keep` puts it back
 * in its chat's draft when the window goes away first, or on Stop. The
 * returned function ends the wait.
 */
export function keepWaitingSend(clientSendId: string, keep: () => void): () => void {
  if (!watchesWindow) {
    watchesWindow = true;
    const keepAll = () => keepWaitingSends(() => true);
    window.addEventListener("pagehide", keepAll);
    window.addEventListener(APP_WILL_QUIT_EVENT, keepAll);
  }
  waitingSends.set(clientSendId, keep);
  return () => { waitingSends.delete(clientSendId); };
}

/* ── The message and its row ── */

/** Names a message's row: every row of one steer (queued, then delivered) is the same message. */
function userMessageRowId(envelope: AgentChatEventEnvelope, event: UserMessageEvent): string {
  return event.steerId?.trim() || `@${envelope.timestamp}`;
}

/** The rows with these words that the chat shows now. */
export function rowsWithWords(events: readonly AgentChatEventEnvelope[], text: string): Set<string> {
  const rows = new Set<string>();
  for (const envelope of events) {
    const { event } = envelope;
    if (event.type === "user_message" && userMessageVisibleText(event) === text) rows.add(userMessageRowId(envelope, event));
  }
  return rows;
}

/**
 * The messages the transcript does not show yet, oldest first. A row is a
 * message's by its send id or its steer id. A host older than steer send ids
 * writes neither before it answers: then the first new row with the same words
 * (and as many files) is the oldest such message, one row for one message. A steer whose first row
 * names its send is that send's in every later row too.
 */
export function openOutgoingMessages(
  messages: readonly OutgoingMessage[],
  events: readonly AgentChatEventEnvelope[],
): readonly OutgoingMessage[] {
  if (messages.length === 0) return NONE;
  const sendIds = new Set<string>();
  const steerIds = new Set<string>();
  const namedSteerIds = new Set<string>();
  const unnamed = new Map<string, { text: string; files: number }>();
  for (const envelope of events) {
    const { event } = envelope;
    if (event.type !== "user_message") continue;
    const steerId = event.steerId?.trim();
    if (steerId) steerIds.add(steerId);
    if (event.clientSendId) {
      sendIds.add(event.clientSendId);
      if (steerId) namedSteerIds.add(steerId);
    } else if (!steerId || !namedSteerIds.has(steerId)) {
      unnamed.set(userMessageRowId(envelope, event), { text: userMessageVisibleText(event), files: event.attachments?.length ?? 0 });
    }
  }
  const isNamed = (message: OutgoingMessage): boolean => (
    sendIds.has(message.clientSendId) || (message.steerId != null && steerIds.has(message.steerId))
  );
  // A later row of a steer that is already someone's message is not a second one.
  for (const message of messages) if (message.steerId) unnamed.delete(message.steerId);
  const open = messages.filter((message) => {
    if (isNamed(message)) return false;
    for (const [rowId, row] of unnamed) {
      if (row.text !== message.text || row.files !== message.attachments.length) continue;
      if (rowsBeforeSend.get(message.clientSendId)?.has(rowId)) continue;
      unnamed.delete(rowId);
      // It stays this message's once the entry is gone: for the others it was there before.
      for (const other of messages) {
        if (other !== message && other.text === message.text) noteRowsBeforeSend(other.clientSendId, new Set([...(rowsBeforeSend.get(other.clientSendId) ?? []), rowId]));
      }
      return false;
    }
    return true;
  });
  return open.length === messages.length ? messages : open;
}

/** The steer a send became, while no agent has it: a cancel can still take it back. By the row that names the send. */
export function waitingSteerOfSend(events: readonly AgentChatEventEnvelope[], clientSendId: string): string | null {
  const steerId = events.reduce<string | null>((found, { event }) => (
    event.type === "user_message" && event.clientSendId === clientSendId ? event.steerId?.trim() || null : found
  ), null);
  if (!steerId) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const { event } = events[index]!;
    if (event.type !== "user_message" || event.steerId?.trim() !== steerId) continue;
    return event.deliveryState && !isSettledSteerDeliveryState(event.deliveryState) ? steerId : null;
  }
  return null;
}

/** The agent has this steer's message, by its rows. */
export function steerReachedAgent(events: readonly AgentChatEventEnvelope[], steerId: string): boolean {
  return events.some(({ event }) => (
    event.type === "user_message" && event.steerId?.trim() === steerId && steerReachedModel(event.deliveryState)
  ));
}

const bubbles = new WeakSet<AgentChatEventEnvelope>();

/** The chat's own rows, and the bubbles after them of messages still on their way. */
export function splitOutgoingBubbles(events: AgentChatEventEnvelope[]): {
  transcript: AgentChatEventEnvelope[];
  bubbles: AgentChatEventEnvelope[];
} {
  let end = events.length;
  while (end > 0 && bubbles.has(events[end - 1]!)) end -= 1;
  return end === events.length
    ? { transcript: events, bubbles: [] }
    : { transcript: events.slice(0, end), bubbles: events.slice(end) };
}

/** The message as the conversation's own bubble, until its row is there. */
export function outgoingMessageEnvelope(message: OutgoingMessage): AgentChatEventEnvelope {
  // Offered to a running turn, not a turn of its own.
  const joinsTurn = message.turnId != null || message.steerId != null;
  const envelope: AgentChatEventEnvelope = {
    sessionId: message.sessionId,
    timestamp: message.timestamp,
    event: {
      type: "user_message",
      ...outgoingBubbleText(message.text, message.review),
      ...(message.attachments.length ? { attachments: message.attachments } : {}),
      ...(message.contextAttachments.length ? { contextAttachments: message.contextAttachments } : {}),
      ...(message.turnId ? { turnId: message.turnId } : {}),
      // As the host's own row for such a message.
      ...(joinsTurn ? { steerId: message.clientSendId, deliveryState: "accepted" } : {}),
      clientSendId: message.clientSendId,
      ...(message.state === "sending" ? { metadata: { [OUTGOING_MESSAGE_METADATA_KEY]: true } } : {}),
    },
  };
  bubbles.add(envelope);
  return envelope;
}

/** Where a message to a busy chat shows once the chat has it (`OutgoingMessage.place`). */
export function outgoingPlace(args: {
  /** The mode it goes with; none waits for the turn's end. */
  dispatchMode: AgentChatDispatchSteerMode | undefined;
  /** A scout's thread: the host puts every message into the running turn. */
  scout: boolean;
  /** The chat's cloud computer sleeps: the account keeps the message, and the chat shows it as a bubble. */
  computerResting: boolean;
}): OutgoingMessage["place"] {
  return args.dispatchMode || args.scout || args.computerResting ? "conversation" : "queue";
}

/* ── The rows that were there before a send ── */

const rowsBeforeSend = new Map<string, ReadonlySet<string>>();
const MAX_ROWS_BEFORE_SENDS = 50;

/** Remembers the rows with a send's own words that were there at Enter, by its send id. */
export function noteRowsBeforeSend(clientSendId: string, rows: ReadonlySet<string>): void {
  if (rows.size === 0) return;
  rowsBeforeSend.set(clientSendId, rows);
  for (const oldest of rowsBeforeSend.keys()) {
    if (rowsBeforeSend.size <= MAX_ROWS_BEFORE_SENDS) break;
    rowsBeforeSend.delete(oldest);
  }
}

/** Whether this row was in the chat before the send went out, so it is another message with the same words. */
export function wasThereBeforeSend(clientSendId: string, envelope: AgentChatEventEnvelope): boolean {
  return envelope.event.type === "user_message"
    && rowsBeforeSend.get(clientSendId)?.has(userMessageRowId(envelope, envelope.event)) === true;
}

/**
 * Sends whose arrival is not confirmed, kept outside the chat pane: a project
 * switch tears the pane down, and the draft it restores comes back with the
 * same words. The retry must then carry the same `clientSendId`, or a message
 * that already reached the other machine is written a second time there.
 *
 * An entry also keeps what it takes to tell "still in doubt" from "arrived
 * while the pane was closed": the chat, the words and the moment the send was
 * made, which is exactly what the pane's arrival check reads. An entry goes
 * when its send is confirmed — by the answer or by the transcript — never on a
 * guess, so a link that drops twice still repeats one id.
 */
import type { AgentChatContextAttachment, AgentChatEventEnvelope, AgentChatFileRef } from "../../../shared/types";
import { agentChatEventIdentityKey } from "../../../shared/chatHistoryMerge";
import { sentThreadReviewSignature } from "../../../shared/threadComments";

const MAX_UNCONFIRMED_SENDS = 8;

/**
 * What a put-back restores besides the words: the files and context the send
 * carried. Delivery takes exactly these back out of the composer and drafts;
 * anything the person adds afterwards stays.
 */
export type UnconfirmedSendRestore = {
  attachments: AgentChatFileRef[];
  contextAttachments: AgentChatContextAttachment[];
};

export type UnconfirmedSend = {
  clientSendId: string;
  sessionId: string;
  /** The words the send carried, as the transcript records them. */
  texts: string[];
  /** When the send was made, ISO 8601. */
  submittedAt: string;
  /** Copies of those words already in the chat when it went out. */
  alreadyThere: number;
  /** Exact review-batch signature when sending pending thread comments with empty text. */
  threadReviewSignature?: string | null;
  /**
   * The composer text the send took, exactly as typed: what a put-back writes
   * into the composer or the saved draft. Once the send shows in its chat,
   * this text must not stay in either.
   */
  draftText?: string;
  /** The files and context a put-back restores for it, if any. */
  restore?: UnconfirmedSendRestore;
};

const unconfirmed = new Map<string, UnconfirmedSend>();

/** The send of this payload to this chat that is still unconfirmed, or null. */
export function unconfirmedSend(identityKey: string): UnconfirmedSend | null {
  return unconfirmed.get(identityKey) ?? null;
}

/** Remembers a send's id for a retry of the same payload to the same chat. */
export function rememberUnconfirmedSend(identityKey: string, send: UnconfirmedSend): void {
  unconfirmed.delete(identityKey);
  unconfirmed.set(identityKey, send);
  while (unconfirmed.size > MAX_UNCONFIRMED_SENDS) {
    const oldest = unconfirmed.keys().next().value;
    if (oldest === undefined) break;
    unconfirmed.delete(oldest);
  }
}

/**
 * The send is confirmed (or the person gave up): a later identical one is new.
 * It forgets only the entry it names — an earlier send's late check must not
 * drop the id a later, identical send is still relying on.
 */
export function forgetUnconfirmedSend(identityKey: string, clientSendId: string): void {
  if (unconfirmed.get(identityKey)?.clientSendId === clientSendId) unconfirmed.delete(identityKey);
}

/** The unconfirmed sends to one chat, with the key each is kept under. */
export function unconfirmedSendsFor(sessionId: string): Array<[identityKey: string, send: UnconfirmedSend]> {
  return [...unconfirmed].filter(([, send]) => send.sessionId === sessionId);
}

/**
 * Sends seen in their chat after their call was lost, by client send id. A
 * put-back or a draft restore that ran before the message showed can still
 * bring the words and files back for a moment after that; for this long, a
 * pane that shows the chat clears exactly that content from its composer and
 * drafts.
 */
const DELIVERED_KEEP_MS = 60_000;
const MAX_DELIVERED_SENDS = 16;

export type DeliveredSend = {
  sessionId: string;
  clientSendId: string;
  draftText: string;
  restore?: UnconfirmedSendRestore;
  seenAt: number;
};

const delivered = new Map<string, DeliveredSend>();

function pruneDelivered(now: number): void {
  for (const [id, send] of delivered) {
    if (now - send.seenAt > DELIVERED_KEEP_MS || delivered.size > MAX_DELIVERED_SENDS) delivered.delete(id);
  }
}

/** The send showed in its chat: it is delivered, and never goes back in a composer. */
export function markSendDelivered(send: UnconfirmedSend, now = Date.now()): void {
  if (!delivered.has(send.clientSendId)) {
    delivered.set(send.clientSendId, {
      sessionId: send.sessionId,
      clientSendId: send.clientSendId,
      draftText: send.draftText ?? "",
      ...(send.restore ? { restore: send.restore } : {}),
      seenAt: now,
    });
  }
  pruneDelivered(now);
}

/** The chat gave the message back before the agent had it (Stop): its words belong in the composer again. */
export function forgetDeliveredSend(clientSendId: string): void {
  delivered.delete(clientSendId);
}

/** Whether a pane has seen this send in its chat (within the keep window). */
export function isSendDelivered(clientSendId: string | null | undefined, now = Date.now()): boolean {
  if (!clientSendId) return false;
  pruneDelivered(now);
  return delivered.has(clientSendId);
}

/** The delivered sends to one chat still within the keep window. */
export function deliveredSendsFor(sessionId: string, now = Date.now()): DeliveredSend[] {
  pruneDelivered(now);
  return [...delivered.values()].filter((send) => send.sessionId === sessionId);
}

/**
 * What a steer's rows say together. `failed`: it ended up going nowhere, so
 * its rows stay in the chat and are not a message that arrived. `named`: its
 * first row carries its send's id, so its later rows are that send too.
 */
function steersIn(envelopeLists: readonly (readonly AgentChatEventEnvelope[])[]): { failed: ReadonlySet<string>; named: ReadonlySet<string> } {
  const failed = new Set<string>();
  const named = new Set<string>();
  for (const list of envelopeLists) {
    for (const { event } of list) {
      if (event.type !== "user_message" || !event.steerId) continue;
      if (event.deliveryState === "failed") failed.add(event.steerId);
      if (event.clientSendId) named.add(event.steerId);
    }
  }
  return { failed, named };
}

/**
 * Counts matching user messages across one or more envelope lists, deduped by
 * canonical event identity so overlapping local caches and fetched host tails
 * never double-count or lose an earlier baseline copy. A steer counts once,
 * however many rows it wrote (queued, then delivered).
 */
export function countSentMessagesInEnvelopes(
  envelopeLists: readonly (readonly AgentChatEventEnvelope[])[],
  texts: string[],
  sentAt: string,
  options?: { withoutClientSendId?: boolean; threadReviewSignature?: string | null },
): number {
  const reviewSignature = texts.length === 0 ? (options?.threadReviewSignature ?? null) : null;
  if (texts.length === 0 && !reviewSignature) return 0;
  const since = Date.parse(sentAt) - 5 * 60_000;
  const withoutClientSendId = options?.withoutClientSendId === true;
  const steers = steersIn(envelopeLists);
  const seen = new Set<string>();
  let count = 0;
  for (const list of envelopeLists) {
    for (const entry of list) {
      const { event, timestamp } = entry;
      if (event.type !== "user_message") continue;
      if (withoutClientSendId && (event.clientSendId || (event.steerId && steers.named.has(event.steerId)))) continue;
      if (Date.parse(timestamp) < since) continue;
      if (event.steerId && steers.failed.has(event.steerId)) continue;
      const matches = reviewSignature
        ? sentThreadReviewSignature(event.text) === reviewSignature
        : texts.some((text) => text === event.text.trim() || text === event.displayText?.trim());
      if (!matches) continue;
      const key = event.steerId ? `steer\0${event.steerId}` : agentChatEventIdentityKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      count += 1;
    }
  }
  return count;
}

/**
 * Whether an unconfirmed send already shows in the given transcript envelopes
 * (either by `clientSendId`, by prior delivery confirmation, or by an increase
 * in matching id-less user messages / exact comment-only review batches).
 */
export function sendArrivedInEnvelopes(
  envelopeLists: readonly (readonly AgentChatEventEnvelope[])[],
  send: {
    clientSendId?: string | null;
    texts: string[];
    submittedAt: string;
    alreadyThere: number;
    threadReviewSignature?: string | null;
  },
): boolean {
  if (isSendDelivered(send.clientSendId)) return true;
  if (send.clientSendId) {
    const id = send.clientSendId;
    const { failed } = steersIn(envelopeLists);
    for (const list of envelopeLists) {
      if (list.some(({ event }) => event.type === "user_message" && event.clientSendId === id
        && !(event.steerId && failed.has(event.steerId)))) return true;
    }
  }
  return countSentMessagesInEnvelopes(envelopeLists, send.texts, send.submittedAt, {
    withoutClientSendId: Boolean(send.clientSendId),
    threadReviewSignature: send.threadReviewSignature,
  }) > send.alreadyThere;
}

import type { AgentChatEvent, AgentChatEventEnvelope } from "../../../shared/types";

type PendingInputReceipt = Extract<AgentChatEvent, { type: "pending_input_resolved" }>;

/**
 * What this app has read about cards that are over, by chat and card.
 *
 * A window of a long chat keeps an unanswered card and drops the rows around
 * it (`retainUnresolvedApprovalRequests`), and a chat read in two pieces (a
 * cloud computer's saved copy, then its live rows) can miss the rows between.
 * Either one can lose the row that closed a card and keep the card, and the
 * card then opened again after its answer. A card that was over stays over, so
 * the fact is kept here, apart from the rows that proved it.
 *
 * One card id can be raised again after its close, so each fact has a time, of
 * the host's clock: it closes what was raised up to then, and nothing later.
 */
type ClosedPendingInput = {
  receipt: { atMs: number; row: PendingInputReceipt } | null;
  /** A later row only implied the end (`sweptWithoutReceipt`). */
  sweptAtMs: number | null;
};

const closedBySession = new Map<string, Map<string, ClosedPendingInput>>();
/** Far more cards than a chat asks in a day. The oldest go first. */
const MAX_CLOSED_PER_SESSION = 2_000;

function closedEntry(sessionId: string, itemId: string): ClosedPendingInput {
  let closed = closedBySession.get(sessionId);
  if (!closed) closedBySession.set(sessionId, closed = new Map());
  const entry = closed.get(itemId) ?? { receipt: null, sweptAtMs: null };
  closed.delete(itemId);
  closed.set(itemId, entry);
  if (closed.size > MAX_CLOSED_PER_SESSION) closed.delete(closed.keys().next().value!);
  return entry;
}

/**
 * The host took the answer to the card raised at `raisedAt`, and its receipt
 * may never reach this window. It closes that ask alone: this computer's clock
 * says nothing about one the host raised meanwhile.
 */
export function rememberPendingInputAnswered(sessionId: string, raisedAt: string, receipt: PendingInputReceipt): void {
  const raisedAtMs = Date.parse(raisedAt);
  if (Number.isFinite(raisedAtMs)) rememberPendingInputReceipt(sessionId, new Date(raisedAtMs + 1).toISOString(), receipt);
}

/** A card's receipt was read. */
export function rememberPendingInputReceipt(sessionId: string, timestamp: string, receipt: PendingInputReceipt): void {
  const atMs = Date.parse(timestamp);
  if (!receipt.itemId || !Number.isFinite(atMs)) return;
  const entry = closedEntry(sessionId, receipt.itemId);
  if (!entry.receipt || atMs > entry.receipt.atMs) entry.receipt = { atMs, row: receipt };
}

/** A row that leaves no receipt says the card is over. */
export function rememberPendingInputSwept(sessionId: string, itemId: string, timestamp: string): void {
  const atMs = Date.parse(timestamp);
  if (!itemId || !Number.isFinite(atMs)) return;
  const entry = closedEntry(sessionId, itemId);
  entry.sweptAtMs = Math.max(entry.sweptAtMs ?? atMs, atMs);
}

/**
 * What closed the card raised at `raisedAt`, or null when nothing read so far
 * did. `receipt` is null when a row only implied the end.
 */
export function pendingInputClosedSince(
  sessionId: string,
  itemId: string,
  raisedAt: string,
): { receipt: PendingInputReceipt | null } | null {
  const entry = closedBySession.get(sessionId)?.get(itemId);
  const raisedAtMs = Date.parse(raisedAt);
  if (!entry || !Number.isFinite(raisedAtMs)) return null;
  if (entry.receipt && raisedAtMs < entry.receipt.atMs) return { receipt: entry.receipt.row };
  return entry.sweptAtMs !== null && raisedAtMs < entry.sweptAtMs ? { receipt: null } : null;
}

/** Whether `envelope` raised a card that is over, also when no loaded row says so. */
export function isClosedPendingInput({ event, sessionId, timestamp }: AgentChatEventEnvelope): boolean {
  if (event.type !== "approval_request" && event.type !== "structured_question") return false;
  return pendingInputClosedSince(sessionId, event.itemId, timestamp) !== null;
}

/** The receipt of the card `envelope` raised, also when no loaded row holds it. */
export function pendingInputReceiptOf(envelope: AgentChatEventEnvelope): PendingInputReceipt | null {
  const { event } = envelope;
  if (event.type !== "approval_request" && event.type !== "structured_question") return null;
  return pendingInputClosedSince(envelope.sessionId, event.itemId, envelope.timestamp)?.receipt ?? null;
}

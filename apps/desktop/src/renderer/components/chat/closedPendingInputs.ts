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
 * `receipt` is null when a later row only implied the end (`sweptWithoutReceipt`).
 */
type ClosedPendingInput = { atMs: number; receipt: PendingInputReceipt | null };

const closedBySession = new Map<string, Map<string, ClosedPendingInput>>();
/** Far more cards than a chat asks in a day. The oldest go first. */
const MAX_CLOSED_PER_SESSION = 500;

function remember(sessionId: string, itemId: string, next: ClosedPendingInput): void {
  if (!itemId || !Number.isFinite(next.atMs)) return;
  let closed = closedBySession.get(sessionId);
  if (!closed) closedBySession.set(sessionId, closed = new Map());
  const known = closed.get(itemId);
  // A receipt says more than a row that implied the end; else the latest wins.
  if (known && ((known.receipt && !next.receipt) || (known.atMs >= next.atMs && Boolean(known.receipt) === Boolean(next.receipt)))) return;
  closed.delete(itemId);
  closed.set(itemId, next);
  if (closed.size > MAX_CLOSED_PER_SESSION) closed.delete(closed.keys().next().value!);
}

/** A card's receipt was read. */
export function rememberPendingInputReceipt(sessionId: string, timestamp: string, receipt: PendingInputReceipt): void {
  remember(sessionId, receipt.itemId, { atMs: Date.parse(timestamp), receipt });
}

/** A row that leaves no receipt says the card is over. */
export function rememberPendingInputSwept(sessionId: string, itemId: string, timestamp: string): void {
  remember(sessionId, itemId, { atMs: Date.parse(timestamp), receipt: null });
}

/**
 * What closed the card raised at `raisedAt`, or null when nothing read so far
 * did. A card raised again after its close is a new ask.
 */
export function pendingInputClosedSince(
  sessionId: string,
  itemId: string,
  raisedAt: string,
): ClosedPendingInput | null {
  const closed = closedBySession.get(sessionId)?.get(itemId);
  return closed && Date.parse(raisedAt) < closed.atMs ? closed : null;
}

/** The receipt of the card `envelope` raised, also when no loaded row holds it. */
export function pendingInputReceiptOf(envelope: AgentChatEventEnvelope): PendingInputReceipt | null {
  const { event } = envelope;
  if (event.type !== "approval_request" && event.type !== "structured_question") return null;
  return pendingInputClosedSince(envelope.sessionId, event.itemId, envelope.timestamp)?.receipt ?? null;
}

import { APPLE_PLAN_CARD_METADATA_KEY, readApplePlanCard } from "./applePlan";
import { PURCHASE_CARD_METADATA_KEY } from "./purchaseGuard";
import { messageMovesPastOpenQuestions } from "./chatMessageAuthorship";
import type { AgentChatEventEnvelope, PendingInputRequest } from "./types";

/** True when an envelope raises an approval or structured-question card. */
export function isPendingInputRequestEnvelope(
  envelope: AgentChatEventEnvelope,
): envelope is AgentChatEventEnvelope & {
  event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" | "structured_question" }>;
} {
  return envelope.event.type === "approval_request" || envelope.event.type === "structured_question";
}

/**
 * A card that stays open after the turn that raised it completes: an Apple
 * plan card (`daex apple plan --ask`, "Where should iPhone work run?") or a
 * scout's "Buy this?" card waits for the person while the agent ends its turn,
 * and the person's answer arrives as a message that wakes it.
 */
export function pendingInputRequestOutlivesItsTurn(request: PendingInputRequest | null | undefined): boolean {
  const card = request?.providerMetadata?.[APPLE_PLAN_CARD_METADATA_KEY];
  return Boolean(card && typeof card === "object") || request?.providerMetadata?.[PURCHASE_CARD_METADATA_KEY] === true;
}

/**
 * True when a pending-input request intentionally outlives a later parent turn
 * start: non-blocking cards (Codex steering / async questions), subagent cards
 * (both scout-mirrored child cards, which use `turnId: null`, and background
 * subagent cards), Apple plan cards (`applePlanChoice`), and purchase cards
 * (`purchaseCard`).
 */
export function pendingInputRequestOutlivesTurnStart(
  request: PendingInputRequest | Record<string, unknown> | null | undefined,
): boolean {
  if (!request || typeof request !== "object" || Array.isArray(request)) return false;
  const record = request as Record<string, unknown>;
  if (record.blocking === false) return true;
  if (record.subagent && typeof record.subagent === "object" && !Array.isArray(record.subagent)) return true;
  const meta = record.providerMetadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const metaRecord = meta as Record<string, unknown>;
  return Boolean(metaRecord[APPLE_PLAN_CARD_METADATA_KEY] && typeof metaRecord[APPLE_PLAN_CARD_METADATA_KEY] === "object")
    || metaRecord[PURCHASE_CARD_METADATA_KEY] === true;
}

/**
 * True when the host keeps a card open after a stopped or failed turn: "Where
 * should iPhone work run?" (`keepsOpen`), and a question whose answer goes out
 * as an ordinary message (`responseMode: "message"`, a Codex or ACP async
 * question): no turn waits on it, so no turn's end closes it. The host never
 * names the second kind as `pendingInputItemId`, so a client that hides it here
 * has nothing to bring it back.
 */
export function pendingInputRequestOutlivesStoppedTurn(request: PendingInputRequest): boolean {
  if (request.blocking !== false) return false;
  return request.providerMetadata?.responseMode === "message" || readApplePlanCard(request)?.where != null;
}

/**
 * Pending-input `itemId`s explicitly kept open by the host when a non-silent
 * `status: started` turn began (e.g. a live DAEX `requestChatInput` or Codex
 * plan card while an idle background turn or scheduled wake starts).
 *
 * An empty set says the host looked and nothing was open. Null says the start
 * carries no mark: an older version wrote it (or a host that could not read
 * which cards are open), so it proves nothing about an earlier card.
 */
export function turnStartOpenPendingInputItemIds(
  event: Record<string, unknown> | null | undefined,
): ReadonlySet<string> | null {
  const raw = event && typeof event === "object"
    ? (event as { openPendingInputItemIds?: unknown }).openPendingInputItemIds
    : undefined;
  if (!Array.isArray(raw)) return null;
  const set = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return set;
}

/**
 * True when a non-silent turn start (`status: started`) supersedes an earlier
 * card from a previous turn (different or missing `turnId`). Cards that
 * intentionally outlive later turns (`pendingInputRequestOutlivesTurnStart`) or
 * were explicitly stamped in `status.openPendingInputItemIds` are never
 * superseded.
 */
export function pendingInputRequestSupersededByTurnStart(
  request: PendingInputRequest | Record<string, unknown> | null | undefined,
  fallbackTurnId: string | null | undefined,
  startedTurnId: string | null | undefined,
  openItemIds?: ReadonlySet<string> | null,
  fallbackItemId?: string | null,
): boolean {
  if (pendingInputRequestOutlivesTurnStart(request)) return false;
  if (openItemIds && openItemIds.size > 0) {
    const rawItemId = request && typeof request === "object" && !Array.isArray(request)
      ? ((request as Record<string, unknown>).itemId ?? (request as Record<string, unknown>).requestId)
      : undefined;
    const cardItemId = typeof rawItemId === "string" && rawItemId.trim().length
      ? rawItemId.trim()
      : typeof fallbackItemId === "string" && fallbackItemId.trim().length
        ? fallbackItemId.trim()
        : null;
    if (cardItemId && openItemIds.has(cardItemId)) return false;
  }
  const rawCardTurnId = request && typeof request === "object" && !Array.isArray(request)
    ? (request as Record<string, unknown>).turnId
    : undefined;
  const cardTurnId = typeof rawCardTurnId === "string" && rawCardTurnId.trim().length
    ? rawCardTurnId.trim()
    : typeof fallbackTurnId === "string" && fallbackTurnId.trim().length
      ? fallbackTurnId.trim()
      : null;
  const nextTurnId = typeof startedTurnId === "string" && startedTurnId.trim().length
    ? startedTurnId.trim()
    : null;
  return !cardTurnId || !nextTurnId || cardTurnId !== nextTurnId;
}

export function pendingInputEnvelopeOutlivesTurnStart(
  cardEnvelope: AgentChatEventEnvelope,
): boolean {
  if (cardEnvelope.event.type !== "approval_request") return false;
  const detail = cardEnvelope.event.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return false;
  const request = (detail as Record<string, unknown>).request;
  if (!request || typeof request !== "object" || Array.isArray(request)) return false;
  return pendingInputRequestOutlivesTurnStart(request as Record<string, unknown>);
}

/**
 * True when a non-silent turn start (`status: started`) supersedes an earlier
 * blocking card envelope from a previous turn (different or missing `turnId`).
 */
export function pendingInputSupersededByTurnStart(
  cardEnvelope: AgentChatEventEnvelope,
  startedTurnId: string | null | undefined,
  openItemIds?: ReadonlySet<string> | null,
): boolean {
  if (!isPendingInputRequestEnvelope(cardEnvelope)) return false;
  const detail = cardEnvelope.event.type === "approval_request" ? cardEnvelope.event.detail : undefined;
  const request = detail && typeof detail === "object" && !Array.isArray(detail)
    ? (detail as Record<string, unknown>).request
    : undefined;
  return pendingInputRequestSupersededByTurnStart(
    request && typeof request === "object" && !Array.isArray(request) ? request as Record<string, unknown> : null,
    cardEnvelope.event.turnId,
    startedTurnId,
    openItemIds,
    cardEnvelope.event.itemId,
  );
}

/**
 * Cards a later message of the person moved past, by the envelope that raised
 * them, with where the first such message stands. A fact about the transcript,
 * kept beside the envelope so a scan that goes on from an earlier one (or a
 * window joined to it) still knows it. The place keeps a second scan of the
 * same rows from reading the message as if it came before an earlier start.
 */
const cardsPersonSpokePast = new WeakMap<AgentChatEventEnvelope, TranscriptPlace>();

type TranscriptPlace = Pick<AgentChatEventEnvelope, "sequence" | "timestamp">;

/** Whether `a` is known to come after `b`: the clock says so, and the sequence too when both rows have one. */
function comesAfter(a: TranscriptPlace, b: TranscriptPlace): boolean {
  const later = Date.parse(a.timestamp) - Date.parse(b.timestamp);
  return typeof a.sequence === "number" && typeof b.sequence === "number"
    ? a.sequence > b.sequence && later >= 0
    : later > 0;
}

/** The turn a card or a message belongs to, trimmed; null when it names none. */
function eventTurnIdOf(envelope: AgentChatEventEnvelope): string | null {
  const turnId = (envelope.event as { turnId?: unknown }).turnId;
  return typeof turnId === "string" && turnId.trim().length ? turnId.trim() : null;
}

/** A message the person sent that opened a turn (`delivered`: a queued one, too): not one a running turn took, nor one that never went out. */
function isPersonTurnMessage(event: AgentChatEventEnvelope["event"]): boolean {
  return event.type === "user_message"
    && (!event.steerId || event.deliveryState === "delivered")
    && event.deliveryState !== "queued"
    && event.deliveryState !== "failed"
    && messageMovesPastOpenQuestions(event.metadata);
}

/**
 * Apply one transcript event to the cards still open before it (`open`, by
 * `itemId`, oldest raise first). The one rule every reader of a transcript
 * uses, on the host and in every client's window.
 *
 * A receipt or an automatic review closes a card. A turn start closes the
 * cards its mark (`openPendingInputItemIds`) does not name. A start without a
 * mark comes from an older version, which wrote none while a question was
 * still open, so on its own it closes nothing; it does close a card the person
 * had already sent a new message past, since those versions ended the wait
 * then without writing a receipt.
 */
export function applyPendingInputEvent(
  open: Map<string, AgentChatEventEnvelope>,
  envelope: AgentChatEventEnvelope,
): void {
  const event = envelope.event;
  switch (event.type) {
    case "approval_request":
    case "structured_question": {
      const itemId = typeof event.itemId === "string" ? event.itemId.trim() : "";
      if (!itemId.length) return;
      // Re-insert so chronological order tracks the latest raise of each itemId.
      open.delete(itemId);
      open.set(itemId, envelope);
      return;
    }
    case "pending_input_resolved":
      if (typeof event.itemId === "string") open.delete(event.itemId.trim());
      return;
    case "auto_approval_review":
      if (typeof event.targetItemId === "string") open.delete(event.targetItemId.trim());
      return;
    case "user_message": {
      if (open.size === 0 || !isPersonTurnMessage(event)) return;
      const turnId = eventTurnIdOf(envelope);
      for (const card of open.values()) {
        if (turnId !== null && eventTurnIdOf(card) === turnId) continue;
        const known = cardsPersonSpokePast.get(card);
        if (!known || comesAfter(known, envelope)) {
          cardsPersonSpokePast.set(card, { sequence: envelope.sequence, timestamp: envelope.timestamp });
        }
      }
      return;
    }
    case "status": {
      if (open.size === 0 || event.turnStatus !== "started" || event.silentTurn === true) return;
      const openItemIds = turnStartOpenPendingInputItemIds(event);
      for (const [itemId, card] of open) {
        const spoke = cardsPersonSpokePast.get(card);
        if (openItemIds ? openItemIds.has(itemId) : !spoke || comesAfter(spoke, envelope)) continue;
        if (pendingInputSupersededByTurnStart(card, event.turnId, openItemIds)) open.delete(itemId);
      }
      return;
    }
    default:
  }
}

/**
 * The trimming carve-out for cards nobody has answered yet.
 *
 * Every history window in ADE keeps the NEWEST events and drops the rest, which
 * is right for prose and wrong for an `approval_request` with no
 * `pending_input_resolved`: that event is not a record of something that
 * happened, it is the control the user is supposed to click. Aging it out of
 * the window deletes the card from the screen while the backend goes on
 * counting the session as blocked — the composer refuses every send with
 * nothing on screen to answer.
 *
 * So the rule is one rule, applied in the two places that window a transcript:
 * the main process's `getChatEventHistory` and the renderer's
 * `trimChatEventHistory` (which the hosted web client shares). An unresolved
 * `approval_request` is re-admitted in its original chronological position
 * regardless of the count or byte budget. Resolved ones are ordinary history
 * and trim like everything else.
 */
export function unresolvedApprovalRequestEnvelopes(
  events: readonly AgentChatEventEnvelope[],
): AgentChatEventEnvelope[] {
  const unresolved = new Map<string, AgentChatEventEnvelope>();
  for (const envelope of events) applyPendingInputEvent(unresolved, envelope);
  return [...unresolved.values()];
}

/**
 * Filter unresolved cards found BEFORE a tail window against the events inside
 * that window. Drops any card that the window resolved, auto-reviewed,
 * superseded with a later non-silent turn start, or re-raised (since the window
 * already holds its newer copy), preserving chronological order.
 */
export function resolvePreWindowUnresolvedApprovals(
  preWindowCandidates: readonly AgentChatEventEnvelope[],
  windowAndLaterEvents: readonly AgentChatEventEnvelope[],
): AgentChatEventEnvelope[] {
  if (!preWindowCandidates.length) return [];
  const inLater = new Set<AgentChatEventEnvelope>(windowAndLaterEvents);
  const laterItemIds = new Set<string>();
  for (const envelope of windowAndLaterEvents) {
    const event = envelope.event;
    if (event.type === "approval_request" || event.type === "structured_question") {
      const itemId = typeof event.itemId === "string" ? event.itemId.trim() : "";
      if (itemId.length) laterItemIds.add(itemId);
    }
  }
  const surviving = unresolvedApprovalRequestEnvelopes([...preWindowCandidates, ...windowAndLaterEvents]);
  return surviving.filter((envelope) => {
    if (inLater.has(envelope)) return false;
    if (!isPendingInputRequestEnvelope(envelope)) return false;
    const itemId = typeof envelope.event.itemId === "string" ? envelope.event.itemId.trim() : "";
    return itemId.length > 0 && !laterItemIds.has(itemId);
  });
}

/**
 * Re-admit into `windowed` every unresolved `approval_request` from `source`
 * that the window dropped, preserving `source` order.
 *
 * `source` must be the full (pre-trim) list and `windowed` a suffix-or-subset of
 * it; both are chronological. The result is chronological too, so a client that
 * replays it in order still sees the card raised before anything that followed
 * it.
 */
export function retainUnresolvedApprovalRequests(
  source: readonly AgentChatEventEnvelope[],
  windowed: readonly AgentChatEventEnvelope[],
): AgentChatEventEnvelope[] {
  if (windowed.length === source.length) return windowed.slice();
  const survivors = unresolvedApprovalRequestEnvelopes(source);
  if (!survivors.length) return windowed.slice();
  const present = new Set<AgentChatEventEnvelope>(windowed);
  const missing = survivors.filter((envelope) => !present.has(envelope));
  if (!missing.length) return windowed.slice();
  // Rebuilt from `source` rather than concatenated, so the re-admitted cards
  // land where they were raised instead of all bunching at the head.
  const keep = new Set<AgentChatEventEnvelope>([...windowed, ...missing]);
  return source.filter((envelope) => keep.has(envelope));
}

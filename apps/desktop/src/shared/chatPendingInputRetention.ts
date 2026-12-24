import { APPLE_PLAN_CARD_METADATA_KEY } from "./applePlan";
import { PURCHASE_CARD_METADATA_KEY } from "./purchaseGuard";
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
 * Pending-input `itemId`s explicitly kept open by the host when a non-silent
 * `status: started` turn began (e.g. a live DAEX `requestChatInput` or Codex
 * plan card while an idle background turn or scheduled wake starts).
 */
export function turnStartOpenPendingInputItemIds(
  event: Record<string, unknown> | null | undefined,
): ReadonlySet<string> | null {
  const raw = event && typeof event === "object"
    ? (event as { openPendingInputItemIds?: unknown }).openPendingInputItemIds
    : undefined;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const set = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return set.size > 0 ? set : null;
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
  for (const envelope of events) {
    const event = envelope.event;
    if (event.type === "approval_request" || event.type === "structured_question") {
      const itemId = typeof event.itemId === "string" ? event.itemId.trim() : "";
      if (itemId.length) {
        // Re-insert so chronological order tracks the latest raise of each itemId.
        unresolved.delete(itemId);
        unresolved.set(itemId, envelope);
      }
      continue;
    }
    if (event.type === "pending_input_resolved") {
      const itemId = typeof event.itemId === "string" ? event.itemId.trim() : "";
      if (itemId.length) unresolved.delete(itemId);
      continue;
    }
    if (event.type === "auto_approval_review") {
      const itemId = typeof event.targetItemId === "string" ? event.targetItemId.trim() : "";
      if (itemId.length) unresolved.delete(itemId);
      continue;
    }
    if (event.type === "status" && event.turnStatus === "started" && event.silentTurn !== true) {
      const openItemIds = turnStartOpenPendingInputItemIds(event);
      for (const [itemId, card] of unresolved) {
        if (openItemIds?.has(itemId)) continue;
        if (pendingInputSupersededByTurnStart(card, event.turnId, openItemIds)) {
          unresolved.delete(itemId);
        }
      }
    }
  }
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

import type {
  AgentChatEventEnvelope,
  AgentChatSessionSummary,
  PendingInputOption,
  PendingInputRequest,
} from "../../../shared/types";
import { isPersonAuthoredUserMessage } from "../../../shared/chatMessageAuthorship";
import { isAskQuestionRequest } from "../../../shared/pendingInputAnswers";
import { closedAsTimedOut, readPendingInputTimeLimit } from "../../../shared/pendingInputTimeLimit";
import { readRecord } from "./chatTranscriptRows";
import { readPendingInputOption, readPendingInputRequest } from "../../../shared/pendingInputRequest";
import {
  pendingInputRequestOutlivesStoppedTurn,
  pendingInputRequestSupersededByTurnStart,
  turnStartOpenPendingInputItemIds,
} from "../../../shared/chatPendingInputRetention";
import {
  pendingInputClosedSince,
  rememberPendingInputReceipt,
  rememberPendingInputSwept,
} from "./closedPendingInputs";

export type DerivedPendingInput = {
  sessionId: string;
  itemId: string;
  request: PendingInputRequest;
  /** When the transcript raised this card. */
  raisedAt: string;
  /**
   * Something in the transcript implies this card is over, but no
   * `pending_input_resolved` receipt confirms it. Read only by
   * {@link resolvePendingInputs} — never by a renderer directly.
   */
  sweptWithoutReceipt?: true;
  /**
   * Closed: its agent stopped waiting. Kept so the composer can say so until
   * the person sends a message or the turn ends. Never answerable, so
   * {@link resolvePendingInputs} leaves it out (`timedOutCard.ts` reads it).
   */
  timedOut?: true;
};

export function getPendingInputQuestionCount(request: PendingInputRequest | null | undefined): number {
  return request?.questions?.length ?? 0;
}

export function buildLegacyPendingInputFromApprovalEvent(
  envelope: AgentChatEventEnvelope | { event: AgentChatEventEnvelope["event"] },
): PendingInputRequest | null {
  const event = envelope.event;
  if (event.type !== "approval_request") return null;
  const detail = readRecord(event.detail);
  const normalizedTool = typeof detail?.tool === "string" ? detail.tool.trim().toLowerCase() : "";
  const question = typeof detail?.question === "string" ? detail.question.trim() : "";
  const optionList = Array.isArray(detail?.options)
    ? detail.options.map((option) => readPendingInputOption(option)).filter((option): option is PendingInputOption => option != null)
    : [];

  if ((normalizedTool === "askuser" || normalizedTool === "ask_user") && question.length) {
    return {
      requestId: event.itemId,
      itemId: event.itemId,
      source: "ade",
      kind: optionList.length ? "structured_question" : "question",
      description: question,
      questions: [
        {
          id: "response",
          header: "Question",
          question,
          ...(optionList.length ? { options: optionList } : {}),
          allowsFreeform: true,
        },
      ],
      allowsFreeform: true,
      blocking: true,
      canProceedWithoutAnswer: false,
      turnId: event.turnId ?? null,
      providerMetadata: detail ?? undefined,
    };
  }

  return {
    requestId: event.itemId,
    itemId: event.itemId,
    source: "ade",
    kind: "approval",
    description: event.description,
    questions: [],
    allowsFreeform: false,
    blocking: true,
    canProceedWithoutAnswer: false,
    turnId: event.turnId ?? null,
    providerMetadata: detail ?? undefined,
  };
}

function buildLegacyPendingInputFromStructuredQuestion(envelope: AgentChatEventEnvelope): PendingInputRequest | null {
  const event = envelope.event;
  if (event.type !== "structured_question") return null;
  return {
    requestId: event.itemId,
    itemId: event.itemId,
    source: "ade",
    kind: "structured_question",
    description: event.question,
    questions: [
      {
        id: "response",
        header: "Question",
        question: event.question,
        ...(event.options?.length
          ? {
              options: event.options.map((option) => ({
                label: option.label,
                value: option.value,
              })),
            }
          : {}),
        allowsFreeform: true,
      },
    ],
    allowsFreeform: true,
    blocking: true,
    canProceedWithoutAnswer: false,
    turnId: event.turnId ?? null,
  };
}

/**
 * Reconcile a raw derivation against the session summary. See "Pending input
 * derivation" in `docs/features/chat/README.md` for the incident this exists
 * to prevent.
 *
 * Same placement rule as `resolveTurnActive` — outside the derivation and
 * outside the view cache — applied here at read time, which leaves not even a
 * write-time staleness window. `appendRetainedChatSessionEvents` caches raw
 * scalars from a context with no summary at all, so a summary-tainted
 * derivation would be cached inconsistently and read back stale.
 *
 * Only `pendingInputItemId` can rescue a card swept without a receipt, so one
 * main has stopped claiming stays swept — that is what keeps a genuinely stale
 * provider approval (its tool resolved, leaving no receipt) out of the
 * composer. Main names at most one card, so when two are live at once they
 * reveal one at a time; harmless, because the composer draws only
 * `pendingInputs[0]` and the "needs you" badge reads `awaitingInput`, which is
 * true while any card is live.
 *
 * The rows that closed a card can leave the window while the card stays, so a
 * card this app once read as over (`closedPendingInputs`) is over here too: for
 * good after a receipt, and until main claims it after a sweep.
 */
export function resolvePendingInputs(
  derived: readonly DerivedPendingInput[],
  summary: Pick<AgentChatSessionSummary, "pendingInputItemId"> | null | undefined,
): DerivedPendingInput[] {
  // `|| null` collapses both "no id" and "blank id" into one sentinel that no
  // real itemId can equal, so the claim check needs no separate empty branch.
  const liveItemId = summary?.pendingInputItemId?.trim() || null;
  return derived.filter((entry) => {
    if (entry.timedOut) return false;
    const closed = pendingInputClosedSince(entry.sessionId, entry.itemId, entry.raisedAt);
    if (closed?.receipt) return false;
    return (!entry.sweptWithoutReceipt && !closed) || entry.itemId === liveItemId;
  });
}

export function derivePendingInputRequests(events: AgentChatEventEnvelope[]): DerivedPendingInput[] {
  const pending = new Map<string, DerivedPendingInput>();
  // Record the sweep instead of applying it. A new object every time: entries
  // are handed to React state and must never be mutated in place.
  const sweep = (itemId: string, by: AgentChatEventEnvelope): void => {
    const entry = pending.get(itemId);
    if (!entry || entry.sweptWithoutReceipt || entry.timedOut) return;
    pending.set(itemId, { ...entry, sweptWithoutReceipt: true });
    rememberPendingInputSwept(entry.sessionId, itemId, by.timestamp);
  };
  /** Timed-out cards are over with the turn, with the person's next message, and with their subagent's next question. */
  const dropTimedOut = (subagentKey?: string): void => {
    for (const [itemId, entry] of pending) {
      if (entry.timedOut && (!subagentKey || entry.request.subagent?.key === subagentKey)) pending.delete(itemId);
    }
  };

  for (const envelope of events) {
    const event = envelope.event;

    if (event.type === "user_message") {
      if (isPersonAuthoredUserMessage(event.metadata)) dropTimedOut();
      continue;
    }

    if (event.type === "status" && event.turnStatus === "started" && event.silentTurn !== true) {
      dropTimedOut();
      // A later non-silent turn moving on from an older turn's receiptless
      // blocking card is evidence that card is over (older builds dropped a
      // restart-preserved wait without writing `pending_input_resolved`).
      // Uses the shared rule so non-blocking, subagent/mirrored, Apple plan,
      // purchase, and host-stamped `openPendingInputItemIds` cards are never
      // swept. Only a sweep — `resolvePendingInputs` still rescues any card
      // the host's `pendingInputItemId` actively claims.
      const openItemIds = turnStartOpenPendingInputItemIds(event);
      for (const [itemId, entry] of pending) {
        if (openItemIds?.has(itemId)) continue;
        if (pendingInputRequestSupersededByTurnStart(entry.request, entry.request.turnId, event.turnId, openItemIds, itemId)) {
          sweep(itemId, envelope);
        }
      }
      continue;
    }

    if (event.type === "done") {
      dropTimedOut();
      if (event.status !== "completed") {
        for (const [itemId, entry] of pending) {
          if (pendingInputRequestOutlivesStoppedTurn(entry.request)) continue;
          sweep(itemId, envelope);
        }
        continue;
      }
      for (const [itemId, entry] of pending) {
        if ((entry.request.turnId ?? null) !== event.turnId) continue;
        const keepAfterCompletedTurn =
          isAskQuestionRequest(entry.request)
          || entry.request.kind === "plan_approval";
        if (!keepAfterCompletedTurn) {
          sweep(itemId, envelope);
        }
      }
      continue;
    }

    if (event.type === "approval_request") {
      const detail = readRecord(event.detail);
      const request = readPendingInputRequest(detail?.request) ?? buildLegacyPendingInputFromApprovalEvent(envelope);
      if (!request) continue;
      if (request.subagent) dropTimedOut(request.subagent.key);
      pending.set(event.itemId, {
        sessionId: envelope.sessionId,
        itemId: event.itemId,
        request,
        raisedAt: envelope.timestamp,
      });
      continue;
    }

    if (event.type === "structured_question") {
      const request = buildLegacyPendingInputFromStructuredQuestion(envelope);
      if (!request) continue;
      pending.set(event.itemId, {
        sessionId: envelope.sessionId,
        itemId: event.itemId,
        request,
        raisedAt: envelope.timestamp,
      });
      continue;
    }

    // A hard delete, not a sweep: this is an explicit receipt.
    if (event.type === "pending_input_resolved") {
      const entry = pending.get(event.itemId);
      // A timed-out card's first receipt stands, as in the transcript.
      if (entry?.timedOut) continue;
      if (entry && closedAsTimedOut(event.answers) && readPendingInputTimeLimit(entry.request)) {
        pending.set(event.itemId, { sessionId: entry.sessionId, itemId: entry.itemId, request: entry.request, raisedAt: entry.raisedAt, timedOut: true });
      } else {
        pending.delete(event.itemId);
      }
      rememberPendingInputReceipt(envelope.sessionId, envelope.timestamp, event);
      continue;
    }

    // A provider approval shares its tool call's itemId, so the tool resolving
    // moots it — but leaves no receipt, so this is evidence and not proof.
    if (event.type === "tool_result" || event.type === "command" || event.type === "file_change") {
      sweep(event.itemId, envelope);
    }
  }

  return [...pending.values()];
}

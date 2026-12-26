import { describe, expect, it } from "vitest";
import { APPLE_PLAN_CARD_METADATA_KEY } from "./applePlan";
import { PURCHASE_CARD_METADATA_KEY } from "./purchaseGuard";
import type { AgentChatEventEnvelope } from "./types";
import {
  retainUnresolvedApprovalRequests,
  unresolvedApprovalRequestEnvelopes,
} from "./chatPendingInputRetention";

function envelope(index: number, event: Record<string, unknown>): AgentChatEventEnvelope {
  return {
    sessionId: "session-1",
    timestamp: `2026-03-17T10:00:${String(index).padStart(2, "0")}.000Z`,
    event,
  } as never;
}

const text = (index: number) => envelope(index, { type: "text", text: `t${index}` });
const request = (index: number, itemId: string) =>
  envelope(index, { type: "approval_request", itemId, kind: "tool_call", description: "?" });
const resolved = (index: number, itemId: string) =>
  envelope(index, { type: "pending_input_resolved", itemId, resolution: "accepted" });

describe("unresolvedApprovalRequestEnvelopes", () => {
  it("keeps a request with no receipt", () => {
    const events = [request(1, "a"), text(2)];
    expect(unresolvedApprovalRequestEnvelopes(events)).toEqual([events[0]]);
  });

  it("drops a request once a receipt arrives", () => {
    expect(unresolvedApprovalRequestEnvelopes([request(1, "a"), resolved(2, "a")])).toEqual([]);
  });

  it("drops a request an auto-approval review settled", () => {
    const events = [
      request(1, "a"),
      envelope(2, { type: "auto_approval_review", targetItemId: "a", reviewStatus: "completed" }),
    ];
    expect(unresolvedApprovalRequestEnvelopes(events)).toEqual([]);
  });

  it("keeps only the newest request for a re-raised item id", () => {
    const events = [request(1, "a"), request(2, "a")];
    expect(unresolvedApprovalRequestEnvelopes(events)).toEqual([events[1]]);
  });

  it("drops a blocking receiptless card a marked turn start leaves out, and one the person moved past in an older version, while sparing cards that outlive turns", () => {
    const blockingOld = envelope(1, {
      type: "approval_request",
      itemId: "old-blocking",
      kind: "tool_call",
      turnId: "turn-1",
      description: "Pick one",
      detail: { request: { requestId: "old-blocking", itemId: "old-blocking", blocking: true, turnId: "turn-1" } },
    });
    const asyncCard = envelope(2, {
      type: "approval_request",
      itemId: "async-card",
      kind: "tool_call",
      turnId: "turn-1",
      description: "Optional note",
      detail: { request: { requestId: "async-card", itemId: "async-card", blocking: false, turnId: "turn-1" } },
    });
    const mirroredCard = envelope(3, {
      type: "approval_request",
      itemId: "mirrored-card",
      kind: "tool_call",
      turnId: null,
      description: "Child question",
      detail: {
        request: {
          requestId: "mirrored-card",
          itemId: "mirrored-card",
          blocking: true,
          turnId: null,
          subagent: { key: "child-1", name: "Worker", background: true },
        },
      },
    });
    const backgroundSubagentCard = envelope(4, {
      type: "approval_request",
      itemId: "bg-subagent-card",
      kind: "tool_call",
      turnId: "turn-1",
      description: "Subagent approval",
      detail: {
        request: {
          requestId: "bg-subagent-card",
          itemId: "bg-subagent-card",
          blocking: true,
          turnId: "turn-1",
          subagent: { key: "agent-2", name: "Researcher", background: true },
        },
      },
    });
    const applePlanCard = envelope(5, {
      type: "approval_request",
      itemId: "apple-plan-card",
      kind: "tool_call",
      turnId: "turn-1",
      description: "Pick Apple plan",
      detail: {
        request: {
          requestId: "apple-plan-card",
          itemId: "apple-plan-card",
          blocking: true,
          turnId: "turn-1",
          providerMetadata: { [APPLE_PLAN_CARD_METADATA_KEY]: { mode: "simulator" } },
        },
      },
    });
    const purchaseCard = envelope(6, {
      type: "approval_request",
      itemId: "purchase-card",
      kind: "tool_call",
      turnId: "turn-1",
      description: "Buy this?",
      detail: {
        request: {
          requestId: "purchase-card",
          itemId: "purchase-card",
          blocking: true,
          turnId: "turn-1",
          providerMetadata: { [PURCHASE_CARD_METADATA_KEY]: true },
        },
      },
    });
    const silentStart = envelope(7, { type: "status", turnStatus: "started", turnId: "turn-silent", silentTurn: true });
    const liveStampedStart = envelope(8, {
      type: "status",
      turnStatus: "started",
      turnId: "claude-idle-1",
      openPendingInputItemIds: ["old-blocking"],
    });
    const oldVersionStart = envelope(9, { type: "status", turnStatus: "started", turnId: "turn-2" });
    const nextStart = envelope(9, { type: "status", turnStatus: "started", turnId: "turn-2", openPendingInputItemIds: [] });
    const wakeMessage = envelope(8, { type: "user_message", text: "Check now", metadata: { scheduledWake: { scheduleId: "s" } } });
    const personMessage = envelope(8, { type: "user_message", text: "Never mind" });

    const allCards = [blockingOld, asyncCard, mirroredCard, backgroundSubagentCard, applePlanCard, purchaseCard];
    expect(unresolvedApprovalRequestEnvelopes([...allCards, silentStart])).toEqual(allCards);
    expect(unresolvedApprovalRequestEnvelopes([...allCards, liveStampedStart])).toEqual(allCards);
    // An older version wrote no mark, also while a question was open: its start proves nothing.
    expect(unresolvedApprovalRequestEnvelopes([...allCards, wakeMessage, oldVersionStart])).toEqual(allCards);
    const outliving = [asyncCard, mirroredCard, backgroundSubagentCard, applePlanCard, purchaseCard];
    expect(unresolvedApprovalRequestEnvelopes([...allCards, nextStart])).toEqual(outliving);
    expect(unresolvedApprovalRequestEnvelopes([...allCards, personMessage, oldVersionStart])).toEqual(outliving);
    // A window joined to that scan holds the card and the start, not the message.
    expect(unresolvedApprovalRequestEnvelopes([...allCards, oldVersionStart])).toEqual(outliving);
    // A message after the start closes nothing at it, however often the same rows are read.
    const reopened = { ...blockingOld };
    const spokeLater = [reopened, oldVersionStart, envelope(10, { type: "user_message", text: "Never mind" })];
    expect(unresolvedApprovalRequestEnvelopes(spokeLater)).toEqual([reopened]);
    expect(unresolvedApprovalRequestEnvelopes(spokeLater)).toEqual([reopened]);
  });
});

describe("retainUnresolvedApprovalRequests", () => {
  it("re-admits a card the window dropped, in its original position", () => {
    const events = [request(1, "a"), text(2), text(3), text(4)];
    const windowed = events.slice(-2);
    expect(retainUnresolvedApprovalRequests(events, windowed)).toEqual([
      events[0],
      events[2],
      events[3],
    ]);
  });

  it("leaves a window that already holds the card untouched", () => {
    const events = [text(1), request(2, "a"), text(3)];
    const windowed = events.slice(-2);
    expect(retainUnresolvedApprovalRequests(events, windowed)).toEqual(windowed);
  });

  it("does not re-admit an answered card", () => {
    const events = [request(1, "a"), resolved(2, "a"), text(3), text(4)];
    const windowed = events.slice(-2);
    expect(retainUnresolvedApprovalRequests(events, windowed)).toEqual(windowed);
  });

  it("re-admits several cards in chronological order", () => {
    const events = [request(1, "a"), text(2), request(3, "b"), text(4), text(5)];
    const windowed = events.slice(-1);
    expect(retainUnresolvedApprovalRequests(events, windowed)).toEqual([
      events[0],
      events[2],
      events[4],
    ]);
  });
});

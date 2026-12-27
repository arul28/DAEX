import { describe, expect, it } from "vitest";
import { HOST_ONLY_CHAT_METADATA_KEYS } from "../../../shared/chatAutoResume";

import type { AgentChatEvent, AgentChatEventEnvelope } from "../../../shared/types/chat";
import {
  countHumanChildMessagesForTurn,
  didTurnArmNewContinuation,
  formatChildRaisedHandAnnotation,
  formatHumanChildMessageAnnotation,
  isHumanChildMessage,
  isRoutineLeadMilestoneTurn,
  HOST_AUTHORED_MESSAGE_PROVENANCE_KEYS,
  messageClearsAttentionMarkers,
  resolveSpawnEndedTurnId,
  stripHostAuthoredMessageProvenance,
  turnHasChecksPassedPrWatchWake,
  type ReportContinuationSnapshot,
} from "./spawnMissionOwnership";

const PARENT = "parent-session";
const CHILD = "child-session";

let sequence = 0;
const userMessage = (
  event: Partial<Extract<AgentChatEvent, { type: "user_message" }>>,
): AgentChatEventEnvelope => {
  sequence += 1;
  return {
    sessionId: CHILD,
    sequence,
    timestamp: new Date(Date.UTC(2026, 7, 11, 0, sequence)).toISOString(),
    event: { type: "user_message", text: "…", ...event },
  };
};

const parentDispatch = (turnId: string) => userMessage({
  turnId,
  metadata: { spawnDispatch: { parentSessionId: PARENT, dispatchedAt: "2026-08-11T00:00:00.000Z" } },
});
const humanMessage = (turnId: string) => userMessage({ turnId });
const scheduledWake = (turnId: string) => userMessage({
  turnId,
  metadata: { scheduledWake: { scheduleId: "wake-1", kind: "wakeup", firedAt: "2026-08-11T00:10:00.000Z" } },
});

describe("isHumanChildMessage", () => {
  it("counts a plain human message", () => {
    expect(isHumanChildMessage({ type: "user_message", text: "hold on" })).toBe(true);
  });

  it("counts a handoff prompt as a human continuation", () => {
    expect(isHumanChildMessage({ type: "user_message", text: "…", metadata: { kind: "handoff" } })).toBe(true);
  });

  it.each([
    ["a parent dispatch", { metadata: { spawnDispatch: { parentSessionId: PARENT, dispatchedAt: "x" } } }],
    ["a scheduled wake", { metadata: { scheduledWake: { scheduleId: "s", kind: "wakeup", firedAt: "x" } } }],
    ["an automation's prompt", { metadata: { automationRun: { automationId: "a", runId: "r", name: "Daily report" } } }],
    ["a queued copy", { deliveryState: "queued" }],
    ["an orchestration directive", { metadata: { orchestrationOrigin: { runId: "r", fromSessionId: "lead", kind: "queue", intent: "directive" } } }],
  ])("does not count %s as a human message", (_label, extra) => {
    expect(isHumanChildMessage({ type: "user_message", text: "Ship it.", ...extra } as never)).toBe(false);
  });

});

describe("countHumanChildMessagesForTurn", () => {
  it("counts human messages on the finished turn and ignores parent dispatches and other turns", () => {
    const history = [
      parentDispatch("t1"),
      humanMessage("t1"),
      humanMessage("t1"),
      scheduledWake("t2"),
      humanMessage("t2"),
    ];
    expect(countHumanChildMessagesForTurn(history, "t1")).toBe(2);
    expect(countHumanChildMessagesForTurn(history, "t2")).toBe(1);
  });

  it("counts a steer once, on the turn where the model got it", () => {
    // A steer writes one row per lifecycle state on the same steerId.
    const history = [
      userMessage({ turnId: "t1", steerId: "folded", deliveryState: "accepted" }),
      userMessage({ turnId: "t1", steerId: "folded", deliveryState: "inline" }),
      // Refused on t1, then sent as its own turn t2.
      userMessage({ turnId: "t1", steerId: "refused", deliveryState: "accepted" }),
      userMessage({ turnId: "t1", steerId: "refused", deliveryState: "queued" }),
      userMessage({ turnId: "t2", steerId: "refused", deliveryState: "delivered" }),
      // Went nowhere.
      userMessage({ turnId: "t1", steerId: "dropped", deliveryState: "accepted" }),
      userMessage({ turnId: "t1", steerId: "dropped", deliveryState: "failed" }),
    ];
    expect(countHumanChildMessagesForTurn(history, "t1")).toBe(1);
    expect(countHumanChildMessagesForTurn(history, "t2")).toBe(1);
    expect(countHumanChildMessagesForTurn(history, "t3")).toBe(0);
  });
});

describe("resolveSpawnEndedTurnId", () => {
  const lifecycle = (
    type: "status" | "done",
    turnId: string,
    provenance?: AgentChatEventEnvelope["provenance"],
  ): AgentChatEventEnvelope => {
    sequence += 1;
    return {
      sessionId: CHILD,
      sequence,
      timestamp: new Date(Date.UTC(2026, 7, 11, 1, sequence)).toISOString(),
      event: (type === "done"
        ? { type: "done", turnId, status: "completed" }
        : { type: "status", turnId, turnStatus: "started" }) as AgentChatEvent,
      ...(provenance ? { provenance } : {}),
    };
  };
  const deliveryFailed = (childTurnId: string): AgentChatEventEnvelope => {
    sequence += 1;
    return {
      sessionId: CHILD,
      sequence,
      timestamp: new Date(Date.UTC(2026, 7, 11, 2, sequence)).toISOString(),
      event: {
        type: "system_notice",
        noticeKind: "warning",
        message: "Could not tell the parent.",
        status: "spawn_completion_delivery_failed",
        detail: { spawnCompletionDeliveryFailure: { childTurnId: ` ${childTurnId} ` } },
      } as AgentChatEvent,
    };
  };

  it.each([
    {
      label: "skips an idle child whose latest turn already reported",
      history: () => [lifecycle("status", "t1"), lifecycle("done", "t1")],
      expected: null,
    },
    {
      label: "reports a turn a restart closed while it waited on the person (it reported nothing)",
      history: () => {
        const ended = lifecycle("done", "t1");
        return [lifecycle("status", "t1"), { ...ended, event: { ...ended.event, waitedOnPerson: true } as AgentChatEvent }];
      },
      expected: "t1",
    },
    {
      label: "reports a done turn whose delivery failed",
      history: () => [lifecycle("done", "t1"), deliveryFailed("t1")],
      expected: "t1",
    },
    {
      label: "does not let another turn's failure notice re-report the latest turn",
      history: () => [lifecycle("done", "t0"), deliveryFailed("t0"), lifecycle("done", "t1")],
      expected: null,
    },
    {
      label: "takes the live turn id mid-turn after a reported turn",
      history: () => [lifecycle("done", "t1")],
      childMidTurn: true,
      liveTurnId: "t2",
      expected: "t2",
    },
    {
      label: "falls back mid-turn when the live turn has no id yet",
      history: () => [lifecycle("done", "t1")],
      childMidTurn: true,
      expected: "fallback",
    },
    {
      label: "reports a latest turn that never finished",
      history: () => [lifecycle("done", "t1"), lifecycle("status", "t2")],
      expected: "t2",
    },
    {
      label: "uses the recent entry turn when no turn ever got a lifecycle id",
      history: () => [],
      recentEntryTurnId: " r1 ",
      expected: "r1",
    },
    {
      label: "falls back when no turn ever got any id",
      history: () => [],
      expected: "fallback",
    },
    {
      label: "ignores a Codex subagent thread's lifecycle",
      history: () => [
        lifecycle("status", "t1"),
        lifecycle("done", "sub-1", { targetKind: "codex_subagent" } as AgentChatEventEnvelope["provenance"]),
      ],
      expected: "t1",
    },
    {
      label: "reports an idless done after a reported turn under this done's own id",
      history: () => [lifecycle("status", "t1"), lifecycle("done", "t1")],
      source: "done" as const,
      expected: "fallback",
    },
    {
      label: "files an idless done under the open turn it ends",
      history: () => [lifecycle("status", "t1"), lifecycle("done", "t1"), lifecycle("status", "t2")],
      source: "done" as const,
      expected: "t2",
    },
    {
      label: "does not file an idless done under an older turn that still looks open",
      history: () => [lifecycle("status", "t1"), lifecycle("status", "t2"), lifecycle("done", "t2")],
      source: "done" as const,
      expected: "fallback",
    },
  ])("$label", ({ history, childMidTurn, liveTurnId, recentEntryTurnId, source, expected }) => {
    expect(resolveSpawnEndedTurnId({
      history: history(),
      childMidTurn: childMidTurn ?? false,
      liveTurnId: liveTurnId ?? null,
      recentEntryTurnId: recentEntryTurnId ?? null,
      fallbackId: "fallback",
      source: source ?? "delete",
    })).toBe(expected);
  });
});

describe("formatHumanChildMessageAnnotation", () => {
  it("returns null when the user sent nothing", () => {
    expect(formatHumanChildMessageAnnotation(0)).toBeNull();
  });

});

describe("formatChildRaisedHandAnnotation", () => {
  it("reports only agent-raised child asks and gives the parent the child-specific clear command", () => {
    expect(formatChildRaisedHandAnnotation({ sessionId: CHILD })).toBeNull();
    expect(formatChildRaisedHandAnnotation({
      sessionId: CHILD,
      attentionRequestedAt: "2026-10-28T12:00:00.000Z",
      attentionSource: "user",
      attentionMessage: "Wait for me.",
    })).toBeNull();
    expect(formatChildRaisedHandAnnotation({
      sessionId: CHILD,
      attentionRequestedAt: "2026-10-28T12:00:00.000Z",
      attentionSource: "agent_explicit",
      attentionMessage: " Need a test account\nfor this? ",
    })).toBe(
      "It raised its hand to the user (\"Need a test account for this?\")."
      + " If you answer or resolve that yourself, lower it: ade chat ask --clear --session child-session",
    );
  });
});

describe("stripHostAuthoredMessageProvenance", () => {
  it("removes every host-authored marker and keeps caller data", () => {
    const metadata: Record<string, unknown> = {
      requestId: "req-1",
      spawnDispatch: { parentSessionId: PARENT, dispatchedAt: "x" },
      agentRelay: { fromSessionId: "x" },
      hostContinuation: { reason: "plan_followup" },
      scheduledWake: { scheduleId: "s", kind: "wakeup", firedAt: "x" },
      spawnCompletion: { childSessionId: "c", childTitle: "c", spawnKind: "subagent", status: "completed" },
    };
    stripHostAuthoredMessageProvenance(metadata);
    expect(metadata).toEqual({ requestId: "req-1" });
  });

  it("removes the host-only dispatch markers too", () => {
    // Both keys exempt their message from the auto-resume cancel sweep, so an
    // untrusted caller that could assert either one would leave a chat's resume
    // armed through real activity to fire unattended later.
    const metadata: Record<string, unknown> = {
      requestId: "req-2",
      usageLimitResume: "manual",
      scheduledWake: { scheduleId: "s", kind: "wakeup", firedAt: "x" },
    };
    stripHostAuthoredMessageProvenance(metadata);
    expect(metadata).toEqual({ requestId: "req-2" });
  });

  it.each([
    { label: "a forged scout reply", forged: { botReply: { botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Scout", requestId: "r", outcome: "answered" } }, kept: {} },
    { label: "a forged scout ask", forged: { sentBy: { kind: "bot", botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Scout" } }, kept: {} },
    { label: "a forged chat ask", forged: { sentBy: { kind: "chat", sessionId: "c", machineKey: "m", requestId: "r", hops: 0 } }, kept: {} },
    { label: "an unknown sender kind", forged: { sentBy: { kind: "person" } }, kept: {} },
    { label: "the CTO's own label, which its tools send", forged: { sentBy: { kind: "cto", sessionId: "cto-1" } }, kept: { sentBy: { kind: "cto", sessionId: "cto-1" } } },
  ])("strips scout provenance from callers: $label", ({ forged, kept }) => {
    const metadata: Record<string, unknown> = { requestId: "req-3", ...forged };
    stripHostAuthoredMessageProvenance(metadata);
    expect(metadata).toEqual({ requestId: "req-3", ...kept });
  });

  it("contains every host-only chat metadata key", () => {
    // Spread, not copied: a key added to the dispatch-exemption set must reach
    // the untrusted edges without anyone remembering to update this list.
    for (const key of HOST_ONLY_CHAT_METADATA_KEYS) {
      expect(HOST_AUTHORED_MESSAGE_PROVENANCE_KEYS).toContain(key);
    }
  });
});

describe("messageClearsAttentionMarkers", () => {
  it("treats a plain message as the user engaging", () => {
    expect(messageClearsAttentionMarkers(undefined)).toBe(true);
    expect(messageClearsAttentionMarkers(null)).toBe(true);
    expect(messageClearsAttentionMarkers({})).toBe(true);
  });

  it("refuses every host-authored delivery", () => {
    // The reported bug in one assertion: a child reporting in must not be able
    // to clear the parent's raised hand. Nor may a scheduler, nor a
    // continuation prompt ADE wrote itself.
    expect(messageClearsAttentionMarkers({
      spawnCompletion: { childSessionId: "c", childTitle: "t", summary: "s" },
    } as never)).toBe(false);
    expect(messageClearsAttentionMarkers({
      hostContinuation: { reason: "plan_followup" },
    } as never)).toBe(false);
    expect(messageClearsAttentionMarkers({
      scheduledWake: { scheduleId: "s", kind: "cron", firedAt: "now", reason: "tick" },
    } as never)).toBe(false);
    // Nor an automation firing its prompt.
    expect(messageClearsAttentionMarkers({
      automationRun: { automationId: "a", runId: "r", name: "Daily report" },
    } as never)).toBe(false);
    // Another bound agent writing to this chat is not the user answering.
    expect(messageClearsAttentionMarkers({
      agentRelay: { fromSessionId: "sibling" },
    } as never)).toBe(false);
    // Nor PR Watch telling the agent its PR changed.
    expect(messageClearsAttentionMarkers({
      prWatchWake: { watchId: "w", prId: "p", githubPrNumber: 42, mode: "watch" },
    } as never)).toBe(false);
    // Nor another scout's or chat's ask landing in a scout's chat.
    expect(messageClearsAttentionMarkers({
      sentBy: { kind: "bot", botId: "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Scout" },
    } as never)).toBe(false);
    expect(messageClearsAttentionMarkers({
      sentBy: { kind: "chat", sessionId: "c", machineKey: "m", requestId: "r", hops: 0 },
    } as never)).toBe(false);
  });

  it("lets a board move clear, because a drag is a person acting", () => {
    expect(messageClearsAttentionMarkers({
      boardMove: { from: "done", to: "working", at: "2026-09-11T00:00:00.000Z", moveId: "m" },
    } as never)).toBe(true);
  });

  it("does not let a move INTO Needs you erase the hand it just raised", () => {
    expect(messageClearsAttentionMarkers({
      boardMove: { from: "working", to: "needs_you", at: "2026-09-11T00:00:00.000Z", moveId: "m" },
    } as never)).toBe(false);
  });
});

describe("turnHasChecksPassedPrWatchWake", () => {
  const envelopeOf = (
    event: AgentChatEvent,
    provenance?: AgentChatEventEnvelope["provenance"],
  ): AgentChatEventEnvelope => {
    sequence += 1;
    return {
      sessionId: CHILD,
      sequence,
      timestamp: new Date(Date.UTC(2026, 7, 11, 0, sequence)).toISOString(),
      ...(provenance ? { provenance } : {}),
      event,
    };
  };
  const prWake = (extra: Partial<Extract<AgentChatEvent, { type: "user_message" }>> & { checksPassed?: true }) => {
    const { checksPassed, ...rest } = extra;
    return userMessage({
      ...rest,
      metadata: {
        prWatchWake: {
          watchId: "w-1",
          prId: "pr-1",
          githubPrNumber: 4101,
          mode: "watch",
          ...(checksPassed ? { checksPassed: true } : {}),
          card: {
            cardId: "card-pr-4101",
            variant: "pr_watch_wake",
            state: "terminal",
            title: "PR #4101",
            fallbackText: "PR #4101",
          },
        },
      },
    });
  };

  it("matches only the exact turn carrying a checksPassed PR watch wake", () => {
    const history = [
      prWake({ turnId: "t1" }),
      prWake({ turnId: "t2", checksPassed: true }),
      prWake({ turnId: "t3" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(history, "t1")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(history, "t2")).toBe(true);
    expect(turnHasChecksPassedPrWatchWake(history, "t3")).toBe(false);
  });

  it("matches Codex optimistic id-less opening user_message to its turn without bleeding into later turns", () => {
    const history = [
      prWake({ checksPassed: true }),
      envelopeOf({ type: "status", turnStatus: "started" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "sub-1" }, { targetKind: "codex_subagent" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-1" }),
      envelopeOf({ type: "text", text: "Ready to merge", turnId: "codex-1" }),
      envelopeOf({ type: "done", status: "completed", turnId: "codex-1" }),
      prWake({}),
      envelopeOf({ type: "status", turnStatus: "started" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-2" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(history, "codex-1")).toBe(true);
    expect(turnHasChecksPassedPrWatchWake(history, "codex-2")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(history, "sub-1")).toBe(false);
  });

  it("matches an id-less opening wake finishing with a fallback turn id, but never an earlier turn or failed wake", () => {
    const activeFallback = [
      prWake({ turnId: "t0" }),
      envelopeOf({ type: "done", status: "completed", turnId: "t0" }),
      prWake({ checksPassed: true }),
      envelopeOf({ type: "status", turnStatus: "started" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(activeFallback, "event-99")).toBe(true);
    expect(turnHasChecksPassedPrWatchWake(activeFallback, "t0")).toBe(false);

    const abortedThenComment = [
      prWake({ checksPassed: true }),
      envelopeOf({ type: "status", turnStatus: "started" }),
      envelopeOf({ type: "done", turnId: "", status: "failed" }),
      prWake({}),
      envelopeOf({ type: "status", turnStatus: "started" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(abortedThenComment, "event-100")).toBe(false);

    const ignoredStates = [
      prWake({ turnId: "t-queued", checksPassed: true, deliveryState: "queued" }),
      prWake({ turnId: "t-submitted", checksPassed: true, deliveryState: "submitted" }),
      prWake({ turnId: "t-unconfirmed", checksPassed: true, deliveryState: "unconfirmed" }),
      prWake({ turnId: "t-failed", checksPassed: true, deliveryState: "failed" }),
      prWake({ turnId: "t-steer-accepted", checksPassed: true, steerId: "s1", deliveryState: "accepted" }),
      prWake({ turnId: "t-steer-reached", checksPassed: true, steerId: "s2", deliveryState: "inline" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-queued")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-submitted")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-unconfirmed")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-failed")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-steer-accepted")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(ignoredStates, "t-steer-reached")).toBe(true);
  });

  it("ignores late events and steer receipts from an earlier turn arriving during Codex optimistic start, and handles queued openings", () => {
    const history = [
      prWake({}),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-1" }),
      envelopeOf({ type: "done", status: "completed", turnId: "codex-1" }),
      prWake({ checksPassed: true }),
      envelopeOf({ type: "status", turnStatus: "started" }),
      userMessage({ turnId: "codex-1", steerId: "s-late", deliveryState: "unconfirmed" }),
      envelopeOf({ type: "text", text: "late output", turnId: "codex-1" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-2" }),
      envelopeOf({ type: "done", status: "completed", turnId: "codex-2" }),
      prWake({ steerId: "q-open", deliveryState: "delivered" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-3" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(history, "codex-1")).toBe(false);
    expect(turnHasChecksPassedPrWatchWake(history, "codex-2")).toBe(true);
    expect(turnHasChecksPassedPrWatchWake(history, "codex-3")).toBe(false);

    const queuedChecksPassed = [
      prWake({ checksPassed: true, steerId: "q-green", deliveryState: "delivered" }),
      envelopeOf({ type: "status", turnStatus: "started", turnId: "codex-4" }),
    ];
    expect(turnHasChecksPassedPrWatchWake(queuedChecksPassed, "codex-4")).toBe(true);
  });
});

describe("isRoutineLeadMilestoneTurn & didTurnArmNewContinuation", () => {
  const snap = (
    prWatch: { count: number; token: string } | null = null,
    wakeups: string[] = [],
  ): ReportContinuationSnapshot => ({ prWatch, wakeups: new Set(wakeups) });
  const prA = { count: 1, token: "pr:1:A" };
  const prAB = { count: 2, token: "pr:2:A+B" };
  const prB = { count: 1, token: "pr:1:B" };
  const card = { cardId: "c1", variant: "pr_watch_wake" as const, state: "terminal" as const, title: "PR", fallbackText: "PR" };
  const prWakeEv = (
    turnId: string | undefined,
    opts: { checksPassed?: true; changeKinds?: Array<"remarks" | "checks_passed" | "checks_failed" | "conflicting" | "no_checks" | "merge_queue_removed" | "merged" | "closed" | "unreadable"> },
  ) => userMessage({
    ...(turnId ? { turnId } : {}),
    metadata: {
      prWatchWake: {
        watchId: "w1",
        prId: "pr-1",
        githubPrNumber: 1,
        mode: "watch",
        ...(opts.checksPassed ? { checksPassed: true } : {}),
        ...(opts.changeKinds ? { changeKinds: opts.changeKinds } : {}),
        card,
      },
    },
  });

  it("detects newly armed PR watches and wakeups without misclassifying unchanged or reduced sets", () => {
    expect(didTurnArmNewContinuation(null, snap(prA))).toBe(false);
    expect(didTurnArmNewContinuation(snap(null), snap(prA))).toBe(true);
    expect(didTurnArmNewContinuation(snap(prA), snap(prA))).toBe(false);
    expect(didTurnArmNewContinuation(snap(prA), snap(prAB))).toBe(true);
    expect(didTurnArmNewContinuation(snap(prAB), snap(prB))).toBe(false);
    expect(didTurnArmNewContinuation(snap(prA), snap(prB))).toBe(true);
    expect(didTurnArmNewContinuation(snap(null, ["w1"]), snap(null, ["w1"]))).toBe(false);
    expect(didTurnArmNewContinuation(snap(null, ["w1", "w2"]), snap(null, ["w2"]))).toBe(false);
    expect(didTurnArmNewContinuation(snap(null, ["w1"]), snap(null, ["w1", "w2"]))).toBe(true);
  });

  it("distinguishes arm turns and routine PR watch turns from unrelated dispatches, overlaps, terminal wakes, milestones, and human messages", () => {
    const dispatch = parentDispatch("t1");
    // Arming a new PR watch or wakeup during a parent dispatch is deliberate quiet;
    // answering a parent dispatch while an older watch/timer already existed wakes.
    expect(isRoutineLeadMilestoneTurn({
      history: [dispatch], turnId: "t1", continuationsAtStart: snap(), continuationsAtEnd: snap(prA),
    })).toBe(true);
    expect(isRoutineLeadMilestoneTurn({
      history: [dispatch], turnId: "t1", continuationsAtStart: snap(), continuationsAtEnd: snap(null, ["w1"]),
    })).toBe(true);
    expect(isRoutineLeadMilestoneTurn({
      history: [dispatch], turnId: "t1", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
    })).toBe(false);
    expect(isRoutineLeadMilestoneTurn({
      history: [dispatch], turnId: "t1", continuationsAtStart: null, continuationsAtEnd: snap(prA),
    })).toBe(false);

    // Fired one-shot wakeup beside unrelated watch/timer wakes unless it re-armed a new timer.
    const firedWake = scheduledWake("t2");
    expect(isRoutineLeadMilestoneTurn({
      history: [firedWake], turnId: "t2", continuationsAtStart: snap(prA, ["w2"]), continuationsAtEnd: snap(prA, ["w2"]),
    })).toBe(false);
    expect(isRoutineLeadMilestoneTurn({
      history: [firedWake], turnId: "t2", continuationsAtStart: snap(null), continuationsAtEnd: snap(null, ["w-next"]),
    })).toBe(true);

    // Terminal watch wake beside an existing PR watch wakes.
    const termWake = userMessage({
      turnId: "t3",
      metadata: { terminalWatchWake: { watchId: "tw1", terminalId: "term1", card: { ...card, variant: "terminal_watch_wake" } } },
    });
    expect(isRoutineLeadMilestoneTurn({
      history: [termWake], turnId: "t3", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
    })).toBe(false);

    // PR watch routine vs milestone/terminal/stalled kinds, and unwatched PRs.
    expect(isRoutineLeadMilestoneTurn({
      history: [prWakeEv("t4", { changeKinds: ["remarks"] })], turnId: "t4", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
    })).toBe(true);
    expect(isRoutineLeadMilestoneTurn({
      history: [prWakeEv("t4", { changeKinds: ["remarks"] })], turnId: "t4", continuationsAtStart: snap(prA, ["w1"]), continuationsAtEnd: snap(null, ["w1"]),
    })).toBe(false);
    for (const kind of ["checks_passed", "merged", "closed", "unreadable", "no_checks", "merge_queue_removed"] as const) {
      expect(isRoutineLeadMilestoneTurn({
        history: [prWakeEv("t5", { changeKinds: [kind], ...(kind === "checks_passed" ? { checksPassed: true } : {}) })],
        turnId: "t5", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
      })).toBe(false);
    }
    // Combined remarks + checks_passed wakes.
    expect(isRoutineLeadMilestoneTurn({
      history: [prWakeEv("t6", { checksPassed: true, changeKinds: ["checks_passed", "remarks"] })],
      turnId: "t6", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
    })).toBe(false);

    // Human message (direct turnId OR Codex id-less opening) always wakes even if a continuation was armed.
    expect(isRoutineLeadMilestoneTurn({
      history: [humanMessage("t7")], turnId: "t7", continuationsAtStart: snap(), continuationsAtEnd: snap(prA),
    })).toBe(false);
    const codexHumanHistory: AgentChatEventEnvelope[] = [
      userMessage({}),
      { sessionId: CHILD, sequence: ++sequence, timestamp: "2026-08-11T00:00:00.000Z", event: { type: "status", turnStatus: "started", turnId: "codex-h1" } },
    ];
    expect(isRoutineLeadMilestoneTurn({
      history: codexHumanHistory, turnId: "codex-h1", continuationsAtStart: snap(prA), continuationsAtEnd: snap(prA),
    })).toBe(false);
  });
});

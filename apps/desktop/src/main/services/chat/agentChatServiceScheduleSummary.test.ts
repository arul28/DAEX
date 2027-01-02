import { describe, expect, it, vi } from "vitest";
import {
  type AgentChatEventEnvelope,
  createScheduledWorkDb,
  createService,
  installClaudeResponseFixture,
  installClaudeWakeupFixture,
  SCHEDULE_TEST_START,
  SCHEDULED_WORK_STATE_KEY,
  waitForFakeTimerCondition,
} from "./agentChatService.testHarness";
import { isEarlierScheduleItem, mergeManagedScheduledWorkSnapshots, scheduledNextFireLabel } from "../../../shared/chatScheduledWork";

describe("Chat Actions schedule and transcript arriving out of order", () => {
  async function openChat(providerWake = false) {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULE_TEST_START);
    if (providerWake) installClaudeWakeupFixture({ sdkSessionId: "wake-provider", delaySeconds: 120 });
    else installClaudeResponseFixture({ sdkSessionId: "wake-rearm", responseText: "Done." });
    const events: AgentChatEventEnvelope[] = [];
    const { db } = createScheduledWorkDb();
    const { service } = createService({
      db,
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const arm = () => service.createScheduledWork({ sessionId, delaySeconds: 720, prompt: "Check the build." });
    return { service, sessionId, events, arm, db };
  }

  it("moves the delivered wake into history and shows its replacement before the summary refresh", async () => {
    const { service, sessionId, events, arm } = await openChat();
    try {
      const first = await arm();
      const before = await service.getSessionSummary(sessionId);
      expect(before?.scheduledWork?.[0]?.id).toBe(first.item.id);
      await vi.advanceTimersByTimeAsync(720_000);
      await waitForFakeTimerCondition(() => events.some(({ event }) =>
        event.type === "user_message" && event.metadata?.scheduledWake?.scheduleId === first.item.id
      ), "the first wake to reach the chat");
      const second = await arm();
      // An unloaded host uses transition time, and a legacy host has neither cursor.
      const live = before!.scheduledWorkCoverage!;
      for (const position of [live, { ...live, throughSequence: undefined }, undefined]) {
        const rows = mergeManagedScheduledWorkSnapshots(events, before?.scheduledWork, position);
        const active = rows.filter((row) => !isEarlierScheduleItem(row));
        expect(active.map((row) => row.id)).toEqual([second.item.id]);
        expect(active[0]?.nextRunAt).toBe(second.item.nextRunAt);
        const past = rows.find((row) => row.id === first.item.id)!;
        expect(isEarlierScheduleItem(past)).toBe(true);
        expect(scheduledNextFireLabel(past, Date.now())).toBeNull();
      }
    } finally {
      service.forceDisposeAll();
    }
  });

  it("shows a newly armed wake even when another timer remains scheduled", async () => {
    const { service, sessionId, events, arm } = await openChat();
    try {
      const first = await arm();
      const before = await service.getSessionSummary(sessionId);
      const second = await arm();
      const rows = mergeManagedScheduledWorkSnapshots(events, before?.scheduledWork, before?.scheduledWorkCoverage);
      expect(rows.map((row) => row.id).sort()).toEqual([first.item.id, second.item.id].sort());
    } finally {
      service.forceDisposeAll();
    }
  });

  it("keeps Cancel available across a pause before the next summary arrives", async () => {
    const { service, sessionId, events, arm } = await openChat();
    try {
      const { item } = await arm();
      const before = await service.getSessionSummary(sessionId);
      await service.setScheduledWorkItemPaused({ sessionId, scheduleId: item.id, paused: true });
      const rows = mergeManagedScheduledWorkSnapshots(events, before?.scheduledWork, before?.scheduledWorkCoverage);
      expect(rows).toMatchObject([{ id: item.id, status: "paused", createdAt: item.createdAt, cancellable: true }]);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("preserves a provider wake if the local mirror fails after an unrelated cancellation", async () => {
    const { service, sessionId, events, arm, db } = await openChat(true);
    try {
      const { item } = await arm();
      await service.cancelScheduledWork({ sessionId, scheduleId: item.id });
      const write = db.setJson.getMockImplementation()!;
      db.setJson.mockImplementation((key, value) => {
        if (key === SCHEDULED_WORK_STATE_KEY) throw new Error("Storage unavailable");
        write(key, value);
      });
      await service.runSessionTurn({ sessionId, text: "Check again later." });
      const after = await service.getSessionSummary(sessionId);
      expect(after?.scheduledWork).toEqual([]);
      const rows = mergeManagedScheduledWorkSnapshots(events, after?.scheduledWork, after?.scheduledWorkCoverage);
      expect(rows.filter((row) => !isEarlierScheduleItem(row))).toMatchObject([
        { kind: "wakeup", status: "scheduled", durable: true },
      ]);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("retains a pending transcript wake when the scheduler cannot load its inventory", async () => {
    const { service, sessionId, events, arm, db } = await openChat();
    const wake = await arm();
    service.forceDisposeAll();
    const read = db.getJson.getMockImplementation()!;
    db.getJson.mockImplementation((key) => {
      if (key === SCHEDULED_WORK_STATE_KEY) throw new Error("Storage unavailable");
      return read(key);
    });
    const restarted = createService({ db }).service;
    try {
      await restarted.listScheduledWork({ sessionId });
      const after = await restarted.getSessionSummary(sessionId);
      expect(after?.scheduledWork).toEqual([]);
      expect(after?.scheduledWorkCoverage).toBeUndefined();
      expect(mergeManagedScheduledWorkSnapshots(events, after?.scheduledWork, after?.scheduledWorkCoverage))
        .toMatchObject([{ id: wake.item.id, status: "scheduled" }]);
    } finally {
      restarted.forceDisposeAll();
    }
  });

  it("keeps the last timer cancelled even if a different host cancelled it without a transcript update", async () => {
    const { service, sessionId, events, arm, db } = await openChat();
    const wake = await arm();
    service.forceDisposeAll();
    const restarted = createService({ db }).service;
    try {
      await restarted.cancelScheduledWork({ sessionId, scheduleId: wake.item.id });
      const after = await restarted.getSessionSummary(sessionId);
      expect(mergeManagedScheduledWorkSnapshots(events).some((row) => row.id === wake.item.id)).toBe(true);
      const rows = mergeManagedScheduledWorkSnapshots(events, after?.scheduledWork, after?.scheduledWorkCoverage);
      expect(rows.some((row) => row.id === wake.item.id)).toBe(false);
    } finally {
      restarted.forceDisposeAll();
    }
  });

  it("keeps an unloaded cancellation after scheduler history expires and respects an unloaded pause", async () => {
    const { service, sessionId, events, arm, db } = await openChat();
    const cancelled = await arm();
    const paused = await arm();
    service.forceDisposeAll();
    const restarted = createService({ db }).service;
    try {
      await restarted.cancelScheduledWork({ sessionId, scheduleId: cancelled.item.id });
      await restarted.setScheduledWorkItemPaused({ sessionId, scheduleId: paused.item.id, paused: true });
    } finally {
      restarted.forceDisposeAll();
    }

    vi.setSystemTime(SCHEDULE_TEST_START + 8 * 86_400_000);
    const later = createService({ db }).service;
    try {
      await later.listScheduledWork({ sessionId });
      const after = await later.getSessionSummary(sessionId);
      expect(after?.scheduledWorkCoverage?.endedAt).toEqual({});
      expect(mergeManagedScheduledWorkSnapshots(events, after?.scheduledWork, after?.scheduledWorkCoverage))
        .toMatchObject([{ id: paused.item.id, status: "paused" }]);
    } finally {
      later.forceDisposeAll();
    }
  });

  it("keeps the last timer cancelled when the transcript has not received its cancellation yet", async () => {
    const { service, sessionId, events, arm } = await openChat();
    try {
      const wake = await arm();
      const lagging = events.slice();
      expect(mergeManagedScheduledWorkSnapshots(lagging).some((row) => row.id === wake.item.id)).toBe(true);
      await service.cancelScheduledWork({ sessionId, scheduleId: wake.item.id });
      const after = await service.getSessionSummary(sessionId);
      const rows = mergeManagedScheduledWorkSnapshots(lagging, after?.scheduledWork, after?.scheduledWorkCoverage);
      expect(rows.some((row) => row.id === wake.item.id)).toBe(false);
    } finally {
      service.forceDisposeAll();
    }
  });
});

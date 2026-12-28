import { describe, expect, it, vi } from "vitest";
import {
  type AgentChatEventEnvelope,
  createScheduledWorkDb,
  createService,
  installClaudeResponseFixture,
  SCHEDULE_TEST_START,
  waitForFakeTimerCondition,
} from "./agentChatService.testHarness";
import { isEarlierScheduleItem, mergeManagedScheduledWorkSnapshots, scheduledNextFireLabel } from "../../../shared/chatScheduledWork";

describe("Chat Actions schedule and transcript arriving out of order", () => {
  async function openChat() {
    vi.useFakeTimers();
    vi.setSystemTime(SCHEDULE_TEST_START);
    installClaudeResponseFixture({ sdkSessionId: "wake-rearm", responseText: "Done." });
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      db: createScheduledWorkDb().db,
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const arm = () => service.createScheduledWork({ sessionId, delaySeconds: 720, prompt: "Check the build." });
    return { service, sessionId, events, arm };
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
      // A saved summary from an older host lacks a transcript position.
      for (const position of [before?.scheduledWorkThroughSequence, undefined]) {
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
      const rows = mergeManagedScheduledWorkSnapshots(events, before?.scheduledWork, before?.scheduledWorkThroughSequence);
      expect(rows.map((row) => row.id).sort()).toEqual([first.item.id, second.item.id].sort());
    } finally {
      service.forceDisposeAll();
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
      const rows = mergeManagedScheduledWorkSnapshots(lagging, after?.scheduledWork, after?.scheduledWorkThroughSequence);
      expect(rows.some((row) => row.id === wake.item.id)).toBe(false);
    } finally {
      service.forceDisposeAll();
    }
  });
});

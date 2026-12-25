import { afterEach, expect, it, vi } from "vitest";
import {
  type ChatScheduledWorkState,
  MAX_REFUSED_CRON_RUNS,
  createChatScheduledWorkScheduler,
} from "./chatScheduledWorkScheduler";

const START = Date.parse("2026-07-09T09:00:00.000Z");
const MINUTE = 60_000;

afterEach(() => { vi.useRealTimers(); });

// A 5-minute cron on a chat whose model takes no scheduled runs kept a cloud computer awake for 61 hours.
it("pauses a cron whose chat refuses every run, counts across a restart, and a reply starts it again", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  let state: ChatScheduledWorkState = {
    version: 1,
    pausedSessionIds: [],
    schedules: [{
      id: "cron-five", sessionId: "session-1", kind: "cron", cron: "*/5 * * * *", prompt: "Check", createdAt: START,
      fireAt: START + 5 * MINUTE, status: "scheduled", pausedFlag: false, lateFlag: false, durable: true,
    }],
  };
  let refuses = true;
  const fire = vi.fn(async () => refuses
    ? { complete: true as const, refused: true as const, outcomeSummary: "Not delivered: this model takes no scheduled runs" }
    : undefined);
  const start = async () => {
    const scheduler = createChatScheduledWorkScheduler({
      loadState: () => structuredClone(state),
      saveState: (next) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active",
      fire,
    });
    await scheduler.start();
    return scheduler;
  };

  const first = await start();
  await vi.advanceTimersByTimeAsync((MAX_REFUSED_CRON_RUNS - 2) * 5 * MINUTE);
  // One run that goes through starts the count over.
  refuses = false;
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  refuses = true;
  await vi.advanceTimersByTimeAsync(2 * 5 * MINUTE);
  expect(first.list()[0]).toMatchObject({ status: "scheduled", refusedRuns: 2 });
  first.dispose();

  const second = await start();
  fire.mockClear();
  await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
  expect(fire).toHaveBeenCalledTimes(MAX_REFUSED_CRON_RUNS - 2);
  expect(state.schedules[0]).toMatchObject({
    status: "paused",
    pausedFlag: true,
    outcomeSummary: expect.stringContaining("Not delivered: this model takes no scheduled runs"),
  });
  // Nothing is due any more: this is what lets a cloud computer sleep.
  expect(second.nextWakeAt("session-1")).toBeNull();

  refuses = false;
  await second.noteHumanActivity("session-1");
  expect(second.list()[0]).toMatchObject({ status: "scheduled", pausedFlag: false });
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(fire).toHaveBeenCalledTimes(MAX_REFUSED_CRON_RUNS - 1);
  second.dispose();
});

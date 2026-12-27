import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ChatScheduledWorkRecord,
  type ChatScheduledWorkState,
  MAX_RAPID_UNATTENDED_SCHEDULED_FIRES,
  MAX_REFUSED_CRON_RUNS,
  MAX_UNATTENDED_SCHEDULED_FIRES,
  createChatScheduledWorkScheduler,
} from "./chatScheduledWorkScheduler";
import { createTimersStartedHere, TIMER_NOTES_COMPLETE_FILE } from "./timersStartedHere";

const START = Date.parse("2026-07-09T09:00:00.000Z");

function wakeup(
  overrides: Partial<ChatScheduledWorkRecord> = {},
): ChatScheduledWorkRecord {
  return {
    id: "wake-1",
    sessionId: "session-1",
    kind: "wakeup",
    prompt: "Check PR CI",
    createdAt: START - 60_000,
    status: "scheduled",
    pausedFlag: false,
    lateFlag: false,
    fireAt: START + 60_000,
    durable: false,
    ...overrides,
  };
}

function storedState(schedules: ChatScheduledWorkRecord[]): ChatScheduledWorkState {
  return { version: 1, schedules, pausedSessionIds: [] };
}

function cloneState(state: ChatScheduledWorkState | null): ChatScheduledWorkState | null {
  return state == null ? null : structuredClone(state);
}

function requireState(state: ChatScheduledWorkState | null): ChatScheduledWorkState {
  if (state == null) throw new Error("Expected persisted scheduler state");
  return state;
}

function createFireMock() {
  return vi.fn(async (
    _schedule: ChatScheduledWorkRecord,
    _context: { late: boolean },
  ) => undefined);
}

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Runaway protection: a forgotten sub-5-minute loop eventually auto-pauses
 * after the unattended cap (and stays stopped across a restart) until a person
 * answers, while Run now always goes through.
 */
describe("unattended scheduled-work runaway cap", () => {
  const twoMinuteCron = (): ChatScheduledWorkRecord => wakeup({
    id: "cron-loop",
    kind: "cron",
    cron: "*/2 * * * *",
    fireAt: START + 2 * 60_000,
    durable: true,
  });

  it("pauses a forgotten rapid loop at the cap, keeps it paused after a restart, and a reply lifts it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    let state: ChatScheduledWorkState | null = storedState([twoMinuteCron()]);
    const fire = createFireMock();
    const options = {
      loadState: () => cloneState(state),
      saveState: (next: ChatScheduledWorkState) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active" as const,
      fire,
    };
    const scheduler = createChatScheduledWorkScheduler(options);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);

    expect(fire).toHaveBeenCalledTimes(MAX_RAPID_UNATTENDED_SCHEDULED_FIRES);
    expect(requireState(state).schedules[0]).toEqual(expect.objectContaining({
      status: "paused",
      pausedFlag: true,
      autoPauseReason: "unattended_cap",
      outcomeSummary: "Paused after consecutive unattended runs; resume or reply to continue",
    }));
    // The person's Run now always goes through, and starts the streak over.
    await expect(scheduler.runNow("cron-loop", { byPerson: true })).resolves.toEqual({ fired: true });
    expect(fire).toHaveBeenCalledTimes(MAX_RAPID_UNATTENDED_SCHEDULED_FIRES + 1);
    scheduler.dispose();

    // A restart neither un-pauses the row nor hands the chat a fresh budget.
    const restarted = createChatScheduledWorkScheduler(options);
    await restarted.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fire).toHaveBeenCalledTimes(MAX_RAPID_UNATTENDED_SCHEDULED_FIRES + 1);

    await restarted.noteHumanActivity("session-1");
    expect(restarted.list()[0]).toEqual(expect.objectContaining({ status: "scheduled", pausedFlag: false }));
    expect(restarted.list()[0]?.autoPauseReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(fire).toHaveBeenCalledTimes(MAX_RAPID_UNATTENDED_SCHEDULED_FIRES + 2);
    restarted.dispose();
  });

  it("holds a paused scout's wake with no retry timer until the person writes, then delivers it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    let state: ChatScheduledWorkState | null = storedState([wakeup()]);
    let held = true;
    const fire = vi.fn(async (_schedule: ChatScheduledWorkRecord, _context: { late: boolean }) =>
      held ? { retry: true as const, holdUntilPerson: true as const } : undefined);
    const scheduler = createChatScheduledWorkScheduler({
      loadState: () => cloneState(state),
      saveState: (next) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active",
      fire,
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);

    // One refused attempt, then nothing: no busy retry spinning against the pause.
    expect(fire).toHaveBeenCalledTimes(1);
    expect(requireState(state).schedules[0]).toEqual(expect.objectContaining({
      status: "paused",
      pausedFlag: true,
      autoPauseReason: "wake_chain",
    }));

    held = false;
    await scheduler.noteHumanActivity("session-1");
    expect(scheduler.list()[0]?.autoPauseReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fire).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it("keeps a steady 5-minute cron running past the general cap, as the person scheduled it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    let state: ChatScheduledWorkState | null = storedState([
      wakeup({ id: "cron-five", kind: "cron", cron: "*/5 * * * *", fireAt: START + 5 * 60_000, durable: true }),
    ]);
    const fire = createFireMock();
    const scheduler = createChatScheduledWorkScheduler({
      loadState: () => cloneState(state),
      saveState: (next) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active",
      fire,
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(11 * 60 * 60_000);

    expect(fire.mock.calls.length).toBeGreaterThan(MAX_UNATTENDED_SCHEDULED_FIRES);
    expect(requireState(state).schedules[0]).toEqual(expect.objectContaining({ pausedFlag: false }));
    expect(requireState(state).schedules[0]?.autoPauseReason).toBeUndefined();
    scheduler.dispose();
  });

  it.each([
    { cron: "*/5 9 * * *", expiresAt: undefined, resetAt: null, last: 55 },
    { cron: "*/5 * * * *", expiresAt: START + 50 * 60_000, resetAt: START + 120 * 60_000, last: 45 },
  ])("keeps only the last eligible Zen retry before a gap or expiry ($cron)", async ({ cron, expiresAt, resetAt, last }) => {
    vi.useFakeTimers();
    vi.setSystemTime(START + 29 * 60_000);
    let state = storedState([wakeup({
      kind: "cron", cron, timeZone: "UTC", fireAt: START + 30 * 60_000, durable: true, expiresAt, zenLimitedRuns: 2,
    })]);
    const fire = createFireMock();
    const scheduler = createChatScheduledWorkScheduler({
      loadState: () => structuredClone(state),
      saveState: (next) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active",
      fire,
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await scheduler.recordTurnStarted("wake-1", "third");
    await scheduler.recordTurnFinished("third", undefined, { completed: false, zenLimit: { resetAt } });
    expect(scheduler.nextWakeAt("session-1")).toBe(START + last * 60_000);
    await vi.advanceTimersByTimeAsync((last - 30) * 60_000);
    expect(fire).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it("keeps the Zen limit streak across restart, honors a reset, and lets Run now recover early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const minutes = (n: number) => n * 60_000;
    let state = storedState([wakeup({
      kind: "cron", cron: "*/5 * * * *", fireAt: START + minutes(5), durable: true,
    })]);
    let refuse = false;
    const options = {
      loadState: () => structuredClone(state),
      saveState: (next: ChatScheduledWorkState) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active" as const,
      fire: vi.fn(async () => refuse ? { complete: true as const, refused: true as const } : undefined),
      onRoutineDelayed: vi.fn(),
    };
    let scheduler = createChatScheduledWorkScheduler(options);
    await scheduler.start();
    const settle = async (turnId: string, limited: boolean) => {
      await scheduler.recordTurnStarted("wake-1", turnId);
      await scheduler.recordTurnFinished(turnId, undefined, {
        completed: !limited,
        zenLimit: limited ? { resetAt: START + minutes(52) } : undefined,
      });
    };
    for (const turn of ["first", "second"]) {
      await vi.advanceTimersByTimeAsync(minutes(5));
      await settle(turn, true);
    }
    scheduler.dispose();
    scheduler = createChatScheduledWorkScheduler(options);
    await scheduler.start();
    // A refusal before a turn says nothing about whether Zen recovered.
    refuse = true;
    await vi.advanceTimersByTimeAsync(minutes(5));
    refuse = false;
    await vi.advanceTimersByTimeAsync(minutes(5));
    // A second brain already armed minute 25 before the turn settled.
    const released: Array<number | undefined> = [];
    const other = createChatScheduledWorkScheduler({
      ...options,
      claimFire: () => true,
      releaseFire: (row) => { released.push(row.fireAt); },
    });
    await other.start();
    expect(other.nextWakeAt("session-1")).toBe(START + minutes(25));
    await settle("third", true);
    expect(scheduler.nextWakeAt("session-1")).toBe(START + minutes(55));
    expect(options.onRoutineDelayed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(minutes(6));
    expect(options.fire).toHaveBeenCalledTimes(4);
    expect(released).toEqual([START + minutes(25)]);
    expect(other.nextWakeAt("session-1")).toBe(START + minutes(55));
    other.dispose();
    await scheduler.runNow("wake-1", { byPerson: true });
    await scheduler.recordTurnStarted("wake-1", "interrupted");
    scheduler.dispose();
    scheduler = createChatScheduledWorkScheduler(options);
    await scheduler.start();
    await scheduler.recordTurnFinished("interrupted", undefined, { completed: false });
    expect(scheduler.nextWakeAt("session-1")).toBe(START + minutes(55));
    await scheduler.runNow("wake-1", { byPerson: true });
    await settle("manual", false);
    expect(scheduler.nextWakeAt("session-1")).toBe(START + minutes(30));
    await vi.advanceTimersByTimeAsync(minutes(4));
    expect(options.fire).toHaveBeenCalledTimes(7);
    scheduler.dispose();
  });

  // On a cloud computer such a cron ran for 61 hours: the model of its chat took no scheduled runs.
  it("pauses a cron whose chat refuses every run, counts across a restart, and a reply starts it again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
    let state: ChatScheduledWorkState | null = storedState([
      wakeup({ id: "cron-five", kind: "cron", cron: "*/5 * * * *", fireAt: START + 5 * 60_000, durable: true }),
    ]);
    let refuses = true;
    const fire = vi.fn(async () => refuses
      ? { complete: true as const, refused: true as const, outcomeSummary: "Not delivered: no scheduled runs" }
      : undefined);
    const start = async (claimFire = () => true) => {
      const scheduler = createChatScheduledWorkScheduler({
        loadState: () => cloneState(state),
        saveState: (next) => { state = structuredClone(next); },
        isGlobalPaused: () => false,
        sessionState: () => "active",
        claimFire,
        fire,
      });
      await scheduler.start();
      return scheduler;
    };

    const first = await start();
    await minutes((MAX_REFUSED_CRON_RUNS - 2) * 5);
    // One run that goes through starts the count over: a Run now, and a run of the schedule.
    refuses = false;
    await first.runNow("cron-five", { byPerson: false });
    expect(first.list()[0]?.refusedRuns).toBeUndefined();
    refuses = true;
    await minutes(5);
    refuses = false;
    await minutes(5);
    refuses = true;
    await minutes(10);
    expect(first.list()[0]).toMatchObject({ status: "scheduled", refusedRuns: 2 });
    first.dispose();

    const second = await start();
    // Another brain on the project: it only sees what the first one's runs came to.
    const other = await start(() => false);
    fire.mockClear();
    await minutes(24 * 60);
    expect(fire).toHaveBeenCalledTimes(MAX_REFUSED_CRON_RUNS - 2);
    expect(requireState(state).schedules[0]).toMatchObject({
      status: "paused",
      pausedFlag: true,
      outcomeSummary: expect.stringContaining("Not delivered: no scheduled runs"),
    });
    // Nothing is due any more: this is what lets a cloud computer sleep.
    expect(second.nextWakeAt("session-1")).toBeNull();
    expect(other.list()[0]).toMatchObject({ status: "paused", pausedFlag: true, autoPauseReason: "unattended_cap" });

    refuses = false;
    await second.noteHumanActivity("session-1");
    // A save of the other brain about something else keeps this resume, and later a person's own pause.
    await other.upsert(wakeup({ id: "wake-other", fireAt: START + 90 * 24 * 60 * 60_000 }));
    expect(requireState(state).schedules.find(({ id }) => id === "cron-five")).toMatchObject({
      status: "scheduled",
      pausedFlag: false,
      // The next run after the resume, not the one that the pause skipped.
      fireAt: second.nextWakeAt("session-1"),
    });
    expect(other.nextWakeAt("session-1")).toBeGreaterThan(Date.now());
    await minutes(5);
    expect(second.list()[0]).toMatchObject({ status: "scheduled", pausedFlag: false });
    expect(fire).toHaveBeenCalledTimes(MAX_REFUSED_CRON_RUNS - 1);

    await second.setSchedulePaused("cron-five", true);
    await other.cancel("wake-other");
    expect(requireState(state).schedules.find(({ id }) => id === "cron-five")).toMatchObject({ status: "paused", pausedFlag: true });
    expect(other.list().find(({ id }) => id === "cron-five")).toMatchObject({ status: "paused", pausedFlag: true });
    other.dispose();
    second.dispose();
  });

  it("keeps what the other of two brains paused, resumed, cancelled or added when it saves its own copy", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    let state: ChatScheduledWorkState | null = storedState([
      wakeup(),
      wakeup({ id: "unseen", sessionId: "session-3", fireAt: START + 30_000 }),
      wakeup({ id: "listed", sessionId: "session-3", fireAt: START + 60 * 60_000 }),
    ]);
    const brain = async () => {
      const fire = createFireMock();
      const scheduler = createChatScheduledWorkScheduler({
        loadState: () => cloneState(state),
        saveState: (next) => { state = structuredClone(next); },
        isGlobalPaused: () => false,
        sessionState: () => "active",
        claimFire: () => true,
        fire,
      });
      await scheduler.start();
      return { fire, scheduler };
    };
    const first = await brain();
    const second = await brain();
    const stored = (id: string) => requireState(state).schedules.find((row) => row.id === id);
    let saves = 0;
    // The second brain saves something of another chat.
    const saveInSecond = async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await second.scheduler.upsert(wakeup({ id: `other-${saves += 1}`, sessionId: "session-2", fireAt: START + 60 * 60_000 }));
    };

    // Cancelled before it was due, with no save of the second brain between, and one its provider lists again.
    await vi.advanceTimersByTimeAsync(1_000);
    await first.scheduler.cancel("unseen");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.fire).not.toHaveBeenCalled();
    expect(stored("unseen")).toMatchObject({ status: "cancelled" });
    await first.scheduler.cancel("listed");
    await vi.advanceTimersByTimeAsync(1_000);
    await second.scheduler.upsert(wakeup({ id: "listed", sessionId: "session-3", fireAt: START + 60 * 60_000 }), { fromSnapshot: true });
    expect(stored("listed")).toMatchObject({ status: "cancelled" });

    await first.scheduler.setSessionPaused("session-1", true);
    await first.scheduler.upsert(wakeup({ id: "wake-new", fireAt: START + 60 * 60_000 }));
    await saveInSecond();
    expect(requireState(state).pausedSessionIds).toEqual(["session-1"]);
    expect(stored("wake-new")).toMatchObject({ status: "paused" });
    expect(second.scheduler.isSessionPaused("session-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(second.fire).not.toHaveBeenCalled();

    await first.scheduler.cancel("wake-1");
    await first.scheduler.setSessionPaused("session-1", false);
    await saveInSecond();
    expect(requireState(state).pausedSessionIds).toEqual([]);
    expect(stored("wake-1")).toMatchObject({ status: "cancelled" });
    expect(stored("wake-new")).toMatchObject({ status: "scheduled" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(second.fire).not.toHaveBeenCalled();

    // One the first brain finished stays finished, and a third brain's cancel stays known through a save of the second.
    await first.scheduler.upsert(wakeup({ id: "finished", fireAt: START + 40 * 60_000 }));
    await saveInSecond();
    const third = await brain();
    await first.scheduler.markFired("finished");
    expect((await third.scheduler.runNow("finished", { byPerson: true })).fired).toBe(false);
    await third.scheduler.upsert(wakeup({ id: "unknown", fireAt: START + 40 * 60_000 }));
    await third.scheduler.cancel("unknown");
    await saveInSecond();
    expect(stored("finished")).toMatchObject({ status: "done" });
    expect(stored("unknown")).toMatchObject({ status: "cancelled" });
    expect(third.fire).not.toHaveBeenCalled();
    third.scheduler.dispose();

    // Set again under the same id after the cancel: the first brain's old cancel does not end it.
    await second.scheduler.upsert(wakeup({ fireAt: START + 30 * 60_000 }));
    await first.scheduler.cancel("wake-new");
    expect(stored("wake-1")).toMatchObject({ status: "scheduled", fireAt: START + 30 * 60_000 });
    first.scheduler.dispose();
    second.scheduler.dispose();
  });

  it("auto-pauses a native Claude cron at the unattended runaway cap and requests native provider cancellation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    let state: ChatScheduledWorkState | null = storedState([
      wakeup({
        ...twoMinuteCron(),
        id: "native-1",
        provider: "claude",
        providerScheduleId: "native-1",
        fireAt: START + 500,
      }),
    ]);
    state.unattended = { "session-1": { fires: 59, rapidFires: 59, lastFiredAt: START - 60_000, autoResumes: 0 } };
    const onNativeCronAutoPaused = vi.fn();
    const scheduler = createChatScheduledWorkScheduler({
      loadState: () => cloneState(state),
      saveState: (next) => { state = structuredClone(next); },
      isGlobalPaused: () => false,
      sessionState: () => "active",
      onNativeCronAutoPaused,
      fire: createFireMock(),
    });
    await scheduler.start();
    const claimed = scheduler.claimNativeFire("session-1", "turn-1", "native-1");
    expect(claimed?.id).toBe("native-1");
    await vi.waitFor(() => expect(onNativeCronAutoPaused).toHaveBeenCalledTimes(1));
    expect(requireState(state).schedules[0]).toEqual(expect.objectContaining({
      status: "paused",
      pausedFlag: true,
      autoPauseReason: "unattended_cap",
    }));
    // If Claude's native cron fires again after auto-pause, claim rejects it and re-requests cancellation.
    expect(scheduler.claimNativeFire("session-1", "turn-2", "native-1")).toBeNull();
    await vi.waitFor(() => expect(onNativeCronAutoPaused).toHaveBeenCalledTimes(2));
    scheduler.dispose();
  });

  it("runs a timer only on a computer where it was set or resumed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    const homes = fs.mkdtempSync(path.join(os.tmpdir(), "daex-timers-"));
    const cron = (id: string, check?: string) =>
      wakeup({ id, kind: "cron", cron: "*/5 * * * *", fireAt: START - 60_000, durable: true, ...(check ? { check } : {}) });
    const computer = async (name: string, db: { state: ChatScheduledWorkState | null }) => {
      const fire = createFireMock();
      const scheduler = createChatScheduledWorkScheduler({
        loadState: () => cloneState(db.state),
        saveState: (next) => { db.state = structuredClone(next); },
        startedHere: createTimersStartedHere(path.join(homes, name), { info: () => {}, warn: () => {} }),
        isGlobalPaused: () => false,
        sessionState: () => "active",
        fire,
      });
      await scheduler.start();
      const waiting = () => scheduler.waitingForResume("session-1").map(({ id }) => id).sort();
      return { fire, scheduler, waiting };
    };
    try {
      // The project is new on the second computer. The first had it before there were notes: nothing pauses there.
      const complete = path.join(homes, "second", TIMER_NOTES_COMPLETE_FILE);
      fs.mkdirSync(path.dirname(complete), { recursive: true });
      fs.writeFileSync(complete, "");
      const original = { state: storedState([wakeup(), cron("cron-1", "gh pr list"), cron("cron-2")]) as ChatScheduledWorkState | null };
      let first = await computer("first", original);
      expect(first.waiting()).toEqual([]);
      await first.scheduler.upsert(wakeup({ id: "wake-2" }));
      first.scheduler.dispose();
      const copy = { state: cloneState(original.state) };
      first = await computer("first", original);
      expect(first.waiting()).toEqual([]);
      first.scheduler.dispose();

      // The copy on another computer: all of them wait, and only that computer knows it.
      const asCopied = copy.state;
      let second = await computer("second", copy);
      expect(second.waiting()).toEqual(["cron-1", "cron-2", "wake-1", "wake-2"]);
      expect(copy.state).toBe(asCopied); // The wait writes nothing.
      expect((await second.scheduler.runNow("cron-1")).fired).toBe(false);
      expect(second.scheduler.takeUntoldWaiting("session-1")).toHaveLength(4);
      await second.scheduler.noteHumanActivity("session-1");
      await second.scheduler.upsert(cron("cron-1"), { fromSnapshot: true });
      await second.scheduler.setSchedulePaused("cron-1", false);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(second.fire).not.toHaveBeenCalled();
      expect(second.scheduler.nextWakeAt("session-1")).toBeNull();
      expect(requireState(copy.state).schedules.map(({ status, pausedFlag }) => ({ status, pausedFlag })))
        .toEqual(Array(4).fill({ status: "scheduled", pausedFlag: false }));

      // One is resumed and one is set again: both run here, also after a restart.
      await second.scheduler.setSchedulePaused("cron-1", false, { resumeHere: true });
      await second.scheduler.upsert(wakeup({ fireAt: Date.now() + 60_000 }));
      second.scheduler.dispose();
      second = await computer("second", copy);
      expect(second.waiting()).toEqual(["cron-2", "wake-2"]);
      expect(second.scheduler.takeUntoldWaiting("session-1")).toEqual([]);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(second.fire.mock.calls.map(([schedule]) => schedule.id).sort()).toEqual(["cron-1", "wake-1"]);
      second.scheduler.dispose();

      // Another command under a known id is another timer. Resume for the chat starts the rest.
      const stored = requireState(copy.state);
      stored.schedules = stored.schedules.map((row) => row.id === "cron-1" ? { ...row, check: "another command" } : row);
      second = await computer("second", copy);
      expect(second.waiting()).toEqual(["cron-1", "cron-2", "wake-2"]);
      await second.scheduler.setSessionPaused("session-1", false);
      expect(second.waiting()).toEqual([]);
      expect(second.scheduler.nextWakeAt("session-1")).not.toBeNull();
      second.scheduler.dispose();
    } finally {
      fs.rmSync(homes, { recursive: true, force: true });
    }
  });
});

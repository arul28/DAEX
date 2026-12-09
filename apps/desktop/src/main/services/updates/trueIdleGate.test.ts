import { describe, expect, it, vi } from "vitest";
import {
  createRecentInteractionBlocker,
  createTrueIdleGate,
  createUpcomingScheduleBlocker,
  OS_INPUT_ACTIVE_BLOCKER_ID,
  SUSPENDED_BLOCKER_ID,
  type PowerSuspendResumeSource,
} from "./trueIdleGate";

function createFakePowerSource() {
  const suspendListeners = new Set<() => void>();
  const resumeListeners = new Set<() => void>();
  const source: PowerSuspendResumeSource = {
    onSuspend(listener) {
      suspendListeners.add(listener);
      return () => suspendListeners.delete(listener);
    },
    onResume(listener) {
      resumeListeners.add(listener);
      return () => resumeListeners.delete(listener);
    },
  };
  return {
    source,
    emitSuspend: () => {
      for (const listener of [...suspendListeners]) listener();
    },
    emitResume: () => {
      for (const listener of [...resumeListeners]) listener();
    },
    listenerCount: () => suspendListeners.size + resumeListeners.size,
  };
}

describe("TrueIdleGate", () => {
  it("resets idle timer on suspend and resume so waking a laptop never triggers an immediate install", async () => {
    let now = 1_000_000;
    const power = createFakePowerSource();
    const onSuspendOrResume = vi.fn();
    const gate = createTrueIdleGate({
      idleThresholdMs: 120_000,
      suspendResumeSource: power.source,
      onSuspendOrResume,
      nowMs: () => now,
    });

    // Idle for 90s while awake (not yet ready).
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
    now += 90_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 90_000 });

    // Laptop lid closes (suspend) for 4 hours, then opens (resume).
    power.emitSuspend();
    expect(gate.isSuspended()).toBe(true);
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      continuousIdleMs: 0,
      blockedBy: SUSPENDED_BLOCKER_ID,
    });

    now += 4 * 60 * 60_000;
    power.emitResume();
    expect(gate.isSuspended()).toBe(false);
    expect(onSuspendOrResume).toHaveBeenCalledWith("suspend");
    expect(onSuspendOrResume).toHaveBeenCalledWith("resume");

    // 15s after opening the lid: must NOT be ready!
    now += 15_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
    now += 119_999;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 119_999 });
    now += 1;
    expect(await gate.evaluate()).toMatchObject({ ready: true, idleNow: true, continuousIdleMs: 120_000 });

    gate.dispose();
    expect(power.listenerCount()).toBe(0);
  });

  it("resets idle tracking when a wall-clock sleep gap exceeds maxTickGapMs without power events", async () => {
    let now = 500_000;
    const gate = createTrueIdleGate({
      idleThresholdMs: 120_000,
      maxTickGapMs: 30_000,
      nowMs: () => now,
    });

    expect(await gate.evaluate()).toMatchObject({ ready: false, continuousIdleMs: 0 });
    now += 20_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, continuousIdleMs: 20_000 });

    // Simulate unobserved 3-hour sleep jump.
    now += 3 * 60 * 60_000;
    const afterWake = await gate.evaluate();
    expect(afterWake).toMatchObject({
      ready: false,
      idleNow: true,
      continuousIdleMs: 0,
      sleepGapDetected: true,
    });
  });

  it("ignores stale async evaluations that were in flight when suspend/resume fired", async () => {
    let now = 10_000;
    const power = createFakePowerSource();
    let releaseCheck: () => void = () => {};
    const gate = createTrueIdleGate({
      idleThresholdMs: 0,
      suspendResumeSource: power.source,
      nowMs: () => now,
      blockers: [
        {
          id: "slow_probe",
          check: () =>
            new Promise((resolve) => {
              releaseCheck = () => resolve({ blocked: false });
            }),
        },
      ],
    });

    const pending = gate.evaluate();
    power.emitSuspend();
    now += 60_000;
    power.emitResume();
    releaseCheck();

    const result = await pending;
    expect(result.ready).toBe(false);
    expect(result.idleNow).toBe(false);
    expect(result.blockedBy).toBe("gate_reset");
    gate.dispose();
  });

  it("blocks when OS keyboard/mouse input is active and allows always-on quiet gaps", async () => {
    let now = 0;
    let userActive: boolean | null = true;
    let osIdleSeconds: number | null = 5;
    const gate = createTrueIdleGate({
      idleThresholdMs: 120_000,
      osUserActiveProvider: () => userActive,
      osIdleSecondsProvider: () => osIdleSeconds,
      minOsIdleSeconds: 120,
      nowMs: () => now,
    });

    // Human is typing at the keyboard -> blocked.
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      blockedBy: OS_INPUT_ACTIVE_BLOCKER_ID,
    });

    // OS active probe reports null (e.g. Wayland unknown), falls back to idle seconds.
    userActive = null;
    osIdleSeconds = 60;
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      blockedBy: OS_INPUT_ACTIVE_BLOCKER_ID,
    });

    // Mac Studio always-on quiet gap: human walked away (idle >= 120s), no lid close ever occurs.
    userActive = false;
    osIdleSeconds = 180;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
    now += 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 60_000 });
    now += 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: true, idleNow: true, continuousIdleMs: 120_000 });
  });

  it("blocks on recent remote interaction but NOT on an idle open phone/web socket", async () => {
    let now = 1_000_000;
    let lastInteractionAtMs: number | null = null;
    const gate = createTrueIdleGate({
      idleThresholdMs: 60_000,
      nowMs: () => now,
      blockers: [
        createRecentInteractionBlocker({
          windowMs: 3 * 60_000,
          getLastInteractionAtMs: () => lastInteractionAtMs,
          nowMs: () => now,
        }),
      ],
    });

    // Open phone/web socket sitting idle all day (no recent command timestamp) -> NOT blocked.
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, blockedBy: null });
    now += 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: true, idleNow: true, blockedBy: null });

    // Phone sends a command right now -> blocks and resets idle timer!
    lastInteractionAtMs = now;
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      continuousIdleMs: 0,
      blockedBy: "recent_remote_interaction",
    });

    // 2 minutes later: still within 3-minute window -> still blocked.
    now += 2 * 60_000;
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      blockedBy: "recent_remote_interaction",
    });

    // Past the 3-minute interaction window -> quiet again, starts fresh 60s idle window.
    now += 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
    now += 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: true, idleNow: true, continuousIdleMs: 60_000 });
  });

  it("blocks when scheduled work is imminent but ignores far-future and stuck-overdue timers", async () => {
    let now = 10_000_000;
    let nextScheduledAtMs: number | null = now + 30 * 60_000;
    const gate = createTrueIdleGate({
      idleThresholdMs: 0,
      nowMs: () => now,
      blockers: [
        createUpcomingScheduleBlocker({
          leadWindowMs: 3 * 60_000,
          overdueIgnoreMs: 10 * 60_000,
          getNextScheduledAtMs: () => nextScheduledAtMs,
          nowMs: () => now,
        }),
      ],
    });

    // 30 minutes away -> ready.
    expect(await gate.evaluate()).toMatchObject({ ready: true, blockedBy: null });

    // 90 seconds away -> blocked.
    nextScheduledAtMs = now + 90_000;
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      blockedBy: "imminent_scheduled_work",
    });

    // Stuck timer 15 minutes overdue -> ignored so machine can still update.
    nextScheduledAtMs = now - 15 * 60_000;
    expect(await gate.evaluate()).toMatchObject({ ready: true, blockedBy: null });
  });

  it("evaluates blockers in priority order and fails closed when a blocker throws", async () => {
    let now = 10_000;
    const secondCheck = vi.fn(() => ({ blocked: false }));
    let firstThrows = false;
    let firstBlocked = true;

    const gate = createTrueIdleGate({
      idleThresholdMs: 30_000,
      nowMs: () => now,
      blockers: [
        {
          id: "unsaved_editors",
          check: () => {
            if (firstThrows) throw new Error("ipc unavailable");
            return { blocked: firstBlocked, reason: firstBlocked ? "unsaved_files" : undefined };
          },
        },
        { id: "runtime_work", check: secondCheck },
      ],
    });

    // Priority: first blocker short-circuits before calling second blocker.
    expect(await gate.evaluate()).toMatchObject({
      ready: false,
      idleNow: false,
      blockedBy: "unsaved_editors",
      reason: "unsaved_files",
    });
    expect(secondCheck).not.toHaveBeenCalled();

    // Clear first blocker -> accumulates idle time.
    firstBlocked = false;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
    expect(secondCheck).toHaveBeenCalledTimes(1);
    now += 20_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 20_000 });

    // Throwing blocker fails closed and resets accumulated idle time.
    firstThrows = true;
    const failed = await gate.evaluate();
    expect(failed).toMatchObject({
      ready: false,
      idleNow: false,
      continuousIdleMs: 0,
      blockedBy: "unsaved_editors",
      reason: "check_failed",
    });
    expect(failed.error).toBeInstanceOf(Error);

    firstThrows = false;
    now += 15_000;
    expect(await gate.evaluate()).toMatchObject({ ready: false, idleNow: true, continuousIdleMs: 0 });
  });
});

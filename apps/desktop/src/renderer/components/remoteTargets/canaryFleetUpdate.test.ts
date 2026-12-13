import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateImpact } from "../../../shared/types";
import {
  canaryTimeoutMs,
  continueAfterCanaryFailure,
  isStoppedByCanary,
  runCanaryFleetUpdate,
  waitForCanaryHealthy,
  type CanaryCandidate,
  type CanaryFleetDeps,
  type CanaryFleetResult,
  type CanaryVerdict,
  type CanaryView,
} from "./canaryFleetUpdate";
import { MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS, type MachineUpdateAttempt } from "./machineUpdateStatus";

// The circuit breaker of canary-first "Update all": a release that breaks
// the first machine must never reach the rest of the fleet.

const T0 = 1_000_000;

function impact(chats: number, terminals = 0): UpdateImpact {
  return {
    checked: true,
    chats: Array.from({ length: chats }, (_, index) => ({ sessionId: `c${index}`, title: "chat", projectName: "p" })),
    cliSessions: 0,
    terminals,
  };
}

/** A run of two or more machines, which always names its canary and what it left untouched. */
function fleetRun(result: CanaryFleetResult<CanaryCandidate>) {
  if (result.outcome === "single") throw new Error("expected a canary-first run");
  return { ...result, untouchedIds: result.untouched.map((entry) => entry.id) };
}

function machine(id: string, extra: Partial<CanaryCandidate> = {}): CanaryCandidate {
  return { id, name: id, version: "1.0.0", targetVersion: "1.1.0", ...extra };
}

function sentAttempt(pendingVersion: string | null = "1.1.0"): MachineUpdateAttempt {
  return { ok: true, message: "updated — reconnecting…", pendingVersion, downloading: false, startedAtMs: T0 };
}

function failedAttempt(): MachineUpdateAttempt {
  return { ok: false, message: "Couldn't reach it.", pendingVersion: null, downloading: false, startedAtMs: T0 };
}

/** Records which machines were sent an update; the verdict is the canary's. */
function fleet(options: {
  attemptFor?: (machine: CanaryCandidate) => MachineUpdateAttempt;
  verdict?: CanaryVerdict | ((signal: AbortSignal) => Promise<CanaryVerdict>);
} = {}) {
  const sent: string[] = [];
  const waitedOn: string[] = [];
  const deps: CanaryFleetDeps<CanaryCandidate> = {
    update: async (target) => {
      sent.push(target.id);
      return options.attemptFor?.(target) ?? sentAttempt();
    },
    waitForHealthy: async (target, _attempt, signal) => {
      waitedOn.push(target.id);
      const verdict = options.verdict ?? { kind: "healthy" };
      return typeof verdict === "function" ? await verdict(signal) : verdict;
    },
  };
  return { deps, sent, waitedOn };
}

describe("runCanaryFleetUpdate", () => {
  it("sends a single machine at once, without waiting on a canary", async () => {
    const { deps, sent, waitedOn } = fleet();
    const result = await runCanaryFleetUpdate([machine("solo")], deps);
    expect(result.outcome).toBe("single");
    expect(sent).toEqual(["solo"]);
    expect(waitedOn).toEqual([]);
  });

  it("updates the lowest-impact machine first and the rest only once it is healthy", async () => {
    const busy = machine("busy", { impact: impact(2) });
    const idle = machine("idle", { impact: impact(0) });
    const unknown = machine("unknown");
    const { deps, sent, waitedOn } = fleet();
    const result = fleetRun(await runCanaryFleetUpdate([busy, unknown, idle], deps));
    expect(result.outcome).toBe("completed");
    expect(result.canary?.id).toBe("idle");
    expect(waitedOn).toEqual(["idle"]);
    expect(sent[0]).toBe("idle");
    expect(new Set(sent.slice(1))).toEqual(new Set(["busy", "unknown"]));
    expect(result.untouched).toEqual([]);
  });

  it("stops before touching the rest when the canary's update call fails", async () => {
    const { deps, sent, waitedOn } = fleet({ attemptFor: (target) => (target.id === "a" ? failedAttempt() : sentAttempt()) });
    const result = fleetRun(await runCanaryFleetUpdate([machine("a"), machine("b"), machine("c")], deps));
    expect(result.outcome).toBe("canary_failed");
    expect(sent).toEqual(["a"]);
    expect(waitedOn).toEqual([]);
    expect(result.untouchedIds).toEqual(["b", "c"]);
  });

  it.each([
    ["rolled back", { kind: "failed", reason: "Still on 1.0.0" } as CanaryVerdict, "canary_failed"],
    ["timed out", { kind: "timeout", reason: "Not back" } as CanaryVerdict, "canary_timeout"],
  ])("stops before touching the rest when the canary %s", async (_label, verdict, outcome) => {
    const { deps, sent } = fleet({ verdict });
    const result = fleetRun(await runCanaryFleetUpdate([machine("a"), machine("b")], deps));
    expect(result.outcome).toBe(outcome);
    expect(sent).toEqual(["a"]);
    expect(result.untouchedIds).toEqual(["b"]);
  });

  it("cancelling while the canary is in flight keeps the rest from starting", async () => {
    const controller = new AbortController();
    const { deps, sent } = fleet({
      verdict: (signal) => new Promise<CanaryVerdict>((resolve) => {
        signal.addEventListener("abort", () => resolve({ kind: "cancelled" }));
        controller.abort();
      }),
    });
    const result = fleetRun(await runCanaryFleetUpdate([machine("a"), machine("b"), machine("c")], deps, { signal: controller.signal }));
    expect(result.outcome).toBe("cancelled");
    expect(sent).toEqual(["a"]);
    expect(result.untouchedIds).toEqual(["b", "c"]);
  });

  it("continueAfterCanaryFailure sends only the untouched machines it may still send, never the canary again", async () => {
    const { deps, sent } = fleet({ verdict: { kind: "failed", reason: "rolled back" } });
    const stopped = await runCanaryFleetUpdate([machine("a"), machine("b"), machine("c")], deps);
    if (!isStoppedByCanary(stopped)) throw new Error("expected the canary to stop the run");
    sent.length = 0;
    // "c" started updating from elsewhere meanwhile: it is not sent twice.
    await continueAfterCanaryFailure(stopped, { ...deps, canSend: (target) => target.id !== "c" });
    expect(sent).toEqual(["b"]);
  });
});

describe("waitForCanaryHealthy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function source() {
    let listener: ((view: CanaryView | null) => void) | null = null;
    let unsubscribed = false;
    return {
      subscribe: (onView: (view: CanaryView | null) => void) => {
        listener = onView;
        return () => {
          unsubscribed = true;
          listener = null;
        };
      },
      push: (view: CanaryView | null) => listener?.(view),
      get unsubscribed() {
        return unsubscribed;
      },
    };
  }

  const offline: CanaryView = { version: "1.0.0", connected: false };

  it("is healthy once the canary is back connected on its own target version", async () => {
    const events = source();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt(),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => offline,
      timeoutMs: 120_000,
      timeoutReason: "late",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    events.push({ version: "1.1.0", connected: true, hostStartedAt: T0 + 20_000 });
    await expect(verdict).resolves.toEqual({ kind: "healthy" });
    expect(events.unsubscribed).toBe(true);
  });

  it("is healthy at once when the canary was already on its target", async () => {
    const events = source();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt(null),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => ({ version: "1.1.0", connected: true }),
      timeoutMs: 120_000,
      timeoutReason: "late",
    });
    await expect(verdict).resolves.toEqual({ kind: "healthy" });
  });

  it("fails when the canary comes back and stays up on the old version (rollback)", async () => {
    const events = source();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt(),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => offline,
      timeoutMs: 10 * 60_000,
      timeoutReason: "late",
    });
    await vi.advanceTimersByTimeAsync(20_000);
    // Back on the old build; no further change arrives after this.
    events.push({ version: "1.0.0", connected: true, hostStartedAt: T0 + 20_000 });
    await vi.advanceTimersByTimeAsync(MACHINE_UPDATE_OLD_BRAIN_SETTLE_MS + 1_000);
    const result = await verdict;
    expect(result.kind).toBe("failed");
    expect(events.unsubscribed).toBe(true);
  });

  it("does not count a newer build on the wrong track as the target", async () => {
    const events = source();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt("1.1.0"),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => offline,
      timeoutMs: 120_000,
      timeoutReason: "late",
    });
    events.push({ version: "1.2.0-beta.1", track: "beta", connected: true, hostStartedAt: T0 + 5_000 });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await verdict;
    expect(result.kind).not.toBe("healthy");
  });

  it("times out when the canary never reconnects, and lets go of its listener", async () => {
    const events = source();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt(),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => offline,
      timeoutMs: 120_000,
      timeoutReason: "late",
    });
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(verdict).resolves.toEqual({ kind: "timeout", reason: "late" });
    expect(events.unsubscribed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a downloading canary that never lands times out (so Try again waits on it), not fails", async () => {
    const events = source();
    const attempt = { ...sentAttempt(), downloading: true };
    const verdict = waitForCanaryHealthy({
      attempt,
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => ({ version: "1.0.0", connected: true }),
      timeoutMs: canaryTimeoutMs(attempt, "win32-x64", T0),
      timeoutReason: "late",
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await expect(verdict).resolves.toEqual({ kind: "timeout", reason: "late" });
  });

  it("resolves cancelled on abort and clears every timer", async () => {
    const events = source();
    const controller = new AbortController();
    const verdict = waitForCanaryHealthy({
      attempt: sentAttempt(),
      targetVersion: "1.1.0",
      subscribe: events.subscribe,
      read: async () => offline,
      timeoutMs: 120_000,
      timeoutReason: "late",
      signal: controller.signal,
    });
    controller.abort();
    await expect(verdict).resolves.toEqual({ kind: "cancelled" });
    expect(events.unsubscribed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

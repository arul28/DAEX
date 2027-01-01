import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdeTurnUsageRecord } from "../../../shared/types";
import { _testing, scheduleFactoryCreditsReconcile } from "./turnUsageReconcilers";
import { resetDynamicTokenPricingForTest, setDynamicTokenPricingForTest, tokenPrice } from "./usagePricing";

const AGENT_ID = "agent-11111111-2222-4333-8444-555555555555";
const OTHER_AGENT_ID = "agent-99999999-2222-4333-8444-555555555555";
const START = Date.UTC(2026, 8, 23, 10);
const END = START + 120_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Lets a scheduled attempt's awaited fetch settle. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function scheduler() {
  const calls: Array<{ run: () => void; delayMs: number }> = [];
  const schedule = (run: () => void, delayMs: number) => {
    calls.push({ run, delayMs });
  };
  const runAt = async (index: number) => {
    calls[index]!.run();
    await flush();
  };
  return { calls, schedule, runAt };
}

function record(overrides: Partial<AdeTurnUsageRecord> = {}): AdeTurnUsageRecord {
  return {
    v: 1,
    key: "s1:t1",
    sessionId: "s1",
    turnId: "t1",
    at: iso(END),
    startedAt: iso(START),
    projectRoot: null,
    laneId: null,
    surface: null,
    parentSessionId: null,
    provider: "droid",
    status: "completed",
    requestedModel: null,
    servedModel: null,
    reasoningEffort: null,
    account: null,
    accountKey: "droid:local",
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    contextTokens: null,
    contextWindow: null,
    requestCount: null,
    subagentTokens: null,
    costUsd: null,
    costSource: null,
    apiEquivalentUsd: null,
    planUsage: null,
    factoryCreditsSessionTotal: null,
    usageConfidence: null,
    durationMs: null,
    compactions: 0,
    ...overrides,
  };
}

describe("scheduleFactoryCreditsReconcile", () => {
  it("writes the session total on the first read and each later turn's credit delta", async () => {
    const { calls, schedule, runAt } = scheduler();
    const amend = vi.fn();
    const fetchCredits = vi.fn()
      .mockResolvedValueOnce(12.5)
      .mockResolvedValueOnce(20.25)
      .mockResolvedValueOnce(3);
    const ledger = { amend };
    const droid = (overrides: Partial<AdeTurnUsageRecord>, droidSessionId = "droid-1") =>
      scheduleFactoryCreditsReconcile({ ledger, record: record({ provider: "droid", ...overrides }), droidSessionId, fetchCredits, schedule, delayMs: 5 });

    droid({ key: "s1:t1", turnId: "t1" });
    expect(calls[0]?.delayMs).toBe(5);
    await runAt(0);
    expect(fetchCredits).toHaveBeenLastCalledWith("droid-1");
    expect(amend).toHaveBeenLastCalledWith("s1:t1", "factory_sessions", { factoryCreditsSessionTotal: 12.5 });

    droid({ key: "s1:t2", turnId: "t2", planUsage: [{ unit: "factory_credit", amount: 999 }, { unit: "nano_aiu", amount: 1 }] });
    await runAt(1);
    expect(amend).toHaveBeenLastCalledWith("s1:t2", "factory_sessions", {
      factoryCreditsSessionTotal: 20.25,
      planUsage: [{ unit: "nano_aiu", amount: 1 }, { unit: "factory_credit", amount: 7.75 }],
    });

    // Another Droid session starts from its own first read.
    droid({ key: "s2:t1", sessionId: "s2", turnId: "t1" }, "droid-2");
    await runAt(2);
    expect(amend).toHaveBeenLastCalledWith("s2:t1", "factory_sessions", { factoryCreditsSessionTotal: 3 });
  });

  it("applies one session's reads in order, so a slow earlier read cannot replace a newer total", async () => {
    const { schedule, runAt } = scheduler();
    const amend = vi.fn();
    const ledger = { amend };
    let releaseFirst: (value: number) => void = () => {};
    const fetchCredits = vi.fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(20);
    const droid = (turnId: string) => scheduleFactoryCreditsReconcile({
      ledger,
      record: record({ provider: "droid", key: `s1:${turnId}`, turnId }),
      droidSessionId: "droid-1",
      fetchCredits,
      schedule,
    });

    droid("t1");
    droid("t2");
    await runAt(0);
    await runAt(1);
    // The second read waits for the first.
    expect(fetchCredits).toHaveBeenCalledTimes(1);
    releaseFirst(12);
    await flush();
    expect(fetchCredits).toHaveBeenCalledTimes(2);
    expect(amend.mock.calls).toEqual([
      ["s1:t1", "factory_sessions", { factoryCreditsSessionTotal: 12 }],
      ["s1:t2", "factory_sessions", { factoryCreditsSessionTotal: 20, planUsage: [{ unit: "factory_credit", amount: 8 }] }],
    ]);
  });

  it("keeps each ledger's session totals apart", async () => {
    const { schedule, runAt } = scheduler();
    const first = { amend: vi.fn() };
    const second = { amend: vi.fn() };
    const fetchCredits = vi.fn().mockResolvedValueOnce(5).mockResolvedValueOnce(9);
    scheduleFactoryCreditsReconcile({ ledger: first, record: record(), droidSessionId: "droid-1", fetchCredits, schedule });
    scheduleFactoryCreditsReconcile({ ledger: second, record: record(), droidSessionId: "droid-1", fetchCredits, schedule });
    await runAt(0);
    await runAt(1);
    // The second ledger never saw the first total, so its read is a first read.
    expect(second.amend).toHaveBeenCalledWith("s1:t1", "factory_sessions", { factoryCreditsSessionTotal: 9 });
  });

  it("writes nothing when the read comes back empty", async () => {
    const { schedule, runAt } = scheduler();
    const amend = vi.fn();
    const fetchCredits = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(8);
    const args = { ledger: { amend }, record: record({ provider: "droid" }), droidSessionId: "droid-1", fetchCredits, schedule };
    scheduleFactoryCreditsReconcile(args);
    await runAt(0);
    expect(amend).not.toHaveBeenCalled();

    // The empty read left no baseline behind: the next read is a first read.
    scheduleFactoryCreditsReconcile(args);
    await runAt(1);
    expect(amend).toHaveBeenCalledWith("s1:t1", "factory_sessions", { factoryCreditsSessionTotal: 8 });
  });

  it("schedules nothing for a blank Droid session id", () => {
    const { calls, schedule } = scheduler();
    const fetchCredits = vi.fn();
    scheduleFactoryCreditsReconcile({ ledger: { amend: vi.fn() }, record: record(), droidSessionId: "  ", fetchCredits, schedule });
    expect(calls).toHaveLength(0);
    expect(fetchCredits).not.toHaveBeenCalled();
  });

  it("logs a failed read", async () => {
    const { schedule, runAt } = scheduler();
    const amend = vi.fn();
    const logger = { warn: vi.fn() };
    const fetchCredits = vi.fn().mockRejectedValue(new Error("offline"));
    scheduleFactoryCreditsReconcile({ ledger: { amend }, record: record(), droidSessionId: "droid-1", logger, fetchCredits, schedule });
    await runAt(0);
    expect(logger.warn).toHaveBeenCalledWith("usage.factory_credits_reconcile_failed", { error: "offline" });
    expect(amend).not.toHaveBeenCalled();
  });
});

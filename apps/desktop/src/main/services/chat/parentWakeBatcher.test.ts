import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatSpawnCompletion } from "../../../shared/types";
import {
  carryMissedLeadReports,
  parseMissedLeadReports,
  withMissedLeadReports,
  withoutLeadReports,
  type MissedLeadReport,
} from "./missedLeadReports";
import { createParentWakeBatcher, PARENT_BUSY_RECHECK_MS } from "./parentWakeBatcher";

const completion = (childSessionId: string, childTurnId?: string) =>
  ({ childSessionId, ...(childTurnId ? { childTurnId } : {}) } as unknown as AgentChatSpawnCompletion);

function setup(state: {
  busy?: boolean;
  runningSiblings?: Set<string>;
  failWake?: boolean;
  holdsWhileBusy?: boolean;
  urgent?: Set<string>;
  isParentBusy?: () => boolean;
} = {}) {
  const running = state.runningSiblings ?? new Set<string>();
  const wakes: Array<{ text: string; lead: AgentChatSpawnCompletion }> = [];
  const recorded: AgentChatSpawnCompletion[] = [];
  const delivered: Array<{ completions: number; heldMs: number; joinedLiveTurn: boolean }> = [];
  const batcher = createParentWakeBatcher({
    isParentBusy: () => (state.isParentBusy ? state.isParentBusy() : state.busy === true),
    holdsWhileBusy: () => state.holdsWhileBusy === true,
    holdMsForParent: (_parent, entry) => (state.urgent?.has(entry.childSessionId) ? 0 : 1_000),
    hasRunningSibling: (_parent, except) => [...running].some((id) => id !== except),
    deliverWake: async (_parent, text, lead) => {
      if (state.failWake) throw new Error("wake failed");
      wakes.push({ text, lead });
    },
    recordBatchedCompletion: (_parent, entry) => { recorded.push(entry); },
    onDelivered: ({ completions, heldMs, joinedLiveTurn }) => { delivered.push({ completions, heldMs, joinedLiveTurn }); },
    holdMs: 1_000,
  });
  return { batcher, running, wakes, recorded, delivered, state };
}

describe("createParentWakeBatcher", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("wakes an idle parent once for siblings that finish together", async () => {
    const { batcher, running, wakes, recorded, delivered } = setup({ runningSiblings: new Set(["a", "b"]) });
    const first = batcher.wake("parent", "a", "A done", completion("a"));
    running.delete("a");
    expect(wakes).toHaveLength(0);
    running.delete("b");
    const second = batcher.wake("parent", "b", "B done", completion("b"));
    await Promise.all([first, second]);

    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("2 of your subagents finished");
    expect(wakes[0].text.indexOf("A done")).toBeLessThan(wakes[0].text.indexOf("B done"));
    expect(wakes[0].lead).toEqual(completion("a"));
    // The lead's row is written by the wake itself; only the others are recorded here.
    expect(recorded).toEqual([completion("b")]);
    expect(delivered).toEqual([{ completions: 2, heldMs: 0, joinedLiveTurn: false }]);
  });

  it("sends a held result alone once the hold runs out", async () => {
    const { batcher, wakes, delivered } = setup({ runningSiblings: new Set(["a", "slow"]) });
    const held = batcher.wake("parent", "a", "A done", completion("a"));
    await vi.advanceTimersByTimeAsync(999);
    expect(wakes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await held;
    expect(wakes.map((wake) => wake.text)).toEqual(["A done"]);
    expect(delivered).toEqual([{ completions: 1, heldMs: 1_000, joinedLiveTurn: false }]);
  });

  it("gives a busy parent each result at once, including results held before it turned busy", async () => {
    const { batcher, wakes, delivered } = setup({ busy: true });
    await batcher.wake("parent", "a", "A done", completion("a"));
    expect(delivered).toEqual([{ completions: 1, heldMs: 0, joinedLiveTurn: true }]);

    const { batcher: second, wakes: secondWakes, state: secondState } = setup({ runningSiblings: new Set(["b", "c", "d"]) });
    const held = second.wake("parent", "b", "B done", completion("b"));
    secondState.busy = true;
    await second.wake("parent", "c", "C done", completion("c"));
    await held;
    expect(wakes.map((wake) => wake.text)).toEqual(["A done"]);
    expect(secondWakes).toHaveLength(1);
    expect(secondWakes[0].text).toContain("B done");
    expect(secondWakes[0].text).toContain("C done");
  });

  it("holds every result of a busy Lead, urgent ones too, and sends them as one wake after its turn", async () => {
    const { batcher, running, wakes, state } = setup({ busy: true, holdsWhileBusy: true, runningSiblings: new Set(["a", "b"]), urgent: new Set(["b"]) });
    const onHeld = vi.fn();
    const first = batcher.wake("lead", "a", "A done", completion("a"), { onHeld });
    running.delete("a");
    const second = batcher.wake("lead", "b", "B failed", completion("b"), { onHeld });
    running.delete("b");
    // Told at once, so no caller waits out the Lead's turn.
    expect(onHeld).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);

    state.busy = false;
    batcher.parentTurnEnded("lead");
    await Promise.all([first, second]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("A done");
    expect(wakes[0].text).toContain("B failed");
  });

  it("lets a Lead's failed child skip the wait for running siblings, and recovers a turn end nobody reported", async () => {
    const { batcher, wakes, state } = setup({ holdsWhileBusy: true, runningSiblings: new Set(["a", "slow"]), urgent: new Set(["a"]) });
    await batcher.wake("lead", "a", "A failed", completion("a"));
    expect(wakes.map((wake) => wake.text)).toEqual(["A failed"]);

    state.busy = true;
    const held = batcher.wake("lead", "a", "A failed again", completion("a"));
    state.busy = false;
    await vi.advanceTimersByTimeAsync(PARENT_BUSY_RECHECK_MS);
    await held;
    expect(wakes).toHaveLength(2);
  });

  it("does not restart a Lead the person stopped until its next turn ends", async () => {
    const { batcher, wakes, state } = setup({ busy: true, holdsWhileBusy: true });
    const held = batcher.wake("lead", "a", "A done", completion("a"));
    state.busy = false;
    batcher.parentTurnEnded("lead", { stopped: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);
    batcher.parentTurnEnded("lead");
    await held;
    expect(wakes.map((wake) => wake.text)).toEqual(["A done"]);
  });

  it("withdraws a taken-over child's pending wake without losing a sibling's report", async () => {
    const { batcher, running, wakes } = setup({ runningSiblings: new Set(["c"]) });
    const a = batcher.wake("parent", "a", "A done", completion("a"));
    const b = batcher.wake("parent", "b", "B done", completion("b"));
    batcher.withdraw("parent", "a");
    running.clear();
    const c = batcher.wake("parent", "c", "C done", completion("c"));
    expect(await Promise.all([a, b, c])).toEqual([false, true, true]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].lead.childSessionId).toBe("b");
    expect(wakes[0].text).not.toContain("A done");
    expect(wakes[0].text).toContain("C done");
  });

  it("fails every held child when the wake fails or the service shuts down, recording none", async () => {
    const failing = setup({ failWake: true, runningSiblings: new Set(["a", "b"]) });
    const first = failing.batcher.wake("parent", "a", "A done", completion("a"));
    failing.running.clear();
    const second = failing.batcher.wake("parent", "b", "B done", completion("b"));
    await expect(first).rejects.toThrow("wake failed");
    await expect(second).rejects.toThrow("wake failed");
    expect(failing.recorded).toEqual([]);
    expect(failing.delivered).toEqual([]);

    const disposing = setup({ runningSiblings: new Set(["a", "b"]) });
    const held = disposing.batcher.wake("parent", "a", "A done", completion("a"));
    disposing.batcher.dispose();
    await expect(held).rejects.toThrow(/shutting down/);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(disposing.wakes).toEqual([]);
  });

  it("cancels pending timers and rejects held wakes when a parent is deleted via forgetParent", async () => {
    const { batcher, wakes } = setup({ busy: true, holdsWhileBusy: true });
    const held = batcher.wake("deleted-lead", "child-a", "A done", completion("child-a"));
    batcher.forgetParent("deleted-lead");
    await expect(held).rejects.toThrow("Parent session was deleted.");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toEqual([]);
  });

  it("dedupes a queued child turn in a held batch instead of repeating its wake text", async () => {
    const { batcher, wakes, recorded, state } = setup({ busy: true, holdsWhileBusy: true });
    const first = batcher.wake("lead", "a", "A done", completion("a", "turn-1"));
    const duplicate = batcher.wake("lead", "a", "A reformatted", completion("a", "turn-1"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);
    state.busy = false;
    batcher.parentTurnEnded("lead");
    expect(await Promise.all([first, duplicate])).toEqual([true, true]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toBe("A done");
    expect(recorded).toEqual([]);
  });

  it("keeps a stopped Lead stopped on a pre-Stop child turn retry, without duplicating wake text once resumed", async () => {
    const { batcher, wakes, recorded, state } = setup({ busy: true, holdsWhileBusy: true });
    const first = batcher.wake("lead", "a", "A done", completion("a", "turn-a"));
    const second = batcher.wake("lead", "b", "B done", completion("b", "turn-b"));
    state.busy = false;
    batcher.parentTurnEnded("lead", { stopped: true });
    // Same child turn, reformatted text: duplicate by (childSessionId, childTurnId) stays held.
    const retryText = batcher.wake("lead", "a", "A reformatted retry", completion("a", "turn-a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);

    // A human turn starts; reports stay held while its Lead turn runs, then go once it ends.
    state.busy = true;
    batcher.parentHumanTurnStarted("lead");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);
    state.busy = false;
    batcher.parentTurnEnded("lead");
    expect(await Promise.all([first, second, retryText])).toEqual([true, true, true]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("2 of your subagents finished");
    expect(wakes[0].text).not.toContain("reformatted");
    expect(wakes[0].text.match(/A done/g)).toHaveLength(1);
    expect(wakes[0].text.match(/B done/g)).toHaveLength(1);
    expect(recorded).toHaveLength(1);
  });

  it("keeps a stopped Lead stopped when a pre-Stop failed child wake retries with no open batch", async () => {
    const { batcher, wakes, state } = setup({ holdsWhileBusy: true, failWake: true });
    const failed = batcher.wake("lead", "a", "A done", completion("a", "turn-a"));
    await expect(failed).rejects.toThrow("wake failed");
    state.failWake = false;
    batcher.parentTurnEnded("lead", { stopped: true });
    const retry = batcher.wake("lead", "a", "A done retry", completion("a", "turn-a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wakes).toHaveLength(0);
    const fresh = batcher.wake("lead", "a", "A new turn", completion("a", "turn-a-2"));
    expect(await Promise.all([retry, fresh])).toEqual([true, true]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("A done retry");
    expect(wakes[0].text).toContain("A new turn");
  });

  it("treats empty-string childTurnId as absent so distinct completions do not collide", async () => {
    const { batcher, wakes, state } = setup({ busy: true, holdsWhileBusy: true });
    const first = batcher.wake("lead", "a", "Done.", completion("a", ""));
    state.busy = false;
    batcher.parentTurnEnded("lead", { stopped: true });
    const second = batcher.wake("lead", "a", "Done.", completion("a", "  "));
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].text).toContain("2 of your subagents finished");
  });
});

describe("missedLeadReports", () => {
  it("keeps a burst larger than twenty reports, caps at 200, and leaves overflow past MAX_CARRIED_SIZE staged", () => {
    const burst: MissedLeadReport[] = Array.from({ length: 25 }, (_, index) => ({
      childSessionId: `child-${index}`,
      childTurnId: `turn-${index}`,
      text: `REPORT ${index}`,
    }));
    const kept = withMissedLeadReports([], burst);
    expect(kept).toHaveLength(25);
    const carried = carryMissedLeadReports(kept, "Continue.");
    expect(carried.carried).toHaveLength(25);
    for (let index = 0; index < 25; index += 1) expect(carried.promptText).toContain(`REPORT ${index}`);

    const huge: MissedLeadReport[] = Array.from({ length: 205 }, (_, index) => ({
      childSessionId: `child-${index}`,
      childTurnId: `turn-${index}`,
      text: `REPORT ${index}`,
    }));
    const capped = withMissedLeadReports([], huge);
    expect(capped).toHaveLength(200);
    expect(capped[0]!.childSessionId).toBe("child-5");
    expect(capped.at(-1)!.childSessionId).toBe("child-204");

    // Overflow past MAX_CARRIED_SIZE (100,000) stays staged for the next turn without losing reports.
    const bigReports: MissedLeadReport[] = Array.from({ length: 4 }, (_, index) => ({
      childSessionId: `big-${index}`,
      childTurnId: `turn-${index}`,
      text: `BIG-${index}-` + "x".repeat(35_000),
    }));
    const firstPass = carryMissedLeadReports(bigReports, "Go.");
    expect(firstPass.carried).toHaveLength(2);
    const remaining = withoutLeadReports(bigReports, firstPass.carried);
    expect(remaining).toHaveLength(2);
    const secondPass = carryMissedLeadReports(remaining, "Next.");
    expect(secondPass.carried).toHaveLength(2);
    expect(withoutLeadReports(remaining, secondPass.carried)).toEqual([]);
  });

  it("deduplicates by (childSessionId, childTurnId) even when retry text changed, and normalizes empty turn ids", () => {
    const first: MissedLeadReport = { childSessionId: "child-1", childTurnId: "turn-1", text: "First text" };
    const reformatted: MissedLeadReport = { childSessionId: "child-1", childTurnId: "turn-1", text: "Reformatted text" };
    expect(withMissedLeadReports([first], [reformatted])).toEqual([reformatted]);
    expect(withMissedLeadReports([], [first, reformatted])).toEqual([reformatted]);
    expect(withoutLeadReports([first], [reformatted])).toEqual([]);

    const noTurnA: MissedLeadReport = { childSessionId: "child-2", childTurnId: null, text: "Same" };
    const noTurnEmpty: MissedLeadReport = { childSessionId: "child-2", childTurnId: "   ", text: "Different" };
    expect(withMissedLeadReports([noTurnA], [noTurnA])).toHaveLength(1);
    expect(withMissedLeadReports([noTurnA], [noTurnEmpty])).toHaveLength(2);

    const parsed = parseMissedLeadReports([
      { childSessionId: "old", childTurnId: "  ", text: "Old row" },
      { childSessionId: "kept", childTurnId: " turn-k ", text: "Kept row" },
    ]);
    expect(parsed).toEqual([
      { childSessionId: "old", childTurnId: null, text: "Old row" },
      { childSessionId: "kept", childTurnId: "turn-k", text: "Kept row" },
    ]);
  });
});

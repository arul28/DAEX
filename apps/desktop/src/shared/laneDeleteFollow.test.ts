import { describe, expect, it } from "vitest";
import { decodeDeleteLaneRequest, deleteLaneAndFollow, readDeleteLaneTarget } from "./laneDeleteFollow";
import type { DeleteLaneResult, LaneDeleteProgress } from "./types/lanes";

const LOST = "Remote ADE service connection was interrupted before ADE could confirm the action result. ADE reconnected to the machine; retry the action if it is still needed.";

type Answer<T> = T | Error;

function progress(overallStatus: LaneDeleteProgress["overallStatus"], extra: Partial<LaneDeleteProgress> = {}): LaneDeleteProgress {
  return { laneId: "lane-1", steps: [], startedAt: "2026-11-16T00:00:00.000Z", overallStatus, cancellable: false, ...extra };
}

/** A machine behind a link that answers each call from a script, in order. */
function scriptedMachine(starts: Answer<DeleteLaneResult>[], reads: Answer<LaneDeleteProgress[]>[]) {
  const sent = { starts: 0, reads: 0 };
  const next = <T>(script: Answer<T>[], index: number): Promise<T> => {
    const answer = script[Math.min(index, script.length - 1)]!;
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  let clock = 0;
  return {
    sent,
    run: (beforeRetry?: () => Promise<void>, isLaneGone?: () => Promise<boolean>) => deleteLaneAndFollow({
      laneId: "lane-1",
      beforeRetry,
      isLaneGone,
      start: () => next(starts, sent.starts++),
      readProgress: () => next(reads, sent.reads++),
      wait: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    }),
  };
}

const accepted: DeleteLaneResult = { leftoverWorktree: null, savedWork: null, accepted: true };

describe("deleteLaneAndFollow", () => {
  it.each([
    { name: "lost reply", first: new Error(LOST), reads: [[progress("completed_with_warnings", { warnings: [] })]] },
    { name: "lost progress", first: accepted, reads: [[], []] },
  ])("confirms a finished remote delete after $name without needing the vanished roster", async ({ first, reads }) => {
    const machine = scriptedMachine([first], reads);
    const result = await machine.run(async () => { throw new Error("Roster gone"); }, async () => true);
    expect(result.leftoverWorktree).toBeNull();
    expect(machine.sent.starts).toBe(1);
    expect(machine.sent.reads).toBe(reads.length);
  });

  it("retries a disconnected roster read but only sends again after a fresh successful check", async () => {
    const machine = scriptedMachine([new Error(LOST), accepted], [[progress("completed")]]);
    let checks = 0;
    await machine.run(async () => {
      expect(machine.sent.starts).toBe(1);
      if (++checks === 1) throw new Error("Remote target is not connected");
    }, async () => false);
    expect(checks).toBe(2);
    expect(machine.sent.starts).toBe(2);
  });

  it("bounds disconnected checks without resending a delete", async () => {
    const machine = scriptedMachine([new Error(LOST)], []);
    await expect(machine.run(async () => { throw new Error(LOST); }, async () => false))
      .rejects.toThrow(/before DAEX could confirm the action result/);
    expect(machine.sent.starts).toBe(1);
  });

  it.each([
    { name: "a lost reply", first: new Error(LOST) },
    { name: "missing progress", first: accepted },
  ])("stops before resending after $name when membership cannot be verified", async ({ first }) => {
    const machine = scriptedMachine([first, { leftoverWorktree: null, savedWork: null }], [[]]);
    const refusal = new Error("Lane not found: moved");
    await expect(machine.run(async () => { throw refusal; })).rejects.toBe(refusal);
    expect(machine.sent.starts).toBe(1);
  });

  it.each([
    {
      name: "a start whose answer was lost is sent again, then followed to the end",
      starts: [new Error(LOST), accepted],
      reads: [[progress("running")], new Error("socket closed"), [progress("completed")]],
      sentStarts: 2,
    },
    {
      name: "an older machine that ignores background answers when done; nothing is read",
      starts: [{ leftoverWorktree: null, savedWork: null }],
      reads: [],
      sentStarts: 1,
    },
    {
      name: "an older machine answers the re-sent start as already running, and is followed",
      starts: [new Error(LOST), new Error("Lane delete is already running: lane-1")],
      reads: [[progress("completed_with_warnings")]],
      sentStarts: 2,
    },
    {
      name: "a record dropped while the link was down: asking again finds the lane gone",
      starts: [accepted, { leftoverWorktree: null, savedWork: null, alreadyDeleted: true }],
      reads: [[]],
      sentStarts: 2,
    },
    {
      name: "a start that finds no lane counts as deleted, on an older machine too",
      starts: [new Error("Lane not found: lane-1")],
      reads: [],
      sentStarts: 1,
    },
  ])("resolves: $name", async ({ starts, reads, sentStarts }) => {
    const machine = scriptedMachine(starts, reads);
    await expect(machine.run()).resolves.toMatchObject({ leftoverWorktree: null });
    expect(machine.sent.starts).toBe(sentStarts);
  });

  it.each([
    {
      name: "the machine's reason for a failed delete",
      starts: [accepted],
      reads: [[progress("failed", { errorMessage: "ADE could not save this lane's unsaved work." })]],
      error: /could not save this lane's unsaved work/,
      sentStarts: 1,
    },
    {
      name: "an older host refusal of checkedLeadLaneId, without retrying",
      starts: [new Error("lanes.delete requires one laneId."), accepted],
      reads: [],
      error: /requires one laneId/,
      sentStarts: 1,
    },
    {
      name: "a refusal from the checks, without sending it again",
      starts: [new Error("1 changed file. Enable force delete after confirming warnings."), accepted],
      reads: [],
      error: /Enable force delete/,
      sentStarts: 1,
    },
    {
      name: "an unknown outcome once the machine stays out of reach",
      starts: [accepted],
      reads: [new Error("socket closed")],
      error: /before DAEX could confirm the action result/,
      sentStarts: 1,
    },
    {
      // An answer was lost, then the machine stopped answering at all until
      // the start budget ran out: the delete may have started there.
      name: "an unknown outcome when the start cannot be confirmed",
      starts: [new Error(LOST), new Error("Remote target is not connected")],
      reads: [],
      error: /before DAEX could confirm the action result/,
      sentStarts: 41,
    },
  ])("rejects with $name", async ({ starts, reads, error, sentStarts }) => {
    const machine = scriptedMachine(starts, reads);
    await expect(machine.run()).rejects.toThrow(error);
    expect(machine.sent.starts).toBe(sentStarts);
  });
});

describe("readDeleteLaneTarget and decodeDeleteLaneRequest", () => {
  it("decodes checkedLeadLaneId with confirmed branch and session roster (including empty []) and strips wire keys", () => {
    expect(decodeDeleteLaneRequest({
      checkedLeadLaneId: " lane-1 ",
      expectedBranchRef: "feat/a",
      expectedSessionIds: [" s1 ", "s2", "s1"],
      keepChats: true,
    })).toEqual({
      laneId: "lane-1",
      expectedBranchRef: "feat/a",
      expectedSessionIds: ["s1", "s2"],
      keepChats: true,
    });
    expect(decodeDeleteLaneRequest({
      checkedLeadLaneId: "lane-empty",
      expectedBranchRef: null,
      expectedSessionIds: [],
    })).toEqual({
      laneId: "lane-empty",
      expectedBranchRef: null,
      expectedSessionIds: [],
    });
    expect(decodeDeleteLaneRequest({
      checkedLaneId: "lane-branch",
      expectedBranchRef: "feat/b",
      deleteRemoteBranch: true,
    })).toEqual({
      laneId: "lane-branch",
      expectedBranchRef: "feat/b",
      deleteRemoteBranch: true,
    });
  });

  it.each([
    ["conflicting laneId + checkedLeadLaneId", { laneId: "l1", checkedLeadLaneId: "l1", expectedBranchRef: null, expectedSessionIds: [] }, /one laneId/],
    ["conflicting checkedLaneId + checkedLeadLaneId", { checkedLaneId: "l1", checkedLeadLaneId: "l1", expectedBranchRef: null, expectedSessionIds: [] }, /one laneId/],
    ["conflicting laneId + checkedLaneId", { laneId: "l1", checkedLaneId: "l1", expectedBranchRef: null }, /one laneId/],
    ["expectedSessionIds on laneId", { laneId: "l1", expectedBranchRef: null, expectedSessionIds: ["s1"] }, /checkedLeadLaneId/],
    ["expectedSessionIds on checkedLaneId", { checkedLaneId: "l1", expectedBranchRef: null, expectedSessionIds: [] }, /checkedLeadLaneId/],
    ["missing expectedSessionIds on checkedLeadLaneId", { checkedLeadLaneId: "l1", expectedBranchRef: "feat/a" }, /confirmed session list/],
    ["non-array expectedSessionIds", { checkedLeadLaneId: "l1", expectedBranchRef: "feat/a", expectedSessionIds: "s1" }, /confirmed session list/],
    ["empty string in expectedSessionIds", { checkedLeadLaneId: "l1", expectedBranchRef: "feat/a", expectedSessionIds: ["s1", "  "] }, /valid session IDs/],
    ["non-string in expectedSessionIds", { checkedLeadLaneId: "l1", expectedBranchRef: "feat/a", expectedSessionIds: [42] }, /valid session IDs/],
    ["missing expectedBranchRef on checkedLeadLaneId", { checkedLeadLaneId: "l1", expectedSessionIds: [] }, /confirmed branch/],
    ["blank checkedLeadLaneId", { checkedLeadLaneId: "  ", expectedBranchRef: null, expectedSessionIds: [] }, /one laneId/],
  ])("rejects %s", (_label, payload, pattern) => {
    expect(() => readDeleteLaneTarget(payload as Record<string, unknown>)).toThrow(pattern);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { LaneDeleteRisk, LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import {
  assessLaneDeleteRowRisk,
  defaultExtraBranchSelected,
  keepChatsDestinationCopy,
  laneDeleteChoiceState,
  type LaneDeletePick,
  type LaneDeleteTarget,
  type LaneDeleteWork,
} from "../lanes/laneDelete/laneDeletePlan";
import { comparePreflightWork } from "../lanes/laneDelete/laneDeleteRun";
import { chatKey, leadAttempt, leadProgress } from "./deleteLeadAttempt";
import { buildLeadLaneRows, readLeadSource, type LeadSource } from "./deleteLeadPlan";

const REMOTE_PIN: OpenProjectBinding = {
  kind: "remote",
  key: "remote:studio:proj-1",
  targetId: "studio",
  runtimeName: "Mac Studio",
  projectId: "proj-1",
  rootPath: "/repo",
  displayName: "DAEX",
};

function makeSession(overrides: Partial<TerminalSessionSummary> & { id: string; laneId: string }): TerminalSessionSummary {
  return {
    id: overrides.id,
    laneId: overrides.laneId,
    laneName: overrides.laneName ?? overrides.laneId,
    laneType: overrides.laneType ?? "primary",
    toolType: overrides.toolType ?? "claude-chat",
    title: overrides.title ?? overrides.id,
    status: overrides.status ?? "idle",
    startedAt: overrides.startedAt ?? "2026-12-27T10:00:00.000Z",
    lastActivityAt: overrides.lastActivityAt ?? "2026-12-27T10:05:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    spawnKind: overrides.spawnKind,
    orchestrationParentSessionId: overrides.orchestrationParentSessionId,
    lead: overrides.lead,
  } as TerminalSessionSummary;
}

function makeLane(id: string, name: string, branchRef: string, laneType: LaneSummary["laneType"] = "worktree"): LaneSummary {
  return {
    id,
    name,
    branchRef,
    laneType,
    worktreePath: `/repo/.ade/worktrees/${id}`,
    status: { dirty: false, ahead: 0, behind: 0 },
  } as unknown as LaneSummary;
}

function makeSource(sessions: TerminalSessionSummary[], lanes: LaneSummary[]): LeadSource {
  return {
    pin: REMOTE_PIN,
    name: "Mac Studio",
    lanes,
    sessions,
    state: "live",
    cloud: null,
    savedKey: null,
    generation: 1,
  };
}

function makeWork(overrides: Partial<LaneDeleteWork> = {}): LaneDeleteWork {
  return {
    lines: [],
    unchecked: false,
    message: null,
    copyKept: true,
    githubBranch: false,
    checkedBranchRef: "refs/heads/feat/child",
    checkedOutBranchRef: "feat/child",
    branchMismatch: false,
    canKeepChats: true,
    canBindBranch: true,
    canBindSessions: true,
    running: 0,
    readAt: Date.now(),
    ...overrides,
  };
}

function installWindowAde(ade: unknown): void {
  Object.defineProperty(globalThis, "window", {
    value: { ade },
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { window?: unknown }).window;
});

describe("Delete Lead preflight, stale-cache isolation, and partial-retry reconciliation", () => {
  it("readLeadSource never resurrects stale cached deleted chats while still surfacing genuinely new mid-flight chats", async () => {
    const lead = makeSession({ id: "lead-1", laneId: "primary", laneName: "Main checkout" });
    const staleDeletedA = makeSession({ id: "helper-a", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const staleDeletedB = makeSession({ id: "helper-b", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const midFlightNew = makeSession({ id: "helper-new", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const primary = makeLane("primary", "Primary", "main", "primary");

    // Local remote cache still holds stale deleted chats before and after the RPC,
    // plus a genuinely new chat arrives in the cache while `sessions.list` is in flight.
    let cachedSessions = [lead, staleDeletedA, staleDeletedB];
    const source = makeSource(cachedSessions, [primary]);

    installWindowAde({
      sessions: {
        list: async () => {
          cachedSessions = [lead, staleDeletedA, staleDeletedB, midFlightNew];
          return [lead];
        },
      },
    });

    const result = await readLeadSource(source, () => [makeSource(cachedSessions, [primary])]);
    expect(result.answer.map((s) => s.id)).toEqual(["lead-1"]);
    expect(result.source.sessions.map((s) => s.id).sort()).toEqual(["helper-new", "lead-1"]);
    expect(result.source.sessions.some((s) => s.id === "helper-a" || s.id === "helper-b")).toBe(false);
  });

  it("reconciles confirmed-deleted chats on partial retry without releasing or deleting them, and removes them from pending counts", async () => {
    const primary = makeLane("primary", "Primary", "main", "primary");
    const childLane = makeLane("lane-child", "child-lane", "refs/heads/feat/child");
    const lead = makeSession({ id: "lead-1", laneId: "primary", laneName: "Main checkout" });
    const deletedInOwn = makeSession({ id: "c-own-1", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const deletedInUncheckedChild = makeSession({
      id: "c-child-1",
      laneId: "lane-child",
      laneName: "child-lane",
      laneType: "worktree",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-1",
    });
    const stillLiveInUncheckedChild = makeSession({
      id: "c-child-live",
      laneId: "lane-child",
      laneName: "child-lane",
      laneType: "worktree",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-1",
    });

    const source = makeSource([lead, deletedInOwn, deletedInUncheckedChild, stillLiveInUncheckedChild], [primary, childLane]);
    const rows = buildLeadLaneRows(lead, REMOTE_PIN, [source]);
    const ownRow = rows.find((r) => r.own)!;
    const childRow = rows.find((r) => !r.own)!;

    const deletedCalls: string[] = [];
    const releasedCalls: string[] = [];
    let leadDeleted = false;

    installWindowAde({
      sessions: {
        list: async () => [lead, stillLiveInUncheckedChild],
      },
      agentChat: {
        listDeleted: async () => ({
          chats: [
            { id: "c-own-1", title: "c-own-1", provider: "claude", sourceProvider: "claude", modelId: null, laneId: "primary", laneName: "Main checkout", laneColor: null, laneExists: true, createdAt: null, lastActiveAt: null, deletedAt: "2026-12-27T10:10:00Z" },
            { id: "c-child-1", title: "c-child-1", provider: "claude", sourceProvider: "claude", modelId: null, laneId: "lane-child", laneName: "child-lane", laneColor: null, laneExists: true, createdAt: null, lastActiveAt: null, deletedAt: "2026-12-27T10:10:00Z" },
          ],
        }),
        deleteSession: async (args: { sessionId: string }) => {
          deletedCalls.push(args.sessionId);
          return { ok: true };
        },
        updateSession: async (args: { sessionId: string }) => {
          releasedCalls.push(args.sessionId);
          return { ok: true };
        },
      },
      pty: {
        deleteSession: async (args: { sessionId: string }) => {
          deletedCalls.push(args.sessionId);
          return { ok: true };
        },
      },
    });

    const progress = leadProgress();
    const ownTarget: LaneDeleteTarget = {
      key: ownRow.key,
      laneId: ownRow.laneId,
      laneName: ownRow.laneName,
      branchRef: null,
      usedBy: null,
      place: { kind: "chats", individualTicks: true, remove: async () => undefined },
    };
    const ownPick: LaneDeletePick = {
      target: ownTarget,
      choices: { localBranch: false, githubBranch: false, keepChats: false },
      work: makeWork({ canKeepChats: false }),
      takeWork: false,
      repositoryPin: REMOTE_PIN,
    };

    const attempt = leadAttempt({
      lead,
      pin: REMOTE_PIN,
      sources: [source],
      rows,
      current: () => [source],
      picks: [ownPick],
      selected: new Set([chatKey(ownRow, "c-own-1")]),
      locked: new Map(),
      progress,
      protectedComputers: new Set(),
      deleteLead: async () => { leadDeleted = true; },
    });

    const pre = await attempt.preflight();
    expect(pre.ok).toBe(true);
    expect(progress.chats.has(chatKey(ownRow, "c-own-1"))).toBe(true);
    expect(progress.chats.has(chatKey(childRow, "c-child-1"))).toBe(true);

    // Run remaining pick + Lead removal: confirmed-deleted chats must neither be deleted nor released.
    for (const pick of attempt.picks) {
      if (pick.target.place.kind === "chats") await pick.target.place.remove(false);
    }
    await attempt.removeLead();

    expect(deletedCalls).toEqual([]);
    expect(releasedCalls).toEqual(["c-child-live"]);
    expect(leadDeleted).toBe(true);
  });

  it("distinguishes missing/unverified chats from moved/changed-ownership chats and refuses to act on ambiguous or newly added chats", async () => {
    const primary = makeLane("primary", "Primary", "main", "primary");
    const otherLane = makeLane("lane-other", "other", "refs/heads/feat/other");
    const lead = makeSession({ id: "lead-1", laneId: "primary", laneName: "Main checkout" });
    const helper = makeSession({ id: "c-1", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const source = makeSource([lead, helper], [primary, otherLane]);
    const rows = buildLeadLaneRows(lead, REMOTE_PIN, [source]);
    const ownRow = rows.find((r) => r.own)!;

    const ownPick: LaneDeletePick = {
      target: {
        key: ownRow.key,
        laneId: ownRow.laneId,
        laneName: ownRow.laneName,
        branchRef: null,
        usedBy: null,
        place: { kind: "chats", individualTicks: true, remove: async () => undefined },
      },
      choices: { localBranch: false, githubBranch: false, keepChats: false },
      work: makeWork(),
      takeWork: false,
      repositoryPin: REMOTE_PIN,
    };

    const runPreflightWith = async (liveList: TerminalSessionSummary[], deletedList: Array<{ id: string }>) => {
      installWindowAde({
        sessions: { list: async () => liveList },
        agentChat: { listDeleted: async () => ({ chats: deletedList }) },
      });
      const attempt = leadAttempt({
        lead,
        pin: REMOTE_PIN,
        sources: [source],
        rows,
        current: () => [source],
        picks: [ownPick],
        selected: new Set([chatKey(ownRow, "c-1")]),
        locked: new Map(),
        progress: leadProgress(),
        protectedComputers: new Set(),
        deleteLead: async () => undefined,
      });
      return { attempt, pre: await attempt.preflight() };
    };

    // 1. Missing and NOT in Recently Deleted -> distinct missing/unverified error (not "moved").
    const missingRes = await runPreflightWith([lead], []);
    expect(missingRes.pre.ok).toBe(false);
    expect(missingRes.pre.leadError).toMatch(/no longer listed.*couldn't be confirmed as deleted/i);

    // 2. Present with changed laneId/ownership -> moved or changed ownership error.
    const movedHelper = makeSession({ id: "c-1", laneId: "lane-other", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const movedRes = await runPreflightWith([lead, movedHelper], []);
    expect(movedRes.pre.ok).toBe(false);
    expect(movedRes.pre.leadError).toMatch(/moved or changed ownership/i);

    // 3. Newly spawned chat arrives -> surfaced in `added`, preflight halts without acting.
    const newcomer = makeSession({ id: "c-new", laneId: "primary", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const newRes = await runPreflightWith([lead, helper, newcomer], []);
    expect(newRes.pre.ok).toBe(false);
    expect(newRes.attempt.added.get(REMOTE_PIN.key)?.has("c-new")).toBe(true);
  });

  it("blocks all lanes in preflight on branch mismatch, invalidates stale consent on changed risk, and names keep-chats destinations accurately", async () => {
    const primary = makeLane("primary", "Primary", "main", "primary");
    const laneA = makeLane("lane-a", "clean-lane", "refs/heads/feat/clean");
    const laneB = makeLane("lane-b", "mismatch-lane", "refs/heads/feat/expected");
    const lead = makeSession({ id: "lead-1", laneId: "primary", laneName: "Main checkout" });
    const hA = makeSession({ id: "h-a", laneId: "lane-a", laneType: "worktree", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const hB = makeSession({ id: "h-b", laneId: "lane-b", laneType: "worktree", spawnKind: "subagent", orchestrationParentSessionId: "lead-1" });
    const source = makeSource([lead, hA, hB], [primary, laneA, laneB]);
    const rows = buildLeadLaneRows(lead, REMOTE_PIN, [source]);
    const rowA = rows.find((r) => r.laneId === "lane-a")!;
    const rowB = rows.find((r) => r.laneId === "lane-b")!;

    const makeLanePick = (row: typeof rowA, branchRef: string): LaneDeletePick => ({
      target: {
        key: row.key,
        laneId: row.laneId,
        laneName: row.laneName,
        branchRef,
        usedBy: null,
        place: { kind: "local", pin: REMOTE_PIN },
        expectedSessionIds: row.chats.map((c) => c.session.id),
      },
      choices: { localBranch: true, githubBranch: false, keepChats: false },
      work: makeWork({ checkedBranchRef: branchRef, checkedOutBranchRef: branchRef.replace(/^refs\/heads\//, "") }),
      takeWork: false,
      repositoryPin: REMOTE_PIN,
    });

    const riskByLane: Record<string, LaneDeleteRisk> = {
      "lane-a": {
        laneId: "lane-a",
        branchRef: "refs/heads/feat/clean",
        checkedOutBranchRef: "feat/clean",
        branchMismatch: false,
        dirty: false,
        changedFileCount: 0,
        hasUnpushedCommits: false,
        unpushedCommitCount: 0,
        remoteBranchExists: false,
        activeChatCount: 0,
        activePtyCount: 0,
        activeWatcherCount: 0,
        envInitialized: false,
        canKeepChats: true,
        canBindBranch: true,
        canBindSessions: true,
      },
      "lane-b": {
        laneId: "lane-b",
        branchRef: "refs/heads/feat/expected",
        checkedOutBranchRef: "feat/wrong-checkout",
        branchMismatch: true,
        dirty: true,
        changedFileCount: 2,
        changedFiles: ["src/a.ts", "src/b.ts"],
        hasUnpushedCommits: false,
        unpushedCommitCount: 0,
        remoteBranchExists: false,
        activeChatCount: 0,
        activePtyCount: 0,
        activeWatcherCount: 0,
        envInitialized: false,
        canKeepChats: true,
        canBindBranch: true,
        canBindSessions: true,
      },
    };

    installWindowAde({
      sessions: { list: async () => [lead, hA, hB] },
      lanes: { getDeleteRisk: async (args: { laneId: string }) => riskByLane[args.laneId]! },
    });

    const attempt = leadAttempt({
      lead,
      pin: REMOTE_PIN,
      sources: [source],
      rows,
      current: () => [source],
      picks: [makeLanePick(rowA, "refs/heads/feat/clean"), makeLanePick(rowB, "refs/heads/feat/expected")],
      selected: new Set([chatKey(rowA, "h-a"), chatKey(rowB, "h-b")]),
      locked: new Map(),
      progress: leadProgress(),
      protectedComputers: new Set(),
      deleteLead: async () => undefined,
    });

    const pre = await attempt.preflight();
    expect(pre.ok).toBe(false);
    expect(pre.issues[rowA.key]).toBeUndefined();
    expect(pre.issues[rowB.key]).toMatch(/feat\/wrong-checkout.*feat\/expected/);

    // Assess row risk directly: branch mismatch is surfaced as a warning reason (not a hard blocker)
    // and dirty changes are shown inline without a separate Discard checkbox, while risk signature
    // still changes when files change so preflight catches mid-flight edits.
    const choices = {
      localBranch: { on: true, fixed: null },
      githubBranch: { on: false, fixed: null },
      keepChats: { on: false, fixed: null },
    };
    const mismatchRisk = assessLaneDeleteRowRisk({
      target: makeLanePick(rowB, "refs/heads/feat/expected").target,
      work: pre.freshWork[rowB.key]!,
      choices,
      keepChatsUnavailable: false,
      loss: pre.freshWork[rowB.key]!.lines,
      openPrs: [],
      confirmedSignature: undefined,
    });
    expect(mismatchRisk.hardBlockers).toEqual([]);
    expect(mismatchRisk.reasons.some((r) => r.kind === "branch_mismatch")).toBe(true);
    expect(mismatchRisk.needsConfirmation).toBe(false);
    expect(mismatchRisk.confirmed).toBe(true);

    const dirtyWork1 = makeWork({
      lines: [{ kind: "lane", laneId: "lane-a", laneName: "clean-lane", branchRef: "feat/clean", primary: false, dirty: true, files: 1, ahead: 0, state: "unpushed", reason: null }],
      changedFiles: ["src/one.ts"],
    });
    const dirty1 = assessLaneDeleteRowRisk({
      target: makeLanePick(rowA, "refs/heads/feat/clean").target,
      work: dirtyWork1,
      choices,
      keepChatsUnavailable: false,
      loss: dirtyWork1.lines,
      openPrs: [],
      confirmedSignature: undefined,
    });
    expect(dirty1.reasons.some((r) => r.kind === "dirty")).toBe(true);
    expect(dirty1.needsConfirmation).toBe(false);

    const dirtyWork2 = makeWork({
      lines: [{ kind: "lane", laneId: "lane-a", laneName: "clean-lane", branchRef: "feat/clean", primary: false, dirty: true, files: 2, ahead: 0, state: "unpushed", reason: null }],
      changedFiles: ["src/one.ts", "src/two.ts"],
    });
    const dirty2 = assessLaneDeleteRowRisk({
      target: makeLanePick(rowA, "refs/heads/feat/clean").target,
      work: dirtyWork2,
      choices,
      keepChatsUnavailable: false,
      loss: dirtyWork2.lines,
      openPrs: [],
      confirmedSignature: dirty1.signature,
    });
    expect(dirty2.signature).not.toBe(dirty1.signature);

    // Extra branch defaults: checked-out exclusive branch is selected; shared/protected branches default off.
    expect(defaultExtraBranchSelected({ name: "feat/exclusive", isCheckedOut: true, existsLocal: true, existsRemote: true, otherLaneNames: [] }, "local")).toBe(true);
    expect(defaultExtraBranchSelected({ name: "feat/shared", isCheckedOut: true, existsLocal: true, existsRemote: true, otherLaneNames: ["iphone-leads"] }, "local")).toBe(false);
    expect(defaultExtraBranchSelected({ name: "main", isCheckedOut: true, existsLocal: true, existsRemote: true, otherLaneNames: [], isProtected: true }, "local")).toBe(false);

    // Lead in its own worktree lane is offered as a deletable lane row (Main checkout stays chats-only).
    const ownWorktreeLead = makeSession({ id: "lead-wt", laneId: "lane-own-wt", laneName: "own-wt", laneType: "worktree" });
    const ownWtRows = buildLeadLaneRows(ownWorktreeLead, REMOTE_PIN, [
      makeSource([ownWorktreeLead], [makeLane("lane-own-wt", "own-wt", "refs/heads/daex/own-wt")]),
    ]);
    expect(ownWtRows[0]?.own).toBe(true);
    expect(ownWtRows[0]?.kind).toBe("lane");

    // Destination labels state actual target accurately across local vs cloud.
    const localRow = { target: makeLanePick(rowA, "refs/heads/feat/clean").target } as never;
    const cloudRow = { target: { ...makeLanePick(rowA, "refs/heads/feat/clean").target, place: { kind: "cloud", instanceId: "c1", hasLane: true } } } as never;
    expect(keepChatsDestinationCopy([localRow]).label).toContain("Main checkout");
    expect(keepChatsDestinationCopy([cloudRow]).label).toContain("Work");
    expect(keepChatsDestinationCopy([localRow, cloudRow]).label).toContain("Main checkout");

    // Protected primary branch is locked off for both local and remote branch deletion.
    const protectedWork = makeWork({
      relatedBranches: [{ name: "main", isLaneBranch: true, isCheckedOut: true, existsLocal: true, existsRemote: true, otherLaneNames: [], isProtected: true }],
    });
    const protectedTarget = makeLanePick(rowA, "refs/heads/main").target;
    expect(laneDeleteChoiceState(protectedTarget, protectedWork, "localBranch", true, null).on).toBe(false);
    expect(laneDeleteChoiceState(protectedTarget, protectedWork, "githubBranch", true, null).on).toBe(false);

    // Preflight catches swapped dirty file paths even when file count is unchanged.
    const basePick = makeLanePick(rowA, "refs/heads/feat/clean");
    const dirtyPickA: LaneDeletePick = { ...basePick, work: dirtyWork1 };
    const swappedDirtyWork = makeWork({
      lines: [{ kind: "lane", laneId: "lane-a", laneName: "clean-lane", branchRef: "feat/clean", primary: false, dirty: true, files: 1, ahead: 0, state: "unpushed", reason: null }],
      changedFiles: ["src/other.ts"],
    });
    expect(comparePreflightWork(dirtyPickA, swappedDirtyWork)).not.toBeNull();
  });

  it("deletes selected helper chats in a kept Lead worktree lane without releasing them first", async () => {
    const ownLane = makeLane("lane-own", "lead-lane", "refs/heads/daex/lead-lane");
    const lead = makeSession({ id: "lead-wt", laneId: "lane-own", laneName: "lead-lane", laneType: "worktree" });
    const helperDelete = makeSession({
      id: "h-del",
      laneId: "lane-own",
      laneName: "lead-lane",
      laneType: "worktree",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-wt",
    });
    const helperKeep = makeSession({
      id: "h-keep",
      laneId: "lane-own",
      laneName: "lead-lane",
      laneType: "worktree",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-wt",
    });
    const source = makeSource([lead, helperDelete, helperKeep], [ownLane]);
    const rows = buildLeadLaneRows(lead, REMOTE_PIN, [source]);
    const ownRow = rows.find((r) => r.own)!;

    const order: string[] = [];
    installWindowAde({
      sessions: { list: async () => [lead, helperDelete, helperKeep] },
      agentChat: {
        delete: async (args: { sessionId: string }) => {
          order.push(`delete:${args.sessionId}`);
          return { ok: true };
        },
        updateSession: async (args: { sessionId: string }) => {
          order.push(`release:${args.sessionId}`);
          return { ok: true };
        },
      },
      pty: {
        deleteSession: async (args: { sessionId: string }) => {
          order.push(`delete:${args.sessionId}`);
          return { ok: true };
        },
      },
    });

    const attempt = leadAttempt({
      lead,
      pin: REMOTE_PIN,
      sources: [source],
      rows,
      current: () => [source],
      picks: [],
      selected: new Set([chatKey(ownRow, "h-del")]),
      locked: new Map(),
      progress: leadProgress(),
      protectedComputers: new Set(),
      deleteLead: async () => { order.push("delete:lead"); },
    });

    await attempt.removeLead();
    expect(order).toEqual(["delete:h-del", "release:h-keep", "delete:lead"]);
  });
});

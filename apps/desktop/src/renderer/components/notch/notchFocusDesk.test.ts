import { describe, expect, it } from "vitest";
import type { SessionLeadConfig } from "../../../shared/lead";
import { buildWorkNesting, parentsWithAnyBusySubagents } from "../../../shared/sessionSpawnNesting";
import type { TerminalSessionSummary } from "../../../shared/types";
import { workGroupKey } from "../../../shared/workGroups";
import { effectiveSessionFilingBuckets } from "../../lib/terminalAttention";
import {
  collectOwnedOutsideLaneIds,
  collectWorkGroupFocus,
  mergeNestedChildToRootParentMaps,
} from "../terminals/workLaneFocus";
import { createDeskMemory, focusDesk } from "./notchFocusDesk";

const NOW_ISO = "2026-12-25T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const TEST_LEAD: SessionLeadConfig = {
  v: 1,
  promotedAt: "2026-12-25T11:50:00.000Z",
  avatar: { definition: null, color: "#ff6a1a", material: "flat" },
  quietBackgroundWakes: true,
  childReportMode: "on_milestone",
};

function makeSession(overrides: Partial<TerminalSessionSummary> & { id: string }): TerminalSessionSummary {
  const laneId = overrides.laneId ?? "lane-a";
  return {
    laneId,
    laneName: laneId,
    ptyId: null,
    tracked: true,
    pinned: false,
    goal: null,
    toolType: "claude-chat",
    title: overrides.id,
    status: "running",
    runtimeState: "idle",
    startedAt: "2026-12-25T11:55:00.000Z",
    lastActivityAt: "2026-12-25T11:59:00.000Z",
    endedAt: null,
    exitCode: null,
    transcriptPath: "",
    headShaStart: null,
    headShaEnd: null,
    lastOutputPreview: null,
    summary: null,
    resumeCommand: null,
    settledAt: null,
    settleOverride: null,
    pendingInputItemId: null,
    attentionSource: null,
    attentionRequestedAt: null,
    lastTurnFailedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    nextWakeAt: null,
    archivedAt: null,
    ...overrides,
  };
}

function evaluateTwoMachines(
  m1Sessions: readonly TerminalSessionSummary[],
  m2Sessions: readonly TerminalSessionSummary[],
  opts?: { activeLeadIds?: ReadonlySet<string> },
) {
  const activeLeadIds = opts?.activeLeadIds ?? new Set<string>();
  const union = [...m1Sessions, ...m2Sessions];
  const parentSessions = new Map(union.map((session) => [session.id, session]));
  const busySubagentParentIds = parentsWithAnyBusySubagents(union, NOW_MS);
  const m1Buckets = effectiveSessionFilingBuckets(m1Sessions, NOW_MS);
  const m2Buckets = effectiveSessionFilingBuckets(m2Sessions, NOW_MS);
  const m1Nesting = buildWorkNesting(m1Sessions, { nowMs: NOW_MS, parentSessions });
  const m2Nesting = buildWorkNesting(m2Sessions, { nowMs: NOW_MS, parentSessions });
  const crossRosterNestedToRoot = mergeNestedChildToRootParentMaps([m1Nesting, m2Nesting]);
  const groupFocus = collectWorkGroupFocus({
    rosters: [
      { sessions: m1Sessions, filingBuckets: m1Buckets, isLanePinned: () => false, nesting: m1Nesting },
      { sessions: m2Sessions, filingBuckets: m2Buckets, isLanePinned: () => false, nesting: m2Nesting },
    ],
    activeLeadIds,
    seenAtBySessionId: {},
    busySubagentParentIds,
    crossRosterNestedToRoot,
    nowMs: NOW_MS,
  });
  const shared = {
    isPinned: () => false,
    seenAtBySessionId: {},
    launching: new Map<string, number>(),
    nowMs: NOW_MS,
    parentSessions,
    busySubagentParentIds,
    groupFocus,
    crossRosterNestedToRoot,
    activeLeadIds,
  };
  const m1Area = focusDesk({ ...shared, sessions: m1Sessions, filingBuckets: m1Buckets, nesting: m1Nesting });
  const m2Area = focusDesk({ ...shared, sessions: m2Sessions, filingBuckets: m2Buckets, nesting: m2Nesting });
  return { groupFocus, m1Area, m2Area };
}

describe("notchFocusDesk 3-slice Focus derivation", () => {
  it("rescues active Leads and their asking children when an unrelated chat or pending launch folds their origin lane", () => {
    const leadDone = makeSession({
      id: "lead-done",
      laneId: "lane-lead",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const leadChildNeedsYou = makeSession({
      id: "lead-child-ask",
      laneId: "lane-worker",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-done",
      runtimeState: "running",
      pendingInputItemId: "ask-1",
      attentionRequestedAt: "2026-12-25T11:59:30.000Z",
    });
    const unrelatedBusyInLeadLane = makeSession({
      id: "ungrouped-busy-1",
      laneId: "lane-lead",
      runtimeState: "running",
    });
    const unrelatedBusyInWorkerLane = makeSession({
      id: "ungrouped-busy-2",
      laneId: "lane-worker",
      runtimeState: "running",
    });

    const area = focusDesk({
      sessions: [leadDone, leadChildNeedsYou, unrelatedBusyInLeadLane, unrelatedBusyInWorkerLane],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });

    expect(area.desk.has("lead-done")).toBe(true);
    expect(area.desk.has("lead-child-ask")).toBe(true);
    expect(area.desk.has("ungrouped-busy-1")).toBe(false);
    expect(area.desk.has("ungrouped-busy-2")).toBe(false);

    // Same rescue when the origin lane folds because of a pending launch rather than a chat row.
    const launchArea = focusDesk({
      sessions: [leadDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map([["lane-lead", 1]]),
      nowMs: NOW_MS,
    });
    expect(launchArea.desk.has("lead-done")).toBe(true);
  });

  it("rescues unfolded Workstream Group chats (and nested asking children) even when their lane folds for unrelated work", () => {
    const group = { id: "grp_alpha", name: "Alpha" };
    const groupFailed = makeSession({
      id: "group-failed",
      laneId: "lane-1",
      runtimeState: "idle",
      lastTurnFailedAt: "2026-12-25T11:59:30.000Z",
      workGroup: group,
    });
    const groupChildNeedsYou = makeSession({
      id: "group-child-ask",
      laneId: "lane-1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "group-failed",
      runtimeState: "running",
      pendingInputItemId: "ask-2",
      attentionRequestedAt: "2026-12-25T11:59:40.000Z",
    });
    const unrelatedRunning = makeSession({
      id: "ungrouped-running",
      laneId: "lane-1",
      runtimeState: "running",
    });

    const area = focusDesk({
      sessions: [groupFailed, groupChildNeedsYou, unrelatedRunning],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });

    expect(area.desk.has("group-failed")).toBe(true);
    expect(area.desk.has("group-child-ask")).toBe(true);
    expect(area.desk.has("ungrouped-running")).toBe(false);
  });

  it("folds busy Workstream Groups cleanly across canonical keys, suppressing premature Done alerts while keeping atRest dedup coherent", () => {
    const macGroup = { id: "grp_beta_mac", name: "Beta Workstream" };
    const winGroup = { id: "grp_beta_win", name: "  beta   workstream " };

    const memberDone = makeSession({
      id: "grp-done",
      laneId: "lane-only-group",
      runtimeState: "idle",
      workGroup: macGroup,
    });
    const memberRunning = makeSession({
      id: "grp-running",
      laneId: "lane-only-group-2",
      runtimeState: "running",
      workGroup: winGroup,
    });

    const memory = createDeskMemory(NOW_MS - 60_000);

    // Baseline while both are running -> nothing on desk or atRest.
    const bothRunning = [
      makeSession({ ...memberDone, runtimeState: "running" }),
      memberRunning,
    ];
    const baselineArea = focusDesk({
      sessions: bothRunning,
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(baselineArea.desk.size).toBe(0);
    expect(baselineArea.atRest.size).toBe(0);
    expect(memory.observe("local", bothRunning, baselineArea, true, NOW_MS).entered).toEqual([]);

    // First member finishes while sibling is still working -> group folds into Working:
    // no premature Done alert on `desk`, yet `atRest` already records `grp-done` as resting.
    const foldedSessions = [memberDone, memberRunning];
    const foldedArea = focusDesk({
      sessions: foldedSessions,
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS + 1_000,
    });
    expect(foldedArea.desk.has("grp-done")).toBe(false);
    expect(foldedArea.atRest.has("grp-done")).toBe(true);
    expect(foldedArea.atRest.has("grp-running")).toBe(false);
    expect(memory.observe("local", foldedSessions, foldedArea, false, NOW_MS + 1_000).entered).toEqual([]);

    // Sibling finishes -> group unfolds and both emit Done once.
    const bothDone = [memberDone, makeSession({ ...memberRunning, runtimeState: "idle" })];
    const unfoldedArea = focusDesk({
      sessions: bothDone,
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS + 2_000,
    });
    expect(unfoldedArea.desk.has("grp-done")).toBe(true);
    expect(unfoldedArea.desk.has("grp-running")).toBe(true);
    const change = memory.observe("local", bothDone, unfoldedArea, false, NOW_MS + 2_000);
    expect(change.entered.map((entry) => entry.session.id).sort()).toEqual(["grp-done", "grp-running"]);

    // If a pinned lane holds a live member of the same busy group, the group stays unfolded on the desk.
    const pinnedArea = focusDesk({
      sessions: foldedSessions,
      isPinned: (laneId) => laneId === "lane-only-group",
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS + 3_000,
    });
    expect(pinnedArea.desk.has("grp-done")).toBe(true);
  });

  it("does not re-notify an already-reported Done Workstream Group member after a sibling temporarily folds the group", () => {
    const group = { id: "grp_gamma", name: "Gamma" };
    const memberA = makeSession({
      id: "gamma-a",
      laneId: "lane-gamma",
      runtimeState: "idle",
      workGroup: group,
    });
    const memberBIdle = makeSession({
      id: "gamma-b",
      laneId: "lane-gamma",
      runtimeState: "idle",
      workGroup: group,
    });
    const memberBRunning = makeSession({
      ...memberBIdle,
      runtimeState: "running",
    });

    const memory = createDeskMemory(NOW_MS - 60_000);

    // Baseline: both already Done on the desk when the user switches away.
    const initialArea = focusDesk({
      sessions: [memberA, memberBIdle],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(initialArea.desk.has("gamma-a")).toBe(true);
    expect(memory.observe("local", [memberA, memberBIdle], initialArea, true, NOW_MS).entered).toEqual([]);

    // Sibling B starts a new turn -> group folds; A stays in `atRest` so its mark is preserved.
    const workingArea = focusDesk({
      sessions: [memberA, memberBRunning],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS + 1_000,
    });
    expect(workingArea.desk.has("gamma-a")).toBe(false);
    expect(workingArea.atRest.has("gamma-a")).toBe(true);
    expect(workingArea.atRest.has("gamma-b")).toBe(false);
    const duringFold = memory.observe("local", [memberA, memberBRunning], workingArea, false, NOW_MS + 1_000);
    expect(duringFold.entered).toEqual([]);
    expect(duringFold.left).toEqual(["gamma-b"]);

    // Sibling B finishes -> group unfolds; only B notifies, never A again.
    const doneAgainArea = focusDesk({
      sessions: [memberA, memberBIdle],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS + 2_000,
    });
    const afterUnfold = memory.observe("local", [memberA, memberBIdle], doneAgainArea, false, NOW_MS + 2_000);
    expect(afterUnfold.entered.map((entry) => entry.session.id)).toEqual(["gamma-b"]);
  });

  it("folds same-named Workstream Groups across machines via shared collectWorkGroupFocus", () => {
    const m1Running = makeSession({
      id: "m1-run",
      laneId: "lane-m1",
      runtimeState: "running",
      workGroup: { id: "grp_cross_m1", name: "Cross Stream" },
    });
    const m2Done = makeSession({
      id: "m2-done",
      laneId: "lane-m2",
      runtimeState: "idle",
      workGroup: { id: "grp_cross_m2", name: "  cross   stream " },
    });
    const union = [m1Running, m2Done];
    const parentSessions = new Map(union.map((session) => [session.id, session]));
    const busySubagentParentIds = parentsWithAnyBusySubagents(union, NOW_MS);
    const m1Buckets = effectiveSessionFilingBuckets([m1Running], NOW_MS);
    const m2Buckets = effectiveSessionFilingBuckets([m2Done], NOW_MS);
    const m1Nesting = buildWorkNesting([m1Running], { nowMs: NOW_MS, parentSessions });
    const m2Nesting = buildWorkNesting([m2Done], { nowMs: NOW_MS, parentSessions });

    const crossGroupFocus = collectWorkGroupFocus({
      rosters: [
        { sessions: [m1Running], filingBuckets: m1Buckets, isLanePinned: () => false, nesting: m1Nesting },
        { sessions: [m2Done], filingBuckets: m2Buckets, isLanePinned: () => false, nesting: m2Nesting },
      ],
      activeLeadIds: new Set(),
      seenAtBySessionId: {},
      busySubagentParentIds,
      nowMs: NOW_MS,
    });

    // Running member on M1 folds M2's same-named group, suppressing premature Done while keeping atRest.
    const m2Folded = focusDesk({
      sessions: [m2Done],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
      busySubagentParentIds,
      groupFocus: crossGroupFocus,
    });
    expect(m2Folded.desk.has("m2-done")).toBe(false);
    expect(m2Folded.atRest.has("m2-done")).toBe(true);

    // Pinning M2's lane holds the cross-machine group unfolded across the union.
    const pinnedGroupFocus = collectWorkGroupFocus({
      rosters: [
        { sessions: [m1Running], filingBuckets: m1Buckets, isLanePinned: () => false, nesting: m1Nesting },
        { sessions: [m2Done], filingBuckets: m2Buckets, isLanePinned: (laneId) => laneId === "lane-m2", nesting: m2Nesting },
      ],
      activeLeadIds: new Set(),
      seenAtBySessionId: {},
      busySubagentParentIds,
      nowMs: NOW_MS,
    });
    const m2Pinned = focusDesk({
      sessions: [m2Done],
      isPinned: (laneId) => laneId === "lane-m2",
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
      busySubagentParentIds,
      groupFocus: pinnedGroupFocus,
    });
    expect(m2Pinned.desk.has("m2-done")).toBe(true);
  });

  it("resolves cross-machine remote Lead parents and holds remote parents Waiting while subagents run", () => {
    const m1Lead = makeSession({
      id: "lead-m1",
      laneId: "lane-lead",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const m2RemoteRunningChild = makeSession({
      id: "child-m2-run",
      laneId: "lane-m2",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:mac-1:lead-m1",
      runtimeState: "running",
    });
    const m2UngroupedDone = makeSession({
      id: "m2-ungrouped-done",
      laneId: "lane-m2",
      runtimeState: "idle",
    });

    const union = [m1Lead, m2RemoteRunningChild, m2UngroupedDone];
    const parentSessions = new Map(union.map((session) => [session.id, session]));
    const busySubagentParentIds = parentsWithAnyBusySubagents(union, NOW_MS);

    // M1's Lead stays Waiting while its cross-machine subagent on M2 is running.
    const m1Area = focusDesk({
      sessions: [m1Lead],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
      busySubagentParentIds,
    });
    expect(m1Area.desk.has("lead-m1")).toBe(false);
    expect(m1Area.atRest.has("lead-m1")).toBe(false);

    // On M2, the remote Lead's running child tucks under the remote Lead, so it
    // does NOT fold M2's ungrouped Done chat into Working.
    const m2Area = focusDesk({
      sessions: [m2RemoteRunningChild, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
      busySubagentParentIds,
    });
    expect(m2Area.desk.has("m2-ungrouped-done")).toBe(true);

    // If the remote Lead's child raises a hand on M2 while unrelated work folds
    // M2's lane, the Leads slice rescues the asking child onto M2's desk.
    const m2RemoteAskingChild = makeSession({
      ...m2RemoteRunningChild,
      pendingInputItemId: "ask-remote",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m2UnrelatedRunning = makeSession({
      id: "m2-unrelated-run",
      laneId: "lane-m2",
      runtimeState: "running",
    });
    const askUnion = [m1Lead, m2RemoteAskingChild, m2UnrelatedRunning];
    const askParents = new Map(askUnion.map((session) => [session.id, session]));
    const m2AskArea = focusDesk({
      sessions: [m2RemoteAskingChild, m2UnrelatedRunning],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: askParents,
      busySubagentParentIds: parentsWithAnyBusySubagents(askUnion, NOW_MS),
    });
    expect(m2AskArea.desk.has("child-m2-run")).toBe(true);
    expect(m2AskArea.desk.has("m2-unrelated-run")).toBe(false);
  });

  it("honors filesAsSettled for pinned+settled Leads and pinned+settled Workstream Group members", () => {
    const pinnedSettledLead = makeSession({
      id: "lead-pinned-settled",
      laneId: "lane-lead",
      pinned: true,
      settledAt: "2026-12-25T11:58:00.000Z",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const leadChildOverdueWake = makeSession({
      id: "lead-child-overdue",
      laneId: "lane-worker",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-pinned-settled",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const workerUnrelatedRunning = makeSession({
      id: "worker-unrelated-running",
      laneId: "lane-worker",
      runtimeState: "running",
    });
    const workerUngroupedDone = makeSession({
      id: "worker-ungrouped-done",
      laneId: "lane-worker",
      runtimeState: "idle",
    });
    // Because the Lead is pinned+settled, `filesAsSettled` keeps it in
    // `activeLeadIds`: its nested overdue-wake child is owned outside
    // `lane-worker` (so `lane-worker` folds cleanly on `worker-unrelated-running`
    // without leaking `worker-ungrouped-done`) while the Leads slice rescues
    // `lead-child-overdue` onto the desk.
    const leadArea = focusDesk({
      sessions: [pinnedSettledLead, leadChildOverdueWake, workerUnrelatedRunning, workerUngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(leadArea.desk.has("lead-child-overdue")).toBe(true);
    expect(leadArea.desk.has("worker-ungrouped-done")).toBe(false);

    // Pinned+settled Workstream Group member in a pinned lane holds its busy
    // group unfolded instead of being skipped as settled.
    const group = { id: "grp_pinned_settled", name: "Pinned Settled" };
    const pinnedSettledMember = makeSession({
      id: "grp-pinned-settled",
      laneId: "lane-pinned",
      pinned: true,
      settledAt: "2026-12-25T11:58:00.000Z",
      runtimeState: "idle",
      workGroup: group,
    });
    const siblingRunning = makeSession({
      id: "grp-sibling-running",
      laneId: "lane-unpinned",
      runtimeState: "running",
      workGroup: group,
    });
    const siblingDone = makeSession({
      id: "grp-sibling-done",
      laneId: "lane-unpinned",
      runtimeState: "idle",
      workGroup: group,
    });
    const groupArea = focusDesk({
      sessions: [pinnedSettledMember, siblingRunning, siblingDone],
      isPinned: (laneId) => laneId === "lane-pinned",
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(groupArea.desk.has("grp-sibling-done")).toBe(true);
  });

  it("keeps atRest a superset of desk across multi-group launcher edges", () => {
    // Chat A (Group 1, unfolded) is Done and was launched by Chat B (Group 2, folded, running)
    // in the same lane. When `desk` evaluates Group 1 alone, A enters `desk`; `atRest` must
    // still contain A so `createDeskMemory` never drops its active mark.
    const launcherRunning = makeSession({
      id: "launcher-g2",
      laneId: "lane-shared",
      runtimeState: "running",
      workGroup: { id: "grp_2", name: "Group 2" },
    });
    const launchedDone = makeSession({
      id: "child-g1",
      laneId: "lane-shared",
      runtimeState: "idle",
      launchedBySessionId: "launcher-g2",
      workGroup: { id: "grp_1", name: "Group 1" },
    });
    const area = focusDesk({
      sessions: [launcherRunning, launchedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(area.desk.has("child-g1")).toBe(true);
    expect(area.atRest.has("child-g1")).toBe(true);
  });

  it("excludes remote work-copy shells of a non-Lead Workstream Group from their lane and follows the remote group's fold state", () => {
    const group = { id: "grp_remote_work", name: "Remote Work" };
    const m1GroupChat = makeSession({
      id: "chat-A",
      laneId: "lane-m1",
      runtimeState: "idle",
      workGroup: group,
    });
    const m2RemoteShellRunning = makeSession({
      id: "s2-remote-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:chat-A",
      runtimeState: "running",
    });
    const m2UngroupedDone = makeSession({
      id: "m2-ungrouped-done",
      laneId: "lane-m2",
      runtimeState: "idle",
    });
    const m2LocalGroupChat = makeSession({
      id: "local-grp-chat",
      laneId: "lane-m2",
      runtimeState: "idle",
      workGroup: { id: "grp_local", name: "Local Group" },
    });
    const m2LocalAttachedCli = makeSession({
      id: "local-attached-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "local-grp-chat",
      runtimeState: "running",
    });

    // Pass a remote-only `parentSessions` map (omitting M2's local sessions):
    // both `s2-remote-cli` (parent on M1) and `local-attached-cli` (parent on M2)
    // must enter `ownedOutsideLaneIds` so neither folds `lane-m2` or swallows
    // `m2-ungrouped-done`.
    const remoteOnlyParents = new Map<string, TerminalSessionSummary>([["chat-A", m1GroupChat]]);
    const m2SwallowCheck = focusDesk({
      sessions: [m2RemoteShellRunning, m2LocalGroupChat, m2LocalAttachedCli, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: remoteOnlyParents,
    });
    expect(m2SwallowCheck.desk.has("m2-ungrouped-done")).toBe(true);
    expect(m2SwallowCheck.desk.has("s2-remote-cli")).toBe(false);

    // Asking remote shell on an unpinned lane holding unrelated running + Done
    // work: `s2-remote-cli` stays out of `lane-m2`'s focus roster (so `lane-m2`
    // stays folded and emits no spurious Done for `m2-ungrouped-done`), while
    // cross-machine `groupFocus` keeps Group G unfolded whenever `s2-remote-cli`
    // holds out (`Needs you`, overdue wake, or stale) — even while `chat-A` or
    // a sibling `chat-B` is running — and folds Group G cleanly only when
    // `s2-remote-cli` is plain running (not holding out).
    const m2RemoteShellAsking = makeSession({
      ...m2RemoteShellRunning,
      pendingInputItemId: "ask-s2",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m2UnrelatedRunning = makeSession({
      id: "m2-unrelated-run",
      laneId: "lane-m2",
      runtimeState: "running",
    });
    const m2AskingWithFoldedLane = [m2RemoteShellAsking, m2UnrelatedRunning, m2UngroupedDone];
    const m2AskingWithUnfoldedLane = [m2RemoteShellAsking, m2UngroupedDone];
    const m1RunningParent = makeSession({ ...m1GroupChat, runtimeState: "running" });
    const m1SiblingRunning = makeSession({
      id: "chat-B",
      laneId: "lane-m1",
      runtimeState: "running",
      workGroup: group,
    });

    // Asking remote CLI with resting parent: unfolded, surfaces on M2 desk.
    const restingUnfolded = evaluateTwoMachines([m1GroupChat], m2AskingWithFoldedLane);
    expect(restingUnfolded.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(false);
    expect(restingUnfolded.m2Area.desk.has("s2-remote-cli")).toBe(true);
    expect(restingUnfolded.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // Deadlock regression: asking remote CLI while its parent `chat-A` is
    // running (or while sibling `chat-B` is running) holds Group G unfolded so
    // `Needs you` reaches M2 desk without leaking `m2-ungrouped-done` when
    // `lane-m2` is folded, and keeps `m2-ungrouped-done` visible when `lane-m2`
    // has no unrelated running work.
    const runningParentAsk = evaluateTwoMachines([m1RunningParent], m2AskingWithFoldedLane);
    expect(runningParentAsk.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(false);
    expect(runningParentAsk.m2Area.desk.has("s2-remote-cli")).toBe(true);
    expect(runningParentAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    const runningSiblingAsk = evaluateTwoMachines([m1GroupChat, m1SiblingRunning], m2AskingWithUnfoldedLane);
    expect(runningSiblingAsk.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(false);
    expect(runningSiblingAsk.m2Area.desk.has("s2-remote-cli")).toBe(true);
    expect(runningSiblingAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(true);

    // Overdue scheduled wake on remote CLI also holds busy Group G unfolded.
    const m2RemoteShellMissedWake = makeSession({
      ...m2RemoteShellRunning,
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:55:00.000Z",
    });
    const missedWakeAsk = evaluateTwoMachines(
      [m1RunningParent],
      [m2RemoteShellMissedWake, m2UnrelatedRunning, m2UngroupedDone],
    );
    expect(missedWakeAsk.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(false);
    expect(missedWakeAsk.m2Area.desk.has("s2-remote-cli")).toBe(true);
    expect(missedWakeAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // Quiet 3h-stale remote plain shell (e.g. a dev server) has no Focus tile
    // and must NOT pin a busy remote Workstream Group open.
    const m2StalePlainShell = makeSession({
      id: "s2-stale-dev-server",
      laneId: "lane-m2",
      toolType: "shell",
      chatSessionId: "remote:mac-1:chat-A",
      runtimeState: "running",
      lastActivityAt: "2026-12-25T08:00:00.000Z",
    });
    const stalePlainShellFold = evaluateTwoMachines(
      [m1GroupChat, m1SiblingRunning],
      [m2StalePlainShell, m2UnrelatedRunning, m2UngroupedDone],
    );
    expect(stalePlainShellFold.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(true);
    expect(stalePlainShellFold.m1Area.desk.has("chat-A")).toBe(false);

    // Plain running remote CLI (not holding out) + running sibling folds Group G
    // cleanly: M1's resting `chat-A` stays off `desk` (with `atRest` preserved)
    // and M2's `s2-remote-cli` stays off `desk`.
    const foldedBusy = evaluateTwoMachines(
      [m1GroupChat, m1SiblingRunning],
      [m2RemoteShellRunning, m2UnrelatedRunning, m2UngroupedDone],
    );
    expect(foldedBusy.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(true);
    expect(foldedBusy.m1Area.desk.has("chat-A")).toBe(false);
    expect(foldedBusy.m1Area.atRest.has("chat-A")).toBe(true);
    expect(foldedBusy.m2Area.desk.has("s2-remote-cli")).toBe(false);
    expect(foldedBusy.m2Area.desk.has("m2-ungrouped-done")).toBe(false);
  });

  it("never drops Needs you on a remote attached shell when its parent on another machine is quiet/archived/nested, and never lets a running shell under a quiet parent swallow lane Done alerts", () => {
    const group = { id: "grp_non_live", name: "Non-Live Parent Group" };
    const m2AskingShell = makeSession({
      id: "s2-ask-non-live",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:chat-A",
      runtimeState: "running",
      pendingInputItemId: "ask-non-live",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m2RunningShell = makeSession({
      id: "s2-run-quiet-parent",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:chat-A",
      runtimeState: "running",
    });
    const m2UnrelatedRunning = makeSession({
      id: "m2-unrelated-run",
      laneId: "lane-m2",
      runtimeState: "running",
    });
    const m2UngroupedDone = makeSession({
      id: "m2-ungrouped-done",
      laneId: "lane-m2",
      runtimeState: "idle",
    });

    const askingM2 = [m2AskingShell, m2UnrelatedRunning, m2UngroupedDone];
    const runningM2 = [m2RunningShell, m2UngroupedDone];

    // Settled grouped parent on M1: asking shell reaches `desk` without leaking
    // `m2-ungrouped-done` on a folded lane; running shell does not fold `lane-m2`
    // or swallow `m2-ungrouped-done`.
    const settledGroupParent = [
      makeSession({ id: "chat-A", laneId: "lane-m1", runtimeState: "idle", settledAt: "2026-12-25T11:58:00.000Z", workGroup: group }),
    ];
    const settledArea = evaluateTwoMachines(settledGroupParent, askingM2).m2Area;
    expect(settledArea.desk.has("s2-ask-non-live")).toBe(true);
    expect(settledArea.desk.has("m2-ungrouped-done")).toBe(false);
    const settledRunningArea = evaluateTwoMachines(settledGroupParent, runningM2).m2Area;
    expect(settledRunningArea.desk.has("m2-ungrouped-done")).toBe(true);
    expect(settledRunningArea.desk.has("s2-run-quiet-parent")).toBe(false);

    // Settled Lead parent on M1: same contract — running remote CLI must not
    // fold `lane-m2`, while an asking remote CLI still reaches `desk`.
    const settledLeadParent = [
      makeSession({ id: "chat-A", laneId: "lane-m1", runtimeState: "idle", settledAt: "2026-12-25T11:58:00.000Z", lead: TEST_LEAD }),
    ];
    const settledLeadAskArea = evaluateTwoMachines(settledLeadParent, askingM2).m2Area;
    expect(settledLeadAskArea.desk.has("s2-ask-non-live")).toBe(true);
    expect(settledLeadAskArea.desk.has("m2-ungrouped-done")).toBe(false);
    const settledLeadRunningArea = evaluateTwoMachines(settledLeadParent, runningM2).m2Area;
    expect(settledLeadRunningArea.desk.has("m2-ungrouped-done")).toBe(true);
    expect(settledLeadRunningArea.desk.has("s2-run-quiet-parent")).toBe(false);

    // Snoozed grouped parent on M1
    const snoozedArea = evaluateTwoMachines([
      makeSession({ id: "chat-A", laneId: "lane-m1", runtimeState: "idle", snoozedUntil: "2026-12-25T13:00:00.000Z", workGroup: group }),
    ], askingM2).m2Area;
    expect(snoozedArea.desk.has("s2-ask-non-live")).toBe(true);
    expect(snoozedArea.desk.has("m2-ungrouped-done")).toBe(false);

    // Archived grouped parent on M1 (unclaimed by lane ownership, so asking
    // shell stays in `lane-m2` and reaches `desk`)
    const archivedArea = evaluateTwoMachines([
      makeSession({ id: "chat-A", laneId: "lane-m1", runtimeState: "idle", archivedAt: "2026-12-25T11:58:00.000Z", workGroup: group }),
    ], [m2AskingShell, m2UnrelatedRunning]).m2Area;
    expect(archivedArea.desk.has("s2-ask-non-live")).toBe(true);

    // Nested grouped subagent under an ungrouped outer parent on M1: flattening
    // resolves `s2-ask-non-live` to ungrouped `m1-outer-parent` (not a group
    // root), so `s2-ask-non-live` stays unclaimed in `lane-m2`, holds `lane-m2`
    // open (bringing `m2-ungrouped-done` with it), and reaches `desk`.
    const nestedParentArea = evaluateTwoMachines([
      makeSession({ id: "m1-outer-parent", laneId: "lane-m1", runtimeState: "idle" }),
      makeSession({
        id: "chat-A",
        laneId: "lane-m1",
        spawnKind: "subagent",
        orchestrationParentSessionId: "m1-outer-parent",
        runtimeState: "idle",
        workGroup: group,
      }),
    ], askingM2).m2Area;
    expect(nestedParentArea.desk.has("s2-ask-non-live")).toBe(true);
    expect(nestedParentArea.desk.has("m2-ungrouped-done")).toBe(true);
  });

  it("rescues remote Lead attached shells via computed activeLeadIds when activeLeadIds is omitted", () => {
    const m1Lead = makeSession({
      id: "lead-m1",
      laneId: "lane-lead",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const m2LeadShellAsking = makeSession({
      id: "s2-lead-shell",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:lead-m1",
      runtimeState: "running",
      pendingInputItemId: "ask-lead-shell",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m2UnrelatedRunning = makeSession({
      id: "m2-unrelated-run",
      laneId: "lane-m2",
      runtimeState: "running",
    });
    const m2UngroupedDone = makeSession({
      id: "m2-ungrouped-done",
      laneId: "lane-m2",
      runtimeState: "idle",
    });
    const parentSessions = new Map<string, TerminalSessionSummary>([["lead-m1", m1Lead]]);

    // Asking remote Lead shell is owned outside `lane-m2` (so `lane-m2` stays
    // folded on `m2-unrelated-run` without leaking `m2-ungrouped-done`) and is
    // rescued onto `desk` via the Leads slice even without passing `activeLeadIds`.
    const askArea = focusDesk({
      sessions: [m2LeadShellAsking, m2UnrelatedRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
    });
    expect(askArea.desk.has("s2-lead-shell")).toBe(true);
    expect(askArea.desk.has("m2-ungrouped-done")).toBe(false);

    // Running remote Lead shell must not fold `lane-m2`'s ungrouped Done chat.
    const m2LeadShellRunning = makeSession({
      ...m2LeadShellAsking,
      pendingInputItemId: null,
      attentionRequestedAt: null,
    });
    const runArea = focusDesk({
      sessions: [m2LeadShellRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions,
    });
    expect(runArea.desk.has("m2-ungrouped-done")).toBe(true);
    expect(runArea.desk.has("s2-lead-shell")).toBe(false);
  });

  it("flattens remote attached CLIs of nested subagents to their owning Lead or Workstream Group root", () => {
    const group = { id: "grp_sub_root", name: "Group Sub Root" };
    const m2UngroupedDone = makeSession({
      id: "m2-ungrouped-done",
      laneId: "lane-m2",
      runtimeState: "idle",
    });
    const m2UnrelatedRunning = makeSession({
      id: "m2-unrelated-run",
      laneId: "lane-m2",
      runtimeState: "running",
    });

    // 1. Remote CLI attached to a Lead's ungrouped managed subagent on M1:
    //    `s2` flattens `sub-lead -> lead-m1` via standalone `parentSessions`
    //    fallback (no precomputed `crossRosterNestedToRoot` or `activeLeadIds`).
    const m1Lead = makeSession({ id: "lead-m1", laneId: "lane-lead", runtimeState: "idle", lead: TEST_LEAD });
    const m1LeadSub = makeSession({
      id: "sub-lead",
      laneId: "lane-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-m1",
      runtimeState: "running",
    });
    const m2LeadSubCliRunning = makeSession({
      id: "s2-lead-sub-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:sub-lead",
      runtimeState: "running",
    });
    const m2LeadSubCliAsking = makeSession({
      ...m2LeadSubCliRunning,
      pendingInputItemId: "ask-sub-lead",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });

    const leadParents = new Map<string, TerminalSessionSummary>([
      [m1Lead.id, m1Lead],
      [m1LeadSub.id, m1LeadSub],
    ]);
    const leadSubRunStandalone = focusDesk({
      sessions: [m2LeadSubCliRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: leadParents,
    });
    expect(leadSubRunStandalone.desk.has("m2-ungrouped-done")).toBe(true);
    expect(leadSubRunStandalone.desk.has("s2-lead-sub-cli")).toBe(false);

    const leadSubAskStandalone = focusDesk({
      sessions: [m2LeadSubCliAsking, m2UnrelatedRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: leadParents,
    });
    expect(leadSubAskStandalone.desk.has("s2-lead-sub-cli")).toBe(true);
    expect(leadSubAskStandalone.desk.has("m2-ungrouped-done")).toBe(false);

    // 2. Remote CLI attached to a Workstream Group chat's ungrouped same-lane
    //    subagent on M1: running CLI does not fold `lane-m2`, and asking CLI
    //    holds busy Group G unfolded and reaches `desk`.
    const m1GroupRoot = makeSession({
      id: "group-root-m1",
      laneId: "lane-m1",
      runtimeState: "running",
      workGroup: group,
    });
    const m1GroupSub = makeSession({
      id: "sub-group",
      laneId: "lane-m1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "group-root-m1",
      runtimeState: "running",
    });
    const m2GroupSubCliRunning = makeSession({
      id: "s2-group-sub-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:sub-group",
      runtimeState: "running",
    });
    const m2GroupSubCliAsking = makeSession({
      ...m2GroupSubCliRunning,
      pendingInputItemId: "ask-sub-group",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });

    const m1GroupSessions = [m1GroupRoot, m1GroupSub];
    const groupSubRun = evaluateTwoMachines(m1GroupSessions, [m2GroupSubCliRunning, m2UngroupedDone]);
    expect(groupSubRun.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(true);
    expect(groupSubRun.m2Area.desk.has("m2-ungrouped-done")).toBe(true);
    expect(groupSubRun.m2Area.desk.has("s2-group-sub-cli")).toBe(false);

    const groupSubAsk = evaluateTwoMachines(m1GroupSessions, [m2GroupSubCliAsking, m2UnrelatedRunning, m2UngroupedDone]);
    expect(groupSubAsk.groupFocus.foldsByGroupKey.get(workGroupKey(group))).toBe(false);
    expect(groupSubAsk.m2Area.desk.has("s2-group-sub-cli")).toBe(true);
    expect(groupSubAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // 3. Active Lead that is itself a same-lane subagent of an ungrouped outer
    //    chat on M1: flattening MUST stop at the active Lead (`stopAtIds`), so
    //    its remote CLI stays owned by the Lead (not leaked to the ungrouped
    //    outer chat) on both cross-machine and standalone `focusDesk` paths.
    const m1OuterUngrouped = makeSession({ id: "outer-m1", laneId: "lane-m1", runtimeState: "idle" });
    const m1NestedLead = makeSession({
      id: "nested-lead-m1",
      laneId: "lane-m1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "outer-m1",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const m2NestedLeadCliRunning = makeSession({
      id: "s2-nested-lead-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:nested-lead-m1",
      runtimeState: "running",
    });
    const m2NestedLeadCliAsking = makeSession({
      ...m2NestedLeadCliRunning,
      pendingInputItemId: "ask-nested-lead",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });

    const nestedLeadOpts = { activeLeadIds: new Set(["nested-lead-m1"]) };
    const nestedLeadRun = evaluateTwoMachines(
      [m1OuterUngrouped, m1NestedLead],
      [m2NestedLeadCliRunning, m2UngroupedDone],
      nestedLeadOpts,
    );
    expect(nestedLeadRun.m2Area.desk.has("m2-ungrouped-done")).toBe(true);
    expect(nestedLeadRun.m2Area.desk.has("s2-nested-lead-cli")).toBe(false);

    const nestedLeadAsk = evaluateTwoMachines(
      [m1OuterUngrouped, m1NestedLead],
      [m2NestedLeadCliAsking, m2UnrelatedRunning, m2UngroupedDone],
      nestedLeadOpts,
    );
    expect(nestedLeadAsk.m2Area.desk.has("s2-nested-lead-cli")).toBe(true);
    expect(nestedLeadAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // Same contract via standalone `focusDesk` (without precomputed maps).
    const nestedLeadParents = new Map<string, TerminalSessionSummary>([
      [m1OuterUngrouped.id, m1OuterUngrouped],
      [m1NestedLead.id, m1NestedLead],
    ]);
    const nestedLeadStandaloneRun = focusDesk({
      sessions: [m2NestedLeadCliRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: nestedLeadParents,
    });
    expect(nestedLeadStandaloneRun.desk.has("m2-ungrouped-done")).toBe(true);
    expect(nestedLeadStandaloneRun.desk.has("s2-nested-lead-cli")).toBe(false);

    const nestedLeadStandaloneAsk = focusDesk({
      sessions: [m2NestedLeadCliAsking, m2UnrelatedRunning, m2UngroupedDone],
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
      parentSessions: nestedLeadParents,
    });
    expect(nestedLeadStandaloneAsk.desk.has("s2-nested-lead-cli")).toBe(true);
    expect(nestedLeadStandaloneAsk.desk.has("m2-ungrouped-done")).toBe(false);

    // Settled Lead nested under an ungrouped chat: lane-shape ownership still
    // claims its running remote CLI (so `m2-ungrouped-done` is not swallowed),
    // while an asking remote CLI still reaches `desk` via Focus rescue.
    const m1SettledNestedLead = makeSession({
      ...m1NestedLead,
      settledAt: "2026-12-25T11:58:00.000Z",
    });
    const settledNestedLeadRun = evaluateTwoMachines(
      [m1OuterUngrouped, m1SettledNestedLead],
      [m2NestedLeadCliRunning, m2UngroupedDone],
    );
    expect(settledNestedLeadRun.m2Area.desk.has("m2-ungrouped-done")).toBe(true);
    expect(settledNestedLeadRun.m2Area.desk.has("s2-nested-lead-cli")).toBe(false);

    const settledNestedLeadAsk = evaluateTwoMachines(
      [m1OuterUngrouped, m1SettledNestedLead],
      [m2NestedLeadCliAsking, m2UnrelatedRunning, m2UngroupedDone],
    );
    expect(settledNestedLeadAsk.m2Area.desk.has("s2-nested-lead-cli")).toBe(true);
    expect(settledNestedLeadAsk.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // 4. Wave 64 nested-Lead regressions:
    //    (a) Same-machine attached CLI (`chatSessionId: "nested-lead-m1"`) under an
    //        active OR settled Lead nested under a busy Workstream Group outer chat
    //        must inspect the Lead before `nestedToRoot`, keeping M1's other lane
    //        consistent with M2 and never falsely unfolding `outer`'s busy group.
    //    (b) Cross-lane managed subagent `sub-of-lead` (M1) and its remote CLI
    //        (`remote:mac-1:sub-of-lead`, M2) must stay bound to `nested-lead-m1`
    //        instead of flattening straight through to `outer`.
    const outerGroup = { id: "grp-outer", name: "Outer Group", icon: null, color: null };
    const m1OuterGroupedBusy = makeSession({
      id: "outer-grouped-m1",
      laneId: "lane-m1",
      runtimeState: "running",
      workGroup: outerGroup,
    });
    const m1ActiveNestedLead = makeSession({
      id: "nested-lead-m1",
      laneId: "lane-m1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "outer-grouped-m1",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const m1SubOfLeadRunning = makeSession({
      id: "sub-of-lead-m1",
      laneId: "lane-m1-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "nested-lead-m1",
      runtimeState: "running",
    });
    const m1SubOfLeadAsking = makeSession({
      ...m1SubOfLeadRunning,
      pendingInputItemId: "ask-sub-of-lead",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m1OtherLaneDone = makeSession({
      id: "m1-other-done",
      laneId: "lane-m1-other",
      runtimeState: "idle",
    });
    const m1OtherLaneBusy = makeSession({
      id: "m1-other-busy",
      laneId: "lane-m1-other",
      runtimeState: "running",
    });
    const m1SameMachineLeadCliRunning = makeSession({
      id: "s1-nested-lead-cli",
      laneId: "lane-m1-other",
      toolType: "claude",
      chatSessionId: "nested-lead-m1",
      runtimeState: "running",
    });
    const m1SameMachineLeadCliAsking = makeSession({
      ...m1SameMachineLeadCliRunning,
      pendingInputItemId: "ask-s1-nested-lead",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });
    const m2RemoteSubCliRunning = makeSession({
      id: "s2-sub-of-lead-cli",
      laneId: "lane-m2",
      toolType: "claude",
      chatSessionId: "remote:mac-1:sub-of-lead-m1",
      runtimeState: "running",
    });
    const m2RemoteSubCliAsking = makeSession({
      ...m2RemoteSubCliRunning,
      pendingInputItemId: "ask-s2-sub-of-lead",
      attentionRequestedAt: "2026-12-25T11:59:45.000Z",
    });

    const w64Running = evaluateTwoMachines(
      [m1OuterGroupedBusy, m1ActiveNestedLead, m1SubOfLeadRunning, m1SameMachineLeadCliRunning, m1OtherLaneDone],
      [m2RemoteSubCliRunning, m2UngroupedDone],
      nestedLeadOpts,
    );
    expect(w64Running.groupFocus.foldsByGroupKey.get(workGroupKey(outerGroup))).toBe(true);
    expect(w64Running.m1Area.desk.has("m1-other-done")).toBe(true);
    expect(w64Running.m1Area.desk.has("sub-of-lead-m1")).toBe(false);
    expect(w64Running.m1Area.desk.has("s1-nested-lead-cli")).toBe(false);
    expect(w64Running.m2Area.desk.has("m2-ungrouped-done")).toBe(true);
    expect(w64Running.m2Area.desk.has("s2-sub-of-lead-cli")).toBe(false);

    const w64Asking = evaluateTwoMachines(
      [m1OuterGroupedBusy, m1ActiveNestedLead, m1SubOfLeadAsking, m1SameMachineLeadCliAsking, m1OtherLaneBusy, m1OtherLaneDone],
      [m2RemoteSubCliAsking, m2UnrelatedRunning, m2UngroupedDone],
      nestedLeadOpts,
    );
    expect(w64Asking.groupFocus.foldsByGroupKey.get(workGroupKey(outerGroup))).toBe(true);
    expect(w64Asking.m1Area.desk.has("sub-of-lead-m1")).toBe(true);
    expect(w64Asking.m1Area.desk.has("s1-nested-lead-cli")).toBe(true);
    expect(w64Asking.m1Area.desk.has("m1-other-done")).toBe(false);
    expect(w64Asking.m2Area.desk.has("s2-sub-of-lead-cli")).toBe(true);
    expect(w64Asking.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    // Same-machine attached CLI under a SETTLED nested Lead on M1:
    // - Ungrouped outer (`m1OuterUngrouped`): running CLI stays owned outside `lane-m1-other`
    //   (pins both direct attached-parent inspection and Lead ownership when excluded on M1).
    const w64SettledUngroupedRun = evaluateTwoMachines(
      [m1OuterUngrouped, m1SettledNestedLead, m1SameMachineLeadCliRunning, m1OtherLaneDone],
      [m2UngroupedDone],
    );
    expect(w64SettledUngroupedRun.m1Area.desk.has("m1-other-done")).toBe(true);
    expect(w64SettledUngroupedRun.m1Area.desk.has("s1-nested-lead-cli")).toBe(false);

    // - Busy outer Workstream Group + settled nested Lead: an overdue-wake subagent
    //   (local M1 or remote M2) and remote asking CLI stop at the quiet Lead (never
    //   falsely unfolding `outerGroup`) and reach `desk` via `rescuedNested`; a local
    //   asking CLI pulls up cleanly in `lane-m1-other` while keeping `outerGroup` folded.
    const m1SettledUnderOuterGroup = makeSession({
      ...m1ActiveNestedLead,
      settledAt: "2026-12-25T11:58:00.000Z",
    });
    const m1SubOverdueWake = makeSession({
      id: "sub-overdue-m1",
      laneId: "lane-m1-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "nested-lead-m1",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const m2SubOverdueWake = makeSession({
      id: "sub-overdue-m2",
      laneId: "lane-m2",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:mac-1:nested-lead-m1",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const w64SettledGroupOverdue = evaluateTwoMachines(
      [m1OuterGroupedBusy, m1SettledUnderOuterGroup, m1SubOverdueWake, m1OtherLaneBusy, m1OtherLaneDone],
      [m2SubOverdueWake, m2NestedLeadCliAsking, m2UnrelatedRunning, m2UngroupedDone],
    );
    expect(w64SettledGroupOverdue.groupFocus.foldsByGroupKey.get(workGroupKey(outerGroup))).toBe(true);
    expect(w64SettledGroupOverdue.m1Area.desk.has("sub-overdue-m1")).toBe(true);
    expect(w64SettledGroupOverdue.m1Area.desk.has("m1-other-done")).toBe(false);
    expect(w64SettledGroupOverdue.m2Area.desk.has("sub-overdue-m2")).toBe(true);
    expect(w64SettledGroupOverdue.m2Area.desk.has("s2-nested-lead-cli")).toBe(true);
    expect(w64SettledGroupOverdue.m2Area.desk.has("m2-ungrouped-done")).toBe(false);

    const w64SettledM1Ask = evaluateTwoMachines(
      [m1OuterGroupedBusy, m1SettledUnderOuterGroup, m1SameMachineLeadCliAsking, m1OtherLaneBusy, m1OtherLaneDone],
      [m2UngroupedDone],
    );
    expect(w64SettledM1Ask.groupFocus.foldsByGroupKey.get(workGroupKey(outerGroup))).toBe(true);
    expect(w64SettledM1Ask.m1Area.desk.has("s1-nested-lead-cli")).toBe(true);
    expect(w64SettledM1Ask.m1Area.desk.has("m1-other-done")).toBe(true);
  });

  it("honors optimistic Lead demotion via isLead in collectOwnedOutsideLaneIds", () => {
    const demotedLead = makeSession({
      id: "lead-demoted",
      laneId: "lane-a",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const childSub = makeSession({
      id: "sub-of-demoted",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-demoted",
      runtimeState: "running",
    });
    const attachedCli = makeSession({
      id: "cli-of-demoted",
      laneId: "lane-a",
      toolType: "claude",
      chatSessionId: "lead-demoted",
      runtimeState: "running",
    });
    const roster = [demotedLead, childSub, attachedCli];
    const sessionById = new Map(roster.map((session) => [session.id, session]));
    const isDemoted = () => false;
    const nesting = buildWorkNesting(roster, { nowMs: NOW_MS, isLead: isDemoted });

    const owned = new Set<string>();
    collectOwnedOutsideLaneIds({
      sessions: roster,
      nesting,
      activeLeadIds: new Set(),
      sessionById,
      isLead: isDemoted,
      into: owned,
    });
    expect(owned.size).toBe(0);
  });

  it("stops effectiveSessionFilingBuckets at nested Leads and pinned+settled Leads so attached CLIs keep Focus alerts", () => {
    const settledOuter = makeSession({
      id: "outer-settled",
      laneId: "lane-a",
      runtimeState: "idle",
      settledAt: "2026-12-25T11:30:00.000Z",
    });
    const activeNestedLead = makeSession({
      id: "nested-lead-idle",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "outer-settled",
      runtimeState: "idle",
      lead: TEST_LEAD,
    });
    const nestedLeadCliOverdue = makeSession({
      id: "cli-nested-lead-overdue",
      laneId: "lane-a",
      toolType: "claude",
      chatSessionId: "nested-lead-idle",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const pinnedSettledLead = makeSession({
      id: "pinned-settled-lead",
      laneId: "lane-b",
      runtimeState: "idle",
      settledAt: "2026-12-25T11:30:00.000Z",
      pinned: true,
      lead: TEST_LEAD,
    });
    const pinnedLeadCliOverdue = makeSession({
      id: "cli-pinned-lead-overdue",
      laneId: "lane-b",
      toolType: "claude",
      chatSessionId: "pinned-settled-lead",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const pinnedNonLeadSubagent = makeSession({
      id: "pinned-non-lead-subagent",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "outer-settled",
      runtimeState: "idle",
      pinned: true,
    });
    const pinnedNonLeadCliOverdue = makeSession({
      id: "cli-pinned-non-lead-overdue",
      laneId: "lane-a",
      toolType: "claude",
      chatSessionId: "pinned-non-lead-subagent",
      runtimeState: "idle",
      nextWakeAt: "2026-12-25T11:50:00.000Z",
    });
    const roster = [
      settledOuter,
      activeNestedLead,
      nestedLeadCliOverdue,
      pinnedSettledLead,
      pinnedLeadCliOverdue,
      pinnedNonLeadSubagent,
      pinnedNonLeadCliOverdue,
    ];
    const buckets = effectiveSessionFilingBuckets(roster, NOW_MS);
    expect(buckets.get("cli-nested-lead-overdue")).not.toBe("settled");
    expect(buckets.get("cli-pinned-lead-overdue")).not.toBe("settled");
    expect(buckets.get("cli-pinned-non-lead-overdue")).not.toBe("settled");
    // Optimistically demoting the nested Lead falls back to inheriting settled from `outer-settled`.
    expect(effectiveSessionFilingBuckets(roster, NOW_MS, () => false).get("cli-nested-lead-overdue")).toBe("settled");

    const area = focusDesk({
      sessions: roster,
      isPinned: () => false,
      seenAtBySessionId: {},
      launching: new Map(),
      nowMs: NOW_MS,
    });
    expect(area.desk.has("cli-nested-lead-overdue")).toBe(true);
    expect(area.desk.has("cli-pinned-lead-overdue")).toBe(true);
    expect(area.desk.has("cli-pinned-non-lead-overdue")).toBe(true);
  });
});

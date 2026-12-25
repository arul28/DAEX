import { describe, expect, it } from "vitest";
import type { SessionLeadConfig } from "../../../shared/lead";
import type { TerminalSessionSummary } from "../../../shared/types";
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
    expect(memory.observe("local", bothRunning, baselineArea, true).entered).toEqual([]);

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
    expect(memory.observe("local", foldedSessions, foldedArea, false).entered).toEqual([]);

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
    const change = memory.observe("local", bothDone, unfoldedArea, false);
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
    expect(memory.observe("local", [memberA, memberBIdle], initialArea, true).entered).toEqual([]);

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
    const duringFold = memory.observe("local", [memberA, memberBRunning], workingArea, false);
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
    const afterUnfold = memory.observe("local", [memberA, memberBIdle], doneAgainArea, false);
    expect(afterUnfold.entered.map((entry) => entry.session.id)).toEqual(["gamma-b"]);
  });
});

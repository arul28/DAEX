import { describe, expect, it } from "vitest";
import {
  collectWorkGroups,
  compareWorkGroupLaneClusterOrder,
  compareWorkGroupMemberOrder,
  compareWorkGroupOrder,
  createSessionWorkGroupId,
  evaluateWorkGroupFocus,
  sameWorkGroup,
} from "./workGroups";
import {
  indexNestedSubagents,
  parentsWithAnyBusySubagents,
  type CrossLaneSpawnSession,
} from "./sessionSpawnNesting";

function makeSession(overrides: Partial<CrossLaneSpawnSession> & { id: string }): CrossLaneSpawnSession {
  return {
    laneId: "lane-a",
    spawnKind: undefined,
    orchestrationParentSessionId: undefined,
    launchedBySessionId: undefined,
    chatSessionId: null,
    status: "running",
    runtimeState: "idle",
    toolType: "claude-chat",
    pendingInputItemId: null,
    attentionSource: null,
    lastOutputPreview: null,
    lastActivityAt: "2026-12-09T14:00:00.000Z",
    exitCode: null,
    settledAt: null,
    settleOverride: null,
    attentionRequestedAt: null,
    lastTurnFailedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    backgroundWork: undefined,
    activeBackgroundTaskCount: undefined,
    activePrWatch: undefined,
    startedAt: "2026-12-09T14:00:00.000Z",
    usageLimitResume: null,
    chatActivityMode: null,
    nextWakeAt: null,
    archivedAt: null,
    awaitingOwnWorkAt: null,
    ...overrides,
  };
}

describe("workGroups cross-machine identity and Focus folding", () => {
  it("unifies cross-machine group ids and resolves cross-lane / remote:<device>:<chat> coordinators without altering same-lane visual nesting", () => {
    const detId = createSessionWorkGroupId("DAEX Cloud Machine Cards");
    expect(detId).toMatch(/^grp_daex-cloud-machine-cards_[0-9a-f]{12}$/);
    expect(createSessionWorkGroupId("  daex   cloud machine cards ")).toBe(detId);
    // Non-Latin names, punctuation variants, and long shared prefixes stay distinct.
    expect(createSessionWorkGroupId("東京")).not.toBe(createSessionWorkGroupId("大阪"));
    expect(createSessionWorkGroupId("v1.0")).not.toBe(createSessionWorkGroupId("v1/0"));
    expect(
      createSessionWorkGroupId("a".repeat(50) + "-alpha"),
    ).not.toBe(createSessionWorkGroupId("a".repeat(50) + "-beta"));
    const winGroup = { id: "grp_daex-cloud-machine-cards_x2n537qu", name: "DAEX Cloud Machine Cards", icon: "cloud", color: "violet" };
    const macGroup = { id: "grp_daex_cloud_machine_cards", name: "DAEX Cloud Machine Cards", icon: "cloud", color: "violet" };
    expect(sameWorkGroup(winGroup, macGroup)).toBe(true);
    const collected = collectWorkGroups([{ workGroup: winGroup }, { workGroup: macGroup }]);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.name).toBe("DAEX Cloud Machine Cards");

    const nowMs = Date.parse("2026-12-09T14:05:00.000Z");
    const coordinator = makeSession({ id: "coord-1", laneId: "lane-coord", runtimeState: "idle" });
    const crossLaneChild = makeSession({
      id: "child-local",
      laneId: "lane-child-1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "coord-1",
      runtimeState: "running",
    });
    const remoteChild = makeSession({
      id: "child-remote",
      laneId: "lane-child-2",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:device-win-1:coord-1",
      runtimeState: "running",
    });

    const sessions = [coordinator, crossLaneChild, remoteChild];
    expect(indexNestedSubagents(sessions, { nowMs }).nestedChildIds.size).toBe(0);
    expect(parentsWithAnyBusySubagents(sessions, nowMs).has("coord-1")).toBe(true);
    expect(parentsWithAnyBusySubagents([coordinator, remoteChild], nowMs).has("coord-1")).toBe(true);
  });

  it("matches normal-lane Focus folding: folds when busy with no hold-outs, stays upstairs when idle or held out", () => {
    // Zero members -> stays upstairs
    expect(evaluateWorkGroupFocus([])).toEqual({ folds: false, busyCount: 0, runningCount: 0 });

    // Busy agent alongside independent cleanly finished / stopped Done sibling -> folds ("Done is not a request")
    expect(
      evaluateWorkGroupFocus([
        { id: "peer-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "peer-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
      ]),
    ).toEqual({ folds: true, busyCount: 1, runningCount: 1 });

    // Waiting-only member (e.g. PR-waiting lane or awaitingOwnWorkAt coordinator) + Done sibling -> folds
    expect(
      evaluateWorkGroupFocus([
        { id: "wait-1", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "done-1", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
      ]),
    ).toEqual({ folds: true, busyCount: 1, runningCount: 0 });

    // Coordinator waiting on running subagents + finished descendants -> folds
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
      ]),
    ).toEqual({ folds: true, busyCount: 2, runningCount: 1 });

    // All Done (zero busy agents) -> stays upstairs so finished work stays visible
    expect(
      evaluateWorkGroupFocus([
        { id: "done-1", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "done-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
      ]),
    ).toEqual({ folds: false, busyCount: 0, runningCount: 0 });

    // Any member holding out (Needs you, unacknowledged failure, stale/stalled, overdue wake, or pinned lane) -> stays upstairs
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: false, isWaiting: false, holdsOut: true, parentSessionId: "coord" },
      ]),
    ).toEqual({ folds: false, busyCount: 2, runningCount: 1 });

    // Pinned live running member marked holdsOut -> stays upstairs while keeping runningCount accurate
    expect(
      evaluateWorkGroupFocus([
        { id: "pinned-live", isRunning: true, isWaiting: false, holdsOut: true, parentSessionId: null },
      ]),
    ).toEqual({ folds: false, busyCount: 0, runningCount: 1 });
  });

  it("sorts Workstream Groups, lane clusters, and members deterministically across sort modes without jumping on live activity", () => {
    const groups = [
      { canonicalKey: "name:sprint 10", name: "Sprint 10", hasPinnedLane: false, createdMs: 2_000, latestMs: 9_000 },
      { canonicalKey: "name:sprint 2", name: "Sprint 2", hasPinnedLane: false, createdMs: 4_000, latestMs: 4_000 },
      { canonicalKey: "name:pinned", name: "Zebra Pinned", hasPinnedLane: true, createdMs: 1_000, latestMs: 1_000 },
      { canonicalKey: "name:alpha-b", name: "Alpha", hasPinnedLane: false, createdMs: 3_000, latestMs: 5_000 },
      { canonicalKey: "name:alpha-a", name: "Alpha", hasPinnedLane: false, createdMs: 3_000, latestMs: 5_000 },
    ];

    // Default ("created") and "manual": pinned first, then createdMs desc (immune to latestMs), then natural name -> canonicalKey
    expect([...groups].sort((a, b) => compareWorkGroupOrder(a, b, "created")).map((g) => g.canonicalKey)).toEqual([
      "name:pinned",
      "name:sprint 2",
      "name:alpha-a",
      "name:alpha-b",
      "name:sprint 10",
    ]);
    expect([...groups].sort((a, b) => compareWorkGroupOrder(a, b, "manual")).map((g) => g.canonicalKey)).toEqual([
      "name:pinned",
      "name:sprint 2",
      "name:alpha-a",
      "name:alpha-b",
      "name:sprint 10",
    ]);

    // "name": pinned first, then natural case-insensitive name ("Sprint 2" before "Sprint 10"), then createdMs -> canonicalKey
    expect([...groups].sort((a, b) => compareWorkGroupOrder(a, b, "name")).map((g) => g.canonicalKey)).toEqual([
      "name:pinned",
      "name:alpha-a",
      "name:alpha-b",
      "name:sprint 2",
      "name:sprint 10",
    ]);

    // "activity": pinned first, then latestMs desc, then deterministic createdMs/name/canonicalKey tie-breakers
    expect([...groups].sort((a, b) => compareWorkGroupOrder(a, b, "activity")).map((g) => g.canonicalKey)).toEqual([
      "name:pinned",
      "name:sprint 10",
      "name:alpha-a",
      "name:alpha-b",
      "name:sprint 2",
    ]);

    // Lane clusters inside a group: pinned lane first, then mode, then createdMs desc, then laneKey asc
    const clusters = [
      { laneKey: "local:lane-b", laneName: "Lane 10", lanePinned: false, createdMs: 500, latestMs: 9_000 },
      { laneKey: "local:lane-a", laneName: "Lane 2", lanePinned: false, createdMs: 800, latestMs: 1_000 },
      { laneKey: "local:lane-c", laneName: "Alpha", lanePinned: false, createdMs: 600, latestMs: 2_000 },
      { laneKey: "remote-1:lane-p", laneName: "Zeta", lanePinned: true, createdMs: 100, latestMs: 100 },
    ];
    expect([...clusters].sort((a, b) => compareWorkGroupLaneClusterOrder(a, b, "created")).map((c) => c.laneKey)).toEqual([
      "remote-1:lane-p",
      "local:lane-a",
      "local:lane-c",
      "local:lane-b",
    ]);
    expect([...clusters].sort((a, b) => compareWorkGroupLaneClusterOrder(a, b, "name")).map((c) => c.laneKey)).toEqual([
      "remote-1:lane-p",
      "local:lane-c",
      "local:lane-a",
      "local:lane-b",
    ]);
    expect([...clusters].sort((a, b) => compareWorkGroupLaneClusterOrder(a, b, "activity")).map((c) => c.laneKey)).toEqual([
      "remote-1:lane-p",
      "local:lane-b",
      "local:lane-c",
      "local:lane-a",
    ]);

    // Members inside a cluster: pinned chat first -> startedAt desc -> id asc (null timestamps last)
    const members = [
      { id: "s-2", pinned: false, startedAtMs: 1_000 },
      { id: "s-1", pinned: false, startedAtMs: 1_000 },
      { id: "s-null", pinned: false, startedAtMs: null },
      { id: "s-new", pinned: false, startedAtMs: 2_000 },
      { id: "s-pin", pinned: true, startedAtMs: 500 },
    ];
    expect([...members].sort(compareWorkGroupMemberOrder).map((m) => m.id)).toEqual([
      "s-pin",
      "s-new",
      "s-1",
      "s-2",
      "s-null",
    ]);
  });
});

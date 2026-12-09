import { describe, expect, it } from "vitest";
import {
  collectWorkGroups,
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
    spawnKind: null,
    orchestrationParentSessionId: null,
    launchedBySessionId: null,
    chatSessionId: null,
    status: "idle",
    runtimeState: null,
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
    backgroundWork: null,
    activeBackgroundTaskCount: null,
    activePrWatch: null,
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
  it("converges deterministic slug ids and unifies legacy split cross-machine group ids by name", () => {
    expect(createSessionWorkGroupId("DAEX Cloud Machine Cards")).toBe("grp_daex-cloud-machine-cards");
    const winGroup = { id: "grp_daex-cloud-machine-cards_x2n537qu", name: "DAEX Cloud Machine Cards", icon: "cloud", color: "violet" };
    const macGroup = { id: "grp_daex_cloud_machine_cards", name: "DAEX Cloud Machine Cards", icon: "cloud", color: "violet" };
    expect(sameWorkGroup(winGroup, macGroup)).toBe(true);
    const collected = collectWorkGroups([{ workGroup: winGroup }, { workGroup: macGroup }]);
    expect(collected).toHaveLength(1);
    expect(collected[0]?.name).toBe("DAEX Cloud Machine Cards");
  });

  it("lifts cross-lane and remote:<device>:<chat> coordinators to busy without altering same-lane visual nesting", () => {
    const nowMs = Date.parse("2026-12-09T14:05:00.000Z");
    const coordinator = makeSession({ id: "coord-1", laneId: "lane-coord", status: "idle" });
    const crossLaneChild = makeSession({
      id: "child-local",
      laneId: "lane-child-1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "coord-1",
      status: "active",
      runtimeState: "running",
    });
    const remoteChild = makeSession({
      id: "child-remote",
      laneId: "lane-child-2",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:device-win-1:coord-1",
      status: "active",
      runtimeState: "running",
    });

    const sessions = [coordinator, crossLaneChild, remoteChild];
    expect(indexNestedSubagents(sessions, { nowMs }).nestedChildIds.size).toBe(0);
    expect(parentsWithAnyBusySubagents(sessions, nowMs).has("coord-1")).toBe(true);

    const remoteOnlyParents = parentsWithAnyBusySubagents([coordinator, remoteChild], nowMs);
    expect(remoteOnlyParents.has("coord-1")).toBe(true);
  });

  it("folds coordinator+subagent groups across running/waiting phases while keeping hold-outs and independent peers anchored", () => {
    // Coordinator waiting on 2 running subagents + 1 cleanly finished subagent -> folds
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-3", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
      ]).folds,
    ).toBe(true);

    // Coordinator running while all 4 subagents finished cleanly -> folds
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
      ]).folds,
    ).toBe(true);

    // Any subagent holding out (Needs you / unacknowledged failure) -> stays upstairs
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: false, isWaiting: false, holdsOut: true, parentSessionId: "coord" },
      ]).folds,
    ).toBe(false);

    // Independent Done peer chat alongside 1 running chat -> stays upstairs (no Deepu bug)
    expect(
      evaluateWorkGroupFocus([
        { id: "peer-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "peer-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
      ]).folds,
    ).toBe(false);
  });
});

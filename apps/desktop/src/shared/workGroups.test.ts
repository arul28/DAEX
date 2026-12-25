import { describe, expect, it } from "vitest";
import {
  collectWorkGroups,
  createSessionWorkGroupId,
  sameWorkGroup,
  workGroupFolds,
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
  it("unifies cross-machine group ids, resolves cross-lane / remote:<device>:<chat> coordinators, and excludes stale subagents without altering same-lane visual nesting", () => {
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

    const staleCrossLaneChild = makeSession({
      id: "child-stale-local",
      laneId: "lane-child-3",
      spawnKind: "subagent",
      orchestrationParentSessionId: "coord-1",
      runtimeState: "running",
      lastActivityAt: "2026-12-09T10:00:00.000Z",
    });
    const staleRemoteChild = makeSession({
      id: "child-stale-remote",
      laneId: "lane-child-4",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:device-win-1:coord-1",
      runtimeState: "running",
      lastActivityAt: "2026-12-09T10:00:00.000Z",
    });

    // A live turn silent past the stall bar (5 min) with no open work, long
    // before the three-hour stale bar would move its phase off `running`.
    const stalledCrossLaneChild = makeSession({
      id: "child-stalled-local",
      laneId: "lane-child-5",
      spawnKind: "subagent",
      orchestrationParentSessionId: "coord-1",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-09T13:50:00.000Z",
      turnOpenWorkCount: 0,
      lastActivityAt: "2026-12-09T13:55:00.000Z",
    });
    // Same silence, but the turn owns open work, so it is a long-running
    // operation and not a stall.
    const workingCrossLaneChild = makeSession({
      id: "child-working-local",
      laneId: "lane-child-6",
      spawnKind: "subagent",
      orchestrationParentSessionId: "coord-1",
      runtimeState: "running",
      currentTurnStartedAt: "2026-12-09T13:50:00.000Z",
      turnOpenWorkCount: 1,
      lastActivityAt: "2026-12-09T13:55:00.000Z",
    });

    const sessions = [coordinator, crossLaneChild, remoteChild];
    expect(indexNestedSubagents(sessions, { nowMs }).nestedChildIds.size).toBe(0);
    expect(parentsWithAnyBusySubagents(sessions, nowMs).has("coord-1")).toBe(true);
    expect(parentsWithAnyBusySubagents([coordinator, remoteChild], nowMs).has("coord-1")).toBe(true);
    // Stale cross-lane/cross-machine subagents must NOT lift a resting coordinator into Waiting/Working.
    expect(parentsWithAnyBusySubagents([coordinator, staleCrossLaneChild], nowMs).has("coord-1")).toBe(false);
    expect(parentsWithAnyBusySubagents([coordinator, staleRemoteChild], nowMs).has("coord-1")).toBe(false);
    // Neither may a stalled one, well before the stale bar.
    expect(parentsWithAnyBusySubagents([coordinator, stalledCrossLaneChild], nowMs).has("coord-1")).toBe(false);
    // Open work is not a stall: a long-running child still keeps its parent busy.
    expect(parentsWithAnyBusySubagents([coordinator, workingCrossLaneChild], nowMs).has("coord-1")).toBe(true);
  });

  it("matches normal-lane Focus folding: folds when busy with no hold-outs, stays upstairs when idle or held out", () => {
    // Zero members -> stays upstairs
    expect(workGroupFolds([])).toBe(false);

    // Busy agent alongside independent cleanly finished / stopped Done sibling -> folds ("Done is not a request")
    expect(
      workGroupFolds([
        { isRunning: true, isWaiting: false, holdsOut: false },
        { isRunning: false, isWaiting: false, holdsOut: false },
      ]),
    ).toBe(true);

    // Waiting-only member (e.g. pending scheduled wake or awaitingOwnWorkAt coordinator) + Done sibling -> folds
    expect(
      workGroupFolds([
        { isRunning: false, isWaiting: true, holdsOut: false },
        { isRunning: false, isWaiting: false, holdsOut: false },
      ]),
    ).toBe(true);

    // Coordinator waiting on running subagents + finished descendants -> folds
    expect(
      workGroupFolds([
        { isRunning: false, isWaiting: true, holdsOut: false },
        { isRunning: true, isWaiting: false, holdsOut: false },
        { isRunning: false, isWaiting: false, holdsOut: false },
      ]),
    ).toBe(true);

    // All Done (zero busy agents) -> stays upstairs so finished work stays visible
    expect(
      workGroupFolds([
        { isRunning: false, isWaiting: false, holdsOut: false },
        { isRunning: false, isWaiting: false, holdsOut: false },
      ]),
    ).toBe(false);

    // Any member holding out (Needs you, unacknowledged failure, stale/stalled, overdue wake, nested hold-out, or pinned lane) -> stays upstairs
    expect(
      workGroupFolds([
        { isRunning: false, isWaiting: true, holdsOut: false },
        { isRunning: true, isWaiting: false, holdsOut: false },
        { isRunning: false, isWaiting: false, holdsOut: true },
      ]),
    ).toBe(false);

    // Pinned live running member marked holdsOut -> stays upstairs
    expect(
      workGroupFolds([
        { isRunning: true, isWaiting: false, holdsOut: true },
      ]),
    ).toBe(false);
  });
});

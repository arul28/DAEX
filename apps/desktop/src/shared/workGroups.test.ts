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

  it("folds multi-hop coordinator+subagent groups while keeping hold-outs and independent peers anchored", () => {
    // Coordinator waiting on 2 running subagents + 1 finished subagent + 1 finished grandchild -> folds
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-3", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "grandchild", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "sub-3" },
      ]).folds,
    ).toBe(true);

    // Cycle among finished non-busy nodes stays anchored without looping
    expect(
      evaluateWorkGroupFocus([
        { id: "busy", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "cyc-a", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "cyc-b" },
        { id: "cyc-b", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: "cyc-a" },
      ]).folds,
    ).toBe(false);

    // Any subagent holding out (Needs you / unacknowledged failure) -> stays upstairs
    expect(
      evaluateWorkGroupFocus([
        { id: "coord", isRunning: false, isWaiting: true, holdsOut: false, parentSessionId: null },
        { id: "sub-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: "coord" },
        { id: "sub-2", isRunning: false, isWaiting: false, holdsOut: true, parentSessionId: "coord" },
      ]).folds,
    ).toBe(false);

    // Independent Done peer chat alongside 1 running chat -> stays upstairs
    expect(
      evaluateWorkGroupFocus([
        { id: "peer-1", isRunning: true, isWaiting: false, holdsOut: false, parentSessionId: null },
        { id: "peer-2", isRunning: false, isWaiting: false, holdsOut: false, parentSessionId: null },
      ]).folds,
    ).toBe(false);
  });
});

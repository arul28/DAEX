import { describe, expect, it } from "vitest";
import { cloudLaneJobHoldsSends } from "../../../shared/cloudLaneLife";
import type { CloudMoveRecord } from "../../../../../account-directory/src/cloud/contract";
import {
  bindingMatchesCloudTarget,
  collectCloudTargetSessions,
  resolveCloudTierTiming,
  resolveCloudTierTurnState,
} from "../../components/cloudLane/CloudTierChangeCard";
import { laneJobOfMove } from "./cloudMoves";

function makeMove(overrides: Partial<CloudMoveRecord> & { step?: string } = {}): CloudMoveRecord {
  return {
    moveId: "move-1",
    sourceInstanceId: "box-old",
    sourceName: "DAEX Cloud Approval Flow",
    targetInstanceId: null,
    to: "full",
    sizeId: "xlarge",
    state: "making",
    message: "Waiting for the agent to finish",
    approvalUrl: null,
    error: null,
    sourceDeleted: null,
    sourceMachineKey: "machine-old",
    targetMachineKey: null,
    timing: "idle",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_010_000,
    ...overrides,
  } as CloudMoveRecord;
}

describe("laneJobOfMove wait_idle mapping & smart idle tier timing", () => {
  it("maps explicit step='wait_idle' to waiting phase, save stage, and does not hold chat sends", () => {
    const job = laneJobOfMove(makeMove({ step: "wait_idle", message: "Waiting for the agent to finish" }));
    expect(job.phase).toBe("waiting");
    expect(cloudLaneJobHoldsSends(job)).toBe(false);
    expect(job.stages.find((stage) => stage.id === "save")).toMatchObject({
      status: "running",
      detail: "Waiting for the agent to finish",
    });
    expect(job.stages.find((stage) => stage.id === "computer")?.status).toBe("pending");
  });

  it("maps legacy wait_idle records (no step field) to waiting phase and transitions cleanly once making starts", () => {
    const waiting = laneJobOfMove(makeMove({ message: "Waiting for the agent to finish" }));
    expect(waiting.phase).toBe("waiting");
    expect(cloudLaneJobHoldsSends(waiting)).toBe(false);

    const making = laneJobOfMove(makeMove({ message: "Making the new computer", saveState: "running" }));
    expect(making.phase).toBe("running");
    expect(cloudLaneJobHoldsSends(making)).toBe(true);
    expect(making.stages.find((stage) => stage.id === "computer")?.status).toBe("running");

    const cancelled = laneJobOfMove(makeMove({ state: "cancelled", step: "wait_idle" }));
    expect(cancelled.phase).toBe("cancelled");
  });

  it("resolves idle cloud chats to immediate timing ('now') and prevents cross-machine, multi-slice, or background-work false idle", () => {
    const idleChat = { id: "c-1", status: "running" as const, runtimeState: "idle" as const, archivedAt: null };
    const busyChat = { id: "c-2", status: "running" as const, runtimeState: "running" as const, archivedAt: null };
    const bgWorkChat = {
      id: "c-3",
      status: "running" as const,
      runtimeState: "idle" as const,
      archivedAt: null,
      activeBackgroundTaskCount: 1,
    };

    const idleState = resolveCloudTierTurnState({ resting: false, pinSessions: [idleChat], requestedSession: idleChat });
    expect(idleState).toBe("idle");
    expect(resolveCloudTierTiming(idleState, false)).toBe("now");

    // Background work on an otherwise idle session still counts as busy.
    const bgBusyState = resolveCloudTierTurnState({ resting: false, pinSessions: [idleChat, bgWorkChat], requestedSession: idleChat });
    expect(bgBusyState).toBe("busy");
    expect(resolveCloudTierTiming(bgBusyState, false)).toBe("idle");

    // Lone requestedSession without computer-wide pinSessions stays "unknown" (never assumes whole computer is idle).
    const unloadedState = resolveCloudTierTurnState({ resting: false, pinSessions: [], requestedSession: idleChat });
    expect(unloadedState).toBe("unknown");
    expect(resolveCloudTierTiming(unloadedState, false)).toBe("idle");

    // Cross-machine pin (machine A resizing box B) does not match box B, and multi-project slices on box B aggregate all sessions.
    const machineAPin = { kind: "remote" as const, key: "r:a", targetId: "box-a", runtimeName: "Box A", hostname: "box-a", projectId: "p1", rootPath: "/repo", displayName: "repo" };
    expect(bindingMatchesCloudTarget({ binding: machineAPin, targetInstanceId: "box-b", targetMachineKey: "mk-b", retainedSlices: [] })).toBe(false);

    const aggregated = collectCloudTargetSessions({
      targetInstanceId: "box-b",
      targetMachineKey: "mk-b",
      pinMatchesTarget: false,
      directPinSessions: [idleChat],
      retainedSlices: [
        { binding: { kind: "remote", key: "r:b1", targetId: "t-b", runtimeName: "Box B", hostname: "box-b", projectId: "p1", rootPath: "/r1", displayName: "r1" }, targetId: "t-b", accountMachineKey: "mk-b", sessions: [idleChat as never] },
        { binding: { kind: "remote", key: "r:b2", targetId: "t-b", runtimeName: "Box B", hostname: "box-b", projectId: "p2", rootPath: "/r2", displayName: "r2" }, targetId: "t-b", accountMachineKey: "mk-b", sessions: [busyChat as never] },
      ],
    });
    expect(resolveCloudTierTurnState({ resting: false, pinSessions: aggregated, requestedSession: null })).toBe("busy");
  });
});

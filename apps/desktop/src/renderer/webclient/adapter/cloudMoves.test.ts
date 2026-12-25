import { describe, expect, it, vi } from "vitest";
import { cloudLaneJobHoldsSends } from "../../../shared/cloudLaneLife";
import type { CloudMoveRecord } from "../../../../../account-directory/src/cloud/contract";
import {
  resolveCloudTierTiming,
  resolveCloudTierTurnState,
} from "../../components/cloudLane/CloudTierChangeCard";
import { createBotCallRouter, type BotQueueAnswer } from "../../../main/services/bots/botCallRouter";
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

  it("defaults awake cloud tier changes to idle timing (never interrupting another project) and starts immediately only when resting", () => {
    const idleChat = { id: "c-1", status: "running" as const, runtimeState: "idle" as const, archivedAt: null };
    const busyChat = { id: "c-2", status: "running" as const, runtimeState: "running" as const, archivedAt: null };
    const bgWorkChat = {
      id: "c-3",
      status: "running" as const,
      runtimeState: "idle" as const,
      archivedAt: null,
      activeBackgroundTaskCount: 1,
    };

    // Resting computer is guaranteed idle across all projects -> immediate timing ("now").
    const restingState = resolveCloudTierTurnState({ resting: true, pinSessions: [busyChat], requestedSession: busyChat });
    expect(restingState).toBe("idle");
    expect(resolveCloudTierTiming(restingState, false)).toBe("now");

    // Awake computer with idle sessions in the current window stays "unknown" -> "idle" timing
    // so main-process machine-wide check (`cloud.busyState`) guards other projects on the same box.
    const awakeIdleWindow = resolveCloudTierTurnState({ resting: false, pinSessions: [idleChat], requestedSession: idleChat });
    expect(awakeIdleWindow).toBe("unknown");
    expect(resolveCloudTierTiming(awakeIdleWindow, false)).toBe("idle");
    expect(resolveCloudTierTiming(awakeIdleWindow, true)).toBe("now");

    // Active turn or background work on any visible session marks the box "busy" -> "idle" unless stopTurn is ticked.
    expect(resolveCloudTierTurnState({ resting: false, pinSessions: [idleChat, bgWorkChat], requestedSession: idleChat })).toBe("busy");
    expect(resolveCloudTierTurnState({ resting: false, pinSessions: [idleChat, busyChat], requestedSession: null })).toBe("busy");
  });
});

describe("a message to a Scout whose DAEX Cloud computer is moving", () => {
  it("waits in the account's queue under its own id, and any other refusal still reaches the person", async () => {
    // As another computer's brain answers over the wire.
    let refusal = "Remote DAEX service method bots.call failed (code -32000): computer_moving: This DAEX Cloud computer is moving.";
    const queue = vi.fn(async (sent: { messageId: string }): Promise<BotQueueAnswer> => ({ state: "sent", messageId: sent.messageId, wake: { state: "moving" as never } }));
    const router = createBotCallRouter({
      localMachineKey: () => null, callLocal: null, savedTargetId: () => "t-1", targetName: () => "Ops box", isConnected: () => true, connect: async () => {},
      callRemote: async () => { throw new Error(refusal); }, machineKeyOf: () => "mk-old", queueCloudSend: () => queue, newMessageId: () => "new-id",
    });
    const messageId = "5f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f";
    const send = (method: string, cloudInstanceId: string | null = "i-1") => router.call(
      { botId: `bot_${"a".repeat(26)}`, method, args: { sessionId: "chat-1", text: "go on", clientSendId: messageId } },
      { machineId: "mk-old", ...(cloudInstanceId ? { cloudInstanceId } : {}) },
    );

    await expect(send("chat.send")).resolves.toMatchObject({ queued: true, messageId });
    expect(queue.mock.calls).toEqual([[{ machineKey: "mk-old", chatId: "chat-1", messageId, text: "go on" }]]);

    await expect(send("chat.approve")).rejects.toThrow(/is moving/);
    refusal = "Remote DAEX service method bots.call failed (code -32000): not_found: No such chat.";
    await expect(send("chat.send")).rejects.toThrow(/No such chat/);
    expect(queue).toHaveBeenCalledTimes(1);
  });
});

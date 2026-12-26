import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudLaneJobHoldsSends } from "../../../shared/cloudLaneLife";
import type { CloudMoveRecord } from "../../../../../account-directory/src/cloud/contract";
import {
  resolveCloudTierTiming,
  resolveCloudTierTurnState,
} from "../../components/cloudLane/CloudTierChangeCard";
import { moveCloudMachine, type CloudCopyDeps, type CloudMoveTargetKept } from "../../../main/services/adeCloud/cloudMachineCopy";
import { createBotCallRouter, type BotQueueAnswer } from "../../../main/services/bots/botCallRouter";
import { createBotAgentChatApi } from "../../components/bots/botAgentChatApi";
import { adeCloudQueueHoldsMessage } from "../../state/adeCloudChatQueue";
import { CloudApiError, type CloudApiClient } from "../../../shared/cloudApiClient";
import { createWebTierRequestTeller, createWebToldEnds, webTierRequestOf } from "./cloudLaneLifeWeb";
import { createWebCloudMoves, laneJobOfMove } from "./cloudMoves";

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

// The server says `failed` first and undoes the move after; only the undo's end says which computer the lane is on.
describe("a move that stopped, while the server still undoes it", () => {
  const stopped = { state: "failed", targetInstanceId: "box-new", targetMachineKey: "machine-new", error: "The copy stopped.", message: "The copy stopped." } as const;
  const undoing = makeMove({ ...stopped, step: "undo" });
  it.each([
    ["kept its new computer", true, { instanceId: "box-new", machineKey: "machine-new" }],
    ["went back to the old one", null, undefined],
  ])("has not ended for the card, the chat or a Retry until it %s", async (_name, sourceDeleted, keptTarget) => {
    const ended = makeMove({ ...stopped, step: "end", sourceDeleted });
    expect(laneJobOfMove(undoing)).toMatchObject({ phase: "running", error: null, endedAt: null });
    expect(laneJobOfMove(ended)).toMatchObject({ phase: "failed", error: "The copy stopped." });
    expect(laneJobOfMove(ended).keptTarget).toEqual(keptTarget);

    // The desktop app follows the same records: an app restarted meanwhile finds the move so.
    const reads = [undoing, ended];
    const startMove = vi.fn(async () => undoing);
    const error = await moveCloudMachine(
      { client: async () => ({ startMove, readMove: async () => reads.shift()! }), sleep: async () => {} } as unknown as CloudCopyDeps,
      { instanceId: "box-old", to: "vm" },
      () => {},
    ).then(() => null, (thrown: unknown) => thrown);
    expect([startMove.mock.calls.length, reads.length]).toEqual([1, 0]);
    expect((error as CloudMoveTargetKept).target).toEqual(keptTarget);
  });

  it("ends at once on an older server, which names no step", () => {
    expect(laneJobOfMove(makeMove(stopped)).phase).toBe("failed");
  });

  it.each<[string, Parameters<typeof makeMove>[0], string[]]>([
    ["cancelled while it waited for the agent", { state: "cancelled", step: "wait_idle" }, ["skipped", "pending", "pending", "pending", "pending", "pending"]],
    ["cancelled while it waited, as the server ends it", { state: "cancelled", step: "end", copyStarted: false }, ["skipped", "pending", "pending", "pending", "pending", "pending"]],
    ["failed while it waited for the agent", { state: "failed", step: "end", copyStarted: false }, ["failed", "pending", "pending", "pending", "pending", "pending"]],
    ["failed making the new computer, after the wait", { state: "failed", step: "end", copyStarted: false, saveState: "done" }, ["done", "failed", "pending", "pending", "pending", "pending"]],
    ["cancelled and still undone", { state: "cancelled", step: "undo", saveState: "done", targetInstanceId: "box-new" }, ["done", "running", "pending", "pending", "pending", "pending"]],
    ["cancelled while the new computer was made", { state: "cancelled", step: "end", saveState: "done" }, ["done", "skipped", "pending", "pending", "pending", "pending"]],
    ["failed before the new computer was there", { state: "failed", step: "end", saveState: "done", copyStarted: false, targetMachineKey: "machine-new" }, ["done", "failed", "pending", "pending", "pending", "pending"]],
    ["undone after its copy began", { state: "failed", step: "undo", saveState: "done", copyStarted: true }, ["done", "done", "running", "pending", "pending", "pending"]],
    ["kept its new computer", { ...stopped, step: "end", saveState: "done", sourceDeleted: true }, ["done", "done", "failed", "pending", "pending", "pending"]],
  ])("shows no step it never reached as done, and never removes the old computer: %s", (_name, record, statuses) => {
    expect(laneJobOfMove(makeMove(record)).stages.map((stage) => stage.status)).toEqual(statuses);
  });
});

// The asking agent waits for this answer; each telling may wake its computer.
describe("a move that ended while no tab was open", () => {
  afterEach(() => { vi.useRealTimers(); });
  const asked = makeMove({ state: "failed", step: "end", error: "The copy stopped.", requestId: "req-1", requestedByChat: "chat-1", requestedByChatPin: { kind: "remote", targetId: "t-1", projectId: "p-1", rootPath: "/w", displayName: "w" } } as never);

  /** One page load of a browser: `stored` outlives it. */
  function page(stored: Map<string, unknown>, api: Partial<CloudApiClient>) {
    const told: string[] = [];
    const teller = createWebTierRequestTeller({
      answer: async (_pin, args) => {
        told.push(`${args.requestId}:${args.outcome}`);
        return { answered: true, toldAgent: true };
      },
      machineKeyOf: async () => "machine-old",
      pinOnMachine: async () => { throw new Error("not needed"); },
    }, createWebToldEnds({ get: (key, fallback) => (stored.get(key) ?? fallback) as never, set: (key, value) => void stored.set(key, value), remove: () => {} }));
    return { told, moves: createWebCloudMoves(() => api as CloudApiClient, { resizeInPlace: () => { throw new Error("no resize"); }, resizing: () => false, teller }) };
  }

  it("tells the chat once when the next page lists it, and not again on every reload", async () => {
    const stored = new Map<string, unknown>();
    const first = page(stored, { moves: async () => [asked] });
    expect((await first.moves.listJobs())[0]).toMatchObject({ phase: "failed" });
    await vi.waitFor(() => expect(first.told).toEqual(["req-1:failed"]));

    const reload = page(stored, { moves: async () => [asked] });
    await reload.moves.listJobs();
    await new Promise((resolve) => setImmediate(resolve));
    expect(reload.told).toEqual([]);
  });

  it("tells the end at once, and once, when the change ends while its wait is on the way", async () => {
    const answers: Array<{ outcome: string | null; settle: (error?: Error) => void }> = [];
    const teller = createWebTierRequestTeller({
      answer: (_pin, args) => new Promise((resolve, reject) => {
        answers.push({ outcome: args.outcome ?? null, settle: (error) => (error ? reject(error) : resolve({ answered: true, toldAgent: true })) });
      }),
      machineKeyOf: async () => "machine-old",
      pinOnMachine: async () => { throw new Error("not needed"); },
    });
    const ended = laneJobOfMove(asked);
    const request = webTierRequestOf(asked as never);
    expect(request).toMatchObject({ requestId: "req-1", chatSessionId: "chat-1" });
    teller.note(request, { ...ended, phase: "waiting" }, null);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    teller.note(request, ended, null);
    answers[0]!.settle(new Error("Its computer is asleep."));
    // Not after the wait of a try that failed.
    await new Promise((resolve) => setImmediate(resolve));
    expect(answers.map(({ outcome }) => outcome)).toEqual([null, "failed"]);
    answers[1]!.settle();
    await new Promise((resolve) => setImmediate(resolve));
    teller.note(request, ended, null);
    await new Promise((resolve) => setImmediate(resolve));
    expect(answers).toHaveLength(2);
  });

  it("ends one the server no longer knows, instead of following it for ever", async () => {
    vi.useFakeTimers();
    const move = vi.fn(async () => { throw new CloudApiError("No such move.", "not_found", 404); });
    const { moves } = page(new Map(), { moves: async () => [makeMove({ state: "copying" })], move });
    const phases: string[] = [];
    moves.onLaneJob((job) => phases.push(job.phase));
    await moves.listJobs();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([phases, move.mock.calls.length]).toEqual([["failed"], 1]);
  });
});

describe("one change of a computer at a time, from this tab", () => {
  afterEach(() => { vi.useRealTimers(); });
  const box = { id: "box-old", type: "default", os: "linux", resources: { cpu: 2, memory: 4, disk: 10 } };
  const teller = { note: () => {} } as unknown as Parameters<typeof createWebCloudMoves>[1]["teller"];
  function tab(api: Record<string, unknown>) {
    const startMove = vi.fn(async (_id: string, input: { moveId: string }) => makeMove({ moveId: input.moveId, step: "make", message: "Making the new computer" }));
    const client = { computer: async () => box, account: async () => null, startMove, ...api };
    const moves = createWebCloudMoves(() => client as unknown as CloudApiClient, { resizeInPlace: () => { throw new Error("no resize"); }, resizing: () => false, teller });
    const seen: Array<{ jobId: string; phase: string; dismissedAt?: string | null }> = [];
    moves.onLaneJob((job) => seen.push(job));
    return { moves, startMove, seen };
  }
  const change = { instanceId: "box-old", sizeId: "large", timing: "now" };

  it("refuses a second confirm while the first is on its way, and takes one again once it failed", async () => {
    let fail = true;
    const { moves, startMove } = tab({ account: async () => { if (fail) throw new Error("No connection."); return null; } });
    const both = await Promise.allSettled([moves.changeTier(change), moves.changeTier(change)]);
    expect(both.map((entry) => entry.status === "rejected" && String(entry.reason))).toEqual([expect.stringContaining("No connection"), expect.stringContaining("already")]);
    fail = false;
    await moves.changeTier(change);
    await expect(moves.changeTier(change)).rejects.toThrow(/already/);
    expect(startMove).toHaveBeenCalledTimes(1);
  });

  it("starts one move for two Retries, and the failed card leaves every view", async () => {
    const { moves, startMove, seen } = tab({ moves: async () => [makeMove({ state: "failed", step: "end", error: "No room." })] });
    await moves.listJobs();
    const again = await Promise.allSettled([moves.retryJob({ jobId: "move-1" }), moves.retryJob({ jobId: "move-1" })]);
    expect(again.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"]);
    expect(startMove).toHaveBeenCalledTimes(1);
    expect(seen.map((job) => [job.jobId === "move-1", job.phase, job.dismissedAt != null])).toEqual([[true, "failed", true], [false, "running", false]]);
  });

  it("starts no change while the server still undoes a cancelled move", async () => {
    vi.useFakeTimers();
    let step = "undo";
    const { moves, startMove, seen } = tab({ moves: async () => [makeMove({ state: "cancelled", step })], move: async () => makeMove({ state: "cancelled", step }) });
    expect((await moves.listJobs())[0]).toMatchObject({ phase: "running", undoing: true, endedAt: null });
    await expect(moves.changeTier(change)).rejects.toThrow(/already/);
    step = "end";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.map((job) => job.phase)).toEqual(["cancelled"]);
    expect(startMove).not.toHaveBeenCalled();
    await moves.changeTier(change);
    expect(startMove).toHaveBeenCalledTimes(1);
  });

  it("shows a change that came in the same millisecond as the one before", async () => {
    vi.useFakeTimers();
    const { moves, seen } = tab({ moves: async () => [makeMove({ step: "make" })], move: async () => makeMove({ state: "failed", step: "end", error: "No room." }) });
    await moves.listJobs();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.map((job) => job.phase)).toEqual(["failed"]);
  });

  // A Mac has no Linux size: read as Standard, it would be "moved" to a Linux computer and deleted.
  it.each([["a Mac", { type: "mac", os: "mac" }], ["a kind this app doesn't know", { type: "gpu" }]])("starts nothing for %s", async (_name, facts) => {
    const { moves, startMove } = tab({ computer: async () => ({ ...box, ...facts }) });
    await expect(moves.changeTier(change)).rejects.toThrow(/size/);
    expect(startMove).not.toHaveBeenCalled();
  });
});

describe("a message to a Scout whose DAEX Cloud computer is moving", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("waits in the account's queue under its own id, and any other refusal still reaches the person", async () => {
    // As another computer's brain answers over the wire.
    let refusal = "Remote DAEX service method bots.call failed (code -32000): computer_moving: This DAEX Cloud computer is moving.";
    const queue = vi.fn(async (sent: { messageId: string }): Promise<BotQueueAnswer> => ({ state: "sent", messageId: sent.messageId, wake: { state: "moving" as never } }));
    let savedTarget: string | null = "t-1";
    const onThisComputer = vi.fn(async (_params: Record<string, unknown>) => ({}));
    const router = createBotCallRouter({
      localMachineKey: () => null, callLocal: onThisComputer, savedTargetId: () => savedTarget, targetName: () => "Ops box", isConnected: () => true, connect: async () => {},
      callRemote: async () => { throw new Error(refusal); }, machineKeyOf: () => "mk-old", queueCloudSend: () => queue, newMessageId: () => "new-id", pairMachineKey: () => async () => "t-1",
    });
    const messageId = "5f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f";
    // As the message box sends it (`AgentChatPane`).
    const composer = {
      sessionId: "chat-1", clientSubmittedAtMs: 1, clientSendId: messageId, text: "go on", compactFirst: false, displayText: "go on",
      attachments: [], contextAttachments: [], reasoningEffort: "high", executionMode: null, interactionMode: "default", sentByUser: true,
    };
    const send = (method: string, more: Record<string, unknown> = {}) => router.call(
      { botId: `bot_${"a".repeat(26)}`, method, args: { ...composer, ...more } },
      { machineId: "mk-old", cloudInstanceId: "i-1" },
    );

    await expect(send("chat.send")).resolves.toMatchObject({ queued: true, messageId });
    expect(queue.mock.calls).toEqual([[{ machineKey: "mk-old", chatId: "chat-1", messageId, text: "go on" }]]);
    // The first message this desktop ever sends there, too.
    savedTarget = null;
    await expect(send("chat.send")).resolves.toMatchObject({ queued: true, messageId });
    expect(queue.mock.calls[1]).toEqual(queue.mock.calls[0]);
    savedTarget = "t-1";

    // The chat shows it as waiting in the queue, not as a turn that started: also one meant for a turn the page still thinks runs.
    queue.mockClear();
    const botId = `bot_${"a".repeat(26)}` as const;
    vi.stubGlobal("window", { ade: { bots: { call: (req: unknown, target: unknown) => router.call(req, target) } } });
    const target = { machineId: "mk-old", cloudInstanceId: "i-1" };
    const chat = createBotAgentChatApi(botId, { target, resting: false, machineKey: "mk-old", sessionId: "chat-1" });
    const ownId = "send_1";
    await chat.send({ ...composer, clientSendId: ownId } as never);
    // Under the id the page knows it by, so a Cancel there takes it back.
    const steered = await chat.steer({ sessionId: "chat-1", text: "and this", clientSendId: "send_2" }, undefined as never);
    expect(steered).toEqual({ steerId: "send_2", queued: true });
    for (const id of [ownId, steered.steerId]) expect([adeCloudQueueHoldsMessage(id), chat.consumeQueuedByAccount?.("chat-1")]).toEqual([true, true]);
    expect(queue.mock.calls.map(([sent]) => sent.messageId)).toEqual([ownId, steered.steerId]);

    // Its old computer is gone by then: this computer keeps the words and starts a new one for them.
    queue.mockResolvedValueOnce({ state: "refused", code: "bot_computer_gone", message: "This Scout's computer was deleted." });
    await chat.send({ ...composer, clientSendId: "send_3" } as never);
    expect(onThisComputer.mock.calls.map(([call]) => call)).toEqual([expect.objectContaining({ method: "chat.startScout", args: expect.objectContaining({ text: "go on", clientSendId: "send_3" }) })]);
    queue.mockClear();

    // The queue takes text only: a file stays with the person until the new computer is up.
    await expect(send("chat.send", { attachments: [{ path: "/tmp/a.png", type: "image" }] })).rejects.toThrow(/is moving/);
    await expect(send("chat.send", { includeThreadComments: true })).rejects.toThrow(/is moving/);
    await expect(send("chat.approve")).rejects.toThrow(/is moving/);
    refusal = "Remote DAEX service method bots.call failed (code -32000): not_found: No such chat.";
    await expect(send("chat.send")).rejects.toThrow(/No such chat/);
    expect(queue).not.toHaveBeenCalled();
  });
});

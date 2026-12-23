import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_LANE_BRANCH_METADATA, CLOUD_LANE_ID_METADATA, CLOUD_LANE_NAME_METADATA } from "../../../shared/cloudLaneLaunch";
import { CLOUD_LINUX_AT_REST_WORK_MESSAGE, CLOUD_MAC_AT_REST_WORK_MESSAGE, CLOUD_WORK_UNREAD_MESSAGE, type CloudLaneWorkLane } from "../../../shared/cloudLaneLife";
import { createCloudLaneLife, type CloudLaneLifeDeps } from "./cloudLaneLife";
import { CLOUD_FORMER_MACHINE_KEYS_METADATA, CLOUD_MACHINE_KEY_METADATA } from "./cloudMachines";
import type { CloudInstance, CloudProvider } from "./cloudProvider";

/**
 * Freeing and deleting a lane's computer: the work check decides whether its
 * work is safe. The cloud client, `machines.runPushWork` and `machines.run` are
 * the process boundaries; everything in the service is the real code.
 */

type PushTally = { pushed: number; failed: number; skipped: number; lanes: CloudLaneWorkLane[] | null };
type PushAnswer = { tally: PushTally | null; error: string | null };

const INSTANCE = "inst_1";
const LANE_METADATA = {
  [CLOUD_LANE_ID_METADATA]: "lane_1",
  [CLOUD_LANE_NAME_METADATA]: "Lane one",
  [CLOUD_LANE_BRANCH_METADATA]: "feature/one",
  [CLOUD_MACHINE_KEY_METADATA]: "mk_1",
  // Two moves: the first old computer is gone, the second one stayed.
  [CLOUD_FORMER_MACHINE_KEYS_METADATA]: "mk_old,mk_live",
};

function unpushedLane(): CloudLaneWorkLane {
  return { laneId: "lane_1", laneName: "Lane one", branchRef: "feature/one", primary: false, dirty: true, ahead: 1, state: "unpushed" };
}

function cleanLane(): CloudLaneWorkLane {
  return { laneId: "lane_1", laneName: "Lane one", branchRef: "feature/one", primary: false, dirty: false, ahead: 0, state: "pushed" };
}

const IDLE_STATE = { exitCode: 0, stdout: JSON.stringify({ busy: false, reasons: [] }), stderr: "" };

describe("cloud lane life: the work check", () => {
  let recordsDir: string;
  let pushWork: (args: { check: boolean }) => Promise<PushAnswer>;
  let exec: ReturnType<typeof vi.fn>;
  let run: ReturnType<typeof vi.fn>;
  let forgetMachineConnections: ReturnType<typeof vi.fn>;
  let changed: ReturnType<typeof vi.fn>;
  let listSavedChats: ReturnType<typeof vi.fn>;
  let deleteSavedChat: ReturnType<typeof vi.fn>;
  let deletedChats: string[];
  /** What the account says of the computer beside the defaults (a running Linux computer). */
  let facts: Partial<CloudInstance>;
  /** `facts` for a computer the account's read fails for. */
  const UNREADABLE: Partial<CloudInstance> = {};
  let laneBackups: ReturnType<typeof vi.fn>;

  function instance(): CloudInstance {
    return { id: INSTANCE, status: "running", type: "default", resources: { cpu: 2, memory: 4 }, metadata: { ...LANE_METADATA }, ...facts } as unknown as CloudInstance;
  }

  function build() {
    const client = {
      getInstance: vi.fn(async () => {
        if (facts === UNREADABLE) throw new Error("The account didn't answer.");
        return instance();
      }),
      exec,
      listLanesWithoutComputer: vi.fn(async () => []),
      listSavedChats,
      deleteSavedChat,
    } as unknown as CloudProvider;
    const deps = {
      recordsDir,
      machines: {
        run,
        runPushWork: vi.fn((_id: string, options: { check: boolean }) => pushWork(options)),
        account: vi.fn(async () => ({})),
      },
      client: async () => client,
      copyDeps: {} as CloudLaneLifeDeps["copyDeps"],
      forgetMachineConnections,
      connectMachine: vi.fn(async () => ({ targetId: "t" })),
      listProjects: vi.fn(async () => []),
      emit: vi.fn(),
      changed,
      logger: {},
      laneBackups,
      now: () => 0,
      sleep: async () => undefined,
    } as unknown as CloudLaneLifeDeps;
    return { lane: createCloudLaneLife(deps), machines: deps.machines };
  }

  beforeEach(() => {
    recordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-lane-life-"));
    pushWork = async () => ({ tally: { pushed: 0, failed: 0, skipped: 0, lanes: [] }, error: null });
    exec = vi.fn(async () => IDLE_STATE);
    run = vi.fn(async () => ({ ok: true, message: null }));
    forgetMachineConnections = vi.fn();
    changed = vi.fn();
    facts = {};
    laneBackups = vi.fn(async () => [
      { laneId: "lane_1", laneName: "Lane one", branchRef: "feature/one", commits: 2, files: 0, savedAt: 5 },
    ]);
    // The computer's own chats (any case of its key), the chats of the computer a move replaced, and rows that
    // must stay: another lane's on a gone computer, a former computer that still exists, and a deleted copy
    // that carries the same lane id but was never this lane's computer.
    const gone = { state: "deleted", deletedAt: 1, reason: "other" };
    let saved = [
      { machineKey: "mk_1", chatId: "chat_a", laneId: "lane_1" },
      { machineKey: "MK_1", chatId: "chat_b", laneId: null },
      { machineKey: "mk_old", chatId: "chat_d", laneId: "lane_1", computer: gone },
      { machineKey: "mk_other", chatId: "chat_c", laneId: "lane_2", computer: gone },
      { machineKey: "mk_live", chatId: "chat_e", laneId: "lane_1", computer: { state: "exists" } },
      { machineKey: "mk_copy", chatId: "chat_f", laneId: "lane_1", computer: gone },
    ];
    // Like the server: the key filter has no case rule of its own, so a stray row must be filtered again.
    listSavedChats = vi.fn(async (args: { machineKey?: string }) => ({
      chats: args.machineKey ? saved.filter((chat) => chat.machineKey.toLowerCase() === args.machineKey!.toLowerCase()).concat(saved.filter((chat) => chat.machineKey === "mk_other")) : saved,
      nextCursor: null,
    }));
    deletedChats = [];
    deleteSavedChat = vi.fn(async (args: { machineKey: string; chatId: string }) => {
      saved = saved.filter((chat) => chat.chatId !== args.chatId);
      deletedChats.push(args.chatId);
    });
  });

  afterEach(() => {
    fs.rmSync(recordsDir, { recursive: true, force: true });
  });

  // A size change the person approved while the computer was still going to sleep: the server's
  // `try_again` passes on its own, so the job waits it out instead of failing (seen 2026-12-08).
  it("waits out a computer that is still changing state before it changes the size", async () => {
    let resizeCalls = 0;
    run = vi.fn(async (args: { action: string }) => {
      if (args.action !== "resize") return { ok: true, message: null };
      resizeCalls += 1;
      return resizeCalls < 3
        ? { ok: false, blocker: null, message: "The computer is busy changing state. Try again in a moment.", retryLater: true }
        : { ok: true, message: null };
    });
    const { lane } = build();
    const started = await lane.changeTier({ instanceId: INSTANCE, sizeId: "medium", timing: "now" } as Parameters<typeof lane.changeTier>[0]);
    for (let i = 0; i < 5_000 && !["online", "failed"].includes(lane.listJobs().find((job) => job.jobId === started.jobId)?.phase ?? ""); i += 1) {
      await Promise.resolve();
    }
    const job = lane.listJobs().find((entry) => entry.jobId === started.jobId);
    expect(resizeCalls).toBe(3);
    expect(job?.phase).toBe("online");
  });

  // A work read that didn't see every project, or an old computer that sends no lane list, is unknown, never "all pushed".
  it.each<[string, PushTally]>([
    ["a project ADE couldn't open", { pushed: 0, failed: 1, skipped: 0, lanes: [] }],
    ["a computer whose ADE sends no lane list", { pushed: 0, failed: 0, skipped: 0, lanes: null }],
  ])("the work is unknown, not saved, when %s", async (_label, tally) => {
    pushWork = async () => ({ tally, error: null });
    const { lane, machines } = build();

    const result = await lane.workState({ instanceId: INSTANCE });

    expect(result.unpushed).toBeNull();
    expect(result.unpushedLanes).toEqual([]);
    expect(result.message).not.toBeNull();
    expect(machines.runPushWork).toHaveBeenCalledWith(INSTANCE, { check: true });
  });

  // A computer at rest is checked without a wake where the account can answer: from the backups it saved at rest,
  // and neither a stopped Mac nor an asleep Linux box without saved backups wakes automatically unless explicitly asked (`wake: true`).
  it.each<[string, Partial<CloudInstance>, { wake?: boolean }, { asked: boolean; unpushed: boolean | null; message: string | null; macAtRest?: true; canWakeToCheck?: true }]>([
    ["a stopped Mac whose work isn't known as saved", { status: "stopped", os: "mac" }, {}, { asked: false, unpushed: null, message: CLOUD_MAC_AT_REST_WORK_MESSAGE, macAtRest: true }],
    ["a starting Mac", { status: "starting", os: "mac" }, {}, { asked: false, unpushed: null, message: CLOUD_MAC_AT_REST_WORK_MESSAGE, macAtRest: true }],
    ["a stopped Mac that rested with every lane saved", { status: "stopped", os: "mac", backups: { saved: true, problems: [] } }, {}, { asked: false, unpushed: true, message: null, macAtRest: true }],
    ["an asleep Linux computer that rested with every lane saved", { status: "stopped", os: "linux", backups: { saved: true, problems: [] } }, {}, { asked: false, unpushed: true, message: null }],
    ["an asleep Linux computer not known as saved (default no-wake)", { status: "stopped", os: "linux" }, {}, { asked: false, unpushed: null, message: CLOUD_LINUX_AT_REST_WORK_MESSAGE, canWakeToCheck: true }],
    ["an asleep Linux computer not known as saved (explicit wake)", { status: "stopped", os: "linux" }, { wake: true }, { asked: true, unpushed: false, message: null }],
    ["a running Mac", { status: "running", os: "mac" }, {}, { asked: true, unpushed: false, message: null }],
    ["a computer the account's read fails for", UNREADABLE, {}, { asked: false, unpushed: null, message: CLOUD_WORK_UNREAD_MESSAGE }],
  ])("the work check of %s", async (_label, computer, opts, expected) => {
    facts = computer;
    const { lane, machines } = build();

    const result = await lane.workState({ instanceId: INSTANCE, ...opts });

    expect(machines.runPushWork).toHaveBeenCalledTimes(expected.asked ? 1 : 0);
    expect({ unpushed: result.unpushed, message: result.message, macAtRest: result.macAtRest, canWakeToCheck: result.canWakeToCheck }).toEqual({
      unpushed: expected.unpushed,
      message: expected.message,
      macAtRest: expected.macAtRest,
      canWakeToCheck: expected.canWakeToCheck,
    });
    if (expected.unpushed) expect(result.unpushedLanes.map((entry) => [entry.laneId, entry.ahead])).toEqual([["lane_1", 2]]);
  });

  // A person's delete takes the lane's saved chats, after the computer is gone; "keep its chats" and a failed delete leave every one.
  it.each<[string, { keepChats?: boolean; onlyChats?: string[]; keepLane?: boolean; skipCheck?: boolean; arrange?: () => void }, { deleted: string[]; chatsKept: boolean; keepsLane?: boolean }]>([
    ["by default", {}, { deleted: ["chat_a", "chat_b", "chat_d"], chatsKept: false }],
    // A lane move: only the chats that arrived, under the computer's key and a replaced one's; the chat it left stays.
    ["after a lane move", { onlyChats: ["chat_b", "chat_d"] }, { deleted: ["chat_b", "chat_d"], chatsKept: false }],
    ["when the person keeps its chats", { keepChats: true }, { deleted: [], chatsKept: true }],
    ["when the computer's delete fails", { arrange: () => { run.mockResolvedValue({ ok: false, message: "no" }); } }, { deleted: [], chatsKept: true }],
    ["when ADE Cloud refuses a chat's delete", { arrange: () => { deleteSavedChat.mockRejectedValue(new Error("503")); } }, { deleted: [], chatsKept: true }],
    // "Delete anyway" on a computer the idle cleanup kept: only the computer goes. No check, no push; the lane and every chat stay.
    ["with Delete anyway", { keepLane: true, skipCheck: false }, { deleted: [], chatsKept: true, keepsLane: true }],
  ])("deleting a lane %s", async (_label, { keepChats, onlyChats, keepLane, skipCheck = true, arrange }, expected) => {
    arrange?.();
    const { lane, machines } = build();

    const result = await lane.deleteLane({ instanceId: INSTANCE, skipCheck, keepChats, onlyChats, keepLane });

    expect(deletedChats).toEqual(expected.deleted);
    expect(result.chatsKept).toBe(expected.chatsKept);
    const deleteCall = run.mock.calls[0]?.[0] as { action: string; keepLane?: unknown };
    expect(deleteCall.action).toBe("delete");
    expect(deleteCall.keepLane ?? null).toEqual(expected.keepsLane ? { branchRef: null } : null);
    if (expected.keepsLane) {
      expect(machines.runPushWork).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    }
    // The chats go only after the computer is gone.
    if (listSavedChats.mock.calls.length) expect(run.mock.invocationCallOrder[0]!).toBeLessThan(listSavedChats.mock.invocationCallOrder[0]!);
    if (keepChats || !result.ok) expect(listSavedChats).not.toHaveBeenCalled();
  });

  // Freeing a lane keeps its computer unless every check says the work is on GitHub.
  it.each<[string, () => void]>([
    ["the agent is busy", () => { exec.mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({ busy: true, reasons: ["agent_turn"] }), stderr: "" }); }],
    ["the busy state can't be read", () => { exec.mockRejectedValue(new Error("exec timed out")); }],
    ["the push leaves work unpushed", () => {
      pushWork = async ({ check }) => check ? { tally: { pushed: 0, failed: 0, skipped: 0, lanes: [] }, error: null }
        : { tally: { pushed: 0, failed: 0, skipped: 0, lanes: [unpushedLane()] }, error: null };
    }],
    ["work appears after the push", () => {
      pushWork = async ({ check }) => check ? { tally: { pushed: 1, failed: 0, skipped: 0, lanes: [unpushedLane()] }, error: null }
        : { tally: { pushed: 1, failed: 0, skipped: 0, lanes: [cleanLane()] }, error: null };
    }],
    ["the read after the push is unknown", () => {
      pushWork = async ({ check }) => check ? { tally: null, error: "ADE couldn't read this computer's work." }
        : { tally: { pushed: 1, failed: 0, skipped: 0, lanes: [cleanLane()] }, error: null };
    }],
  ])("a lane is not freed when %s, and its computer stays", async (_label, arrange) => {
    arrange();
    const { lane } = build();

    const result = await lane.freeLane({ instanceId: INSTANCE });

    expect(result.ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(forgetMachineConnections).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("promotes a waiting resize job immediately via promoteJobNow, forces reconnect and retries RPC liveness on reboot", async () => {
    const sleepCalls: number[] = [];
    let releaseSleep!: () => void;
    const sleep = vi.fn((ms: number) => {
      sleepCalls.push(ms);
      return new Promise<void>((resolve) => {
        if (sleepCalls.length === 1) releaseSleep = resolve;
        else resolve();
      });
    });
    const busyExec = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({ busy: true, reasons: ["agent_turn"] }), stderr: "" }));
    const connectMachine = vi.fn(async () => ({ targetId: "t-resized" }));
    let listCalls = 0;
    const listProjects = vi.fn(async () => {
      listCalls += 1;
      if (listCalls === 1) throw new Error("Socket closed while container rebooted");
      return [];
    });
    const client = {
      getInstance: vi.fn(async () => instance()),
      exec: busyExec,
      listLanesWithoutComputer: vi.fn(async () => []),
      listSavedChats,
      deleteSavedChat,
    } as unknown as CloudProvider;
    const lane = createCloudLaneLife({
      recordsDir,
      machines: {
        run,
        runPushWork: vi.fn((_id: string, options: { check: boolean }) => pushWork(options)),
        account: vi.fn(async () => ({})),
      },
      client: async () => client,
      copyDeps: {} as CloudLaneLifeDeps["copyDeps"],
      forgetMachineConnections,
      connectMachine,
      listProjects,
      emit: vi.fn(),
      changed,
      logger: {},
      laneBackups,
      now: () => 0,
      sleep,
    } as unknown as CloudLaneLifeDeps);

    const started = await lane.changeTier({ instanceId: INSTANCE, sizeId: "medium", timing: "idle" });
    await vi.waitFor(() => expect(sleepCalls).toEqual([2_000]));
    expect(lane.listJobs().find((j) => j.jobId === started.jobId)?.phase).toBe("waiting");

    // Promote wakes the idle sleep at 0 ms without waiting for `releaseSleep`.
    const promoted = await lane.promoteJobNow({ jobId: started.jobId });
    expect(promoted?.timing).toBe("now");
    expect(promoted?.phase).toBe("running");

    await vi.waitFor(() => {
      expect(lane.listJobs().find((j) => j.jobId === started.jobId)?.phase).toBe("online");
    });
    releaseSleep?.();
    expect(connectMachine).toHaveBeenCalledWith("mk_1", { forceReconnect: true });
    expect(listProjects).toHaveBeenCalledTimes(2);
  });

  it("marks running save stage skipped on cancelJob and resets save on retryJob after a failed compute resize", async () => {
    const busyExec = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify({ busy: true, reasons: ["agent_turn"] }), stderr: "" }));
    let resizeFailedOnce = false;
    run = vi.fn(async (args: { action: string }) => {
      if (args.action === "resize" && !resizeFailedOnce) {
        resizeFailedOnce = true;
        return { ok: false, blocker: null, message: "resize failed", retryLater: false };
      }
      return { ok: true, message: null };
    });
    const client = {
      getInstance: vi.fn(async () => instance()),
      exec: busyExec,
      listLanesWithoutComputer: vi.fn(async () => []),
      listSavedChats,
      deleteSavedChat,
    } as unknown as CloudProvider;
    const lane = createCloudLaneLife({
      recordsDir,
      machines: {
        run,
        runPushWork: vi.fn((_id: string, options: { check: boolean }) => pushWork(options)),
        account: vi.fn(async () => ({})),
      },
      client: async () => client,
      copyDeps: {} as CloudLaneLifeDeps["copyDeps"],
      forgetMachineConnections,
      connectMachine: vi.fn(async () => ({ targetId: "t" })),
      listProjects: vi.fn(async () => []),
      emit: vi.fn(),
      changed,
      logger: {},
      laneBackups,
      now: () => 0,
      sleep: () => new Promise<void>(() => {}),
    } as unknown as CloudLaneLifeDeps);

    // Cancel while waiting marks the running save stage skipped with endedAt.
    const waitingJob = await lane.changeTier({ instanceId: INSTANCE, sizeId: "medium", timing: "idle" });
    await vi.waitFor(() => expect(lane.listJobs().find((j) => j.jobId === waitingJob.jobId)?.phase).toBe("waiting"));
    const cancelled = await lane.cancelJob({ jobId: waitingJob.jobId });
    expect(cancelled?.phase).toBe("cancelled");
    expect(cancelled?.stages.find((s) => s.id === "save")?.status).toBe("skipped");
    expect(cancelled?.stages.find((s) => s.id === "save")?.endedAt).not.toBeNull();

    // Retry after failed compute resize resets save so prepare-stop runs fresh.
    const failedJob = await lane.changeTier({ instanceId: INSTANCE, sizeId: "medium", timing: "now" });
    await vi.waitFor(() => expect(lane.listJobs().find((j) => j.jobId === failedJob.jobId)?.phase).toBe("failed"));
    const execCountBeforeRetry = busyExec.mock.calls.length;
    await lane.retryJob({ jobId: failedJob.jobId });
    await vi.waitFor(() => expect(lane.listJobs().find((j) => j.jobId === failedJob.jobId)?.phase).toBe("online"));
    expect(busyExec.mock.calls.length).toBeGreaterThan(execCountBeforeRetry);
  });

  it("routes post-move tier_request_answer to the new computer even after gone-target redirection", async () => {
    const { cloudTierRequestChatMachineKey } = await import("../../../shared/cloudTierRequest");
    const oldPin = {
      kind: "remote" as const,
      key: "target-old:proj-1",
      targetId: "target-old",
      runtimeName: "Lane one",
      transport: "paired" as const,
      hostname: "inst_old",
      projectId: "proj-1",
      rootPath: "/home/node/repo",
      displayName: "repo",
    };

    // Case 1: goneTargets already redirected oldTargetId -> mk_new before tellRequestingChat runs.
    expect(cloudTierRequestChatMachineKey({
      pin: oldPin,
      pinMachineKey: "mk_new",
      job: { kind: "move", machineKey: "mk_new" },
      fromMachineKey: "mk_old",
    })).toBe("mk_new");

    // Case 2: oldTargetId was forgotten (pinMachineKey is null), rescued by requestedFromLaneComputer.
    expect(cloudTierRequestChatMachineKey({
      pin: oldPin,
      pinMachineKey: null,
      job: { kind: "move", machineKey: "mk_new" },
      fromMachineKey: "mk_old",
      requestedFromLaneComputer: true,
    })).toBe("mk_new");

    // Case 3: chat lived on a DIFFERENT remote computer (not the moved lane) -> stays null (uses pin directly).
    expect(cloudTierRequestChatMachineKey({
      pin: oldPin,
      pinMachineKey: "mk_other_mac",
      job: { kind: "move", machineKey: "mk_new" },
      fromMachineKey: "mk_old",
      requestedFromLaneComputer: false,
    })).toBeNull();
  });

  it("never resurrects a job cancelled while agentIdle is in flight and resolves idle", async () => {
    let finishIdleCheck!: (val: { exitCode: number; stdout: string; stderr: string }) => void;
    const execPending = vi.fn(() => new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      finishIdleCheck = resolve;
    }));
    const client = {
      getInstance: vi.fn(async () => instance()),
      exec: execPending,
      listLanesWithoutComputer: vi.fn(async () => []),
      listSavedChats,
      deleteSavedChat,
    } as unknown as CloudProvider;
    const lane = createCloudLaneLife({
      recordsDir,
      machines: {
        run,
        runPushWork: vi.fn((_id: string, options: { check: boolean }) => pushWork(options)),
        account: vi.fn(async () => ({})),
      },
      client: async () => client,
      copyDeps: {} as CloudLaneLifeDeps["copyDeps"],
      forgetMachineConnections,
      connectMachine: vi.fn(async () => ({ targetId: "t" })),
      listProjects: vi.fn(async () => []),
      emit: vi.fn(),
      changed,
      logger: {},
      laneBackups,
      now: () => 0,
      sleep: async () => undefined,
    } as unknown as CloudLaneLifeDeps);

    const started = await lane.changeTier({ instanceId: INSTANCE, sizeId: "medium", timing: "idle" });
    await vi.waitFor(() => expect(execPending).toHaveBeenCalledTimes(1));

    // Cancel while the idle check is still in flight, then resolve the check as idle.
    const cancelled = await lane.cancelJob({ jobId: started.jobId });
    expect(cancelled?.phase).toBe("cancelled");
    finishIdleCheck(IDLE_STATE);
    await Promise.resolve();
    await Promise.resolve();

    const after = lane.listJobs().find((j) => j.jobId === started.jobId);
    expect(after?.phase).toBe("cancelled");
    expect(run).not.toHaveBeenCalled();
  });
});

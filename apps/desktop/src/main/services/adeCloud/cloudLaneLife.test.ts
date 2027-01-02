import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import type { AdeCardPayload, AdeCardRead } from "../../../shared/adeCard";
import { CLOUD_LANE_BRANCH_METADATA, CLOUD_LANE_ID_METADATA, CLOUD_LANE_NAME_METADATA } from "../../../shared/cloudLaneLaunch";
import { CLOUD_LINUX_AT_REST_WORK_MESSAGE, CLOUD_MAC_AT_REST_WORK_MESSAGE, CLOUD_WORK_UNREAD_MESSAGE, type CloudLaneWorkLane } from "../../../shared/cloudLaneLife";
import { createCloudLaneLife, type CloudLaneLifeDeps } from "./cloudLaneLife";
import { CLOUD_FORMER_MACHINE_KEYS_METADATA, CLOUD_MACHINE_KEY_METADATA } from "./cloudMachines";
import { CloudProviderError, type CloudInstance, type CloudProvider } from "./cloudProvider";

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
    return { lane: createCloudLaneLife(deps), machines: deps.machines, deps };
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

    // Cancel while the idle check is still in flight, then resolve the check as idle
    // and drain multiple macrotask/microtask turns so any missing `assertActive` guard
    // would advance into `saveChats` / `phase = "running"` and fail this test.
    const cancelled = await lane.cancelJob({ jobId: started.jobId });
    expect(cancelled?.phase).toBe("cancelled");
    finishIdleCheck(IDLE_STATE);
    for (let i = 0; i < 6; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const after = lane.listJobs().find((j) => j.jobId === started.jobId);
    expect(after?.phase).toBe("cancelled");
    expect(run).not.toHaveBeenCalled();
  });

  // ADE's server moves the lane and deletes for its own moves. It says the files arrived (`finishing`) before the
  // move is over, so one it undoes after that leaves the only copy on the old computer: this app never deletes it.
  describe("a move the server undid after its copy", () => {
    const OLD = INSTANCE;
    const NEW = "inst_2";
    /** The server's moves, newest last, as `POST …/move` and `GET /cloud/moves/:id` answer them. */
    let moves: Array<Record<string, unknown>>;
    let alive: Set<string>;
    /** The server can't be reached: every read of a move fails. */
    let offline: boolean;
    const at = (patch: Record<string, unknown>) => Object.assign(moves.at(-1)!, patch);

    function app(overrides: Partial<CloudLaneLifeDeps> = {}) {
      const built = build();
      const client = {
        getInstance: vi.fn(async (id: string) => {
          if (!alive.has(id)) throw new CloudProviderError("Gone.", "not_found", 404);
          return { ...instance(), id };
        }),
        exec,
        setInstanceName: vi.fn(async () => undefined),
        startMove: vi.fn(async (_id: string, input: { moveId: string }) => {
          const same = moves.find((move) => move.moveId === input.moveId);
          if (same) return { ...same };
          moves.push({
            moveId: input.moveId, sourceInstanceId: OLD, sourceName: "Lane one", sourceMachineKey: "mk_1", targetInstanceId: NEW, targetMachineKey: "mk_2",
            to: "full", state: "making", step: "make", message: "Making it", error: null, approvalUrl: null, sourceDeleted: null, createdAt: 1, updatedAt: 1,
            cancellable: true,
          });
          return { ...moves.at(-1)! };
        }),
        readMove: vi.fn(async (moveId: string) => {
          if (offline) throw new Error("No connection.");
          return { ...moves.find((move) => move.moveId === moveId)! };
        }),
        cancelMove: vi.fn(async () => ({ ...at({ state: "cancelled", step: "end", cancellable: false, message: "The move was cancelled." }) })),
      };
      const answered: string[] = [];
      const deps = {
        ...built.deps,
        client: async () => client as unknown as CloudProvider,
        copyDeps: { client: async () => client, renameMachine: vi.fn(async () => undefined), sleep: () => new Promise((resolve) => setImmediate(resolve)) },
        chatCalls: {
          machineKeyOf: () => "mk_1",
          callAction: vi.fn(async (pin: { targetId: string }, call: { args: { outcome: string } }) => { answered.push(`${pin.targetId}:${call.args.outcome}`); }),
          resolveBinding: async (targetId: string) => ({ ...CHAT_PIN, targetId }),
        },
        connectMachine: vi.fn(async (machineKey: string) => ({ targetId: `t_${machineKey}` })),
        ...overrides,
      } as unknown as CloudLaneLifeDeps;
      const lane = createCloudLaneLife(deps);
      const job = () => lane.listJobs()[0]!;
      const until = (check: () => boolean) => vi.waitFor(() => { if (!check()) throw new Error(`Still ${JSON.stringify(job())}`); }, { interval: 1 });
      return { lane, client, job, until, answered };
    }
    const CHAT_PIN = { kind: "remote", key: "t:p", targetId: "t_chat", runtimeName: "c", transport: "paired", projectId: "p", rootPath: "/p", displayName: "app" };
    const change = { instanceId: OLD, sizeId: "large", timing: "now", requestId: "req_1", requestedByChat: "chat_1", requestedByChatPin: CHAT_PIN };
    const stopped = { state: "failed", error: "DAEX couldn't start the project.", message: "DAEX couldn't start the project." };

    beforeEach(() => {
      moves = [];
      alive = new Set([OLD, NEW]);
      offline = false;
    });

    it.each([
      ["while the app follows it", false],
      ["while the app was closed", true],
    ])("keeps the old computer, tells the chat on it, and moves again on Retry: undone %s", async (_name, closed) => {
      let open = app();
      await open.lane.changeTier(change as unknown as Parameters<typeof open.lane.changeTier>[0]);
      await open.until(() => moves.length === 1);
      at({ state: "finishing", step: "register" });
      await open.until(() => open.job().stages.find((stage) => stage.id === "copy")?.status === "done");
      if (closed) open.lane.dispose();
      at({ ...stopped, step: "undo" });
      if (!closed) {
        await open.until(() => open.job().undoing === true);
        expect(open.job().phase).toBe("running");
        await expect(open.lane.cancelJob({ jobId: open.job().jobId })).rejects.toThrow(/already stopped/);
      }
      alive.delete(NEW);
      at({ step: "end" });
      if (closed) {
        open = app();
        open.lane.load();
      }
      await open.until(() => open.job().phase === "failed" && open.answered.length === 1);
      expect(open.job()).toMatchObject({ instanceId: OLD, machineKey: "mk_1", error: stopped.error });
      expect(open.job().stages.filter((stage) => stage.status === "failed").map((stage) => stage.id)).toEqual(["copy"]);
      expect(open.job().stages.filter((stage) => stage.status === "running")).toEqual([]);
      expect(open.answered).toEqual(["t_chat:failed"]);
      // Followed, never started again in its place.
      expect(moves).toHaveLength(1);

      alive.add(NEW);
      await open.lane.retryJob({ jobId: open.job().jobId });
      await open.until(() => moves.length === 2);
      expect(open.client.startMove.mock.calls.at(-1)?.[0]).toBe(OLD);
      alive.delete(OLD);
      at({ state: "done", step: "end", sourceDeleted: true });
      await open.until(() => open.job().phase === "online");
      expect(open.job()).toMatchObject({ instanceId: NEW, machineKey: "mk_2" });
      expect(run.mock.calls.filter(([call]) => call.action === "delete")).toEqual([]);
    });

    it("goes on when the app quits, and stops only for the person's Cancel", async () => {
      const first = app();
      await first.lane.changeTier(change as unknown as Parameters<typeof first.lane.changeTier>[0]);
      await first.until(() => first.client.readMove.mock.calls.length > 0);
      first.lane.dispose();
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(first.client.cancelMove).not.toHaveBeenCalled();

      const next = app();
      next.lane.load();
      await next.until(() => next.client.readMove.mock.calls.length > 1);
      expect(moves).toHaveLength(1);
      await next.lane.cancelJob({ jobId: next.job().jobId });
      await next.until(() => next.job().phase === "cancelled");
      expect(next.client.cancelMove).toHaveBeenCalledTimes(1);
    });

    it("holds the computer, and tells the asking chat nothing, until the server has undone a cancelled move", async () => {
      // The wait for a cancel's answer never runs out: only the move itself answers it.
      const { lane, client, job, until, answered } = app({ sleep: () => new Promise<void>(() => {}) });
      client.cancelMove.mockImplementation(async () => ({ ...at({ state: "cancelled", step: "undo", cancellable: false, message: "The move was cancelled." }) }));
      await lane.changeTier(change as unknown as Parameters<typeof lane.changeTier>[0]);
      await until(() => client.readMove.mock.calls.length > 0);
      // Answered as cancelled, not as too late: the undo is what still runs.
      await lane.cancelJob({ jobId: job().jobId });
      expect(job()).toMatchObject({ phase: "running", undoing: true, endedAt: null });
      const reads = client.readMove.mock.calls.length;
      await until(() => client.readMove.mock.calls.length > reads + 1);
      expect(job().phase).toBe("running");
      expect(answered).toEqual([]);
      await expect(lane.changeTier({ ...change, sizeId: "medium" } as unknown as Parameters<typeof lane.changeTier>[0])).rejects.toThrow(/already/);

      at({ step: "end" });
      await until(() => job().phase === "cancelled" && answered.length === 1);
      expect(answered).toEqual(["t_chat:cancelled"]);
      expect(job()).toMatchObject({ instanceId: OLD, machineKey: "mk_1" });
      expect(moves).toHaveLength(1);
    });

    it("names the step it stopped at, not the new computer it had made, and goes on from there on Retry", async () => {
      const { lane, client, job, until } = app();
      const steps = () => job().stages.map((stage) => `${stage.id}:${stage.status}`);
      await lane.changeTier(change as unknown as Parameters<typeof lane.changeTier>[0]);
      await until(() => moves.length === 1);
      // Its new computer is up and the copy hasn't begun: a stop here is not the copy's.
      at({ state: "copying", step: "save", copyStarted: false, message: "Saving the chats" });
      await until(() => steps().includes("computer:done"));
      offline = true;
      await until(() => job().phase === "failed");
      expect(steps()).toEqual(expect.arrayContaining(["computer:failed", "copy:pending"]));
      offline = false;
      await lane.retryJob({ jobId: job().jobId });

      at({ state: "finishing", step: "register", saveState: "done", cancellable: false });
      await until(() => steps().includes("copy:done"));
      offline = true;
      await until(() => job().phase === "failed");
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:done", "remove:failed"]));

      // A Retry with the server still out of reach stops at the same step.
      await lane.retryJob({ jobId: job().jobId });
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:done", "remove:pending"]));
      await until(() => job().phase === "failed");
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:done", "remove:failed"]));

      // The same move, followed again: its new computer isn't made twice.
      offline = false;
      const reads = client.readMove.mock.calls.length;
      await lane.retryJob({ jobId: job().jobId });
      await until(() => client.readMove.mock.calls.length > reads + 1);
      expect(job().phase).toBe("running");
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:done"]));

      at({ ...stopped, step: "undo" });
      await until(() => job().undoing === true);
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:running"]));
      at({ step: "end" });
      await until(() => job().phase === "failed");
      expect(steps()).toEqual(expect.arrayContaining(["computer:done", "copy:failed"]));
      expect(job().stages.filter((stage) => stage.status === "running" || (stage.id === "computer" && !stage.endedAt))).toEqual([]);
    });

    // The chats went on where they were since the first save: a copy without a new one would lose what they did.
    it("waits for the agent and saves again when a Retry finds the move it lost sight of undone", async () => {
      let busy = false;
      exec.mockImplementation(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return { ...IDLE_STATE, stdout: JSON.stringify({ busy, reasons: busy ? ["turn"] : [] }) };
      });
      const { lane, client, job, until } = app();
      const statusOf = (id: string) => job().stages.find((stage) => stage.id === id)?.status;
      await lane.changeTier({ ...change, timing: "idle" } as unknown as Parameters<typeof lane.changeTier>[0]);
      await until(() => moves.length === 1);
      at({ state: "finishing", step: "register", saveState: "done", cancellable: false });
      await until(() => statusOf("copy") === "done" && statusOf("save") === "done");
      offline = true;
      await until(() => job().phase === "failed");

      // Undone meanwhile, and the agent works on the old computer again.
      at({ ...stopped, step: "end" });
      offline = false;
      busy = true;
      await lane.retryJob({ jobId: job().jobId });
      await until(() => job().phase === "waiting");
      expect(moves).toHaveLength(1);
      expect(job()).toMatchObject({ instanceId: OLD, machineKey: "mk_1" });
      expect([statusOf("computer"), statusOf("copy")]).toEqual(["pending", "pending"]);

      busy = false;
      await until(() => moves.length === 2 && job().phase === "running");
      expect(client.startMove.mock.calls.at(-1)).toEqual([OLD, expect.not.objectContaining({ save: false })]);
      expect([statusOf("save"), statusOf("computer"), statusOf("copy")]).toEqual(["running", "running", "pending"]);
      // Nothing is copied yet, so it can still be cancelled.
      await lane.cancelJob({ jobId: job().jobId });
      await until(() => job().phase === "cancelled");
      expect(client.cancelMove).toHaveBeenCalledTimes(1);
    });

    // The same for a move this app runs itself, where the server can't: the old computer worked on after it stopped.
    it("saves again on the Retry of a move run from here", async () => {
      let saves = 0;
      exec.mockImplementation(async (_id: string, command: string) => {
        if (command.includes("prepare-stop")) saves += 1;
        else throw new Error("The old computer stopped answering.");
        return IDLE_STATE;
      });
      const { lane, client, job, until } = app();
      client.startMove.mockRejectedValue(new CloudProviderError("Not here yet.", "server_move_unavailable", 409));
      await lane.changeTier(change as unknown as Parameters<typeof lane.changeTier>[0]);
      for (const tries of [1, 2]) {
        await until(() => job().phase === "failed" && client.startMove.mock.calls.length === tries);
        expect(job().stages.find((stage) => stage.id === "save")?.status).toBe("done");
        expect(saves).toBe(tries);
        if (tries === 1) await lane.retryJob({ jobId: job().jobId });
      }
    });

    it("goes on from the new computer when the move ended well while the app was closed", async () => {
      const before = app();
      await before.lane.changeTier(change as unknown as Parameters<typeof before.lane.changeTier>[0]);
      await before.until(() => moves.length === 1);
      at({ state: "finishing", step: "register" });
      await before.until(() => before.job().stages.find((stage) => stage.id === "copy")?.status === "done");
      before.lane.dispose();
      alive.delete(OLD);
      at({ state: "done", step: "end", sourceDeleted: true });
      const after = app();
      after.lane.load();
      await after.until(() => after.job().phase === "online");
      expect(after.job()).toMatchObject({ instanceId: NEW, machineKey: "mk_2" });
      expect(moves).toHaveLength(1);
    });
  });
});

describe("a size an agent asks for", () => {
  // What the person says yes to is what is made and paid for, also in an app that knows only the four tiers.
  it("asks for a size with no tier by its own id, and never offers a retry once the old computer is gone", async () => {
    const { buildCloudTierRequestActions } = await import("./cloudTierRequestActions");
    const { cloudTierRequestAnswerOfCard, cloudTierRequestReportArgs, cloudTierRequestOfCard } = await import("../../../shared/cloudTierRequest");
    const transcript = new Map<string, AdeCardRead>();
    const told: string[] = [];
    const box = { instanceId: "inst_1", name: "lane box", type: "box", shapeId: "2x4", state: "running", lane: { laneName: "Fix login" } };
    const offered = cloudCatalog({ pro: true, max: true });
    const catalog = { ...offered, sizes: offered.sizes.map((size) => ({ ...size, offered: size.id !== "vm-2x4" && size.id !== "vm-4x32" })) };
    const { actions } = buildCloudTierRequestActions({
      resolveMachine: async () => ({
        box,
        all: { state: "ok", machines: [box], account: { hours: { state: "none" }, catalog } },
      }) as unknown as Awaited<ReturnType<Parameters<typeof buildCloudTierRequestActions>[0]["resolveMachine"]>>,
      logger: {},
      approvals: {
        requestChatInput: async () => ({ decision: "decline", answers: {} }),
        permissionLevel: () => null,
        isAutomationRun: async () => false,
        runsInAutomation: async () => false,
        notice: () => undefined,
        readCards: async () => [...transcript.values()],
        postCard: async (_chatId, card) => { transcript.set(card.cardId, { card, personWroteSince: false }); },
        tellAgent: async (_chatId, message) => { told.push(message); },
      },
    });
    const ask = (size: string) => actions.tier_request({ size, reason: "Ran out of memory", approval: { by: "agent", chatSessionId: "chat_1" } });
    const cards = () => [...transcript.values()].map(({ card }) => card);

    const small = await ask("full-8gb");
    expect(cloudTierRequestOfCard(cards()[0]!, "chat_1")?.toSizeId).toBe("vm-2x8");
    // An older app reads the size from this row alone: a tier here would be the size it makes.
    expect(cards()[0]!.rows?.find((row) => row.key === "tier_request_size")?.detail).toBe("vm-2x8");

    // Large is the tier nearest to it, and another request all the same.
    const large = await ask("large");
    expect(large.requestId).not.toBe(small.requestId);
    expect(cards().filter((card) => !cloudTierRequestAnswerOfCard(card)).map((card) => cloudTierRequestOfCard(card, "chat_1")?.toSizeId)).toEqual(["large"]);

    const ended = { phase: "failed", timing: "now", error: "The copy stopped." } as const;
    const request = { requestId: large.requestId, chatSessionId: "chat_1" };
    await actions.tier_request_answer(cloudTierRequestReportArgs(ended, request));
    expect(told.at(-1)).toContain("can retry it");
    const again = await ask("xlarge");
    const end = (job: Parameters<typeof cloudTierRequestReportArgs>[0], { requestId } = again) => actions.tier_request_answer(cloudTierRequestReportArgs(job, { ...request, requestId }));
    // An older app calls it failed while the server still undoes it. That holds back nothing, and undoes nothing said later.
    await end(ended);
    await end({ ...ended, keptTarget: { instanceId: "inst_2", machineKey: null } });
    expect(told.at(-1)).toContain("nothing to retry");
    expect(told.at(-1)).not.toContain("can retry it");
    expect(told).toHaveLength(3);
    await end(ended);
    expect(told).toHaveLength(3);
    expect(cards().at(-1)!.rows?.map((row) => row.key)).toContain("tier_request_kept_target"); // The iPhone app reads this key.
    expect(cloudTierRequestAnswerOfCard(cards().at(-1)!)).toMatchObject({ outcome: "failed", keptTarget: true });

    // An older command's word: Large was 4 CPU and 16 GB of the computer's own kind. And a Mac has no Linux size to ask for.
    const older = await actions.tier_request({ shape: "large", reason: "Ran out of memory", approval: { by: "agent", chatSessionId: "chat_1" } });
    expect(cloudTierRequestOfCard(cards().at(-1)!, "chat_1")?.toSizeId).toBe("c-4x16");
    // They kept the size while its move ran: a plain stop says nothing more, but an old computer that is gone is told.
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: older.requestId, answer: "dismiss" });
    await end(ended, older);
    expect(told).toHaveLength(4);
    await end({ ...ended, keptTarget: { instanceId: "inst_2", machineKey: null } }, older);
    expect(told).toHaveLength(5);
    expect(told.at(-1)).toContain("nothing to retry");
    Object.assign(box, { type: "mac", os: "mac" });
    await expect(ask("large")).rejects.toThrow(/Mac/);
  });

  it("skips queueing a late post-resize online wake when the user already resumed the chat", async () => {
    const { buildCloudTierRequestActions } = await import("./cloudTierRequestActions");
    const { buildCloudTierRequestCard, cloudTierRequestToldOfCard } = await import("../../../shared/cloudTierRequest");
    const requestId = "req_late_wake";
    const asked = { instanceId: "inst_1", computerName: "DAEX Cloud Approval Flow", fromSizeId: "medium", toSizeId: "xlarge", toLabel: "X-Large", reason: "Needs more memory", chatSessionId: "chat_1" } as const;
    const specs = { from: "Medium", rate: "2×" };
    let storedCard = buildCloudTierRequestCard({ ...asked, requestId, ownComputer: true }, specs);
    // What the card says was told while the agent is being told: a crash then must leave it untold.
    const saidToldMeanwhile: Array<string | null> = [];
    let writesMeanwhile = false;
    let personWroteSince = false;
    const tellAgent = vi.fn(async () => {
      saidToldMeanwhile.push(cloudTierRequestToldOfCard(storedCard));
      personWroteSince = writesMeanwhile;
    });
    const notices: string[] = [];
    const notes: string[] = [];
    const { actions } = buildCloudTierRequestActions({
      resolveMachine: async () => { throw new Error("unused"); },
      logger: {},
      approvals: {
        requestChatInput: async () => ({ decision: "decline", answers: {} }),
        permissionLevel: () => null,
        isAutomationRun: async () => false,
        runsInAutomation: async () => false,
        notice: (_id, message) => { notices.push(message); },
        noteForNextTurn: vi.fn(async (_id: string, note: string) => { notes.push(note); }).mockRejectedValueOnce(new Error("The chat can't be reached.")),
        readCards: async () => [{ card: storedCard, personWroteSince }],
        postCard: async (_id, card) => { storedCard = card; personWroteSince = false; },
        tellAgent,
        chatResumedSince: async () => true,
      },
    });

    // A note that the chat didn't take fails, and the next report tells it.
    const report = () => actions.tier_request_answer({ chatSessionId: "chat_1", requestId, answer: "idle", outcome: "online" });
    await expect(report()).rejects.toThrow(/reached/);
    expect(cloudTierRequestToldOfCard(storedCard)).toBeNull();
    await expect(report()).resolves.toEqual({ answered: true, toldAgent: true });
    await expect(report()).resolves.toEqual({ answered: true, toldAgent: false });
    expect(tellAgent).not.toHaveBeenCalled();
    expect(cloudTierRequestToldOfCard(storedCard)).toBe("idle:online");
    expect(notices).toEqual(["DAEX Cloud Approval Flow now runs at X-Large."]);
    // The notice is the person's: the agent learns it with its next message.
    expect(notes).toEqual([expect.stringContaining("X-Large")]);

    // Another computer's change: what the person wrote here meanwhile says nothing about its end.
    storedCard = buildCloudTierRequestCard({ ...asked, requestId: "req_normal_wake" }, specs);
    const woke = await actions.tier_request_answer({
      chatSessionId: "chat_1",
      requestId: "req_normal_wake",
      answer: "idle",
      outcome: "online",
    });
    expect(woke).toEqual({ answered: true, toldAgent: true });
    expect(tellAgent).toHaveBeenCalledTimes(1);
    expect(saidToldMeanwhile).toEqual([null]);
    expect(cloudTierRequestToldOfCard(storedCard)).toBe("idle:online");

    // Two screens keep the size while the person writes: the agent is told once, and what they wrote stays the newest.
    storedCard = buildCloudTierRequestCard({ ...asked, requestId: "req_two_screens" }, specs);
    writesMeanwhile = true;
    const keep = () => actions.tier_request_answer({ chatSessionId: "chat_1", requestId: "req_two_screens", answer: "dismiss" });
    await expect(Promise.all([keep(), keep()])).resolves.toEqual([{ answered: true, toldAgent: true }, { answered: true, toldAgent: false }]);
    expect(tellAgent).toHaveBeenCalledTimes(2);
    expect(personWroteSince).toBe(true);
  });

  it("keeps one open size request per computer, and lets one answer end them all", async () => {
    const { buildCloudTierRequestActions } = await import("./cloudTierRequestActions");
    const { buildCloudTierRequestCard, cloudTierRequestAnswerOfCard, cloudTierRequestCardId } = await import("../../../shared/cloudTierRequest");
    // The chat's transcript: each card's newest emit, in the order first posted.
    const transcript = new Map<string, AdeCardRead>();
    const postCard = async (_chatId: string, card: AdeCardPayload) => {
      await Promise.resolve();
      transcript.set(card.cardId, { card: { ...card, updatedAt: new Date().toISOString() }, personWroteSince: false });
    };
    const told: string[] = [];
    const box = { instanceId: "inst_1", name: "lane box", type: "box", shapeId: "2x4", state: "running", lane: { laneName: "Fix login" } };
    const { actions } = buildCloudTierRequestActions({
      resolveMachine: async () => ({
        box,
        all: { state: "ok", machines: [box], account: { hours: { state: "none" }, catalog: cloudCatalog({ pro: true, max: true }) } },
      }) as unknown as Awaited<ReturnType<Parameters<typeof buildCloudTierRequestActions>[0]["resolveMachine"]>>,
      logger: {},
      approvals: {
        requestChatInput: async () => ({ decision: "decline", answers: {} }),
        permissionLevel: () => null,
        isAutomationRun: async () => false,
        runsInAutomation: async () => false,
        notice: () => undefined,
        readCards: async () => [...transcript.values()],
        postCard,
        tellAgent: async (_chatId, message) => {
          await whileTelling?.();
          if (chatUnreachable) throw new Error("The chat can't be reached.");
          told.push(message);
        },
      },
    });
    let chatUnreachable = false;
    let whileTelling: (() => Promise<unknown>) | null = null;
    const open = () => [...transcript.values()].filter(({ card }) => !cloudTierRequestAnswerOfCard(card)).map(({ card }) => card.cardId);
    const ask = (size: string, reason = "Ran out of memory") => actions.tier_request({ size, reason, approval: { by: "agent", chatSessionId: "chat_1" } });

    // Two at once, and a later one with another reason: one card, which says the newest reason.
    const [first, second] = await Promise.all([ask("large"), ask("large")]);
    const again = await ask("large", "The tests need more");
    expect([second.requestId, again.requestId]).toEqual([first.requestId, first.requestId]);
    expect(transcript.size).toBe(1);
    expect(JSON.stringify([...transcript.values()])).toContain("The tests need more");

    // Another size replaces it, and a late report about the old one leaves the new one open.
    const bigger = await ask("xlarge");
    expect(open()).toEqual([cloudTierRequestCardId(bigger.requestId)]);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: first.requestId, answer: "now", outcome: "failed" });
    expect(open()).toEqual([cloudTierRequestCardId(bigger.requestId)]);
    told.length = 0;

    // One no closes every open card, and the agent hears it once. A change that stops after it changes nothing.
    const leftOpen = buildCloudTierRequestCard(
      { requestId: "req_older", instanceId: "inst_1", computerName: "Fix login", fromSizeId: null, toSizeId: "xlarge", toLabel: "X-Large", reason: "Older", chatSessionId: "chat_1" },
      { from: null, rate: null },
    );
    const answered = [...transcript];
    transcript.clear();
    await postCard("chat_1", leftOpen);
    for (const [cardId, read] of answered) transcript.set(cardId, read);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: bigger.requestId, answer: "dismiss" });
    expect(open()).toEqual([]);
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: "req_older", answer: "dismiss" });
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: bigger.requestId, answer: "idle", outcome: "failed" });
    expect(told).toHaveLength(1);

    // The no stands for a repeat until the person writes in the chat again, also over a card an older DAEX left open behind it.
    await postCard("chat_1", leftOpen);
    await expect(ask("xlarge")).resolves.toMatchObject({ requested: false, requestId: bigger.requestId, message: told[0] });
    expect(open()).toEqual([]);
    for (const read of transcript.values()) read.personWroteSince = true;
    let last = await ask("xlarge");
    expect(last.requested).toBe(true);
    expect(open()).toEqual([cloudTierRequestCardId(last.requestId)]);

    // A no the agent never heard asks again. After a yes, a no from a screen that still shows the card changes nothing.
    const answerLast = (answer: string) => actions.tier_request_answer({ chatSessionId: "chat_1", requestId: last.requestId, answer });
    chatUnreachable = true;
    await expect(answerLast("dismiss")).rejects.toThrow(/reached/);
    expect(open()).toEqual([cloudTierRequestCardId(last.requestId)]);

    // The agent asks while that no is on its way. For the same size it hears the no, so the no stands; for another one, the new card alone is open.
    let repeated: Promise<unknown> | null = null;
    whileTelling = async () => { repeated = ask("xlarge"); };
    await expect(answerLast("dismiss")).resolves.toEqual({ answered: true, toldAgent: true });
    await expect(repeated).resolves.toMatchObject({ requested: false });
    expect(open()).toEqual([]);
    for (const read of transcript.values()) read.personWroteSince = true;
    const old = await ask("xlarge");
    let replacedBy = "";
    whileTelling = async () => { replacedBy = (await ask("large")).requestId; };
    await expect(actions.tier_request_answer({ chatSessionId: "chat_1", requestId: old.requestId, answer: "dismiss" })).rejects.toThrow(/reached/);
    expect(open()).toEqual([cloudTierRequestCardId(replacedBy)]);
    whileTelling = null;
    chatUnreachable = false;
    await actions.tier_request_answer({ chatSessionId: "chat_1", requestId: replacedBy, answer: "dismiss" });
    told.length = 1;
    last = await ask("xlarge");
    await answerLast("now");
    await expect(answerLast("dismiss")).resolves.toEqual({ answered: true, toldAgent: false });
    expect(cloudTierRequestAnswerOfCard(transcript.get(cloudTierRequestCardId(last.requestId))!.card)).toMatchObject({ answer: "now" });
    expect(told).toHaveLength(1);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudMachine, CloudMachineActionArgs, CloudMachineActionResult, CloudMachinesResult } from "../../../shared/adeCloud";
import {
  createCloudRunnerReleaser,
  type CloudRunnerAccessState,
  type CloudRunnerReleaseMachines,
} from "./cloudRunnerRelease";
import { createScheduledWorkDb, createService, readPersistedChatState, writePersistedChatState } from "../chat/agentChatService.testHarness";

const tmpDirs: string[] = [];

function makeTempFile(name = "runner-releases.json"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-runner-release-"));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

function makeRunner(overrides: Partial<CloudMachine> & { instanceId: string; runnerChatId: string }): CloudMachine {
  return {
    name: "DAEX Cloud Mac",
    type: "vm",
    os: "mac",
    resources: null,
    shapeId: null,
    region: null,
    hoursRate: 5,
    pastDue: false,
    status: "running",
    state: "running",
    machineKey: `mk_${overrides.instanceId}`,
    failure: null,
    createdAtMs: null,
    sleep: { state: "auto" },
    diskFull: null,
    ...overrides,
  };
}

function makeOkList(machines: CloudMachine[]): CloudMachinesResult {
  return {
    state: "ok",
    machines,
    instanceCount: machines.length,
    runningCount: machines.filter((m) => m.state === "running").length,
    account: null,
    message: null,
  };
}

function createFakeClock(startMs = 1_700_000_000_000) {
  let currentMs = startMs;
  const scheduled: Array<{ id: number; at: number; fn: () => void; unrefed: boolean }> = [];
  let nextId = 1;
  return {
    now: () => currentMs,
    scheduled,
    setTimeout: ((fn: () => void, delayMs = 0) => {
      const id = nextId++;
      const handle = {
        id,
        unref() {
          entry.unrefed = true;
          return handle;
        },
      };
      const entry = { id, at: currentMs + Math.max(0, Number(delayMs) || 0), fn, unrefed: false };
      scheduled.push(entry);
      return handle as unknown as ReturnType<typeof globalThis.setTimeout>;
    }) as typeof globalThis.setTimeout,
    clearTimeout: ((handle: unknown) => {
      const id = (handle as { id?: number } | null)?.id;
      const idx = scheduled.findIndex((item) => item.id === id);
      if (idx >= 0) scheduled.splice(idx, 1);
    }) as typeof globalThis.clearTimeout,
    advance(ms: number) {
      currentMs += ms;
      const due = scheduled.filter((item) => item.at <= currentMs).sort((a, b) => a.at - b.at);
      for (const item of due) {
        const idx = scheduled.indexOf(item);
        if (idx >= 0) scheduled.splice(idx, 1);
        item.fn();
      }
    },
  };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("createCloudRunnerReleaser", () => {
  it("deletes borrowed runners on chat delete, catches late-created runners until settleUntil, and cleans up disk state", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let boxes: CloudMachine[] = [
      makeRunner({ instanceId: "mac_1", runnerChatId: "chat_1" }),
      makeRunner({ instanceId: "lin_other", os: "linux", runnerChatId: "chat_other" }),
    ];
    const actions: CloudMachineActionArgs[] = [];
    const machines: CloudRunnerReleaseMachines = {
      list: vi.fn(async () => makeOkList(boxes)),
      run: vi.fn(async (args): Promise<CloudMachineActionResult> => {
        actions.push(args);
        if (args.action === "delete") {
          boxes = boxes.filter((box) => box.instanceId !== args.instanceId);
        }
        return { ok: true, blocker: null, message: "Deleted" };
      }),
    };

    const releaser = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => "ready",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 60_000,
      initialRetryMs: 10_000,
      maxRetryMs: 30_000,
    });

    releaser.chatEnded({ sessionId: "chat_1", ended: "deleted" });
    expect(releaser.isChatEnded("chat_1")).toBe(true);
    expect(clock.scheduled.every((entry) => entry.unrefed)).toBe(true);

    await releaser.flush();
    expect(actions).toEqual([
      { action: "delete", instanceId: "mac_1", machineKey: "mk_mac_1", who: "chat chat_1" },
    ]);
    // Still persisted inside launch settle window in case a second runner was mid-launch.
    expect(fs.existsSync(filePath)).toBe(true);

    // Simulate a late-finishing launch for the same deleted chat appearing before settleUntil.
    boxes.push(makeRunner({ instanceId: "lin_late", os: "linux", runnerChatId: "chat_1" }));
    clock.advance(10_000);
    await releaser.flush();
    expect(actions.map((a) => a.instanceId)).toEqual(["mac_1", "lin_late"]);

    // Advance past settleUntil; clean read with no matching runner clears the durable queue.
    clock.advance(60_000);
    await releaser.flush();
    expect(fs.existsSync(filePath)).toBe(false);
    // Unrelated chat's runner stays untouched.
    expect(boxes.map((b) => b.instanceId)).toEqual(["lin_other"]);
    releaser.dispose();
  });

  it("sleeps awake/starting borrowed runners on archive without deleting or persisting", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    const actions: CloudMachineActionArgs[] = [];
    const machines: CloudRunnerReleaseMachines = {
      list: vi.fn(async () => makeOkList([
        makeRunner({ instanceId: "mac_awake", runnerChatId: "chat_arch", state: "running" }),
        makeRunner({ instanceId: "lin_asleep", os: "linux", runnerChatId: "chat_arch", state: "asleep", status: "sleeping" }),
        makeRunner({ instanceId: "mac_other", runnerChatId: "chat_other", state: "running" }),
      ])),
      run: vi.fn(async (args): Promise<CloudMachineActionResult> => {
        actions.push(args);
        return { ok: true, blocker: null, message: "Asleep" };
      }),
    };

    const releaser = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => "ready",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    releaser.chatEnded({ sessionId: "chat_arch", ended: "archived" });
    expect(releaser.isChatEnded("chat_arch")).toBe(false);
    await releaser.flush();
    expect(actions).toEqual([{ action: "sleep", instanceId: "mac_awake" }]);
    expect(fs.existsSync(filePath)).toBe(false);
    releaser.dispose();
  });

  it("persists deletes while offline, isolates accounts, and deletes after restart once online", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let online = false;
    let signedInAccount: string | null = "https://api.example|user_a";
    let boxes: CloudMachine[] = [makeRunner({ instanceId: "mac_offline", runnerChatId: "chat_off" })];
    const deleted: string[] = [];

    const makeMachines = (): CloudRunnerReleaseMachines => ({
      list: vi.fn(async (): Promise<CloudMachinesResult> => (online
        ? makeOkList(boxes)
        : { state: "unreachable", machines: [], instanceCount: null, runningCount: null, account: null, message: "offline" })),
      run: vi.fn(async (args): Promise<CloudMachineActionResult> => {
        if (args.action === "delete") {
          deleted.push(args.instanceId);
          boxes = boxes.filter((b) => b.instanceId !== args.instanceId);
        }
        return { ok: true, blocker: null, message: "Deleted" };
      }),
    });

    const first = createCloudRunnerReleaser({
      filePath,
      accountId: () => signedInAccount,
      machines: makeMachines,
      accessState: async (): Promise<CloudRunnerAccessState> => (online ? "ready" : "unreadable"),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 30_000,
      initialRetryMs: 10_000,
    });

    first.chatEnded({ sessionId: "chat_off", ended: "deleted" });
    await first.flush();
    expect(deleted).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(true);
    first.dispose();

    // Restart later while online as a DIFFERENT account: must NOT touch user_a's entry.
    online = true;
    signedInAccount = "https://api.example|user_b";
    clock.advance(60_000);
    const second = createCloudRunnerReleaser({
      filePath,
      accountId: () => signedInAccount,
      machines: makeMachines,
      accessState: async () => "ready",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 30_000,
      initialRetryMs: 10_000,
    });
    second.start();
    await second.flush();
    expect(deleted).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(true);

    // Switch back to user_a and kick: pending delete runs and clears the file.
    signedInAccount = "https://api.example|user_a";
    second.kick();
    await second.flush();
    expect(deleted).toEqual(["mac_offline"]);
    expect(fs.existsSync(filePath)).toBe(false);
    second.dispose();
  });

  it("does not delete a runner if the chat is reopened before the retry runs", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let online = false;
    const deleted: string[] = [];
    const machines: CloudRunnerReleaseMachines = {
      list: vi.fn(async () => makeOkList([makeRunner({ instanceId: "mac_reopen", runnerChatId: "chat_reopen" })])),
      run: vi.fn(async (args): Promise<CloudMachineActionResult> => {
        if (args.action === "delete") deleted.push(args.instanceId);
        return { ok: true, blocker: null, message: "Deleted" };
      }),
    };

    const releaser = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => (online ? "ready" : "unreadable"),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 30_000,
      initialRetryMs: 10_000,
    });

    releaser.chatEnded({ sessionId: "chat_reopen", ended: "deleted" });
    await releaser.flush();
    expect(releaser.isChatEnded("chat_reopen")).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);

    // Reopen from Recently deleted before connectivity returns.
    releaser.chatReopened("chat_reopen");
    expect(releaser.isChatEnded("chat_reopen")).toBe(false);
    expect(fs.existsSync(filePath)).toBe(false);

    online = true;
    clock.advance(60_000);
    await releaser.flush();
    expect(deleted).toEqual([]);
    expect(machines.list).not.toHaveBeenCalled();
    releaser.dispose();
  });

  it("is a quiet no-op when signed out or without DAEX Cloud access, and tolerates a corrupt file", async () => {
    const filePath = makeTempFile();
    fs.writeFileSync(filePath, "{broken json", "utf8");
    const clock = createFakeClock();
    const warn = vi.fn();
    const list = vi.fn(async () => makeOkList([]));
    const machines: CloudRunnerReleaseMachines = {
      list,
      run: vi.fn(async () => ({ ok: true, blocker: null, message: "ok" })),
    };

    // Corrupt file on start logs once and does not throw.
    let account: string | null = null;
    const signedOut = createCloudRunnerReleaser({
      filePath,
      accountId: () => account,
      machines: () => machines,
      accessState: async () => "no_access",
      logger: { warn },
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    signedOut.start();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockClear();

    // Signed out: no network, no warnings.
    signedOut.chatEnded({ sessionId: "c_out", ended: "deleted" });
    signedOut.chatEnded({ sessionId: "c_out_2", ended: "archived" });
    await signedOut.flush();
    expect(list).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    // Signed in without DAEX Cloud (`no_access`): drops quietly with no warnings.
    account = "https://api.example|no_cloud";
    signedOut.chatEnded({ sessionId: "c_nocloud", ended: "deleted" });
    await signedOut.flush();
    expect(list).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(fs.existsSync(filePath)).toBe(false);
    signedOut.dispose();
  });

  it("releases runners on normal chat/lane end (including archived chats & CLIs) while sparing moved-away chats", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    const actions: CloudMachineActionArgs[] = [];
    const boxes: CloudMachine[] = [];
    const machines: CloudRunnerReleaseMachines = {
      list: vi.fn(async () => makeOkList(boxes)),
      run: vi.fn(async (args): Promise<CloudMachineActionResult> => {
        actions.push(args);
        if (args.action === "delete") {
          const idx = boxes.findIndex((b) => b.instanceId === args.instanceId);
          if (idx >= 0) boxes.splice(idx, 1);
        }
        return { ok: true, blocker: null, message: "ok" };
      }),
    };
    const releaser = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => "ready",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 0,
    });

    const { db } = createScheduledWorkDb();
    const { service, sessionService } = createService({
      db,
      onCloudRunnerChatEnded: (event: { sessionId: string; ended: "archived" | "deleted" }) => releaser.chatEnded(event),
      onCloudRunnerChatReopened: (sessionId: string) => releaser.chatReopened(sessionId),
    });

    // 1. Normal chat (no remoteWork entries): delete releases its borrowed runner.
    const normal = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    boxes.push(makeRunner({ instanceId: "mac_normal", runnerChatId: normal.id }));
    await service.deleteSession({ sessionId: normal.id });
    await releaser.flush();
    expect(actions).toEqual([
      { action: "delete", instanceId: "mac_normal", machineKey: "mk_mac_normal", who: `chat ${normal.id}` },
    ]);
    actions.length = 0;

    // 2. Moved-away chat: deleting it locally must NOT delete its borrowed runner.
    const moved = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    boxes.push(makeRunner({ instanceId: "mac_moved", runnerChatId: moved.id }));
    db.setJson(`agent-chat-cross-machine-move:v1:${moved.id}`, {
      record: {
        handoffId: "handoff-1",
        state: "continued",
        targetMachineKey: "mk_dest",
        targetMachineName: "Mac Studio",
        targetSessionId: "dest-chat-1",
      },
      request: { targetMachineKey: "mk_dest" },
    });
    await service.deleteSession({ sessionId: moved.id });
    await releaser.flush();
    expect(actions).toEqual([]);
    expect(releaser.isChatEnded(moved.id)).toBe(false);

    // 3. Lane collection reaches active + archived chats + tracked CLIs, and skips moved-away chats.
    const activeChat = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const archivedChat = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    await service.archiveSession({ sessionId: archivedChat.id });
    const movedInLane = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    db.setJson(`agent-chat-cross-machine-move:v1:${movedInLane.id}`, {
      record: {
        handoffId: "handoff-2",
        state: "sending",
        targetMachineKey: "mk_dest",
        targetMachineName: "Mac Studio",
        targetSessionId: "dest-chat-2",
      },
      request: { targetMachineKey: "mk_dest" },
    });
    sessionService.create({
      sessionId: "cli-in-lane",
      laneId: "lane-1",
      ptyId: null,
      tracked: true,
      title: "Claude Code",
      startedAt: new Date().toISOString(),
      transcriptPath: "",
      toolType: "claude",
    });

    const collected = service.collectLaneCloudRunnerSessionIds("lane-1");
    expect(collected).toContain(activeChat.id);
    expect(collected).toContain(archivedChat.id);
    expect(collected).toContain("cli-in-lane");
    expect(collected).not.toContain(movedInLane.id);

    // 4. Ending a side chat releases any borrowed runner it owned.
    const sideParent = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    const sideChat = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    await service.dispose({ sessionId: sideChat.id });
    const sideState = readPersistedChatState(sideChat.id) ?? {};
    writePersistedChatState(sideChat.id, { ...sideState, sideChatParentSessionId: sideParent.id });
    boxes.push(makeRunner({ instanceId: "mac_side", runnerChatId: sideChat.id }));
    actions.length = 0;
    const endedSide = await service.endSideChat({ sessionId: sideChat.id });
    expect(endedSide.endedSessionId).toBe(sideChat.id);
    await releaser.flush();
    expect(actions).toEqual([
      { action: "delete", instanceId: "mac_side", machineKey: "mk_mac_side", who: `chat ${sideChat.id}` },
    ]);

    await service.disposeAll();
    releaser.dispose();
  });
});

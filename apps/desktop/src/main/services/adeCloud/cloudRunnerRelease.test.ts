import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudMachine, CloudMachineActionArgs, CloudMachineActionResult, CloudMachinesResult } from "../../../shared/adeCloud";
import type { CloudAccessState } from "../providerLogins/providerLoginSyncShared";
import {
  createCloudRunnerReleaser,
  type CloudRunnerReleaseMachines,
} from "./cloudRunnerRelease";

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
  it("only sleeps an archived chat's runners, and deletes a deleted chat's until its last possible launch settled", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let boxes: CloudMachine[] = [
      makeRunner({ instanceId: "mac_1", runnerChatId: "chat_1" }),
      makeRunner({ instanceId: "lin_asleep", os: "linux", runnerChatId: "chat_1", state: "asleep", status: "sleeping" }),
      makeRunner({ instanceId: "lin_other", os: "linux", runnerChatId: "chat_other" }),
    ];
    const actions: CloudMachineActionArgs[] = [];
    const machines: CloudRunnerReleaseMachines = {
      runnerChatsArchived: async () => {},
      moveRunnerChat: async () => ({ ok: true, moved: 0 }),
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

    releaser.chatsEnded({ sessionIds: ["chat_1"], ended: "archived" });
    await releaser.flush();
    expect(actions).toEqual([{ action: "sleep", instanceId: "mac_1" }]);
    expect(releaser.isChatEnded("chat_1")).toBe(false);
    expect(fs.existsSync(filePath)).toBe(false);
    actions.length = 0;

    releaser.chatsEnded({ sessionIds: ["chat_1"], ended: "deleted" });
    expect(releaser.isChatEnded("chat_1")).toBe(true);
    expect(clock.scheduled.every((entry) => entry.unrefed)).toBe(true);

    await releaser.flush();
    expect(actions).toEqual([
      { action: "delete", instanceId: "mac_1", machineKey: "mk_mac_1", who: "chat chat_1" },
      { action: "delete", instanceId: "lin_asleep", machineKey: "mk_lin_asleep", who: "chat chat_1" },
    ]);
    // Still persisted inside launch settle window in case a second runner was mid-launch.
    expect(fs.existsSync(filePath)).toBe(true);

    // Simulate a late-finishing launch for the same deleted chat appearing before settleUntil.
    boxes.push(makeRunner({ instanceId: "lin_late", os: "linux", runnerChatId: "chat_1" }));
    clock.advance(10_000);
    await releaser.flush();
    expect(actions.map((a) => a.instanceId)).toEqual(["mac_1", "lin_asleep", "lin_late"]);

    // Advance past settleUntil; clean read with no matching runner clears the durable queue.
    clock.advance(60_000);
    await releaser.flush();
    expect(fs.existsSync(filePath)).toBe(false);
    // Unrelated chat's runner stays untouched.
    expect(boxes.map((b) => b.instanceId)).toEqual(["lin_other"]);
    releaser.dispose();
  });

  it("keeps deletes while offline or without DAEX Cloud access, isolates accounts, and deletes after a restart", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let online = false;
    let access: CloudAccessState = "no_access";
    let signedInAccount: string | null = "https://api.example|user_a";
    let boxes: CloudMachine[] = [makeRunner({ instanceId: "mac_offline", runnerChatId: "chat_off" })];
    const deleted: string[] = [];
    const refusedMoves = new Set<string>();

    const makeMachines = (): CloudRunnerReleaseMachines => ({
      runnerChatsArchived: async () => {},
      moveRunnerChat: async ({ fromChatId, toChatId }) => {
        // The server refuses a move onto the same id.
        if (!online || refusedMoves.has(fromChatId) || fromChatId === toChatId) throw new Error("not now");
        const mine = boxes.filter((box) => box.runnerChatId === fromChatId);
        for (const box of mine) box.runnerChatId = toChatId;
        return { ok: true, moved: mine.length };
      },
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
      accessState: async (): Promise<CloudAccessState> => (online ? "ready" : "unreadable"),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 30_000,
      initialRetryMs: 10_000,
    });

    first.chatsEnded({ sessionIds: ["chat_off"], ended: "deleted" });
    await first.flush();
    expect(deleted).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(true);
    first.dispose();

    // Restart later while online as a DIFFERENT account: must NOT touch user_a's entry.
    online = true;
    signedInAccount = "https://api.example|user_b";
    clock.advance(60_000);
    const makeReleaser = () => createCloudRunnerReleaser({
      filePath,
      accountId: () => signedInAccount,
      machines: makeMachines,
      accessState: async () => access,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      launchSettleMs: 30_000,
      initialRetryMs: 10_000,
    });
    const second = makeReleaser();
    second.kick();
    await second.flush();
    expect(deleted).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(true);

    // Back to user_a, whose DAEX Cloud access is off for now: the delete waits.
    signedInAccount = "https://api.example|user_a";
    second.kick();
    await second.flush();
    expect(deleted).toEqual([]);
    expect(fs.existsSync(filePath)).toBe(true);

    // Access is back at the next try: the delete runs and clears the file.
    access = "ready";
    clock.advance(6 * 60 * 60_000);
    await second.flush();
    expect(deleted).toEqual(["mac_offline"]);
    expect(fs.existsSync(filePath)).toBe(false);

    // Deleted while signed out: it waits for the account that was signed in last, not for another one.
    boxes = [makeRunner({ instanceId: "mac_signed_out", runnerChatId: "chat_signed_out" })];
    signedInAccount = null;
    second.chatsEnded({ sessionIds: ["chat_signed_out"], ended: "deleted" });
    clock.advance(60_000);
    signedInAccount = "https://api.example|user_b";
    second.kick();
    await second.flush();
    expect(deleted).toEqual(["mac_offline"]);
    signedInAccount = "https://api.example|user_a";
    second.kick();
    await second.flush();
    expect(deleted).toEqual(["mac_offline", "mac_signed_out"]);

    // Moves wait like deletes, through a restart too. A chat deleted before its computer reached it takes the computer along;
    // one reopened again keeps it, signed out or not, however many ids it had meanwhile.
    boxes = ["old_1", "old_2", "old_3", "home", "lead"].map((runnerChatId) => makeRunner({ instanceId: `mac_${runnerChatId}`, runnerChatId }));
    online = false;
    second.chatMoved("old_1", "new_1");
    second.chatMoved("old_2", "new_2");
    second.chatsEnded({ sessionIds: ["new_2", "old_3"], ended: "deleted" });
    await second.flush();
    second.chatsEnded({ sessionIds: ["old_1", "new_1"], ended: "deleted" });
    // A Lead reopened after a scout took it over doesn't get it back.
    second.chatMoved("lead", "scout");
    second.chatMoved("lead", "lead_reopened");
    signedInAccount = null;
    second.dispose();
    const third = makeReleaser();
    third.chatMoved("new_1", "newer_1");
    third.chatMoved("old_3", "new_3");
    // Back online, but the first moves are refused once more: no delete ends and no later move overtakes them.
    online = true;
    refusedMoves.add("old_1").add("old_2").add("home");
    signedInAccount = "https://api.example|user_a";
    clock.advance(60_000);
    third.chatMoved("home", "away");
    await third.flush();
    expect(deleted).toEqual(["mac_offline", "mac_signed_out"]);
    refusedMoves.clear();
    // Home again under its own id before that move worked: it keeps its computer.
    third.chatMoved("away", "home");
    clock.advance(60_000);
    await third.flush();
    expect(boxes.map((box) => [box.instanceId, box.runnerChatId])).toEqual([
      ["mac_old_1", "newer_1"], ["mac_old_3", "new_3"], ["mac_home", "home"], ["mac_lead", "scout"],
    ]);
    expect(deleted).toEqual(["mac_offline", "mac_signed_out", "mac_old_2"]);
    clock.advance(60_000);
    await third.flush();
    expect(fs.existsSync(filePath)).toBe(false);
    third.dispose();
  });

  it("does not delete a runner if the chat is reopened before the retry runs", async () => {
    const filePath = makeTempFile();
    const clock = createFakeClock();
    let online = false;
    const deleted: string[] = [];
    const moves: Array<[string, string]> = [];
    const machines: CloudRunnerReleaseMachines = {
      runnerChatsArchived: async () => {},
      moveRunnerChat: async ({ fromChatId, toChatId }) => {
        moves.push([fromChatId, toChatId]);
        return { ok: true, moved: 1 };
      },
      list: vi.fn(async () => makeOkList([
        makeRunner({ instanceId: "mac_reopen", runnerChatId: "chat_reopen" }),
        makeRunner({ instanceId: "mac_gone", runnerChatId: "chat_gone" }),
      ])),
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

    releaser.chatsEnded({ sessionIds: ["chat_reopen"], ended: "deleted" });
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

    // The same when the queue file couldn't be read at the reopen (a folder in its place): read again later, it skips
    // that chat only, and a move it holds goes to the id the chat got meanwhile.
    const waiting = (sessionId: string) => ({ sessionId, accountId: "https://api.example|user_a", queuedAt: clock.now(), settleUntil: clock.now(), attempts: 0, nextRetryAt: clock.now() });
    const queued = JSON.stringify({ v: 1, pending: [waiting("chat_reopen"), waiting("chat_gone"), { ...waiting("chat_a"), movedTo: "chat_b" }] });
    fs.mkdirSync(filePath);
    const restarted = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => "ready",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      initialRetryMs: 10_000,
    });
    restarted.kick();
    restarted.chatReopened("chat_reopen");
    restarted.chatMoved("chat_b", "chat_c");
    fs.rmdirSync(filePath);
    fs.writeFileSync(filePath, queued, "utf8");
    expect(clock.scheduled).toHaveLength(1);
    clock.advance(60_000);
    await restarted.flush();
    expect(deleted).toEqual(["mac_gone"]);
    expect(moves).toEqual(expect.arrayContaining([["chat_a", "chat_c"], ["chat_b", "chat_c"]]));
    expect(moves).toHaveLength(2);
    restarted.dispose();

    // A move made while the file couldn't be read replaces the saved delete at once, not first after a try.
    fs.rmSync(filePath, { force: true });
    fs.mkdirSync(filePath);
    const last = createCloudRunnerReleaser({
      filePath,
      accountId: () => "https://api.example|user_a",
      machines: () => machines,
      accessState: async () => "unreadable",
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    last.chatMoved("chat_d", "chat_e");
    fs.rmdirSync(filePath);
    fs.writeFileSync(filePath, JSON.stringify({ v: 1, pending: [waiting("chat_d")] }), "utf8");
    last.kick();
    last.dispose();
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pending: Array<{ sessionId: string; movedTo?: string }> };
    expect(saved.pending.map((entry) => [entry.sessionId, entry.movedTo])).toEqual([["chat_d", "chat_e"]]);
  });
});

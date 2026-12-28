import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { configureExternalChatStore } from "../../../../desktop/src/main/services/chat/externalChats";
import { mirroredChildCardItemId } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import { createCloudLaunchParents } from "./cloudLaunchParents";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";

/** What a parent hears of a cloud chat it started, once that chat's computer is gone. It never waits for good, and never hears it twice. */
const harness = (working: boolean, launchStatus?: () => Promise<unknown>, unsaved = 0) => {
  const child = { childSessionId: "launch-1", parentChatSessionId: "lead-1", machineName: "Fix it", cloud: true, working };
  const told: Array<{ status: unknown; says: unknown; quietly: boolean }> = [];
  const parents = createCloudLaunchParents({
    chats: {
      remoteChild: () => child,
      workingCloudChildren: () => (child.working ? [child] : []),
      reportForRemoteChild: (report: Record<string, unknown>) => {
        if (unsaved-- > 0) return false;
        child.working = false;
        told.push({ status: report.resultStatus, says: report.wakeText, quietly: report.routeQuietly === true });
        return true;
      },
      bindRemoteChild: () => undefined,
      markRemoteChildStarted: () => undefined,
      noteRemoteChildWorking: () => undefined,
    } as never,
    thisMachine: async () => null,
    ...(launchStatus ? { launchStatus: launchStatus as never } : {}),
  });
  return { parents, told };
};
const DELETED = { status: "stopped", says: "The lane of \"Fix it\" was deleted.", quietly: false };
const LOST = { status: "stopped", says: "The computer of \"Fix it\" is gone. Check what it finished.", quietly: false };

it.each([
  ["reported already", { phase: "completed", agentStarted: true, working: false, cloud: { computerGone: true, computerDeletedBy: "person" } }, []],
  ["at work, its lane deleted by a person", { phase: "completed", agentStarted: true, working: true, cloud: { computerGone: true, computerDeletedBy: "person" } }, [DELETED]],
  ["not started, its lane deleted by a person", { phase: "cancelled", agentStarted: false, working: true, cloud: { computerGone: true, computerDeletedBy: "person" } }, [DELETED]],
  ["at work, its computer lost", { phase: "completed", agentStarted: true, working: true, cloud: { computerGone: true, computerDeletedBy: "other" } }, [LOST]],
  ["its computer lost while the agent started", { phase: "failed", agentStarted: false, working: true, cloud: { computerGone: true, computerDeletedBy: "other", retryRefused: true } }, [LOST]],
  ["its agent began and failed, and its computer is there", { phase: "failed", agentStarted: false, working: true, cloud: { retryRefused: true }, error: "No model." }, [
    { status: "failed", says: expect.stringContaining("Check the chat before you send its prompt again."), quietly: false },
  ]],
  ["its agent runs on", { phase: "completed", agentStarted: true, working: true, cloud: {} }, []],
  ["an old failure, published again at the start of the app", { phase: "failed", agentStarted: false, working: false, cloud: { computerGone: true, computerDeletedBy: "other" } }, []],
])("a launch that ended: %s", (_label, { working, ...launch }, heard) => {
  const { parents, told } = harness(working);
  const changed = { launchId: "launch-1", title: "Fix it", laneName: "Fix it", startedAt: "2026-12-26T00:00:00.000Z", error: null, ...launch } as never;
  parents.launchChanged(changed, false);
  parents.launchChanged(changed, false);
  expect(told).toEqual(heard);
});

it("a start that failed is told with the next check when its report could not be saved, and only once", async () => {
  const { parents, told } = harness(true, undefined, 1);
  parents.launchChanged({ launchId: "launch-1", title: "Fix it", laneName: "Fix it", startedAt: "2026-12-26T00:00:00.000Z", phase: "failed", agentStarted: false, error: "No room.", cloud: {} } as never, false);
  expect(told).toEqual([]);
  await parents.checkLostComputers();
  await parents.checkLostComputers();
  expect(told).toEqual([{ status: "failed", says: expect.stringContaining("did not start"), quietly: false }]);
});

it("a computer lost long after its launch ended wakes the parent once, and one that is there does not", async () => {
  vi.useFakeTimers();
  try {
    const status = vi.fn(async (): Promise<unknown> => ({ laneName: "Fix it", updatedAt: 1 }));
    const { parents, told } = harness(true, status);
    await parents.checkLostComputers();
    expect(told).toEqual([]);
    status.mockResolvedValue({ laneName: "Fix it", updatedAt: 1, computerDeletedBy: "other" });
    await parents.checkLostComputers();
    await parents.checkLostComputers();
    expect(told).toEqual([LOST]);
    expect(status).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("wakes the parent of a chat that said nothing for days, after a restart too, and only once", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lost-child-"));
  let at = Date.parse("2026-12-20T00:00:00.000Z");
  const wakes: unknown[] = [];
  const agentChatService = {
    permissionLevelOf: () => "auto-edit",
    deliverExternalChildCompletion: async (wake: { wakeText?: string }) => { wakes.push(wake.wakeText); return "delivered"; },
  };
  const runtime = { agentChatService, sessionService: { get: () => ({}) } } as never;
  const start = () => {
    const chats = createCrossScopeChats({
      projectRegistry: { list: () => [{ projectId: "here", rootPath: "/projects/here" }] },
      scopeRegistry: { get: async () => ({ runtime }), getIfBooted: () => Promise.resolve({ runtime }), isOpenBlocked: () => false },
      personalChatScope: null,
      stateDir,
      now: () => at,
    });
    const launchStatus = async () => ({ laneName: "Fix it", updatedAt: 1, computerDeletedBy: "other" }) as never;
    return { chats, parents: createCloudLaunchParents({ chats, thisMachine: async () => null, launchStatus }) };
  };
  try {
    start().chats.recordRemoteChild({
      parentChatSessionId: "lead-1", parentScope: { kind: "project", projectId: "here" }, childSessionId: "launch-1",
      machineKey: "key-cloud", machineName: "Fix it", cloud: true, wakeToken: "token",
    });
    at += 3 * 24 * 60 * 60_000;
    // The report can't be saved: the child still owes it, also after a restart.
    const outbox = path.join(stateDir, "external-parent-wakes.json");
    fs.mkdirSync(outbox);
    await start().parents.checkLostComputers();
    expect(wakes).toEqual([]);
    fs.rmdirSync(outbox);
    const { chats, parents } = start();
    // The parent no longer counts it as active, but still waits for it.
    expect(chats.countActiveRemoteChildren("lead-1")).toBe(0);
    await parents.checkLostComputers();
    await vi.waitFor(() => expect(wakes).toEqual([LOST.says]));
    await parents.checkLostComputers();
    await start().parents.checkLostComputers();
    await new Promise((resolve) => setImmediate(resolve));
    expect(wakes).toEqual([LOST.says]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

/** A chat on DAEX Cloud passes on the card of a chat it started there; both are known here only through it. */
it("a card passed on by a cloud chat outlives that chat's own turn, says nothing about its work, and goes with its computer", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-passed-on-"));
  configureExternalChatStore(path.join(stateDir, "external-chats.json"));
  const receive = vi.fn(() => true);
  const runtime = {
    agentChatService: {
      permissionLevelOf: (id: string) => (id === "lead" ? "full-auto" : null),
      deliverExternalChildCompletion: vi.fn(async () => "delivered"),
      noteExternalParentUnreachable: vi.fn(),
      receiveExternalChildPendingInput: receive,
    },
  } as never;
  const chats = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "proj", rootPath: "/projects/a" }] },
    scopeRegistry: { get: async () => ({ runtime }), getIfBooted: () => Promise.resolve({ runtime }), isOpenBlocked: () => false },
    personalChatScope: null, botsScope: null, deliverRemote: null, deliverRemoteCard: null, callRemote: null, cancelCloudLaunch: null,
    stateDir,
  } as CrossScopeChatsDeps);
  chats.recordRemoteChild({
    parentChatSessionId: "lead", parentScope: { kind: "project", projectId: "proj" }, childSessionId: "helper",
    machineKey: "mk", machineName: "Cloud", wakeToken: "tok", cloud: true,
  });
  const report = (childTurnId: string) => chats.acceptRemoteWake({
    parentChatSessionId: "lead", wakeToken: "tok",
    wake: {
      childSessionId: "helper", childTitle: "Helper", childProvider: "claude", spawnKind: "subagent", resultStatus: "completed",
      wakeText: "done", spawnCompletion: { childSessionId: "helper", childTurnId, status: "completed" },
    },
  });
  const ask = (childItemId: string, childTurnId: string) => chats.acceptRemoteWake({
    parentChatSessionId: "lead", wakeToken: "tok", fromMachineKey: "mk",
    card: {
      kind: "open", childSessionId: "helper", childItemId, childTurnId, eventKind: "tool_call", description: "Which target?",
      request: { requestId: "r", source: "claude", kind: "approval", blocking: true, questions: [] },
    },
  });
  const open = () => chats.router.collectExternalChildPendingInputs?.("lead").map((card) => card.childItemId);

  const passedOn = mirroredChildCardItemId("deep", "item-2");
  expect(await ask("item-1", "turn-1")).toBe("delivered");
  expect(await ask(passedOn, `card:${passedOn}`)).toBe("delivered");
  expect(open()).toEqual(["item-1", passedOn]);

  await report("turn-1");
  expect(open()).toEqual([passedOn]);
  // Its own work is done, and the card of the other chat does not count as its work.
  await ask(passedOn, `card:${passedOn}`);
  expect(chats.countActiveRemoteChildren("lead")).toBe(0);

  receive.mockClear();
  const parents = createCloudLaunchParents({
    chats,
    thisMachine: async () => null,
    launchStatus: async () => ({ laneName: "Lane", updatedAt: "2026-12-27T00:00:00.000Z", computerDeletedBy: "person" }) as never,
  });
  await parents.checkLostComputers();
  expect(open()).toEqual([]);
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(expect.objectContaining({
    kind: "resolved", parentSessionId: "lead", childSessionId: "helper", childItemId: passedOn, resolution: "cancelled",
  })));
  chats.stop();
  configureExternalChatStore(null);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCrossScopeChats,
  type CloudQueueWakeHandoffTarget,
  type CrossScopeChatsDeps,
  type RemoteWakePayload,
} from "./crossScopeChats";
import { MachineNotFoundError } from "../account/machineBridge";
import {
  childWakeToken,
  configureExternalChatStore,
  isChildCardNotWaitingError,
  movedChatOfDeletedCopy,
  rememberChildWakeToken,
  rememberExternalChat,
  rememberForwardedParentWakeToken,
  type ExternalParentWake,
} from "../../../../desktop/src/main/services/chat/externalChats";
import { createCloudChatMessageQueue, readRemoteWakeUndeliveredReason } from "../cloudChats/cloudChatMessageQueue";
import { outboxRestWakeAfterMs } from "../power/cloudRestWake";
import { botAskChildSessionId, createBotAskRelay } from "../../../../desktop/src/main/services/chat/botAskRelay";
import { BOT_ASKS_PER_BOT_PER_DAY, BOT_ASK_MAX_HOPS, type BotAskArgs } from "../../../../desktop/src/shared/types/bots";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";

function fakeRuntime(ids: string[], deliver: () => Promise<string> = async () => "delivered") {
  const chats = {
    deliverExternalChildCompletion: vi.fn(deliver),
    noteExternalParentUnreachable: vi.fn(),
    noteForwardUndelivered: vi.fn(),
    receiveExternalChildPendingInput: vi.fn(),
    respondToInput: vi.fn(async () => undefined),
  };
  const runtime = {
    agentChatService: {
      permissionLevelOf: (id: string) => (ids.includes(id) ? "full-auto" : null),
      ...chats,
    },
  };
  return { runtime: runtime as never, chats };
}

function wake(parentSessionId: string, childTurnId = "turn-1", childSessionId = "child-1"): ExternalParentWake {
  return {
    parentSessionId,
    childSessionId,
    childTitle: "Child",
    childProvider: "claude",
    spawnKind: "subagent",
    resultStatus: "completed",
    summary: "done",
    spawnCompletion: { childSessionId, childTitle: "Child", spawnKind: "subagent", status: "completed", childTurnId },
    wakeText: "Your subagent finished",
    childProjectRoot: "/projects/b",
  };
}

const dirs: string[] = [];
afterEach(() => {
  configureExternalChatStore(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(options: {
  personal?: ReturnType<typeof fakeRuntime>;
  project?: ReturnType<typeof fakeRuntime>;
  bots?: ReturnType<typeof fakeRuntime>;
  deliverRemote?: CrossScopeChatsDeps["deliverRemote"];
  deliverRemoteCard?: CrossScopeChatsDeps["deliverRemoteCard"];
  callRemote?: CrossScopeChatsDeps["callRemote"];
  cancelCloudLaunch?: CrossScopeChatsDeps["cancelCloudLaunch"];
  onDeleteParents?: CrossScopeChatsDeps["onDeleteParents"];
  projects?: Array<{ projectId: string; rootPath: string }>;
  isOpenBlocked?: (projectId: string) => boolean;
  scopeGet?: (projectId: string) => Promise<{ runtime: ReturnType<typeof fakeRuntime>["runtime"] }>;
  scopeGetIfBooted?: (projectId: string) => Promise<{ runtime: ReturnType<typeof fakeRuntime>["runtime"] }> | null;
  logger?: CrossScopeChatsDeps["logger"];
  stateDir?: string;
  ownerId?: string;
  now?: () => number;
}) {
  let clock = 1_000_000;
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ade-cross-scope-"));
  if (!options.stateDir) dirs.push(stateDir);
  configureExternalChatStore(path.join(stateDir, "external-chats.json"));
  const scopeGet = vi.fn(options.scopeGet ?? (async () => ({ runtime: options.project?.runtime ?? fakeRuntime([]).runtime })));
  const service = createCrossScopeChats({
    projectRegistry: { list: () => options.projects ?? [{ projectId: "project-b", rootPath: "/projects/b" }] },
    scopeRegistry: {
      get: scopeGet,
      getIfBooted: options.scopeGetIfBooted ?? (() => (options.project ? Promise.resolve({ runtime: options.project.runtime }) : null)),
      isOpenBlocked: options.isOpenBlocked ?? (() => false),
    },
    personalChatScope: options.personal
      ? {
          runtimeForDelivery: async () => options.personal!.runtime,
          peekRuntime: () => Promise.resolve(options.personal!.runtime),
        }
      : null,
    botsScope: options.bots
      ? {
          stateRoot: "/home/.daex/bots/state",
          runtimeForDelivery: async () => options.bots!.runtime,
          peekRuntime: () => Promise.resolve(options.bots!.runtime),
        }
      : null,
    deliverRemote: options.deliverRemote ?? null,
    deliverRemoteCard: options.deliverRemoteCard ?? null,
    callRemote: options.callRemote ?? null,
    cancelCloudLaunch: options.cancelCloudLaunch ?? null,
    ...(options.onDeleteParents ? { onDeleteParents: options.onDeleteParents } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    stateDir,
    ...(options.ownerId ? { ownerId: options.ownerId } : {}),
    now: options.now ?? (() => clock),
  });
  return { service, stateDir, scopeGet, advance: (ms: number) => { clock += ms; } };
}

describe("cross-scope chat wakes", () => {
  it("delivers to a recorded parent in another scope, and never routes or boots for an unrecorded one", async () => {
    const personal = fakeRuntime(["personal-parent"]);
    const project = fakeRuntime(["child-1"]);
    const { service, scopeGet } = setup({ personal, project });

    // A parent nobody recorded (deleted, or never a chat): the child keeps the
    // old immediate "parent gone" path, and no project is booted to look.
    expect(service.router.route(wake("deleted-parent"))).toBe(false);
    expect(scopeGet).not.toHaveBeenCalled();

    rememberExternalChat("personal-parent", {
      scope: { kind: "personal" },
      machineKey: null,
      machineName: null,
      permissionLevel: "full-auto",
    });
    expect(service.router.route(wake("personal-parent"))).toBe(true);
    await service.pump();

    expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ parentSessionId: "personal-parent", childSessionId: "child-1" }),
    );
    expect(scopeGet).not.toHaveBeenCalled();
  });

  it("retries a failed delivery with backoff, survives a restart, and delivers once", async () => {
    let answer = "failed";
    const personal = fakeRuntime(["personal-parent"], async () => answer);
    const first = setup({ personal });
    rememberExternalChat("personal-parent", { scope: { kind: "personal" }, machineKey: null, machineName: null, permissionLevel: null });
    first.service.router.route(wake("personal-parent"));
    await first.service.pump();

    // Not due yet: nothing is tried.
    await first.service.pump();
    expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1);

    // A new brain on the same state picks the queued completion up.
    answer = "delivered";
    const second = setup({ personal, stateDir: first.stateDir });
    second.advance(31_000);
    await second.service.pump();
    expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2);
    // Delivered once: a third brain on the same state has nothing left to send.
    const third = setup({ personal, stateDir: first.stateDir });
    third.advance(60 * 60_000);
    await third.service.pump();
    expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2);
  });

  it("keeps a same-scope report on disk until it lands, and another brain on the home never takes it", async () => {
    let answer = "failed";
    const project = fakeRuntime(["parent-p"], async () => answer);
    const brainA = setup({ project, ownerId: "\\\\.\\pipe\\brain-a" });

    // A report to a chat in the child's own project, queued by brain A. Its
    // first attempt fails (the brain is shutting down, the wake threw).
    expect(brainA.service.router.queueLocal!(wake("parent-p"))).toBe(true);
    await vi.waitFor(() => expect(project.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));

    // Brain B shares the home. It neither delivers A's report nor, by saving
    // its own outbox, erases it.
    answer = "delivered";
    const brainB = setup({ project, ownerId: "\\\\.\\pipe\\brain-b", stateDir: brainA.stateDir });
    brainB.advance(31_000);
    await brainB.service.pump();
    expect(brainB.service.router.queueLocal!(wake("parent-p", "turn-b", "child-b"))).toBe(true);
    await vi.waitFor(() => expect(project.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2));
    expect(project.chats.deliverExternalChildCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({ childSessionId: "child-b" }),
    );

    // Brain A comes back on the same endpoint and delivers its report once.
    const brainA2 = setup({ project, ownerId: "\\\\.\\pipe\\brain-a", stateDir: brainA.stateDir });
    brainA2.advance(31_000);
    await brainA2.service.pump();
    expect(project.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(3);
    expect(project.chats.deliverExternalChildCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentSessionId: "parent-p", childSessionId: "child-1" }),
    );
    const again = setup({ project, ownerId: "\\\\.\\pipe\\brain-a", stateDir: brainA.stateDir });
    again.advance(60 * 60_000);
    await again.service.pump();
    expect(project.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["the parent is gone", "parent_gone", 0, null, "parent_gone"],
    ["the parent's machine refuses it", "refused", 0, null, "refused"],
    ["a day of retries fails", "failed", 25 * 60 * 60_000, null, "gave_up"],
    // A day-old report (an outbox taken over from a stopped brain) is given
    // up, never delivered late, even when the parent would take it now.
    ["a report is a day old by the time the parent answers", "failed", 25 * 60 * 60_000, "delivered", "gave_up"],
  ] as const)("tells the child when %s", async (_label, answer, waitMs, laterAnswer, reason) => {
    const project = fakeRuntime(["child-1"]);
    let current: string = answer;
    const deliverRemote = vi.fn(async () => current as never);
    const { service, advance, stateDir } = setup({ project, deliverRemote });
    rememberExternalChat("remote:device-a:parent-a", { scope: null, machineKey: "machine-a", machineName: "Mac mini", permissionLevel: null });
    rememberChildWakeToken("child-1", "token");
    service.router.route(wake("remote:device-a:parent-a"));
    await service.pump();
    const attemptsBeforeWait = deliverRemote.mock.calls.length;
    if (waitMs) {
      advance(waitMs);
      if (laterAnswer) {
        current = laterAnswer;
        // A fresh report to the same machine, due in the same pass: the
        // expired one must not mark the machine dark and hold this one back.
        service.router.route(wake("remote:device-a:parent-a", "turn-fresh"));
      }
      await service.pump();
    }
    // The day-old report was never sent; only the fresh one was.
    if (laterAnswer) expect(deliverRemote).toHaveBeenCalledTimes(attemptsBeforeWait + 1);
    expect(project.chats.noteExternalParentUnreachable).toHaveBeenCalledWith(
      expect.objectContaining({ childSessionId: "child-1", reason, parentMachineName: "Mac mini" }),
    );
    // Dropped, not retried: a later brain on the same state sends nothing.
    const calls = deliverRemote.mock.calls.length;
    const later = setup({ project, deliverRemote, stateDir });
    later.advance(60 * 60_000);
    await later.service.pump();
    expect(deliverRemote).toHaveBeenCalledTimes(calls);
  });

  it("routes a remote parent with its token, waits for a token not yet stored, and keeps the machine reachable meanwhile", async () => {
    const deliverRemote = vi.fn(async () => "delivered" as const);
    const { service, advance } = setup({ deliverRemote });
    expect(service.router.route(wake("remote:device-a:unknown"))).toBe(false);

    rememberExternalChat("remote:device-a:chat-a", { scope: null, machineKey: "machine-a", machineName: "MacBook Pro", permissionLevel: null });
    rememberChildWakeToken("child-2", "token-2");
    // child-1's create has not returned here yet: no token. It waits, and
    // waiting must not mark the machine dark for child-2 in the same pass.
    service.router.route(wake("remote:device-a:chat-a", "turn-1", "child-1"));
    await service.pump();
    advance(31_000);
    service.router.route(wake("remote:device-a:chat-a", "turn-1", "child-2"));
    await service.pump();

    expect(deliverRemote).toHaveBeenCalledTimes(1);
    expect(deliverRemote).toHaveBeenCalledWith("machine-a", expect.objectContaining({
      parentChatSessionId: "chat-a",
      wakeToken: "token-2",
    }));
  });

  // Reaching a sleeping DAEX Cloud Mac can take minutes while it starts: the
  // reports for every other machine go meanwhile, those for that Mac in order.
  it("never holds one machine's reports behind another machine's slow delivery", async () => {
    let finishSlow: (() => void) | null = null;
    const delivered: string[] = [];
    const deliverRemote = vi.fn(async (machineKey: string, args: { wakeToken: string }) => {
      if (machineKey === "machine-slow" && !finishSlow) {
        await new Promise<void>((resolve) => { finishSlow = resolve; });
      }
      delivered.push(`${machineKey}:${args.wakeToken}`);
      return "delivered" as const;
    });
    const { service } = setup({ deliverRemote });
    rememberExternalChat("remote:device-s:parent-s", { scope: null, machineKey: "machine-slow", machineName: "Cloud Mac", permissionLevel: null });
    rememberExternalChat("remote:device-f:parent-f", { scope: null, machineKey: "machine-fast", machineName: "Laptop", permissionLevel: null });
    for (const child of ["child-s1", "child-s2", "child-f"]) rememberChildWakeToken(child, `token-${child}`);

    service.router.route(wake("remote:device-s:parent-s", "turn-1", "child-s1"));
    service.router.route(wake("remote:device-s:parent-s", "turn-1", "child-s2"));
    service.router.route(wake("remote:device-f:parent-f", "turn-1", "child-f"));
    await vi.waitFor(() => expect(delivered).toEqual(["machine-fast:token-child-f"]));

    finishSlow!();
    await service.pump();
    expect(delivered).toEqual([
      "machine-fast:token-child-f",
      "machine-slow:token-child-s1",
      "machine-slow:token-child-s2",
    ]);
  });

  it("never holds one parent's reports behind another parent that is slow to take its own", async () => {
    let finishSlow: (() => void) | null = null;
    const delivered: string[] = [];
    const personal = fakeRuntime(["busy-lead", "other-parent"]);
    personal.chats.deliverExternalChildCompletion.mockImplementation((async (report: ExternalParentWake) => {
      if (report.parentSessionId === "busy-lead" && !finishSlow) await new Promise<void>((resolve) => { finishSlow = resolve; });
      delivered.push(`${report.parentSessionId}:${report.childSessionId}`);
      return "delivered";
    }) as never);
    const { service } = setup({ personal });
    for (const id of ["busy-lead", "other-parent"]) {
      rememberExternalChat(id, { scope: { kind: "personal" }, machineKey: null, machineName: null, permissionLevel: null });
    }
    service.router.route(wake("busy-lead", "turn-1", "child-1"));
    service.router.route(wake("busy-lead", "turn-1", "child-2"));
    service.router.route(wake("other-parent", "turn-1", "child-3"));
    await vi.waitFor(() => expect(delivered).toEqual(["other-parent:child-3"]));

    finishSlow!();
    await service.pump();
    expect(delivered).toEqual(["other-parent:child-3", "busy-lead:child-1", "busy-lead:child-2"]);
  });

  it("accepts a wake from another machine only for its own child with that child's token", async () => {
    const personal = fakeRuntime(["parent-a"]);
    const { service } = setup({ personal });
    const payload = (token: string, parentChatSessionId = "parent-a") => ({
      parentChatSessionId,
      wakeToken: token,
      wake: (({ parentSessionId: _p, childProjectRoot: _r, ...rest }) => rest)(wake("parent-a")),
    });

    // Not recorded yet: its create may still be on its way back. Retry.
    await expect(service.acceptRemoteWake(payload("token-1"))).resolves.toBe("pending");

    service.recordRemoteChild({
      parentChatSessionId: "parent-a",
      parentScope: { kind: "personal" },
      childSessionId: "child-1",
      machineKey: "machine-b",
      machineName: "Mac mini",
      wakeToken: "token-1",
    });
    await expect(service.acceptRemoteWake(payload("forged"))).resolves.toBe("refused");
    // A known child claimed for another parent is refused, not left to retry.
    await expect(service.acceptRemoteWake(payload("token-1", "parent-b"))).resolves.toBe("refused");
    await expect(service.acceptRemoteWake({ ...payload("token-1"), wake: { childSessionId: "child-1" } })).resolves.toBe("refused");
    expect(personal.chats.deliverExternalChildCompletion).not.toHaveBeenCalled();

    await expect(service.acceptRemoteWake(payload("token-1"))).resolves.toBe("delivered");
    expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: "parent-a",
      wakeText: expect.stringContaining('daex chat read child-1 --machine "Mac mini"'),
      spawnCompletion: expect.objectContaining({ childMachineName: "Mac mini" }),
    }));
  });

  // DAEX Scouts: a scout's answer to an ask goes back through this outbox as
  // one child completion of a per-ask child id (`botAskRelay.ts`).
  it("takes each scout answer back to the chat on another machine that asked, once, across a restart", async () => {
    const scout = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const askers = fakeRuntime(["asker-1", "asker-2"]);
    const asking = setup({ personal: askers });
    // The asking brain records each ask before sending it, as for a child it starts.
    for (const n of [1, 2]) {
      asking.service.recordRemoteChild({
        parentChatSessionId: `asker-${n}`,
        parentScope: { kind: "personal" },
        childSessionId: botAskChildSessionId(scout, `req-${n}`),
        machineKey: "machine-home",
        machineName: "Studio",
        wakeToken: `token-${n}`,
      });
    }
    const home = setup({
      deliverRemote: async (machineKey, payload) => (machineKey === "machine-asker" ? await asking.service.acceptRemoteWake(payload) : "failed"),
    });
    const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bot-asks-"));
    dirs.push(outboxDir);
    const relayDeps = {
      outboxDir,
      thisMachineKey: () => "machine-home",
      router: () => home.service.router,
      hasLocalChat: () => false,
      deliverWake: vi.fn(async () => "delivered" as const),
      botName: () => "Atlas",
      projectRoot: "/bots",
      logger: { warn: () => {} },
    };
    const ask = (n: number, overrides: Partial<BotAskArgs> = {}): BotAskArgs => ({
      botId: scout,
      text: `question ${n}`,
      requestId: `req-${n}`,
      hops: 0,
      from: { kind: "chat", sessionId: `asker-${n}`, machineKey: "machine-asker" },
      replyTo: { machineKey: "machine-asker", sessionId: `asker-${n}`, wakeToken: `token-${n}` },
      ...overrides,
    });

    const relay = createBotAskRelay(relayDeps);
    for (const n of [1, 2]) {
      expect(relay.admit(ask(n))).toBeNull();
      relay.noteAsk("scout-chat", ask(n));
    }
    // The scout's home restarts before its turns settle.
    relay.dispose();
    const restarted = createBotAskRelay(relayDeps);
    restarted.onTurnSettled("scout-chat", "Answer two.", "answered", "req-2");
    restarted.onTurnSettled("scout-chat", "Answer one.", "answered", "req-1");
    await home.service.pump();

    const delivered = (askers.chats.deliverExternalChildCompletion.mock.calls as unknown as Array<[ExternalParentWake]>).map(([wake]) => wake);
    expect(delivered.map((wake) => [wake.parentSessionId, wake.childSessionId, wake.summary])).toEqual([
      ["asker-2", botAskChildSessionId(scout, "req-2"), "Answer two."],
      ["asker-1", botAskChildSessionId(scout, "req-1"), "Answer one."],
    ]);
    expect(delivered[0]).toMatchObject({ childTitle: "Atlas", resultStatus: "completed" });

    // Answered once: a repeat settle, or a later turn of the scout, sends nothing.
    restarted.onTurnSettled("scout-chat", "Answer one again.", "answered", "req-1");
    restarted.onTurnSettled("scout-chat", "Another turn.", "answered");
    home.advance(60 * 60_000);
    await home.service.pump();
    expect(askers.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2);
    expect(restarted.pendingFor("scout-chat")).toEqual([]);
  });

  it("takes a scout's answer to the scout on another machine that asked, in the bots scope, after the asking brain restarts", async () => {
    const asked = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const childSessionId = botAskChildSessionId(asked, "req-1");
    const bots = fakeRuntime(["asking-scout-chat"]);
    const before = setup({ bots });
    // Recorded before the ask leaves, with the bots scope as the parent's scope.
    before.service.recordRemoteChild({
      parentChatSessionId: "asking-scout-chat",
      parentScope: { kind: "bots" },
      childSessionId,
      machineKey: "machine-home",
      machineName: "Studio",
      wakeToken: "token-1",
    });
    const after = setup({ bots, stateDir: before.stateDir });
    const answer = (({ parentSessionId: _p, childProjectRoot: _r, ...rest }) => rest)(wake("asking-scout-chat", "turn-1", childSessionId));

    await expect(after.service.acceptRemoteWake({ parentChatSessionId: "asking-scout-chat", wakeToken: "token-1", wake: answer })).resolves.toBe("delivered");
    expect(bots.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1);
    const [delivered] = bots.chats.deliverExternalChildCompletion.mock.calls[0] as unknown as [ExternalParentWake];
    expect(delivered).toMatchObject({ parentSessionId: "asking-scout-chat", childSessionId });
    // An answer is not a chat to read on the other machine.
    expect(delivered.wakeText).not.toContain("daex chat read");
    // Never routed to a project of that name.
    expect(after.scopeGet).not.toHaveBeenCalled();
  });

  it("refuses an ask to itself and one passed on too often, caps one scout's asks a day without counting a resend, and keeps no route it could not save", () => {
    const scout = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bot-asks-"));
    dirs.push(outboxDir);
    const relay = createBotAskRelay({
      outboxDir,
      thisMachineKey: () => "machine-home",
      router: () => null,
      hasLocalChat: () => false,
      deliverWake: async () => "delivered",
      botName: () => "Atlas",
      projectRoot: "/bots",
      logger: { warn: () => {} },
      now: () => Date.parse("2026-12-02T10:00:00.000Z"),
    });
    const ask = (requestId: string, overrides: Partial<BotAskArgs> = {}): BotAskArgs => ({
      botId: scout,
      text: "q",
      requestId,
      hops: 1,
      from: { kind: "bot", sessionId: "other", machineKey: "machine-home", botId: "bot_cccccccccccccccccccccccccc" },
      replyTo: null,
      ...overrides,
    });
    expect(relay.admit(ask("self", { from: { kind: "bot", sessionId: "s", machineKey: "machine-home", botId: scout } }))?.code).toBe("self");
    expect(relay.admit(ask("deep", { hops: BOT_ASK_MAX_HOPS + 1 }))?.code).toBe("hops");
    expect(relay.admit(ask("edge", { hops: BOT_ASK_MAX_HOPS }))).toBeNull();
    for (let i = 1; i < BOT_ASKS_PER_BOT_PER_DAY; i += 1) expect(relay.admit(ask(`r-${i}`))).toBeNull();
    expect(relay.admit(ask("one-too-many"))?.code).toBe("rate_limited");
    // A resend of an ask already taken is taken again, never counted twice.
    expect(relay.admit(ask("r-1"))).toBeNull();

    // Data-loss path: an answer's way back that can't be saved is reported, so
    // the home refuses the ask (the asker sends it again) instead of taking it with no route.
    const notAFolder = path.join(outboxDir, "file");
    fs.writeFileSync(notAFolder, "");
    const unsaved = createBotAskRelay({
      outboxDir: path.join(notAFolder, "outbox"),
      thisMachineKey: () => "machine-home",
      router: () => null,
      hasLocalChat: () => false,
      deliverWake: async () => "delivered",
      botName: () => "Atlas",
      projectRoot: "/bots",
      logger: { warn: () => {} },
    });
    const routed = ask("routed", { replyTo: { machineKey: "machine-asker", sessionId: "asker", wakeToken: "t" } });
    expect(unsaved.admit(routed)).toBeNull();
    expect(unsaved.noteAsk("scout-chat", routed)).toBe(false);
    expect(unsaved.pendingFor("scout-chat")).toEqual([]);
    expect(relay.noteAsk("scout-chat", routed)).toBe(true);
    expect(relay.pendingFor("scout-chat").map((entry) => entry.requestId)).toEqual(["routed"]);
  });

  it("drops remote wakes permanently on MachineNotFoundError instead of retrying every minute", async () => {
    const project = fakeRuntime(["child-1"]);
    const deliverRemote = vi.fn(async () => {
      throw new MachineNotFoundError("deleted-box", 'No machine on your DAEX account matches "deleted-box".');
    });
    const { service, advance } = setup({ project, deliverRemote });
    rememberExternalChat("remote:deleted-box:parent-1", { machineKey: "deleted-box", machineName: "Old Box", permissionLevel: "full-auto" });
    rememberChildWakeToken("child-1", "tok-deleted");

    service.router.route(wake("remote:deleted-box:parent-1"));
    await service.pump();
    expect(deliverRemote).toHaveBeenCalledTimes(1);
    expect(project.chats.noteExternalParentUnreachable).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: "child-1",
      reason: "parent_gone",
    }));

    // Even hours later, the deleted-machine entry is gone and never retried.
    advance(10 * 60_000);
    await service.pump();
    expect(deliverRemote).toHaveBeenCalledTimes(1);
  });

  it("tracks active deliveries for cloud sleep holds without holding on remote backoff, and preserves failureKind across restart", async () => {
    const project = fakeRuntime(["child-1"]);
    let releaseRemote: ((result: "failed" | "delivered") => void) | null = null;
    const deliverRemote = vi.fn(() => new Promise<"failed" | "delivered">((resolve) => {
      releaseRemote = resolve;
    }));
    const first = setup({ project, deliverRemote });
    rememberExternalChat("remote:dev-a:parent-1", { machineKey: "machine-a", machineName: "Mac", permissionLevel: "full-auto" });
    rememberChildWakeToken("child-1", "tok-1");

    const failedWake = wake("remote:dev-a:parent-1");
    failedWake.resultStatus = "failed";
    failedWake.spawnCompletion = { ...failedWake.spawnCompletion, status: "failed", failureKind: "usage_limit" };
    first.service.router.route(failedWake);
    // In flight: cloud computer must not sleep mid-delivery.
    expect(first.service.hasActiveDeliveries()).toBe(true);
    releaseRemote!("failed");
    await first.service.pump();
    // Parked in retry backoff for an unreachable remote machine: must NOT hold
    // a cloud computer awake for 24 h.
    expect(first.service.hasActiveDeliveries()).toBe(false);

    // Restart from the same state dir and deliver: `failureKind` must survive.
    const deliveredPayloads: unknown[] = [];
    const second = setup({
      project,
      stateDir: first.stateDir,
      deliverRemote: async (_machineKey, payload) => {
        deliveredPayloads.push(payload);
        return "delivered";
      },
    });
    second.advance(60_000);
    await second.service.pump();
    expect(deliveredPayloads).toHaveLength(1);
    expect((deliveredPayloads[0] as { wake?: { spawnCompletion?: { failureKind?: string } } }).wake?.spawnCompletion?.failureKind)
      .toBe("usage_limit");
  });

  it("forwards a moved parent's child completion with its move wake token, verifies it on the destination across restart, and refuses forged tokens", async () => {
    const destProject = fakeRuntime(["moved-parent-dest"]);
    const destBefore = setup({ project: destProject });
    destBefore.service.router.recordMovedParentGrant?.({
      parentChatSessionId: "moved-parent-dest",
      parentProjectRoot: "/projects/b",
      sourceMachineKey: "cloud-source",
      sourceMachineName: "Cloud Box",
      wakeToken: "move-tok-123",
    });

    // Destination restarts: the moved-parent grant must survive on disk.
    const destAfter = setup({ project: destProject, stateDir: destBefore.stateDir });
    const sourceDelivered: Array<{ machineKey: string; payload: unknown }> = [];
    const source = setup({
      deliverRemote: async (machineKey, payload) => {
        sourceDelivered.push({ machineKey, payload });
        return await destAfter.service.acceptRemoteWake(payload);
      },
    });

    const foreignTarget = "remote:dest-box:moved-parent-dest";
    rememberExternalChat(foreignTarget, {
      scope: null,
      machineKey: "dest-box",
      machineName: "Mac Studio",
      permissionLevel: "full-auto",
    });
    rememberForwardedParentWakeToken(foreignTarget, "move-tok-123");

    expect(source.service.router.route(wake(foreignTarget, "turn-move-1", "child-after-move"))).toBe(true);
    await source.service.pump();

    expect(sourceDelivered).toHaveLength(1);
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1);
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: "moved-parent-dest",
      childSessionId: "child-after-move",
      wakeText: expect.stringContaining('daex chat read child-after-move --machine "Cloud Box"'),
      spawnCompletion: expect.objectContaining({ childMachineName: "Cloud Box" }),
    }));

    // A child the moved parent started on the source machine after the move (a
    // scout ask) has its own token there, but the source names the moved parent
    // by the move and sends the move's token: the destination, which knows that
    // child by its own token, accepts the move token from the grant's machine
    // instead of refusing and dropping the answer.
    destAfter.service.recordRemoteChild({
      parentChatSessionId: "moved-parent-dest",
      parentScope: null,
      childSessionId: "child-own-token",
      machineKey: "cloud-source",
      machineName: "Cloud Box",
      wakeToken: "ask-tok-9",
    });
    rememberChildWakeToken("child-own-token", "ask-tok-9");
    expect(source.service.router.route(wake(foreignTarget, "turn-ask-1", "child-own-token"))).toBe(true);
    await source.service.pump();
    expect(sourceDelivered).toHaveLength(2);
    expect((sourceDelivered[1]?.payload as { wakeToken?: string }).wakeToken).toBe("move-tok-123");
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2);
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenLastCalledWith(expect.objectContaining({
      parentSessionId: "moved-parent-dest",
      childSessionId: "child-own-token",
    }));

    // A token matching no grant is held, not delivered: it may be the moved
    // parent's own new remote child whose create has not returned yet.
    const forgedPayload = {
      parentChatSessionId: "moved-parent-dest",
      wakeToken: "wrong-token",
      wake: (({ parentSessionId: _p, childProjectRoot: _r, ...rest }) => rest)(wake(foreignTarget, "turn-forged", "child-other")),
    };
    await expect(destAfter.service.acceptRemoteWake(forgedPayload)).resolves.toBe("pending");
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(2);
  });

  it("hands a durable forward back when its outbox can't be saved, keeping no copy a restart would lose", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cross-scope-"));
    dirs.push(stateDir);
    // The outbox file can't be written: its name is taken by a directory.
    fs.mkdirSync(path.join(stateDir, "external-parent-wakes.json", "taken"), { recursive: true });
    const deliverRemote = vi.fn(async () => "delivered" as const);
    const { service } = setup({ deliverRemote, stateDir });
    const target = "remote:dest-box:moved-parent-dest";
    rememberExternalChat(target, { scope: null, machineKey: "dest-box", machineName: "Mac Studio", permissionLevel: null });
    rememberForwardedParentWakeToken(target, "move-tok");

    expect(service.router.route(wake(target, "turn-1", "child-a"), { durable: true })).toBe(false);
    await service.pump();
    expect(deliverRemote).not.toHaveBeenCalled();

    // Without `durable` it is still tried from memory, as before.
    expect(service.router.route(wake(target, "turn-2", "child-a"))).toBe(true);
    await service.pump();
    expect(deliverRemote).toHaveBeenCalledTimes(1);
  });

  it("tells the copy a moved chat left when a report it passed on is refused, since its child may not be here to tell", async () => {
    const oldCopy = fakeRuntime(["old-copy"]);
    const { service } = setup({ project: oldCopy, deliverRemote: async () => "refused" });
    const target = "remote:dest-box:moved-parent-dest";
    rememberExternalChat(target, { scope: null, machineKey: "dest-box", machineName: "Mac Studio", permissionLevel: null });
    rememberForwardedParentWakeToken(target, "move-tok");

    expect(service.router.route(wake(target, "turn-1", "child-elsewhere"), { durable: true, forwardedFrom: "old-copy" })).toBe(true);
    await service.pump();
    expect(oldCopy.chats.noteForwardUndelivered).toHaveBeenCalledWith({
      sessionId: "old-copy",
      machineName: "Mac Studio",
      wake: expect.objectContaining({ childSessionId: "child-elsewhere", wakeText: "Your subagent finished" }),
      reason: "refused",
    });
  });

  it("hands undelivered waking remote outbox entries to the account queue before rest, keeps non-cloud targets for rest-wake retry, and drains origin:wake on the receiver", async () => {
    const deliverRemote = vi.fn(async () => "failed" as const);
    const { service } = setup({ deliverRemote });
    rememberExternalChat("remote:cloud-parent:parent-c", { scope: null, machineKey: "cloud-parent", machineName: "Cloud Parent", permissionLevel: "full-auto" });
    rememberExternalChat("remote:laptop-parent:parent-l", { scope: null, machineKey: "laptop-parent", machineName: "MacBook", permissionLevel: "full-auto" });
    rememberChildWakeToken("child-cloud", "tok-cloud");
    rememberChildWakeToken("child-peer", "tok-peer");
    rememberChildWakeToken("child-laptop", "tok-laptop");

    const peerWake = wake("remote:cloud-parent:parent-c", "turn-peer", "child-peer");
    peerWake.spawnKind = "peer";
    peerWake.spawnCompletion = { ...peerWake.spawnCompletion, spawnKind: "peer" };

    service.router.route(wake("remote:cloud-parent:parent-c", "turn-c", "child-cloud"));
    service.router.route(peerWake);
    service.router.route(wake("remote:laptop-parent:parent-l", "turn-l", "child-laptop"));
    await service.pump();

    const handedToQueue: Array<{ machineKey: string; parentChatSessionId: string; messageId: string; payload: unknown }> = [];
    const handed = await service.handoffRemoteToCloudQueue(async (target) => {
      if (target.machineKey === "cloud-parent") {
        handedToQueue.push(target);
        return "queued";
      }
      return "not_cloud";
    });
    expect(handed).toEqual({ queued: 1, remaining: 1 });
    expect(handedToQueue).toHaveLength(1);
    expect(handedToQueue[0]!.parentChatSessionId).toBe("parent-c");
    // Peer notices are never handed to the waking cloud queue.
    expect(handedToQueue.some((entry) => (entry.payload as { wake?: { childSessionId?: string } }).wake?.childSessionId === "child-peer")).toBe(false);
    // Remaining non-cloud target does not schedule a polling self-wake on a resting cloud box.
    expect(outboxRestWakeAfterMs({ nextRetryAt: service.nextRemoteRetryAt(), onMac: false, now: 1_000_000 })).toBeNull();

    // Receiving cloud computer drains `origin: "wake"` via `cloudChatMessageQueue` into `acceptRemoteWake`.
    const queueHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-wake-queue-"));
    dirs.push(queueHome);
    const acceptRemoteWake = vi.fn(async () => "delivered" as const);
    const reported: Array<{ messageId: string; state: string }> = [];
    const queue = createCloudChatMessageQueue({
      instanceId: "inst-receiver",
      adeHome: queueHome,
      logger: { info: () => {}, warn: () => {} },
      api: async () => ({
        computerMessages: async () => [{
          messageId: handedToQueue[0]!.messageId,
          machineKey: "cloud-parent",
          chatId: "parent-c",
          seq: 1,
          state: "queued",
          text: "",
          attachments: [],
          provider: null,
          modelId: null,
          signIn: null,
          error: null,
          launchId: null,
          createdAt: 1,
          updatedAt: 1,
          projectId: null,
          laneId: null,
          clientSendId: handedToQueue[0]!.messageId,
          targetKind: "chat",
          origin: "wake",
          remoteWake: handedToQueue[0]!.payload as never,
        }],
        claimComputerMessage: async () => ({}) as never,
        reportComputerMessage: async (_inst: string, messageId: string, body: { state: string }) => {
          reported.push({ messageId, state: body.state });
          return {} as never;
        },
      }) as never,
      locateChat: async () => null,
      chatProvider: async () => null,
      waitForChatIdle: async () => true,
      sendChatMessage: async () => { throw new Error("must not send remote wake as plain chat text"); },
      acceptRemoteWake,
      // The sender's clock: the wake's give-up time is a day after it.
      now: () => 1_000_000,
    });
    const drained = await queue.drain("test");
    expect(drained).toEqual({ listed: 1, done: true });
    expect(acceptRemoteWake).toHaveBeenCalledWith(handedToQueue[0]!.payload);
    expect(reported).toEqual([{ messageId: handedToQueue[0]!.messageId, state: "delivered" }]);
  });

  it("gives up a wake the account's queue holds at its give-up time, never lets a held one block the wakes behind it, and tells its child", async () => {
    const DAY_MS = 24 * 60 * 60_000;
    const childProject = fakeRuntime(["child-a", "child-b"]);
    const deliverRemote = vi.fn(async () => "failed" as const);
    const sender = setup({ project: childProject, deliverRemote });
    rememberExternalChat("remote:cloud-parent:parent-c", { scope: null, machineKey: "cloud-parent", machineName: "Cloud Parent", permissionLevel: "full-auto" });
    rememberChildWakeToken("child-a", "tok-a");
    rememberChildWakeToken("child-b", "tok-b");
    sender.service.router.route(wake("remote:cloud-parent:parent-c", "turn-a", "child-a"));
    sender.service.router.route(wake("remote:cloud-parent:parent-c", "turn-b", "child-b"));
    await sender.service.pump();
    const triedDirectly = deliverRemote.mock.calls.length;

    const handed: CloudQueueWakeHandoffTarget[] = [];
    await expect(sender.service.handoffRemoteToCloudQueue(async (target) => {
      handed.push(target);
      return "held";
    })).resolves.toEqual({ queued: 2, remaining: 0 });
    expect(handed.map((target) => target.payload.wake.giveUpAt)).toEqual([1_000_000 + DAY_MS, 1_000_000 + DAY_MS]);
    // The queue delivers them from here on: no rest wake for them, never tried from here.
    expect(sender.service.nextRemoteRetryAt()).toBeNull();
    sender.advance(10 * 60_000);
    await sender.service.pump();
    expect(deliverRemote).toHaveBeenCalledTimes(triedDirectly);

    // The receiving computer: child-a's wake is held (its child unknown there), child-b's lands.
    const queueHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-wake-queue-"));
    dirs.push(queueHome);
    let receiverNow = 1_000_000;
    const states = new Map(handed.map((target) => [target.messageId, "queued"]));
    const reported: Array<{ messageId: string; state: string; error?: string }> = [];
    const acceptRemoteWake = vi.fn(async (payload: unknown) =>
      ((payload as RemoteWakePayload).wake.childSessionId === "child-a" ? "pending" as const : "delivered" as const));
    const queue = createCloudChatMessageQueue({
      instanceId: "inst-receiver",
      adeHome: queueHome,
      logger: { info: () => {}, warn: () => {} },
      api: async () => ({
        computerMessages: async () => handed
          .map((target, index) => ({
            messageId: target.messageId,
            machineKey: "cloud-parent",
            chatId: "parent-c",
            seq: index + 1,
            state: states.get(target.messageId)!,
            text: "",
            attachments: [],
            provider: null,
            modelId: null,
            signIn: null,
            error: null,
            launchId: null,
            createdAt: 1_000_000,
            updatedAt: 1_000_000,
            projectId: null,
            laneId: null,
            clientSendId: target.messageId,
            targetKind: "chat",
            origin: "wake",
            remoteWake: target.payload as never,
          }))
          .filter((message) => message.state === "queued" || message.state === "sending"),
        claimComputerMessage: async (_inst: string, messageId: string) => {
          states.set(messageId, "sending");
          return {} as never;
        },
        reportComputerMessage: async (_inst: string, messageId: string, body: { state: string; error?: string }) => {
          states.set(messageId, body.state);
          reported.push({ messageId, state: body.state, ...(body.error ? { error: body.error } : {}) });
          return {} as never;
        },
      }) as never,
      locateChat: async () => null,
      chatProvider: async () => null,
      waitForChatIdle: async () => true,
      sendChatMessage: async () => { throw new Error("must not send remote wake as plain chat text"); },
      acceptRemoteWake,
      now: () => receiverNow,
    });
    const [wakeA, wakeB] = handed.map((target) => target.messageId);
    await expect(queue.drain("test")).resolves.toEqual({ listed: 2, done: false });
    expect(reported).toEqual([{ messageId: wakeB, state: "delivered" }]);

    // At its give-up time the held one is failed, never delivered late.
    receiverNow = 1_000_000 + DAY_MS;
    await expect(queue.drain("test")).resolves.toEqual({ listed: 1, done: true });
    expect(acceptRemoteWake).toHaveBeenCalledTimes(2);
    expect(reported).toEqual([
      { messageId: wakeB, state: "delivered" },
      { messageId: wakeA, state: "failed", error: expect.stringContaining("give-up time") },
    ]);

    // The sender's next rest asks again (the same ids) and learns what became of each.
    sender.advance(DAY_MS);
    await expect(sender.service.handoffRemoteToCloudQueue(async (target) => {
      const settled = reported.find((entry) => entry.messageId === target.messageId);
      return settled?.state === "failed"
        ? { undelivered: readRemoteWakeUndeliveredReason(settled.error) }
        : settled?.state === "delivered" ? "delivered" : "held";
    })).resolves.toEqual({ queued: 0, remaining: 0 });
    expect(childProject.chats.noteExternalParentUnreachable).toHaveBeenCalledTimes(1);
    expect(childProject.chats.noteExternalParentUnreachable).toHaveBeenCalledWith(expect.objectContaining({
      childSessionId: "child-a",
      childTurnId: "turn-a",
      reason: "gave_up",
    }));
    const askedAgain = vi.fn(async () => "held" as const);
    await sender.service.handoffRemoteToCloudQueue(askedAgain);
    expect(askedAgain).not.toHaveBeenCalled();
  });

  it("waits while a scout computer is not hosted yet and delivers to the scout's replacement chatId once hosted", async () => {
    const queueHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-scout-queue-"));
    dirs.push(queueHome);
    let state = "queued";
    let hostedChatId: string | null = null;
    const reported: Array<{ messageId: string; state: string; sessionId?: string | null }> = [];
    const sent: Array<{ projectId: string; sessionId: string; text: string }> = [];
    const providerCalls: Array<{ projectId: string; sessionId: string }> = [];
    const queue = createCloudChatMessageQueue({
      instanceId: "inst-scout",
      adeHome: queueHome,
      logger: { info: () => {}, warn: () => {} },
      api: async () => ({
        computerMessages: async () => (state === "queued" || state === "sending"
          ? [{
              messageId: "msg-stale-1",
              machineKey: "mk-scout",
              chatId: "old-chat-id",
              seq: 1,
              state,
              text: "Hello scout",
              attachments: [],
              provider: null,
              modelId: null,
              signIn: null,
              error: null,
              launchId: null,
              createdAt: 1_000_000,
              updatedAt: 1_000_000,
              projectId: null,
              laneId: null,
              clientSendId: "send-stale-1",
              targetKind: "chat",
            }]
          : []),
        claimComputerMessage: async () => {
          state = "sending";
          return {} as never;
        },
        reportComputerMessage: async (_inst: string, messageId: string, body: { state: string; sessionId?: string | null }) => {
          state = body.state;
          reported.push({ messageId, state: body.state, sessionId: body.sessionId });
          return {} as never;
        },
      }) as never,
      locateChat: async () => (hostedChatId
        ? { projectId: "daex-bots-scope", rootPath: queueHome, chatId: hostedChatId }
        : { wait: true }),
      chatProvider: async (projectId, sessionId) => {
        providerCalls.push({ projectId, sessionId });
        return "codex";
      },
      waitForChatIdle: async () => true,
      sendChatMessage: async (projectId, sessionId, message) => {
        sent.push({ projectId, sessionId, text: message.text });
      },
      now: () => 1_000_000,
    });

    // While the scout is not hosted yet, the message waits (never fails).
    await expect(queue.drain("start")).resolves.toEqual({ listed: 1, done: false });
    expect(reported).toEqual([]);
    expect(sent).toEqual([]);

    // Once hosted, the queue uses the scout's new chatId for provider/send while acknowledging the message.
    hostedChatId = "new-scout-chat";
    await expect(queue.drain("woke")).resolves.toEqual({ listed: 1, done: true });
    expect(providerCalls).toEqual([{ projectId: "daex-bots-scope", sessionId: "new-scout-chat" }]);
    expect(sent).toEqual([{ projectId: "daex-bots-scope", sessionId: "new-scout-chat", text: "Hello scout" }]);
    expect(reported).toEqual([{ messageId: "msg-stale-1", state: "delivered", sessionId: "old-chat-id" }]);
  });

  it("honors a moved chat's grant another brain on the same home recorded, and no brain's write drops another's", async () => {
    const destProject = fakeRuntime(["moved-a", "moved-b"]);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cross-scope-"));
    dirs.push(stateDir);
    // Both brains read the home before either grant is recorded.
    const brainA = setup({ project: destProject, stateDir, ownerId: "brain-a" });
    const brainB = setup({ project: destProject, stateDir, ownerId: "brain-b" });
    const grant = (parentChatSessionId: string, wakeToken: string) => ({
      parentChatSessionId,
      parentProjectRoot: "/projects/b",
      sourceMachineKey: "cloud-source",
      sourceMachineName: "Cloud Box",
      wakeToken,
    });
    const forwarded = (parentChatSessionId: string, wakeToken: string, childTurnId: string) => ({
      parentChatSessionId,
      wakeToken,
      wake: (({ parentSessionId: _p, childProjectRoot: _r, ...rest }) => rest)(wake(`remote:dest-box:${parentChatSessionId}`, childTurnId, "child-elsewhere")),
    });
    expect(brainB.service.router.recordMovedParentGrant?.(grant("moved-b", "tok-b"))).toBe(true);
    expect(brainA.service.router.recordMovedParentGrant?.(grant("moved-a", "tok-a"))).toBe(true);

    // B never saw A's grant, yet takes the report it vouches for.
    await expect(brainB.service.acceptRemoteWake(forwarded("moved-a", "tok-a", "turn-1"))).resolves.toBe("delivered");
    // A's write kept B's grant: a brain starting now honors both.
    const brainC = setup({ project: destProject, stateDir, ownerId: "brain-c" });
    await expect(brainC.service.acceptRemoteWake(forwarded("moved-b", "tok-b", "turn-2"))).resolves.toBe("delivered");
    await expect(brainC.service.acceptRemoteWake(forwarded("moved-a", "tok-a", "turn-3"))).resolves.toBe("delivered");
    expect(destProject.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(3);
  });

  it("sets a damaged shared file aside instead of overwriting it or failing every save, and keeps both brains' records after", () => {
    const { service, stateDir } = setup({});
    const grantsFile = path.join(stateDir, "moved-parent-grants.json");
    const storeFile = path.join(stateDir, "external-chats.json");
    // Files on the home that read but do not parse (written by atomic rename, so damaged for good).
    const damagedGrants = '[{"parentChatSessionId":"moved-other"';
    const damagedStore = '{"childWakeTokens":{"child-other"';
    fs.writeFileSync(grantsFile, damagedGrants);
    fs.writeFileSync(storeFile, damagedStore);
    const grant = (parentChatSessionId: string) => ({
      parentChatSessionId,
      parentProjectRoot: "/projects/b",
      sourceMachineKey: "cloud-source",
      sourceMachineName: "Cloud Box",
      wakeToken: `tok-${parentChatSessionId}`,
    });
    const asideOf = (file: string) => fs.readdirSync(stateDir).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));

    // Saved: the damaged copies are kept beside the files, never deleted, and this brain's records are written fresh.
    expect(service.router.recordMovedParentGrant?.(grant("moved-here"))).toBe(true);
    expect(rememberForwardedParentWakeToken("remote:box:moved", "tok-move")).toBe(true);
    expect(asideOf(grantsFile).map((name) => fs.readFileSync(path.join(stateDir, name), "utf8"))).toEqual([damagedGrants]);
    expect(asideOf(storeFile).map((name) => fs.readFileSync(path.join(stateDir, name), "utf8"))).toEqual([damagedStore]);
    expect((JSON.parse(fs.readFileSync(storeFile, "utf8")) as { movedParentWakeTokens: Record<string, unknown> }).movedParentWakeTokens)
      .toHaveProperty(["target:remote:box:moved"]);

    // Another brain then writes the file whole: the next save merges it in and keeps this brain's earlier grant too.
    fs.writeFileSync(grantsFile, JSON.stringify([{ ...grant("moved-other"), parentScope: null, recordedAt: 1_000_000, usedAt: 1_000_000 }]));
    expect(service.router.recordMovedParentGrant?.(grant("moved-later"))).toBe(true);
    const saved = (JSON.parse(fs.readFileSync(grantsFile, "utf8")) as Array<{ parentChatSessionId: string }>).map((entry) => entry.parentChatSessionId);
    expect(saved.sort()).toEqual(["moved-here", "moved-later", "moved-other"]);
  });

  it("finds a deleted copy's route and a token another brain on the home saved, and never erases them with its own save", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-external-chats-"));
    dirs.push(stateDir);
    const storeFile = path.join(stateDir, "external-chats.json");
    // Another brain's save: a read-merge-write of its own, with an atomic rename.
    const otherBrainSaves = (change: (stored: Record<string, Record<string, unknown>>) => void) => {
      const stored = JSON.parse(fs.readFileSync(storeFile, "utf8")) as Record<string, Record<string, unknown>>;
      change(stored);
      fs.writeFileSync(`${storeFile}.other`, JSON.stringify(stored));
      fs.renameSync(`${storeFile}.other`, storeFile);
    };
    configureExternalChatStore(storeFile);
    rememberChildWakeToken("child-here", "tok-here");
    otherBrainSaves((stored) => {
      stored.childWakeTokens!["child-there"] = { token: "tok-there", usedAt: Date.now() };
      stored.deletedMovedCopies = {
        "old-copy": { movedChatId: "remote:box:moved", machineKey: "box", machineName: "Box", wakeToken: "tok-move", projectRoot: "/projects/b", usedAt: Date.now() },
      };
    });
    // This brain read the file before that save, and saves again.
    rememberChildWakeToken("child-later", "tok-later");

    // A brain starting now finds all of it.
    configureExternalChatStore(storeFile);
    expect(childWakeToken("child-there")).toBe("tok-there");
    expect(childWakeToken("child-here")).toBe("tok-here");
    expect(childWakeToken("child-later")).toBe("tok-later");
    // One saved after this brain read the file: its miss reads the file again.
    otherBrainSaves((stored) => {
      stored.childWakeTokens!["child-new"] = { token: "tok-new", usedAt: Date.now() };
    });
    expect(childWakeToken("child-new")).toBe("tok-new");
    expect(movedChatOfDeletedCopy("old-copy")).toMatchObject({ movedChatId: "remote:box:moved", projectRoot: "/projects/b" });
    // A route saved right after that miss: found at once, not after the miss throttle, or its report is dropped as parent_gone.
    otherBrainSaves((stored) => {
      stored.deletedMovedCopies!["old-copy-2"] = { movedChatId: "remote:box:moved-2", machineKey: "box", machineName: "Box", wakeToken: "tok-move-2", projectRoot: "/projects/b", usedAt: Date.now() };
    });
    expect(movedChatOfDeletedCopy("old-copy-2")).toMatchObject({ movedChatId: "remote:box:moved-2" });
  });

  it("mirrors a project child's pending card into a parent scout in botsScope and routes answers back to the child", async () => {
    const bots = fakeRuntime(["scout-session-1"]);
    const project = fakeRuntime(["child-lane-1"]);
    const { service } = setup({ bots, project });
    rememberExternalChat("scout-session-1", {
      scope: { kind: "bots" },
      machineKey: null,
      machineName: null,
      permissionLevel: "full-auto",
    });

    const mirroredRequest = {
      requestId: "child_card:child-lane-1:item-9",
      itemId: "child_card:child-lane-1:item-9",
      source: "ade" as const,
      kind: "question" as const,
      title: "Pick a database",
      description: "Pick a database",
      questions: [{ id: "q1", header: "DB", question: "Postgres or SQLite?", allowsFreeform: true }],
      allowsFreeform: true,
      blocking: true,
      canProceedWithoutAnswer: false,
      turnId: null,
      subagent: { key: "child-lane-1", name: "Backend lane", background: true },
    };

    service.router.mirrorChildPendingInput?.({
      kind: "open",
      parentSessionId: "scout-session-1",
      childSessionId: "child-lane-1",
      childProjectRoot: "/projects/a",
      childItemId: "item-9",
      eventKind: "tool_call",
      requestKind: "question",
      description: "Pick a database",
      detail: null,
      request: mirroredRequest,
    });
    await vi.waitFor(() => expect(bots.chats.receiveExternalChildPendingInput).toHaveBeenCalledTimes(1));
    expect(bots.chats.receiveExternalChildPendingInput).toHaveBeenCalledWith(expect.objectContaining({
      kind: "open",
      parentSessionId: "scout-session-1",
      childSessionId: "child-lane-1",
      childItemId: "item-9",
    }));
    // Still-open cards can be replayed synchronously if the parent runtime restarts.
    expect(service.router.collectExternalChildPendingInputs?.("scout-session-1")).toHaveLength(1);

    await service.router.respondToExternalChildPendingInput?.({
      childProjectRoot: "/projects/a",
      childSessionId: "child-lane-1",
      childItemId: "item-9",
      unattributed: true,
      response: {
        sessionId: "scout-session-1",
        itemId: "child_card:child-lane-1:item-9",
        decision: "accept",
        responseText: "Postgres",
      },
    });
    expect(project.chats.respondToInput).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "child-lane-1",
        itemId: "item-9",
        decision: "accept",
        responseText: "Postgres",
        unattributed: true,
      }),
    );

    service.router.mirrorChildPendingInput?.({
      kind: "resolved",
      parentSessionId: "scout-session-1",
      childSessionId: "child-lane-1",
      childItemId: "item-9",
      resolution: "accepted",
    });
    expect(service.router.collectExternalChildPendingInputs?.("scout-session-1")).toEqual([]);
  });

  it("deterministically closes a local cross-scope mirrored card when a reloaded child settles without emitting resolved, redacting secrets and omitting answers on cancel", async () => {
    const bots = fakeRuntime(["scout-session-1"]);
    const project = fakeRuntime(["child-lane-1"]);
    const { service } = setup({ bots, project });
    rememberExternalChat("scout-session-1", {
      scope: { kind: "bots" },
      machineKey: null,
      machineName: null,
      permissionLevel: "full-auto",
    });
    const openLocalCard = (itemId: string) => {
      service.router.mirrorChildPendingInput?.({
        kind: "open",
        parentSessionId: "scout-session-1",
        childSessionId: "child-lane-1",
        childProjectRoot: "/projects/b",
        childItemId: itemId,
        eventKind: "tool_call",
        requestKind: "question",
        description: "Which region?",
        detail: null,
        request: {
          requestId: `child_card:child-lane-1:${itemId}`,
          itemId: `child_card:child-lane-1:${itemId}`,
          source: "ade",
          kind: "question",
          title: "Which region?",
          description: "Which region?",
          questions: [
            { id: "q1", header: "Region", question: "US or EU?", allowsFreeform: true },
            { id: "secret_tok", header: "Token", question: "Deploy token?", isSecret: true },
          ],
          allowsFreeform: true,
          blocking: true,
          canProceedWithoutAnswer: false,
          turnId: null,
        },
      });
    };
    openLocalCard("item-reload");
    await vi.waitFor(() => expect(bots.chats.receiveExternalChildPendingInput).toHaveBeenCalledTimes(1));

    // Child runtime reloaded and lost mirror tracking: respondToInput resolves without emitting resolved.
    await service.router.respondToExternalChildPendingInput?.({
      childProjectRoot: "/projects/b",
      childSessionId: "child-lane-1",
      childItemId: "item-reload",
      response: {
        sessionId: "scout-session-1",
        itemId: "child_card:child-lane-1:item-reload",
        decision: "accept",
        answers: { q1: "US", secret_tok: "tok-super-secret" },
      },
    });
    expect(service.router.collectExternalChildPendingInputs?.("scout-session-1")).toEqual([]);
    const acceptedEvent = bots.chats.receiveExternalChildPendingInput.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(acceptedEvent).toMatchObject({
      kind: "resolved",
      parentSessionId: "scout-session-1",
      childSessionId: "child-lane-1",
      childItemId: "item-reload",
      resolution: "accepted",
      answers: { q1: "US" },
    });
    expect(acceptedEvent.answers).not.toHaveProperty("secret_tok");

    // Cancel/decline must omit `answers` entirely.
    openLocalCard("item-cancel");
    await vi.waitFor(() => expect(service.router.collectExternalChildPendingInputs?.("scout-session-1")).toHaveLength(1));
    await service.router.respondToExternalChildPendingInput?.({
      childProjectRoot: "/projects/b",
      childSessionId: "child-lane-1",
      childItemId: "item-cancel",
      response: {
        sessionId: "scout-session-1",
        itemId: "child_card:child-lane-1:item-cancel",
        decision: "cancel",
        answers: { q1: "EU", secret_tok: "tok-cancelled-secret" },
      },
    });
    expect(service.router.collectExternalChildPendingInputs?.("scout-session-1")).toEqual([]);
    const cancelledEvent = bots.chats.receiveExternalChildPendingInput.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(cancelledEvent).toMatchObject({
      kind: "resolved",
      parentSessionId: "scout-session-1",
      childSessionId: "child-lane-1",
      childItemId: "item-cancel",
      resolution: "cancelled",
    });
    expect(cancelledEvent).not.toHaveProperty("answers");
  });

  it("migrates local outbox entries and local mirrored cards on rebindRemoteChildrenParent even with zero remote children", async () => {
    let leadDelivered = false;
    const personal = fakeRuntime(["old-lead"], async () => {
      leadDelivered = true;
      return "failed";
    });
    const bots = fakeRuntime(["new-scout"]);
    const project = fakeRuntime(["local-child-1"]);
    const { service } = setup({ personal, bots, project });
    rememberExternalChat("old-lead", { scope: { kind: "personal" }, machineKey: null, machineName: null, permissionLevel: "full-auto" });
    rememberExternalChat("new-scout", { scope: { kind: "bots" }, machineKey: null, machineName: null, permissionLevel: "full-auto" });

    // Queue a local wake that failed to deliver to old-lead and stays in outbox.
    expect(service.router.route(wake("old-lead", "turn-local-1", "local-child-1"))).toBe(true);
    await service.pump();
    expect(leadDelivered).toBe(true);
    expect(bots.chats.deliverExternalChildCompletion).not.toHaveBeenCalled();

    // Open a local mirrored card for old-lead.
    service.router.mirrorChildPendingInput?.({
      kind: "open",
      parentSessionId: "old-lead",
      childSessionId: "local-child-1",
      childProjectRoot: "/projects/b",
      childItemId: "item-local-1",
      eventKind: "tool_call",
      requestKind: "question",
      description: "Deploy?",
      detail: null,
      request: {
        requestId: "child_card:local-child-1:item-local-1",
        itemId: "child_card:local-child-1:item-local-1",
        source: "ade",
        kind: "question",
        title: "Deploy?",
        description: "Deploy?",
        questions: [{ id: "q1", header: "Deploy", question: "Ship now?", allowsFreeform: true }],
        allowsFreeform: true,
        blocking: true,
        canProceedWithoutAnswer: false,
        turnId: null,
      },
    });
    expect(service.router.collectExternalChildPendingInputs?.("old-lead")).toHaveLength(1);

    // Rebind from old-lead to new-scout with ZERO remote children recorded.
    expect(service.rebindRemoteChildrenParent("old-lead", "new-scout", { kind: "bots" })).toBe(0);
    await vi.waitFor(() => expect(bots.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));
    expect(bots.chats.deliverExternalChildCompletion).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: "new-scout",
      childSessionId: "local-child-1",
    }));
    expect(service.router.collectExternalChildPendingInputs?.("old-lead")).toEqual([]);
    expect(service.router.collectExternalChildPendingInputs?.("new-scout")).toEqual([
      expect.objectContaining({ parentSessionId: "new-scout", childSessionId: "local-child-1", childItemId: "item-local-1" }),
    ]);
    await vi.waitFor(() => expect(bots.chats.receiveExternalChildPendingInput).toHaveBeenCalledWith(expect.objectContaining({
      kind: "open",
      parentSessionId: "new-scout",
      childSessionId: "local-child-1",
      childItemId: "item-local-1",
    })));
  });

  it("redirects an in-flight outbox wake and closes a mid-flight answered remote card on the new Scout when rebindRemoteChildrenParent races both", async () => {
    let settleLeadWake!: (result: "parent_gone" | "delivered") => void;
    const personal = fakeRuntime(["old-lead"], () => new Promise<string>((resolve) => {
      settleLeadWake = resolve;
    }));
    const bots = fakeRuntime(["new-scout"]);
    const project = fakeRuntime(["local-child-race"]);
    let settleRemoteAnswer!: (result: "delivered") => void;
    const deliverRemoteCard = vi.fn(() => new Promise<"delivered">((resolve) => {
      settleRemoteAnswer = resolve;
    }));
    const { service } = setup({ personal, bots, project, deliverRemoteCard });
    rememberExternalChat("old-lead", { scope: { kind: "personal" }, machineKey: null, machineName: null, permissionLevel: "full-auto" });
    rememberExternalChat("new-scout", { scope: { kind: "bots" }, machineKey: null, machineName: null, permissionLevel: "full-auto" });
    service.recordRemoteChild({
      parentChatSessionId: "old-lead",
      parentScope: { kind: "personal" },
      childSessionId: "remote-child-race",
      machineKey: "mk-remote",
      machineName: "Cloud Box",
      wakeToken: "tok-race",
    });

    // Open a remote mirrored card on old-lead.
    expect(await service.acceptRemoteWake({
      parentChatSessionId: "old-lead",
      wakeToken: "tok-race",
      fromMachineKey: "mk-remote",
      card: {
        kind: "open",
        childSessionId: "remote-child-race",
        childItemId: "ask-race",
        childTurnId: "turn-r1",
        eventKind: "tool_call",
        description: "Confirm?",
        request: {
          requestId: "ask-race", source: "codex", kind: "question", allowsFreeform: true, blocking: true, canProceedWithoutAnswer: false,
          questions: [
            { id: "q", question: "Confirm?" },
            { id: "secret", question: "Secret?", isSecret: true },
          ],
        },
      },
      wake: { notice: "awaiting_user" },
    })).toBe("delivered");

    // Start BOTH an in-flight local outbox wake AND an in-flight remote card answer against old-lead.
    expect(service.router.route(wake("old-lead", "turn-race", "local-child-race"))).toBe(true);
    await vi.waitFor(() => expect(personal.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));
    const answerPromise = service.router.respondToExternalChildPendingInput!({
      childProjectRoot: "",
      childSessionId: "remote-child-race",
      childItemId: "ask-race",
      response: { sessionId: "old-lead", itemId: "mirrored", decision: "accept", answers: { q: "ok", secret: "shh" } },
    });
    await vi.waitFor(() => expect(deliverRemoteCard).toHaveBeenCalledTimes(1));

    // Rebind from old-lead to new-scout while BOTH operations are in flight.
    expect(service.rebindRemoteChildrenParent("old-lead", "new-scout", { kind: "bots" })).toBe(1);
    await vi.waitFor(() => expect(bots.chats.receiveExternalChildPendingInput).toHaveBeenCalledWith(expect.objectContaining({
      kind: "open",
      parentSessionId: "new-scout",
      childSessionId: "remote-child-race",
      childItemId: "ask-race",
    })));

    // Settle the in-flight card answer ("delivered") and the old-lead wake ("parent_gone").
    settleRemoteAnswer("delivered");
    await answerPromise;
    settleLeadWake("parent_gone");

    // Card closed deterministically on new-scout (with secret redacted) and no stale cards left on either parent.
    expect(service.router.collectExternalChildPendingInputs?.("old-lead")).toEqual([]);
    expect(service.router.collectExternalChildPendingInputs?.("new-scout")).toEqual([]);
    const closedOnScout = bots.chats.receiveExternalChildPendingInput.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(closedOnScout).toMatchObject({
      kind: "resolved",
      parentSessionId: "new-scout",
      childSessionId: "remote-child-race",
      childItemId: "ask-race",
      resolution: "accepted",
      answers: { q: "ok" },
    });
    expect(closedOnScout.answers).not.toHaveProperty("secret");

    // In-flight wake redirected cleanly to new-scout instead of dropping as parent_gone.
    await vi.waitFor(() => expect(bots.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(1));
    expect(bots.chats.deliverExternalChildCompletion).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: "new-scout",
      childSessionId: "local-child-race",
    }));
    expect(project.chats.noteExternalParentUnreachable).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(service.hasActiveDeliveries()).toBe(false));
  });

  it("cancels provisioning DAEX Cloud subagent launches only on confirmed cancel and surfaces locate errors on no-op cancel", async () => {
    const cancelled: Array<{ launchId: string; parentChatSessionId: string }> = [];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { service, stateDir } = setup({
      callRemote: async () => { throw new Error("machine unreachable"); },
      cancelCloudLaunch: async (input) => {
        cancelled.push(input);
        if (input.launchId === "launch-err") throw new Error("cloud api offline");
        if (input.launchId === "launch-noop" || input.launchId === "launch-bound-noop") return null;
        return { launch: { launchId: input.launchId, phase: "cancelled" } };
      },
      logger,
    });
    for (const [id, extra] of [
      ["launch-ok", { machineKey: null }],
      ["launch-noop", { machineKey: null }],
      ["launch-err", { machineKey: null }],
      ["launch-bound-noop", { machineKey: "mk-cloud-1" }],
      ["launch-peer", { machineKey: null, peer: true as const }],
    ] as const) {
      service.recordRemoteChild({
        parentChatSessionId: "lead-del", parentScope: { kind: "project", projectId: "project-b" },
        childSessionId: id, machineName: "DAEX Cloud", cloud: true, wakeToken: `tok-${id}`, ...extra,
      });
    }
    expect(service.countActiveRemoteChildren("lead-del")).toBe(4);
    service.router.deleteSubagentsElsewhere?.(["lead-del"]);
    await vi.waitFor(() => expect(cancelled).toHaveLength(4));
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith("cross_scope_chats.subagent_delete_failed", expect.objectContaining({ step: "cloud_launch", error: "cloud api offline" })));
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith("cross_scope_chats.subagent_delete_failed", expect.objectContaining({ step: "other_machine", error: "machine unreachable" })));
    expect(logger.info).toHaveBeenCalledWith("cross_scope_chats.cloud_launch_cancelled", expect.objectContaining({ launchId: "launch-ok" }));
    expect(logger.info).not.toHaveBeenCalledWith("cross_scope_chats.cloud_launch_cancelled", expect.objectContaining({ launchId: "launch-noop" }));
    expect(logger.warn).toHaveBeenCalledWith("cross_scope_chats.cloud_launch_cancel_skipped", expect.objectContaining({ launchId: "launch-noop", reason: "launch_not_found" }));
    // Only the confirmed cancel (`launch-ok`) cleared `working`; failed/no-op cancels remain `working: true`.
    expect(service.countActiveRemoteChildren("lead-del")).toBe(3);
    expect(setup({ stateDir }).service.countActiveRemoteChildren("lead-del")).toBe(3);
  });

  it("fails retryably on indeterminate scopes, persists deleted-parent tombstones across restarts, guards deliverLocally races, and falls back to hint past stale transcripts", async () => {
    const onDeleteParents = vi.fn(), cancelCloudLaunch = vi.fn(), logger = { info: vi.fn(), warn: vi.fn() };
    let blocked = true, nowMs = 1_000_000;
    const { service, stateDir } = setup({
      projects: [{ projectId: "project-b", rootPath: "/projects/b" }],
      isOpenBlocked: (id) => blocked && id === "project-b",
      scopeGet: async () => { throw new Error("disk busy"); },
      onDeleteParents, cancelCloudLaunch, logger, now: () => nowMs,
    });
    const req = { requestId: "req-b", itemId: "item-b", source: "claude", kind: "approval", blocking: true, canProceedWithoutAnswer: false, questions: [] } as never;
    const localCard = (parentSessionId: string, childItemId: string) => ({ kind: "open" as const, parentSessionId, childSessionId: "child-b", childProjectRoot: "/projects/b", childItemId, eventKind: "tool_call" as const, description: "Approve?", request: req });
    const openHb = { parentChatSessionId: "lead-keep", wakeToken: "tok-cloud-prov-1", fromMachineKey: "mk-1", card: { kind: "open", childSessionId: "cloud-prov-1", childItemId: "item-hb", eventKind: "tool_call", description: "Approve?", request: req } };
    rememberChildWakeToken("child-b", "tok-b");
    service.recordRemoteChild({ parentChatSessionId: "lead-keep", parentScope: { kind: "project", projectId: "project-b" }, childSessionId: "cloud-prov-1", machineKey: "mk-1", machineName: "DAEX Cloud", cloud: true, wakeToken: "tok-cloud-prov-1" });
    service.router.mirrorChildPendingInput?.(localCard("lead-keep", "item-b"));
    const wake = { childSessionId: "cloud-prov-1", childTitle: "Child", childProvider: "claude", spawnKind: "subagent" as const, resultStatus: "completed" as const, wakeText: "done", spawnCompletion: { childSessionId: "cloud-prov-1", childTurnId: "t-1", status: "completed" as const } };
    for (const nextBlocked of [true, false]) {
      blocked = nextBlocked;
      expect(await service.acceptRemoteWake({ parentChatSessionId: "lead-keep", wakeToken: "tok-cloud-prov-1", wake })).toBe("failed");
      if (blocked) expect(await service.acceptRemoteWake({ wakeToken: "tok-b", cardAnswer: { childSessionId: "child-b", childItemId: "item-b", response: { decision: "accept" } } })).toBe("failed");
      const err = await service.router.respondToExternalChildPendingInput?.({ childSessionId: "child-b", childProjectRoot: "/projects/b", childItemId: "item-b", response: { sessionId: "child-b", itemId: "item-b", decision: "accept" } }).then(() => null, (caught: unknown) => caught);
      expect(err).toBeInstanceOf(Error);
      expect(isChildCardNotWaitingError(err)).toBe(false);
    }
    expect(logger.warn).toHaveBeenCalledWith("cross_scope_chats.locate_boot_failed", expect.objectContaining({ projectId: "project-b" }));
    expect(service.router.collectExternalChildPendingInputs?.("lead-keep")).toHaveLength(1);
    service.recordRemoteChild({ parentChatSessionId: "lead-keep", parentScope: { kind: "project", projectId: "project-b" }, childSessionId: "cloud-prov-2", machineKey: null, machineName: "DAEX Cloud", cloud: true, wakeToken: "tok-cloud-prov-2" });
    service.router.pruneMirroredCardsForDeletedParents?.(["lead-keep"]);
    expect([service.router.collectExternalChildPendingInputs?.("lead-keep"), await service.acceptRemoteWake(openHb)]).toEqual([[], "parent_gone"]);
    service.router.mirrorChildPendingInput?.(localCard("lead-keep", "item-reopen"));
    expect([service.router.collectExternalChildPendingInputs?.("lead-keep"), service.countActiveRemoteChildren("lead-keep")]).toEqual([[], 1]);
    expect(onDeleteParents).not.toHaveBeenCalled();
    expect(cancelCloudLaunch).not.toHaveBeenCalled();
    // Restart preserves persisted tombstone in `deleted-parents.json` until 30d TTL expiry.
    service.stop();
    const restarted = setup({ stateDir, now: () => nowMs }).service;
    restarted.router.mirrorChildPendingInput?.(localCard("lead-keep", "item-reopen-2"));
    expect([await restarted.acceptRemoteWake(openHb), restarted.router.collectExternalChildPendingInputs?.("lead-keep")]).toEqual(["parent_gone", []]);
    nowMs += 30 * 24 * 60 * 60_000;
    const expiredSvc = setup({ stateDir, now: () => nowMs }).service;
    expiredSvc.router.mirrorChildPendingInput?.(localCard("lead-keep", "item-post-ttl"));
    expect(expiredSvc.router.collectExternalChildPendingInputs?.("lead-keep")).toHaveLength(1);
    // Stale `.jsonl` fallback, persisted heal across restart, and `deliverLocally` concurrent-delete race guard.
    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cross-scope-stale-")), liveDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cross-scope-live-"));
    dirs.push(staleDir, liveDir);
    fs.mkdirSync(resolveAdeLayout(staleDir).chatTranscriptsDir, { recursive: true });
    fs.writeFileSync(path.join(resolveAdeLayout(staleDir).chatTranscriptsDir, "lead-restored.jsonl"), "{}\n");
    const liveRt = fakeRuntime(["lead-restored", "lead-race"]), emptyRt = fakeRuntime([]), bootedIds: string[] = [];
    let liveBooted = false, deliverMode: "delete" | "gone" | "delivered" = "delete";
    const { service: healSvc, stateDir: healDir } = setup({
      projects: [{ projectId: "proj-stale", rootPath: staleDir }, { projectId: "proj-live", rootPath: liveDir }],
      scopeGetIfBooted: (id) => (id === "proj-live" && liveBooted ? Promise.resolve({ runtime: liveRt.runtime }) : null),
      scopeGet: async (id) => { bootedIds.push(id); return { runtime: id === "proj-live" ? liveRt.runtime : emptyRt.runtime }; },
    });
    expect([(await healSvc.locateChatBootingIfFound("lead-restored", { kind: "project", projectId: "proj-live" }))?.scope, bootedIds]).toEqual([{ kind: "project", projectId: "proj-live" }, ["proj-stale", "proj-live"]]);
    healSvc.router.pruneMirroredCardsForDeletedParents?.(["lead-restored"]);
    liveBooted = true;
    healSvc.router.mirrorChildPendingInput?.(localCard("lead-restored", "item-healed"));
    healSvc.router.pruneMirroredCardsForDeletedParents?.(["unrelated-parent"]);
    await vi.waitFor(() => expect(healSvc.router.collectExternalChildPendingInputs?.("lead-restored")).toHaveLength(1));
    const diskIds = () => (JSON.parse(fs.readFileSync(path.join(healDir, "deleted-parents.json"), "utf8")) as Array<{ parentSessionId: string }>).map((r) => r.parentSessionId);
    expect(diskIds()).toEqual(["unrelated-parent"]);
    healSvc.recordRemoteChild({ parentChatSessionId: "lead-race", parentScope: { kind: "project", projectId: "proj-live" }, childSessionId: "child-race", machineKey: "mk-1", machineName: "M1", wakeToken: "tok-race" });
    const raceWake = { parentChatSessionId: "lead-race", wakeToken: "tok-race", wake: { ...wake, childSessionId: "child-race", spawnCompletion: { ...wake.spawnCompletion, childSessionId: "child-race" } } };
    liveRt.chats.deliverExternalChildCompletion.mockImplementation(async () => { if (deliverMode === "delete") healSvc.router.pruneMirroredCardsForDeletedParents?.(["lead-race"]); return deliverMode === "delivered" ? "delivered" : "parent_gone"; });
    for (const [mode, res, ids] of [["delete", "parent_gone", ["unrelated-parent", "lead-race"]], ["gone", "parent_gone", ["unrelated-parent", "lead-race"]], ["delivered", "delivered", ["unrelated-parent"]]] as const) {
      deliverMode = mode;
      expect([await healSvc.acceptRemoteWake(raceWake), diskIds()]).toEqual([res, ids]);
    }
  });
});

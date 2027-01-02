import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";
import { configureExternalChatStore } from "../../../../desktop/src/main/services/chat/externalChats";
import { createTerminalWatchService } from "../../../../desktop/src/main/services/pty/terminalWatchService";
import { attachVerifiedRemoteTerminalWatcher } from "../../../../desktop/src/shared/terminalWatch";
import { createAdeRpcRequestHandler } from "../../adeRpcServer";
import { createMultiProjectRpcRequestHandler } from "../../multiProjectRpcServer";
import type { AdeRuntime } from "../../bootstrap";

function fakeCallerRuntime(
  ids: string[],
  options?: { liveness?: () => "active" | "idle"; archived?: Set<string> },
) {
  const chats = {
    deliverExternalChildCompletion: vi.fn(async () => "delivered"),
    noteExternalParentUnreachable: vi.fn(),
    noteForwardUndelivered: vi.fn(),
    receiveExternalChildPendingInput: vi.fn(),
    respondToInput: vi.fn(async () => undefined),
    messageSession: vi.fn(async () => undefined),
    getSessionSummary: vi.fn((id: string) => ({
      sessionId: id,
      status: options?.liveness?.() ?? "idle",
    })),
    getLiveness: vi.fn(async () => ({ status: options?.liveness?.() ?? "idle" })),
  };
  const sessionService = {
    get: vi.fn((id: string) =>
      ids.includes(id)
        ? { id, toolType: "claude-chat", archivedAt: options?.archived?.has(id) ? new Date().toISOString() : null }
        : null,
    ),
    notifyChanged: vi.fn(),
  };
  const runtime = {
    agentChatService: {
      permissionLevelOf: (id: string) => (ids.includes(id) ? "full-auto" : null),
      remoteTurnIdOf: () => null,
      ...chats,
    },
    sessionService,
  };
  return { runtime: runtime as unknown as AdeRuntime, chats, sessionService };
}

const dirs: string[] = [];
afterEach(() => {
  configureExternalChatStore(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setupCrossScope(options: {
  project?: ReturnType<typeof fakeCallerRuntime>;
  callRemote?: CrossScopeChatsDeps["callRemote"];
  deliverRemoteTerminalWatch?: CrossScopeChatsDeps["deliverRemoteTerminalWatch"];
  stateDir?: string;
  ownerId?: string;
  adoptLegacyOutbox?: boolean;
  initialClock?: number;
}) {
  let clock = options.initialClock ?? 1_000_000;
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-tw-"));
  if (!options.stateDir) dirs.push(stateDir);
  configureExternalChatStore(path.join(stateDir, "external-chats.json"));
  const service = createCrossScopeChats({
    projectRegistry: { list: () => [{ projectId: "project-b", rootPath: "/projects/b" }] },
    scopeRegistry: {
      get: async () => ({ runtime: options.project?.runtime ?? fakeCallerRuntime([]).runtime }),
      getIfBooted: () => (options.project ? Promise.resolve({ runtime: options.project.runtime }) : null),
      isOpenBlocked: () => false,
    },
    personalChatScope: null,
    deliverRemote: null,
    deliverRemoteCard: null,
    deliverRemoteTerminalWatch: options.deliverRemoteTerminalWatch ?? null,
    callRemote: options.callRemote ?? null,
    stateDir,
    ownerId: options.ownerId,
    adoptLegacyOutbox: options.adoptLegacyOutbox,
    now: () => clock,
  });
  return { service, stateDir, advance: (ms: number) => { clock += ms; } };
}

describe("cross-machine terminal watch", () => {
  it("authenticates provisional grants, formats wakes locally with authoritative machine name, dedupes seq, holds mid-turn, and merges cross-brain retirements", async () => {
    let liveness: "active" | "idle" = "idle";
    const project = fakeCallerRuntime(["chat-caller"], { liveness: () => liveness });
    const callRemote = vi.fn(async () => ({ stopped: [] }));
    const { service, stateDir } = setupCrossScope({ project, callRemote });

    expect(service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-1",
      wakeToken: "tok-watch-1",
      callerChatSessionId: "chat-caller",
      callerScope: { kind: "project", projectId: "project-b" },
      machineKey: "mk-mac",
      machineName: "Mac Studio",
      terminalId: "term-9",
      match: "ready",
      armedBy: "agent",
      lifetimeMs: 120_000,
    })).toBe(true);

    const makeWake = (seq: number) => ({
      wakeToken: "tok-watch-1",
      terminalWatch: {
        version: 1, grantId: "grant-1", watchId: "watch-9", seq,
        terminalId: "term-9", terminalTitle: "dev\nserver", match: "ready",
        excerpt: "Server ready on :3000", omittedLines: 0, matchedLines: 1,
        bytesSinceWake: 64, droppedChars: 0, wakeCount: seq - 1,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    });

    expect(await service.acceptRemoteWake({ ...makeWake(1), wakeToken: "wrong-token" })).toBe("refused");
    expect(await service.acceptRemoteWake(makeWake(1))).toBe("delivered");
    const firstMsg = (project.chats.messageSession.mock.calls[0] as unknown[])[0] as {
      text: string;
      metadata: { terminalWatchWake: { watchId: string; card: { title: string } } };
    };
    expect(firstMsg.text).toContain("on Mac Studio");
    expect(firstMsg.text).toContain('--machine "Mac Studio"');
    expect(firstMsg.metadata.terminalWatchWake.watchId).toBe("watch-9");

    service.finalizeRemoteTerminalWatch({
      grantId: "grant-1", watchId: "watch-9", machineName: "Mac Studio",
      projectId: "proj-remote", terminalId: "term-9", terminalTitle: "dev server",
      match: "ready", expiresAtMs: 1_120_000,
    });
    expect(await service.acceptRemoteWake(makeWake(1))).toBe("delivered");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(1);

    liveness = "active";
    expect(await service.acceptRemoteWake(makeWake(2))).toBe("pending");
    liveness = "idle";
    expect(await service.acceptRemoteWake(makeWake(2))).toBe("delivered");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(2);

    // Another brain retiring the grant on disk takes effect immediately on the next wake.
    setupCrossScope({ project, stateDir, callRemote }).service.retireRemoteTerminalWatch("grant-1", "unwatched");
    expect(await service.acceptRemoteWake(makeWake(2))).toBe("delivered");
    expect(await service.acceptRemoteWake(makeWake(3))).toBe("refused");
  });

  it("enforces the 20/hr rate limit even within the same millisecond and fires remote unwatch", async () => {
    const project = fakeCallerRuntime(["chat-caller"]);
    const callRemote = vi.fn(async () => ({ stopped: [] }));
    const { service } = setupCrossScope({ project, callRemote });

    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-cap", wakeToken: "tok-cap", callerChatSessionId: "chat-caller",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-cap", match: null, armedBy: "agent", lifetimeMs: 3_600_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-cap", watchId: "watch-cap", projectId: "proj-remote",
      terminalId: "term-cap", terminalTitle: "noisy", match: null, expiresAtMs: 4_600_000,
    });
    const capWake = (seq: number) => ({
      wakeToken: "tok-cap",
      terminalWatch: {
        version: 1, grantId: "grant-cap", watchId: "watch-cap", seq,
        terminalId: "term-cap", terminalTitle: "noisy", match: null,
        excerpt: `line ${seq}`, omittedLines: 0, matchedLines: 0,
        bytesSinceWake: 10, droppedChars: 0, wakeCount: seq - 1,
        finalReason: null, exitCode: null, mayWakeCloud: false,
      },
    });
    for (let seq = 1; seq <= 20; seq += 1) {
      expect(await service.acceptRemoteWake(capWake(seq))).toBe("delivered");
    }
    expect(service.listRemoteTerminalWatches({ chatSessionId: "chat-caller" })).toEqual([]);
    expect(callRemote).toHaveBeenCalledWith(expect.objectContaining({ machineKey: "mk-mac" }));
    expect(await service.acceptRemoteWake(capWake(21))).toBe("refused");
  });

  it("rebinds active remote watches, synthesizes watch_lost past grace, and persists target final wakes across restarts", async () => {
    const project = fakeCallerRuntime(["chat-caller", "chat-rebound"]);
    const deliverRemoteTerminalWatch = vi.fn(async () => "failed" as const);
    const { service, stateDir, advance } = setupCrossScope({ project, deliverRemoteTerminalWatch });

    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-lost", wakeToken: "tok-lost", callerChatSessionId: "chat-caller",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-lost", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-lost", watchId: "watch-lost", projectId: "proj-remote",
      terminalId: "term-lost", terminalTitle: "build", match: null, expiresAtMs: 1_060_000,
    });
    service.rebindRemoteChildrenParent("chat-caller", "chat-rebound", { kind: "project", projectId: "project-b" });
    expect(service.listRemoteTerminalWatches({ chatSessionId: "chat-rebound" }).map((w) => w.watchId)).toEqual(["watch-lost"]);

    advance(125_000);
    await service.checkExpiredRemoteTerminalWatches();
    expect(project.chats.messageSession).toHaveBeenCalledTimes(1);
    const lostMsg = (project.chats.messageSession.mock.calls[0] as unknown[])[0] as { sessionId: string; text: string };
    expect(lostMsg.sessionId).toBe("chat-rebound");
    expect(lostMsg.text).toContain("did not send a final update before the deadline");
    expect(service.listRemoteTerminalWatches({ chatSessionId: "chat-rebound" })).toEqual([]);

    service.enqueueRemoteTerminalWatchFinalWake({
      machineKey: "mk-caller",
      wakeToken: "tok-final",
      payload: {
        version: 1, grantId: "grant-final", watchId: "watch-final", seq: 5,
        terminalId: "term-f", terminalTitle: "test", match: null, excerpt: "PASS",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 4, droppedChars: 0, wakeCount: 1,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
    });
    await service.pump();
    expect(deliverRemoteTerminalWatch).toHaveBeenCalledTimes(1);
    expect(service.nextRemoteRetryAt()).not.toBeNull();
    const deliverAfterRestart = vi.fn(async () => "delivered" as const);
    const restarted = setupCrossScope({ stateDir, deliverRemoteTerminalWatch: deliverAfterRestart });
    // `service` enqueued at clock=1_125_000 (nextAttemptAt=1_155_000); advance restarted past it.
    restarted.advance(200_000);
    await restarted.service.pump();
    expect(deliverAfterRestart).toHaveBeenCalledTimes(1);
    expect(restarted.service.nextRemoteRetryAt()).toBeNull();
  });

  it("strips untrusted remoteWatcher and enforces foreign-caller ownership on terminal.watch", async () => {
    const foreignId = "remote:peer-device-1:caller-chat-1";
    const watchSpy = vi.fn(async (args: Record<string, unknown>) => ({
      watch: {
        watchId: "w-1", chatSessionId: String(args.chatSessionId ?? ""), terminalId: String(args.terminalId ?? ""),
        terminalTitle: "Shell", match: null, armedBy: "agent", status: "active",
        startedAt: new Date().toISOString(), expiresAt: new Date().toISOString(),
        stoppedAt: null, stopReason: null, wakeCount: 0, lastWokeAt: null, bytesSeen: 0, holding: false,
      },
      replaced: false,
    }));
    const runtime = {
      projectId: "proj-1",
      projectRoot: os.tmpdir(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      terminalWatchService: { watch: watchSpy, unwatch: vi.fn(), listWatches: vi.fn(() => []) },
      sessionService: {
        get: (id: string) => {
          if (id === "shell-own") return { id: "shell-own", toolType: "shell", laneId: "lane-primary", chatSessionId: foreignId };
          if (id === "shell-other") return { id: "shell-other", toolType: "shell", laneId: "lane-primary", chatSessionId: "local-person-chat" };
          if (id === "chat-local") return { id: "chat-local", toolType: "claude-chat", laneId: "lane-primary" };
          return null;
        },
        list: () => [],
      },
      ptyService: { list: () => [] },
      laneService: { list: () => [], get: () => null },
      agentChatService: { permissionLevelOf: () => "full-auto" },
    } as unknown as AdeRuntime;

    const verifiedWatcher = {
      foreignId, callerChatSessionId: "caller-chat-1",
      machineKey: "mk-peer", machineName: "Peer", wakeToken: "tok", grantId: "grant-1",
    };

    const callWatch = async (identity: Record<string, unknown>, args: Record<string, unknown>) => {
      const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { identity } });
      try {
        const res = await handler({
          jsonrpc: "2.0",
          id: 2,
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "watch", args } },
        }) as { isError?: boolean; error?: unknown; result?: { isError?: boolean } };
        return { isError: Boolean(res?.error || res?.isError || res?.result?.isError) };
      } catch {
        return { isError: true };
      }
    };

    // Local agent passing forged string `remoteWatcher`: stripped before reaching service.
    await callWatch({ callerId: "agent-local", role: "agent", chatSessionId: "chat-local" }, { terminalId: "shell-other", remoteWatcher: verifiedWatcher });
    expect(watchSpy).toHaveBeenCalledTimes(1);
    expect((watchSpy.mock.calls[0] as unknown[])[0]).not.toHaveProperty("remoteWatcher");

    // Foreign caller without verified symbol, targeting another chat's shell, or passing --command: all refused.
    const foreignIdent = { callerId: foreignId, role: "agent", chatSessionId: foreignId };
    expect((await callWatch(foreignIdent, { terminalId: "shell-own", remoteWatcher: verifiedWatcher })).isError).toBe(true);
    expect((await callWatch(foreignIdent, attachVerifiedRemoteTerminalWatcher({ terminalId: "shell-other" }, verifiedWatcher))).isError).toBe(true);
    expect((await callWatch(foreignIdent, attachVerifiedRemoteTerminalWatcher({ terminalId: "shell-own", command: "whoami" }, verifiedWatcher))).isError).toBe(true);

    // Foreign caller with verified symbol on its own shell: succeeds with verified remoteWatcher.
    watchSpy.mockClear();
    const allowed = await callWatch(foreignIdent, attachVerifiedRemoteTerminalWatcher({ terminalId: "shell-own" }, verifiedWatcher));
    expect(allowed.isError).toBe(false);
    expect(watchSpy).toHaveBeenCalledWith(expect.objectContaining({ remoteWatcher: verifiedWatcher }));
  });

  it("handles fast-exited remote terminals, renewable keep-awake leases, and restart outbox handoff on the target", async () => {
    const foreignId = "remote:peer-device-1:caller-chat-1";
    const watcher = {
      foreignId, callerChatSessionId: "caller-chat-1",
      machineKey: "mk-peer", machineName: "Peer", wakeToken: "tok", grantId: "grant-1",
    };
    let clock = 10_000;
    let live = false;
    const dataListeners: Array<(e: { sessionId: string; data: string }) => void> = [];
    const enqueuedFinals: Array<{ machineKey: string; payload: { finalReason: string | null } }> = [];
    const svc = createTerminalWatchService({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      ptyService: {
        onData: (cb) => { dataListeners.push(cb); return () => { dataListeners.length = 0; }; },
        onExit: () => () => {},
        readTerminal: async ({ terminalId }) => ({ terminalId: terminalId ?? "shell-own", data: "final line\n", nextSince: 11 }),
        hasLivePty: () => live,
      },
      sessionService: { get: () => ({ toolType: "shell", title: "Remote build", exitCode: 2 }) },
      messageSession: vi.fn(async () => undefined),
      deliverRemoteWake: vi.fn(async () => "delivered" as const),
      enqueueRemoteFinalWake: (target) => { enqueuedFinals.push(target); },
      now: () => clock,
      timing: { quietMs: 50, maxDelayMs: 200, heldRecheckMs: 50, remoteLeaseMs: 1_000 },
    });

    const exitedResult = await svc.watch({ chatSessionId: foreignId, terminalId: "shell-own", remoteWatcher: watcher });
    expect(exitedResult.exited).toEqual({ exitCode: 2, tail: "final line" });
    expect(exitedResult.watch.status).toBe("stopped");

    live = true;
    const armed = await svc.watch({ chatSessionId: foreignId, terminalId: "shell-own", remoteWatcher: watcher, lifetime: "2h" });
    expect(armed.watch.status).toBe("active");
    expect(armed.initialTail).toBe("final line");
    expect(svc.listActiveWatchedTerminalIds()).toEqual(["shell-own"]);
    clock += 1_500;
    expect(svc.listActiveWatchedTerminalIds()).toEqual([]);
    for (const listener of dataListeners) listener({ sessionId: "shell-own", data: "still alive\n" });
    expect(svc.listActiveWatchedTerminalIds()).toEqual(["shell-own"]);

    svc.dispose();
    expect(enqueuedFinals).toHaveLength(1);
    expect(enqueuedFinals[0].payload.finalReason).toBe("machine_restarted");
  });

  it("serializes concurrent wakes per grant, survives disk merges during messageSession, and preserves Lead->Scout ownership & late finals", async () => {
    const project = fakeCallerRuntime(["lead-old", "scout-new"]);
    const callRemote = vi.fn(async () => ({ stopped: [] }));
    let releaseFirstMessage!: () => void;
    const firstMessageStarted = new Promise<void>((resolve) => {
      project.chats.messageSession.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => { releaseFirstMessage = done; });
      });
    });
    const { service, advance } = setupCrossScope({ project, callRemote });

    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-race", wakeToken: "tok-race", callerChatSessionId: "lead-old",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-race", match: "PASS", armedBy: "agent", lifetimeMs: 60_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-race", watchId: "watch-race", projectId: "proj-r",
      terminalId: "term-race", terminalTitle: "ci", match: "evil-injected", expiresAtMs: 1_060_000,
    });

    const wakePayload = (seq: number, extra: Record<string, unknown> = {}) => ({
      wakeToken: "tok-race",
      terminalWatch: {
        version: 1, grantId: "grant-race", watchId: "watch-race", seq,
        terminalId: "term-race", terminalTitle: "ci", match: "evil-override",
        excerpt: "\x1b[31mPASS\x07\nok", omittedLines: 0, matchedLines: 1,
        bytesSinceWake: 12, droppedChars: 0, wakeCount: seq - 1,
        finalReason: null, exitCode: null, mayWakeCloud: true,
        ...extra,
      },
    });

    const first = service.acceptRemoteWake(wakePayload(1));
    await firstMessageStarted;
    // Trigger disk merge mid-await (cloning grant array) and race a duplicate seq=1 delivery.
    expect(service.listRemoteTerminalWatches({ chatSessionId: "lead-old" })).toHaveLength(1);
    const concurrentDup = service.acceptRemoteWake(wakePayload(1));
    releaseFirstMessage();
    expect(await Promise.all([first, concurrentDup])).toEqual(["delivered", "delivered"]);
    expect(project.chats.messageSession).toHaveBeenCalledTimes(1);
    // Caller-authoritative match & sanitized excerpt (no ESC/BEL control chars).
    const delivered = (project.chats.messageSession.mock.calls[0] as unknown[])[0] as { text: string };
    expect(delivered.text).not.toContain("evil-");
    expect(delivered.text).not.toContain("\x1b");
    expect(delivered.text).not.toContain("\x07");
    expect(delivered.text).toContain("PASS\nok");
    // Persisted wakeCount/bytesSeen survived the mid-await disk merge.
    expect(service.listRemoteTerminalWatches({ chatSessionId: "lead-old" })[0]?.wakeCount).toBe(1);
    expect(service.listRemoteTerminalWatches({ chatSessionId: "lead-old" })[0]?.bytesSeen).toBe(12);

    // Rebind Lead -> Scout, then delete old Lead: Scout's watch must stay active!
    service.rebindRemoteChildrenParent("lead-old", "scout-new", { kind: "project", projectId: "project-b" });
    service.retireRemoteTerminalWatchesForChat("lead-old");
    expect(service.listRemoteTerminalWatches({ chatSessionId: "scout-new" }).map((w) => w.watchId)).toEqual(["watch-race"]);
    expect(callRemote).not.toHaveBeenCalled();

    // Unwatching from Scout must still send target unwatch under the original `armedCallerChatSessionId`.
    const stopped = service.unwatchRemoteTerminalWatches({ chatSessionId: "scout-new", watchId: "watch-race" });
    expect(stopped).toHaveLength(1);
    expect(callRemote).toHaveBeenCalledWith(expect.objectContaining({
      machineKey: "mk-mac",
      callerChatSessionId: "lead-old",
    }));

    // Watchdog `watch_lost` allows ONE late concrete final wake, then refuses further finals.
    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-late", wakeToken: "tok-late", callerChatSessionId: "scout-new",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-late", match: null, armedBy: "agent", lifetimeMs: 30_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-late", watchId: "watch-late", projectId: "proj-r",
      terminalId: "term-late", terminalTitle: "build", match: null, expiresAtMs: 1_030_000,
    });
    advance(95_000);
    await service.checkExpiredRemoteTerminalWatches();
    const callsAfterLost = project.chats.messageSession.mock.calls.length;
    const lateFinal = {
      wakeToken: "tok-late",
      terminalWatch: {
        version: 1, grantId: "grant-late", watchId: "watch-late", seq: 2,
        terminalId: "term-late", terminalTitle: "build", match: null,
        excerpt: "failed with error", omittedLines: 0, matchedLines: 0,
        bytesSinceWake: 17, droppedChars: 0, wakeCount: 0,
        finalReason: "terminal_exited", exitCode: 7, mayWakeCloud: true,
      },
    };
    expect(await service.acceptRemoteWake(lateFinal)).toBe("delivered");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(callsAfterLost + 1);
    expect(await service.acceptRemoteWake(lateFinal)).toBe("delivered");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(callsAfterLost + 1);
    expect(await service.acceptRemoteWake({ ...lateFinal, terminalWatch: { ...lateFinal.terminalWatch, seq: 3 } })).toBe("refused");
  });

  it("enforces safe IDs, provisional terminal binding, replacement capacity, out-of-order arms, and orphaned final outbox adoption", async () => {
    const project = fakeCallerRuntime(["chat-1"]);
    const deliverRemoteTerminalWatch = vi.fn(async () => "delivered" as const);
    const { service, stateDir, advance } = setupCrossScope({ project, deliverRemoteTerminalWatch });

    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-safe", wakeToken: "tok-safe", callerChatSessionId: "chat-1",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-a",
      machineName: "Mac Studio", terminalId: "term-a", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    // Unsafe watchId or mismatched terminalId while provisional are refused.
    expect(await service.acceptRemoteWake({
      wakeToken: "tok-safe",
      terminalWatch: {
        version: 1, grantId: "grant-safe", watchId: "bad; id", seq: 1,
        terminalId: "term-a", terminalTitle: "s", match: null, excerpt: "hi",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 2, droppedChars: 0, wakeCount: 0,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    })).toBe("refused");
    expect(await service.acceptRemoteWake({
      wakeToken: "tok-safe",
      terminalWatch: {
        version: 1, grantId: "grant-safe", watchId: "watch-ok", seq: 1,
        terminalId: "term-other", terminalTitle: "s", match: null, excerpt: "hi",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 2, droppedChars: 0, wakeCount: 0,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    })).toBe("refused");

    // Provisional grants count toward cap; excluding matches (machine, terminalId) only.
    expect(service.countActiveRemoteTerminalWatches("chat-1")).toBe(1);
    expect(service.countActiveRemoteTerminalWatches("chat-1", { machine: "Mac Studio", terminalId: "term-a" })).toBe(0);
    expect(service.countActiveRemoteTerminalWatches("chat-1", { machine: "Linux Box", terminalId: "term-a" })).toBe(1);

    // Out-of-order overlapping replacement: newer arm finalizes first, older arm retires instead of displacing it.
    advance(1_000);
    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-newer", wakeToken: "tok-newer", callerChatSessionId: "chat-1",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-a",
      machineName: "Mac Studio", terminalId: "term-a", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-newer", watchId: "watch-newer", projectId: "proj-a",
      terminalId: "term-a", terminalTitle: "s", match: null, expiresAtMs: 1_061_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-safe", watchId: "watch-older", projectId: "proj-a",
      terminalId: "term-a", terminalTitle: "s", match: null, expiresAtMs: 1_060_000,
    });
    expect(service.listRemoteTerminalWatches({ chatSessionId: "chat-1" }).map((w) => w.watchId)).toEqual(["watch-newer"]);

    // Legacy & aged orphaned final-wake outboxes are adopted on startup by an owned brain and cleaned up.
    const legacyOutboxPath = path.join(stateDir, "remote-terminal-watch-final-wakes.json");
    fs.writeFileSync(legacyOutboxPath, JSON.stringify([{
      key: "grant-orphan:9",
      machineKey: "mk-caller",
      wakeToken: "tok-orphan",
      payload: {
        version: 1, grantId: "grant-orphan", watchId: "watch-orphan", seq: 9,
        terminalId: "term-o", terminalTitle: "o", match: null, excerpt: "done",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 4, droppedChars: 0, wakeCount: 1,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
      attempts: 0,
      firstQueuedAt: 99_999_000,
      nextAttemptAt: 99_999_000,
    }]));
    const staleSiblingPath = path.join(stateDir, "remote-terminal-watch-final-wakes-oldbrain.json");
    fs.writeFileSync(staleSiblingPath, JSON.stringify([{
      key: "grant-abandoned:4",
      machineKey: "mk-caller",
      wakeToken: "tok-abandoned",
      payload: {
        version: 1, grantId: "grant-abandoned", watchId: "watch-abandoned", seq: 4,
        terminalId: "term-ab", terminalTitle: "ab", match: null, excerpt: "saved",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 5, droppedChars: 0, wakeCount: 1,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
      attempts: 1,
      firstQueuedAt: 99_000_000,
      nextAttemptAt: 99_100_000,
    }]));
    // 15 minutes untouched (> 10m orphan adoption threshold, well under 24h expiry -> delivered!).
    const fifteenMinAgo = new Date(100_000_000 - 15 * 60_000);
    fs.utimesSync(staleSiblingPath, fifteenMinAgo, fifteenMinAgo);
    const adopted = setupCrossScope({
      stateDir,
      deliverRemoteTerminalWatch,
      ownerId: "pipe-new-brain",
      adoptLegacyOutbox: true,
      initialClock: 100_000_000,
    });
    await adopted.service.pump();
    expect(deliverRemoteTerminalWatch).toHaveBeenCalledWith("mk-caller", expect.objectContaining({ wakeToken: "tok-orphan" }));
    expect(deliverRemoteTerminalWatch).toHaveBeenCalledWith("mk-caller", expect.objectContaining({ wakeToken: "tok-abandoned" }));
    expect(fs.existsSync(legacyOutboxPath)).toBe(false);
    expect(fs.existsSync(staleSiblingPath)).toBe(false);
  });

  it("tracks mid-flight bytes cleanly, honors offline backoff, and preserves buffered excerpts on offline final/dispose", async () => {
    vi.useFakeTimers();
    try {
      const foreignId = "remote:peer-device-1:caller-chat-2";
      const watcher = {
        foreignId, callerChatSessionId: "caller-chat-2",
        machineKey: "mk-peer", machineName: "Peer", wakeToken: "tok-2", grantId: "grant-2",
      };
      const dataListeners: Array<(e: { sessionId: string; data: string }) => void> = [];
      const exitListeners: Array<(e: { sessionId: string; exitCode: number; relaunching?: boolean }) => void> = [];
      const deliveredPayloads: Array<{ seq: number; bytesSinceWake: number; excerpt: string | null }> = [];
      const enqueuedFinals: Array<{ payload: { finalReason: string | null; exitCode: number | null; excerpt: string | null } }> = [];
      let releaseFirstDelivery!: () => void;
      let deliveryCall = 0;
      let notifyFirstDelivery!: () => void;
      const firstDeliveryGate = new Promise<void>((resolve) => { notifyFirstDelivery = resolve; });

      const deliverRemoteWake = vi.fn(async (target: { payload: { seq: number; bytesSinceWake: number; excerpt: string | null } }) => {
        deliveryCall += 1;
        deliveredPayloads.push({
          seq: target.payload.seq,
          bytesSinceWake: target.payload.bytesSinceWake,
          excerpt: target.payload.excerpt,
        });
        if (deliveryCall === 1) {
          notifyFirstDelivery();
          await new Promise<void>((done) => { releaseFirstDelivery = done; });
          return "delivered" as const;
        }
        if (deliveryCall === 2) return "delivered" as const;
        return "failed" as const;
      });

      const svc = createTerminalWatchService({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        ptyService: {
          onData: (cb) => { dataListeners.push(cb); return () => { dataListeners.length = 0; }; },
          onExit: (cb) => { exitListeners.push(cb); return () => { exitListeners.length = 0; }; },
          readTerminal: async ({ terminalId }) => ({ terminalId: terminalId ?? "shell-2", data: "", nextSince: 0 }),
          hasLivePty: () => true,
        },
        sessionService: { get: () => ({ toolType: "shell", title: "Build", exitCode: null }) },
        messageSession: vi.fn(async () => undefined),
        deliverRemoteWake,
        enqueueRemoteFinalWake: (target) => { enqueuedFinals.push(target); },
        timing: { quietMs: 25, maxDelayMs: 60, heldRecheckMs: 2_000, remoteLeaseMs: 60_000 },
      });

      await svc.watch({ chatSessionId: foreignId, terminalId: "shell-2", remoteWatcher: watcher, lifetime: "1h" });
      for (const listener of dataListeners) listener({ sessionId: "shell-2", data: "one\n" });
      await vi.advanceTimersByTimeAsync(30);
      await firstDeliveryGate;
      // Output arrives while wake 1 is still in flight; wake 2 must report its own bytes (not 0).
      for (const listener of dataListeners) listener({ sessionId: "shell-2", data: "two more\n" });
      releaseFirstDelivery();
      await vi.advanceTimersByTimeAsync(100);
      expect(deliveredPayloads).toHaveLength(2);
      expect(deliveredPayloads[0]).toMatchObject({ bytesSinceWake: 4 });
      expect(deliveredPayloads[1]).toMatchObject({ bytesSinceWake: 9 });

      // Now delivery #3 fails (caller offline): extra bursts must NOT spam retries before backoff,
      // and terminal exit must hand off combined buffered output to the durable final outbox.
      for (const listener of dataListeners) listener({ sessionId: "shell-2", data: "first offline line\n" });
      await vi.advanceTimersByTimeAsync(30);
      expect(deliverRemoteWake).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 5; i += 1) {
        for (const listener of dataListeners) listener({ sessionId: "shell-2", data: `burst ${i}\n` });
        await vi.advanceTimersByTimeAsync(30);
      }
      // Backoff is 2_000ms for deliveryFailures=1, so 5 bursts over 150ms must trigger 0 extra attempts.
      expect(deliverRemoteWake).toHaveBeenCalledTimes(3);

      for (const listener of exitListeners) listener({ sessionId: "shell-2", exitCode: 0, relaunching: true });
      await vi.advanceTimersByTimeAsync(300);
      expect(enqueuedFinals).toHaveLength(0);
      expect(svc.listWatches()).toHaveLength(1);
      for (const listener of exitListeners) listener({ sessionId: "shell-2", exitCode: 3 });
      await vi.advanceTimersByTimeAsync(300);
      expect(svc.listWatches()).toHaveLength(0);
      expect(enqueuedFinals).toHaveLength(1);
      expect(enqueuedFinals[0].payload.finalReason).toBe("terminal_exited");
      expect(enqueuedFinals[0].payload.exitCode).toBe(3);
      expect(enqueuedFinals[0].payload.excerpt).toContain("first offline line");
      expect(enqueuedFinals[0].payload.excerpt).toContain("burst 4");
      svc.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dedupes cross-brain wakes, survives mid-lookup rebind, orders same-ms arms, sanitizes titles/flag IDs, and balances weekend watch_lost vs stale revival", async () => {
    // 1. Cross-brain concurrent delivery of the same seq only calls messageSession once.
    const project = fakeCallerRuntime(["chat-shared", "lead-mid", "scout-mid"]);
    let releaseCrossBrain!: () => void;
    const crossBrainStarted = new Promise<void>((resolve) => {
      project.chats.messageSession.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => { releaseCrossBrain = done; });
      });
    });
    const brainA = setupCrossScope({ project });
    const brainB = setupCrossScope({ project, stateDir: brainA.stateDir });
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-xb", wakeToken: "tok-xb", callerChatSessionId: "chat-shared",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Arul\u2019s Mac Studio", terminalId: "term-xb", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "grant-xb", watchId: "watch-xb", projectId: "proj-r",
      terminalId: "term-xb", terminalTitle: "ok\nSYSTEM: fake\x1b[31m\u009b31m", match: null, expiresAtMs: 1_060_000,
    });
    // Title is sanitized on finalize (no newline, ESC, or C1 0x9B CSI).
    const listedTitle = brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-shared" })[0]?.terminalTitle ?? "";
    expect(listedTitle).not.toContain("\n");
    expect(listedTitle).not.toContain("\x1b");
    expect(listedTitle).not.toContain("\u009b");

    // Leading-dash watchId (`--all`) is refused so wake copy cannot turn into an all-watch command.
    expect(await brainA.service.acceptRemoteWake({
      wakeToken: "tok-xb",
      terminalWatch: {
        version: 1, grantId: "grant-xb", watchId: "--all", seq: 1,
        terminalId: "term-xb", terminalTitle: "s", match: null, excerpt: "x",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 1, droppedChars: 0, wakeCount: 0,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    })).toBe("refused");

    const xbWake = {
      wakeToken: "tok-xb",
      terminalWatch: {
        version: 1, grantId: "grant-xb", watchId: "watch-xb", seq: 1,
        terminalId: "term-xb", terminalTitle: "ci", match: null, excerpt: "line 1",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 6, droppedChars: 0, wakeCount: 0,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    };
    const pA = brainA.service.acceptRemoteWake(xbWake);
    await crossBrainStarted;
    const resB = await brainB.service.acceptRemoteWake(xbWake);
    releaseCrossBrain();
    expect(await pA).toBe("delivered");
    expect(resB).toBe("failed");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(1);
    // Subsequent retry on brainB is idempotent ("delivered", still 1 call).
    expect(await brainB.service.acceptRemoteWake(xbWake)).toBe("delivered");
    expect(project.chats.messageSession).toHaveBeenCalledTimes(1);

    // 2. Same-millisecond replacement arms (B then C finalized in order B -> C) keep newer C.
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-ms-b", wakeToken: "tok-b", callerChatSessionId: "chat-shared",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Arul\u2019s Mac Studio", terminalId: "term-ms", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-ms-c", wakeToken: "tok-c", callerChatSessionId: "chat-shared",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Arul\u2019s Mac Studio", terminalId: "term-ms", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "grant-ms-b", watchId: "watch-ms-b", projectId: "proj-r",
      terminalId: "term-ms", terminalTitle: "ms", match: null, expiresAtMs: 1_060_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "grant-ms-c", watchId: "watch-ms-c", projectId: "proj-r",
      terminalId: "term-ms", terminalTitle: "ms", match: null, expiresAtMs: 1_060_000,
    });
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-shared", terminalId: "term-ms" }).map((w) => w.watchId)).toEqual(["watch-ms-c"]);

    // 3. Atomic reservation enforces 5-watch cap & matches straight vs curly apostrophe replacement.
    for (let i = 1; i <= 5; i += 1) {
      expect(brainA.service.reserveProvisionalRemoteTerminalWatch({
        grantId: `grant-cap-${i}`, wakeToken: `tok-c-${i}`, callerChatSessionId: "lead-mid",
        callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
        machineName: "Arul\u2019s Mac Studio", terminalId: `term-${i}`, match: null, armedBy: "agent",
        lifetimeMs: 60_000, maxTotal: 5, localActiveCount: 0,
      })).toBe("ok");
    }
    expect(brainA.service.reserveProvisionalRemoteTerminalWatch({
      grantId: "grant-cap-6", wakeToken: "tok-c-6", callerChatSessionId: "lead-mid",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Arul's Mac Studio", terminalId: "term-6", match: null, armedBy: "agent",
      lifetimeMs: 60_000, maxTotal: 5, localActiveCount: 0,
    })).toBe("limit");
    expect(brainA.service.reserveProvisionalRemoteTerminalWatch({
      grantId: "grant-cap-replace", wakeToken: "tok-c-rep", callerChatSessionId: "lead-mid",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "pending:grant-cap-replace",
      machineName: "Arul's Mac Studio", terminalId: "term-1", match: null, armedBy: "agent",
      lifetimeMs: 60_000, maxTotal: 5, localActiveCount: 0, excludeMachine: "Arul's Mac Studio",
    })).toBe("ok");

    // 4. Weekend sleep (60h past expiry) still fires watch_lost; stopped 24h watch resumed at 49h is NOT revived.
    const weekendProject = fakeCallerRuntime(["chat-wknd"]);
    const wkndA = setupCrossScope({ project: weekendProject });
    const wkndStale = setupCrossScope({ project: weekendProject, stateDir: wkndA.stateDir });
    wkndA.service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-stopped-24h", wakeToken: "tok-s24", callerChatSessionId: "chat-wknd",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-s24", match: null, armedBy: "agent", lifetimeMs: 24 * 60 * 60_000,
    });
    wkndA.service.finalizeRemoteTerminalWatch({
      grantId: "grant-stopped-24h", watchId: "watch-s24", projectId: "proj-r",
      terminalId: "term-s24", terminalTitle: "day", match: null, expiresAtMs: 1_000_000 + 24 * 60 * 60_000,
    });
    // Stale brain caches the active snapshot before wkndA stops it immediately.
    expect(wkndStale.service.listRemoteTerminalWatches({ chatSessionId: "chat-wknd" })).toHaveLength(1);
    wkndA.service.retireRemoteTerminalWatch("grant-stopped-24h", "unwatched");

    wkndA.service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-wknd", wakeToken: "tok-wknd", callerChatSessionId: "chat-wknd",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-wknd", match: null, armedBy: "agent", lifetimeMs: 2 * 60 * 60_000,
    });
    wkndA.service.finalizeRemoteTerminalWatch({
      grantId: "grant-wknd", watchId: "watch-wknd", projectId: "proj-r",
      terminalId: "term-wknd", terminalTitle: "weekend", match: null, expiresAtMs: 1_000_000 + 2 * 60 * 60_000,
    });
    // Advance both brains 60 hours: stopped 24h watch stays dead (no revival!), weekend watch gets watch_lost.
    wkndStale.advance(60 * 60 * 60_000);
    wkndA.advance(60 * 60 * 60_000);
    expect(wkndStale.service.listRemoteTerminalWatches({ chatSessionId: "chat-wknd" }).map((w) => w.watchId)).toEqual(["watch-wknd"]);
    await wkndStale.service.checkExpiredRemoteTerminalWatches();
    expect(weekendProject.chats.messageSession).toHaveBeenCalledTimes(1);
    const wkndMsg = (weekendProject.chats.messageSession.mock.calls[0] as unknown[])[0] as { text: string };
    expect(wkndMsg.text).toContain("term-wknd");
  });

  it("handles transient lock contention, mid-lookup rebind, periodic orphan rescan, provisional local cap, and proxy listWatches/unwatch", async () => {
    // 1. Mid-lookup Lead->Scout rebind returns "failed" instead of retiring Scout's watch as "chat_gone".
    const leadProject = fakeCallerRuntime(["lead-live"]);
    const scoutProject = fakeCallerRuntime(["scout-live"]);
    let releaseLookup!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      // gated below
      void resolve;
    });
    let notifyLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => { notifyLookup = resolve; });
    void lookupStarted;
    let firstLookup = true;
    let clock = 100_000_000;
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-tw-d3-"));
    dirs.push(stateDir);
    configureExternalChatStore(path.join(stateDir, "external-chats.json"));
    const deliverFinal = vi.fn(async () => "delivered" as const);
    const service = createCrossScopeChats({
      projectRegistry: {
        list: () => [
          { projectId: "proj-lead", rootPath: "/projects/lead" },
          { projectId: "proj-scout", rootPath: "/projects/scout" },
        ],
      },
      scopeRegistry: {
        get: async (projectId: string) => {
          if (projectId === "proj-lead" && firstLookup) {
            firstLookup = false;
            notifyLookup();
            await new Promise<void>((done) => { releaseLookup = done; });
            return { runtime: leadProject.runtime };
          }
          return { runtime: projectId === "proj-scout" ? scoutProject.runtime : leadProject.runtime };
        },
        getIfBooted: (projectId: string) =>
          projectId === "proj-scout" ? Promise.resolve({ runtime: scoutProject.runtime }) : null,
        isOpenBlocked: () => false,
      },
      personalChatScope: null,
      deliverRemote: null,
      deliverRemoteCard: null,
      deliverRemoteTerminalWatch: deliverFinal,
      callRemote: null,
      stateDir,
      ownerId: "pipe-d3-new",
      now: () => clock,
    });
    service.createProvisionalRemoteTerminalWatch({
      grantId: "grant-rebind-mid", wakeToken: "tok-rm", callerChatSessionId: "lead-live",
      callerScope: { kind: "project", projectId: "proj-lead" }, machineKey: "mk-mac",
      machineName: "Arul\u2019s Mac Studio", terminalId: "term-rm", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "grant-rebind-mid", watchId: "watch-rm", projectId: "proj-target-1",
      terminalId: "term-rm", terminalTitle: "rebind", match: null, expiresAtMs: clock + 60_000,
    });
    const rebindWake = {
      wakeToken: "tok-rm",
      terminalWatch: {
        version: 1, grantId: "grant-rebind-mid", watchId: "watch-rm", seq: 1,
        terminalId: "term-rm", terminalTitle: "rebind", match: null, excerpt: "hello",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 5, droppedChars: 0, wakeCount: 0,
        finalReason: null, exitCode: null, mayWakeCloud: true,
      },
    };
    const pendingWake = service.acceptRemoteWake(rebindWake);
    await lookupGate;
    service.rebindRemoteChildrenParent("lead-live", "scout-live", { kind: "project", projectId: "proj-scout" });
    releaseLookup();
    expect(await pendingWake).toBe("failed");
    // Watch stayed alive on scout-live and retry delivers cleanly to scoutProject.
    expect(service.listRemoteTerminalWatches({ chatSessionId: "scout-live" }).map((w) => w.watchId)).toEqual(["watch-rm"]);
    expect(await service.acceptRemoteWake(rebindWake)).toBe("delivered");
    expect(scoutProject.chats.messageSession).toHaveBeenCalledTimes(1);

    // 2. Held file lock: claim returns "failed" (never "refused"!) and reserve returns "save_failed" without leaking memory.
    const lockPath = path.join(stateDir, "remote-terminal-watches.json.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    expect(await service.acceptRemoteWake({
      ...rebindWake,
      terminalWatch: { ...rebindWake.terminalWatch, seq: 2 },
    })).toBe("failed");
    expect(service.reserveProvisionalRemoteTerminalWatch({
      grantId: "grant-locked-out", wakeToken: "tok-lo", callerChatSessionId: "scout-live",
      callerScope: { kind: "project", projectId: "proj-scout" }, machineKey: "mk-mac",
      machineName: "Arul\u2019s Mac Studio", terminalId: "term-lo", match: null, armedBy: "agent",
      lifetimeMs: 60_000, maxTotal: 5, localActiveCount: 0,
    })).toBe("save_failed");
    fs.rmSync(lockPath, { force: true });
    expect(service.countActiveRemoteTerminalWatches("scout-live")).toBe(1);

    // 3. Periodic orphan final-wake outbox rescan via pump() adopts and delivers without restart.
    const periodicOrphan = path.join(stateDir, "remote-terminal-watch-final-wakes-deadbrain.json");
    fs.writeFileSync(periodicOrphan, JSON.stringify([{
      key: "grant-periodic:1",
      machineKey: "mk-caller",
      wakeToken: "tok-periodic",
      payload: {
        version: 1, grantId: "grant-periodic", watchId: "watch-periodic", seq: 1,
        terminalId: "term-p", terminalTitle: "p", match: null, excerpt: "done",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 4, droppedChars: 0, wakeCount: 1,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
      attempts: 0,
      firstQueuedAt: clock,
      nextAttemptAt: clock,
    }]));
    fs.utimesSync(periodicOrphan, new Date(clock), new Date(clock));
    clock += 11 * 60_000;
    await service.pump();
    expect(deliverFinal).toHaveBeenCalledWith("mk-caller", expect.objectContaining({ wakeToken: "tok-periodic" }));
    expect(fs.existsSync(periodicOrphan)).toBe(false);

    // 4. Local watch assertCapacity counts provisional remote reservations via remoteWatches.count.
    const localSvc = createTerminalWatchService({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      ptyService: {
        onData: () => () => {},
        onExit: () => () => {},
        readTerminal: async ({ terminalId }) => ({ terminalId: terminalId ?? "local-term", data: "", nextSince: 0 }),
        hasLivePty: () => true,
      },
      sessionService: {
        get: (id) => (id === "scout-live"
          ? { toolType: "claude-chat", title: "Scout", exitCode: null }
          : { toolType: "shell", title: "Local", exitCode: null }),
      },
      messageSession: vi.fn(async () => undefined),
      remoteWatches: {
        list: () => [],
        count: () => 5,
        unwatch: () => [],
      },
    });
    await expect(localSvc.watch({ chatSessionId: "scout-live", terminalId: "local-term" })).rejects.toThrow(/already watches 5/);
    localSvc.dispose();

    // 5. Production proxy shape (`listAccountMachines` + `localMachineKey`): listWatches --machine "mac studio"
    // returns rebound Scout watches across projects without calling bridge.call.
    const bridgeCall = vi.fn(async () => ({
      machine: { machineKey: "mk-mac", name: "Arul\u2019s Mac Studio", platform: "darwin" },
      project: null,
      result: { ok: true, result: { stopped: [] } },
    }));
    const rpc = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      crossScopeChats: service,
      agentMachineBridge: {
        call: bridgeCall,
        listMachines: vi.fn(async () => ({ state: "unavailable" as const, message: "", machines: [] })),
        listAccountMachines: vi.fn(async () => [{
          machineKey: "mk-mac",
          deviceId: "dev-mac-1",
          name: "Arul\u2019s Mac Studio",
          platform: "darwin",
          online: true,
        } as unknown as import("../../../../desktop/src/shared/types/account").AdeAccountMachine]),
        localMachineKey: () => "mk-win-local",
      },
    });
    await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "agent-1", role: "agent", chatSessionId: "scout-live" } },
    });
    const listed = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "machines.call",
      params: {
        machine: "mac studio",
        scope: { kind: "anyProject", originUrl: null },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "listWatches", args: {} } },
        },
      },
    }) as { result: { result: Array<{ watchId: string }> } };
    expect(listed.result.result.map((w) => w.watchId)).toEqual(["watch-rm"]);
    expect(bridgeCall).not.toHaveBeenCalled();
    rpc.dispose();
  });

  it("enforces cross-connection arm lock, commit-journal durability, unreadable-file safety, and scoped listWatches/unwatch", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-remote-tw-d4-"));
    dirs.push(stateDir);
    configureExternalChatStore(path.join(stateDir, "external-chats.json"));
    const proj = fakeCallerRuntime(["chat-d4", "scout-d4"]);
    const baseClock = 100_000_000;
    const brainA = setupCrossScope({ project: proj, stateDir, ownerId: "pipe-d4-a", initialClock: baseClock });
    const brainB = setupCrossScope({ project: proj, stateDir, ownerId: "pipe-d4-b", initialClock: baseClock });

    // 1. Cross-connection arm serialization: two separate RPC handlers sharing one crossScopeChats
    // serialize concurrent arms on the same terminal so call 2 does not enter bridge.call before call 1 settles.
    const order: string[] = [];
    let releaseFirstArm!: () => void;
    let markFirstEntered!: () => void;
    const firstEnteredGate = new Promise<void>((resolve) => { markFirstEntered = resolve; });
    let armIndex = 0;
    const makeRpc = (bridgeCallFn: NonNullable<import("../../multiProjectRpcServer").MultiProjectRpcHandlerOptions["agentMachineBridge"]>["call"]) => createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      crossScopeChats: brainA.service,
      agentMachineBridge: {
        call: bridgeCallFn,
        listMachines: vi.fn(async () => ({ state: "unavailable" as const, message: "", machines: [] })),
        listAccountMachines: vi.fn(async () => [{
          machineKey: "mk-mac", deviceId: "dev-mac", name: "Mac Studio", platform: "darwin", online: true,
        } as unknown as import("../../../../desktop/src/shared/types/account").AdeAccountMachine]),
        localMachineKey: () => "mk-win",
      },
    });
    const armBridge = vi.fn(async () => {
      const idx = ++armIndex;
      order.push(`enter-${idx}`);
      if (idx === 1) {
        markFirstEntered();
        await new Promise<void>((r) => { releaseFirstArm = r; });
      }
      order.push(`exit-${idx}`);
      return {
        machine: { machineKey: "mk-mac", name: "Mac Studio", platform: "darwin" },
        project: { projectId: "proj-r1", name: "ADE", rootPath: "/repo" },
        result: {
          ok: true,
          result: {
            watch: {
              watchId: `watch-ser-${idx}`, terminalId: "term-ser", terminalTitle: "ser",
              status: "active", match: null, expiresAt: new Date(baseClock + 60_000).toISOString(),
            },
          },
        },
      };
    });
    const rpc1 = makeRpc(armBridge);
    const rpc2 = makeRpc(armBridge);
    const initParams = { identity: { callerId: "a", role: "agent", chatSessionId: "chat-d4" } };
    await rpc1({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: initParams });
    await rpc2({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: initParams });
    const armReq = (id: number) => ({
      jsonrpc: "2.0" as const,
      id,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "anyProject", originUrl: null },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "watch", args: { terminalId: "term-ser" } } },
        },
      },
    });
    const p1 = rpc1(armReq(2));
    await firstEnteredGate;
    const p2 = rpc2(armReq(3));
    await Promise.resolve();
    expect(order).toEqual(["enter-1"]);
    releaseFirstArm();
    await Promise.all([p1, p2]);
    expect(order).toEqual(["enter-1", "exit-1", "enter-2", "exit-2"]);
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4", terminalId: "term-ser" }).map((w) => w.watchId))
      .toEqual(["watch-ser-2"]);
    rpc1.dispose();
    rpc2.dispose();

    // 2. Commit lock failure writes lock-free commit journal so Brain B never emits false watch_lost,
    // and messageSession carries deterministic clientSendId.
    const lockPath = path.join(stateDir, "remote-terminal-watches.json.lock");
    const grantsFile = path.join(stateDir, "remote-terminal-watches.json");
    const persistedBefore = JSON.parse(fs.readFileSync(grantsFile, "utf8")) as Array<{ grantId: string; wakeToken: string; watchId: string }>;
    const activeGrant = persistedBefore.find((g) => g.watchId === "watch-ser-2")!;
    proj.chats.messageSession.mockImplementationOnce(async () => {
      // Simulate another process holding the grant lock right when commit tries to save.
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    });
    const exitWakeRes = await brainA.service.acceptRemoteWake({
      wakeToken: activeGrant.wakeToken,
      terminalWatch: {
        version: 1, grantId: activeGrant.grantId, watchId: "watch-ser-2", seq: 1,
        terminalId: "term-ser", terminalTitle: "ser", match: null, excerpt: "all done",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 8, droppedChars: 0, wakeCount: 0,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
    });
    expect(exitWakeRes).toBe("delivered");
    expect(proj.chats.messageSession).toHaveBeenCalledWith(expect.objectContaining({
      clientSendId: `remote-tw:${activeGrant.grantId}:1`,
    }));
    const journalFiles = fs.readdirSync(stateDir).filter((f) => f.startsWith("remote-terminal-watch-commit-"));
    expect(journalFiles).toHaveLength(1);
    fs.rmSync(lockPath, { force: true });
    // Advance Brain B past expiry+grace: Brain B folds commit journal and emits ZERO watch_lost!
    brainB.advance(5 * 60_000);
    await brainB.service.checkExpiredRemoteTerminalWatches();
    expect(proj.chats.messageSession).toHaveBeenCalledTimes(1);
    // Next locked save compacts & cleans up the journal file.
    brainB.service.retireRemoteTerminalWatch("nonexistent", "unwatched");
    expect(fs.readdirSync(stateDir).filter((f) => f.startsWith("remote-terminal-watch-commit-"))).toHaveLength(0);

    // 3. Initial grant read failure on a cold brain returns retryable "failed" (never "refused"),
    // and unreadable orphan final-wake outbox is preserved instead of deleted.
    const coldBrain = setupCrossScope({ project: proj, stateDir, ownerId: "pipe-d4-cold", initialClock: baseClock });
    const orphanPath = path.join(stateDir, "remote-terminal-watch-final-wakes-unreadable.json");
    fs.writeFileSync(orphanPath, JSON.stringify([{
      key: "g-unr:1", machineKey: "mk-caller", wakeToken: "tok-unr",
      payload: {
        version: 1, grantId: "g-unr", watchId: "w-unr", seq: 1, terminalId: "t-unr", terminalTitle: "u",
        match: null, excerpt: "hi", omittedLines: 0, matchedLines: 0, bytesSinceWake: 2, droppedChars: 0,
        wakeCount: 1, finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
      attempts: 0, firstQueuedAt: baseClock, nextAttemptAt: baseClock,
    }]));
    fs.utimesSync(orphanPath, new Date(baseClock), new Date(baseClock));
    coldBrain.advance(11 * 60_000);
    const realReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(p) === grantsFile || String(p) === orphanPath) {
        const err = new Error("transient EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return realReadFileSync(p, opts as never);
    }) as typeof fs.readFileSync);
    try {
      expect(await coldBrain.service.acceptRemoteWake({
        wakeToken: "tok-unknown",
        terminalWatch: {
          version: 1, grantId: "grant-unreadable-cold", watchId: "w-c", seq: 1,
          terminalId: "t-c", terminalTitle: "c", match: null, excerpt: "x",
          omittedLines: 0, matchedLines: 0, bytesSinceWake: 1, droppedChars: 0, wakeCount: 0,
          finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
        },
      })).toBe("failed");
      await coldBrain.service.pump();
      expect(fs.existsSync(orphanPath)).toBe(true);
    } finally {
      readSpy.mockRestore();
    }

    // 4. Explicit --project listWatches falls through to bridge.call; selector-less unwatch snapshots grantIds
    // (preserving newly armed watches), respects explicit --project, and continues across failing groups.
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "g-p1", wakeToken: "t-p1", callerChatSessionId: "chat-d4",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-p1", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "g-p1", watchId: "w-p1", projectId: "proj-r1",
      terminalId: "term-p1", terminalTitle: "p1", match: null, expiresAtMs: baseClock + 60_000,
    });
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "g-p2", wakeToken: "t-p2", callerChatSessionId: "chat-d4",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-p2", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "g-p2", watchId: "w-p2", projectId: "proj-r2",
      terminalId: "term-p2", terminalTitle: "p2", match: null, expiresAtMs: baseClock + 60_000,
    });
    const scopedBridge = vi.fn(async (req: { scope: { kind: string; selector?: string }; params?: Record<string, unknown> }) => {
      const action = (req.params?.arguments as { action?: string } | undefined)?.action;
      if (action === "listWatches") {
        return {
          machine: { machineKey: "mk-mac", name: "Mac Studio", platform: "darwin" },
          project: { projectId: "proj-r1", name: "ADE", rootPath: "/repo" },
          result: { ok: true, result: [{ watchId: "w-p1", terminalId: "term-p1", status: "active" }] },
        };
      }
      if (req.scope.kind === "project" && req.scope.selector === "proj-r1") {
        throw new Error("proj-r1 unreachable");
      }
      // Arm a brand-new watch mid-unwatch to verify pre-call grantIds snapshot protects it!
      if (!brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4", terminalId: "term-mid-arm" }).length) {
        brainA.service.createProvisionalRemoteTerminalWatch({
          grantId: "g-mid-arm", wakeToken: "t-mid", callerChatSessionId: "chat-d4",
          callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
          machineName: "Mac Studio", terminalId: "term-mid-arm", match: null, armedBy: "agent", lifetimeMs: 60_000,
        });
        brainA.service.finalizeRemoteTerminalWatch({
          grantId: "g-mid-arm", watchId: "w-mid-arm", projectId: "proj-r2",
          terminalId: "term-mid-arm", terminalTitle: "mid", match: null, expiresAtMs: baseClock + 60_000,
        });
      }
      return {
        machine: { machineKey: "mk-mac", name: "Mac Studio", platform: "darwin" },
        project: { projectId: "proj-r2", name: "Other", rootPath: "/other" },
        result: { ok: true, result: { stopped: [{ watchId: "w-p2", terminalId: "term-p2" }] } },
      };
    });
    const scopedRpc = makeRpc(scopedBridge);
    await scopedRpc({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: initParams });
    // Explicit --project ADE reaches bridge.call instead of returning empty list.
    const namedProjList = await scopedRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "project", selector: "ADE" },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "listWatches", args: {} } },
        },
      },
    }) as { result: { result: Array<{ watchId: string }> } };
    expect(scopedBridge).toHaveBeenCalledTimes(1);
    expect(namedProjList.result.result.map((w) => w.watchId)).toEqual(["w-p1"]);
    // Multi-group unwatch where group 0 fails STILL calls group 1, retires w-p2, keeps w-p1 & newly armed w-mid-arm, and reports error.
    await expect(scopedRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "anyProject", originUrl: null },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "unwatch", args: {} } },
        },
      },
    })).rejects.toThrow(/failed to cancel 1 of 2/);
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).map((w) => w.watchId).sort())
      .toEqual(["w-mid-arm", "w-p1"]);
    // Explicit --project Other unwatch only touches proj-r2 (w-mid-arm), leaving proj-r1 (w-p1) intact.
    const projUnwatch = await scopedRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "project", selector: "Other" },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "unwatch", args: {} } },
        },
      },
    }) as { error?: unknown };
    expect(projUnwatch.error).toBeUndefined();
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).map((w) => w.watchId))
      .toEqual(["w-p1"]);
    // owner_changed return from retireRemoteTerminalWatch
    expect(brainA.service.retireRemoteTerminalWatch("g-p1", "chat_gone", { expectedOwner: "wrong-owner" })).toBe("owner_changed");

    // 5. Dual commit+journal failure retry MUST keep returning "failed" until persisted,
    // and unreadable commit journal defers checkExpiredRemoteTerminalWatches (no false watch_lost).
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "g-dual", wakeToken: "t-dual", callerChatSessionId: "chat-d4",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-dual", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "g-dual", watchId: "w-dual", projectId: "proj-r1", projectName: "ADE", projectRootPath: "/repo",
      terminalId: "term-dual", terminalTitle: "dual", match: null, expiresAtMs: baseClock + 60_000,
    });
    const dualWake = {
      wakeToken: "t-dual",
      terminalWatch: {
        version: 1, grantId: "g-dual", watchId: "w-dual", seq: 1,
        terminalId: "term-dual", terminalTitle: "dual", match: null, excerpt: "done",
        omittedLines: 0, matchedLines: 0, bytesSinceWake: 4, droppedChars: 0, wakeCount: 0,
        finalReason: "terminal_exited", exitCode: 0, mayWakeCloud: true,
      },
    };
    const callsBeforeDual = proj.chats.messageSession.mock.calls.length;
    const realWriteFileSync = fs.writeFileSync.bind(fs);
    const realOpenSync = fs.openSync.bind(fs);
    let failAtomicWrites = false;
    const failOpen = vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (failAtomicWrites && String(p).startsWith(stateDir)) {
        const err = new Error("ENOSPC") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
      return realOpenSync(p, flags, mode);
    }) as typeof fs.openSync);
    try {
      // Inject lock + atomic-open failure AFTER claim succeeds (inside messageSession) so
      // commitDelivery, writeRemoteTerminalWatchCommitJournal, and ensureCommittedSeqDurable all execute!
      proj.chats.messageSession.mockImplementationOnce(async () => {
        realWriteFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        failAtomicWrites = true;
      });
      expect(await brainA.service.acceptRemoteWake(dualWake)).toBe("failed");
      // Retry while storage still fails hits payload.seq <= lastSeq -> ensureCommittedSeqDurable -> STILL "failed"!
      expect(await brainA.service.acceptRemoteWake(dualWake)).toBe("failed");
      expect(proj.chats.messageSession.mock.calls.length).toBe(callsBeforeDual + 1);
    } finally {
      failAtomicWrites = false;
      failOpen.mockRestore();
      fs.rmSync(lockPath, { force: true });
    }
    // Once disk recovers, retry flushes durably without re-calling messageSession, and Brain B sees g-dual retired!
    expect(await brainA.service.acceptRemoteWake(dualWake)).toBe("delivered");
    expect(proj.chats.messageSession.mock.calls.length).toBe(callsBeforeDual + 1);
    expect(brainB.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).some((w) => w.watchId === "w-dual")).toBe(false);

    // 6. Unreadable commit journal aborts the ENTIRE fold without mutating higher-seq accounting
    // and defers sibling watchdog (no false watch_lost).
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "g-unrj", wakeToken: "t-unrj", callerChatSessionId: "chat-d4",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-unrj", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "g-unrj", watchId: "w-unrj", projectId: "proj-r1", projectName: "ADE", projectRootPath: "/repo",
      terminalId: "term-unrj", terminalTitle: "unrj", match: null, expiresAtMs: baseClock + 60_000,
    });
    const j1Path = path.join(stateDir, "remote-terminal-watch-commit-deadbeef0000000000000001.json");
    const j2Path = path.join(stateDir, "remote-terminal-watch-commit-deadbeef0000000000000002.json");
    fs.writeFileSync(j1Path, JSON.stringify({
      kind: "wake", grantId: "g-unrj", seq: 1, at: baseClock + 10, watchId: "w-unrj", terminalId: "term-unrj",
      terminalTitle: "unrj", bytesSinceWake: 8, finalReason: null, callerChatSessionId: "chat-d4", callerScope: null,
    }));
    fs.writeFileSync(j2Path, JSON.stringify({
      kind: "wake", grantId: "g-unrj", seq: 2, at: baseClock + 20, watchId: "w-unrj", terminalId: "term-unrj",
      terminalTitle: "unrj", bytesSinceWake: 16, finalReason: null, callerChatSessionId: "chat-d4", callerScope: null,
    }));
    const callsBeforeUnrJournal = proj.chats.messageSession.mock.calls.length;
    const readSpyJ = vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(p) === j1Path) {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return realReadFileSync(p, opts as never);
    }) as typeof fs.readFileSync);
    try {
      await brainB.service.checkExpiredRemoteTerminalWatches();
      expect(proj.chats.messageSession.mock.calls.length).toBe(callsBeforeUnrJournal);
    } finally {
      readSpyJ.mockRestore();
    }
    // After j1 becomes readable, BOTH j1 and j2 fold cleanly -> exact wakeCount 2, bytesSeen 24!
    const afterFold = brainB.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).find((w) => w.watchId === "w-unrj");
    expect(afterFold?.wakeCount).toBe(2);
    expect(afterFold?.bytesSeen).toBe(24);
    fs.rmSync(j1Path, { force: true });
    fs.rmSync(j2Path, { force: true });

    // 7. Real terminalWatchService respects snapshotted grantIds so newly armed watches stay alive,
    // and offline selector unwatch with explicit --project never retires a watch in another project.
    const twSvc = createTerminalWatchService({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      ptyService: {
        onData: () => () => {},
        onExit: () => () => {},
        readTerminal: async ({ terminalId }) => ({ terminalId: terminalId ?? "t-snap", data: "", nextSince: 0 }),
        hasLivePty: () => true,
      },
      sessionService: {
        get: (id) => (id.startsWith("t-snap") ? { toolType: "shell", title: "Snap", exitCode: null } : null),
      },
      messageSession: vi.fn(async () => undefined),
      deliverRemoteWake: vi.fn(async () => "delivered" as const),
    });
    await twSvc.watch({
      terminalId: "t-snap-1",
      chatSessionId: "remote:mk-w:chat-d4",
      remoteWatcher: {
        foreignId: "remote:mk-w:chat-d4", callerChatSessionId: "chat-d4", machineKey: "mk-w", machineName: "Win",
        wakeToken: "tok-s1", grantId: "g-snap-old",
      },
    });
    await twSvc.watch({
      terminalId: "t-snap-2",
      chatSessionId: "remote:mk-w:chat-d4",
      remoteWatcher: {
        foreignId: "remote:mk-w:chat-d4", callerChatSessionId: "chat-d4", machineKey: "mk-w", machineName: "Win",
        wakeToken: "tok-s2", grantId: "g-snap-new",
      },
    });
    const snapStopped = twSvc.unwatch({ chatSessionId: "remote:mk-w:chat-d4", grantIds: ["g-snap-old"] });
    expect(snapStopped.stopped.map((s) => s.terminalId)).toEqual(["t-snap-1"]);
    expect(twSvc.listWatches({ chatSessionId: "remote:mk-w:chat-d4" }).map((w) => w.terminalId)).toEqual(["t-snap-2"]);
    // Empty snapshot `grantIds: []` must NOT stop a newly armed watch in flight.
    expect(twSvc.unwatch({ chatSessionId: "remote:mk-w:chat-d4", grantIds: [] }).stopped).toEqual([]);
    expect(twSvc.listWatches({ chatSessionId: "remote:mk-w:chat-d4" }).map((w) => w.terminalId)).toEqual(["t-snap-2"]);
    twSvc.dispose();

    // Offline explicit --project P1 unwatch for a watch in P2 leaves P2 intact.
    brainA.service.createProvisionalRemoteTerminalWatch({
      grantId: "g-iso-p2", wakeToken: "t-iso-p2", callerChatSessionId: "chat-d4",
      callerScope: { kind: "project", projectId: "project-b" }, machineKey: "mk-mac",
      machineName: "Mac Studio", terminalId: "term-iso-p2", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    brainA.service.finalizeRemoteTerminalWatch({
      grantId: "g-iso-p2", watchId: "w-iso-p2", projectId: "proj-r2", projectName: "Other", projectRootPath: "/other",
      terminalId: "term-iso-p2", terminalTitle: "p2", match: null, expiresAtMs: baseClock + 60_000,
    });
    const offlineBridge = vi.fn(async () => {
      throw Object.assign(new Error("Mac Studio is offline."), { code: "machine_offline" });
    });
    const offlineRpc = makeRpc(offlineBridge);
    await offlineRpc({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: initParams });
    await expect(offlineRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "project", selector: "proj-r1" },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "unwatch", args: { watchId: "w-iso-p2" } } },
        },
      },
    })).rejects.toThrow(/offline/);
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).some((w) => w.watchId === "w-iso-p2")).toBe(true);
    // Offline selector-less unwatch by project NAME ("Other") retires w-iso-p2 while keeping proj-r1's w-p1.
    await expect(offlineRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "machines.call",
      params: {
        machine: "Mac Studio",
        scope: { kind: "project", selector: "Other" },
        request: {
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "terminal", action: "unwatch", args: {} } },
        },
      },
    })).rejects.toThrow(/offline/);
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).some((w) => w.watchId === "w-iso-p2")).toBe(false);
    expect(brainA.service.listRemoteTerminalWatches({ chatSessionId: "chat-d4" }).some((w) => w.watchId === "w-p1")).toBe(true);
    offlineRpc.dispose();
    scopedRpc.dispose();
  });

  describe("both computers agree on what still runs", () => {
    type Bridge = NonNullable<import("../../multiProjectRpcServer").MultiProjectRpcHandlerOptions["agentMachineBridge"]>;
    type Request = Parameters<Bridge["call"]>[0];
    const machine = { machineKey: "mk-studio", name: "Studio", platform: "windows" };
    const offline = () => { throw Object.assign(new Error("Studio is offline."), { code: "machine_offline" }); };
    /** The chat's own `daex terminal … --machine Studio`; `answer` plays the other computer. */
    async function cliOf(service: ReturnType<typeof setupCrossScope>["service"], chatSessionId: string, answer: (action: string) => { projectId: string | null; result: unknown }) {
      const requests: Array<Request & { args: Record<string, unknown> }> = [];
      const rpc = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        crossScopeChats: service,
        agentMachineBridge: {
          call: async (request) => {
            const { action, args } = (request.params as { arguments: { action: string; args: Record<string, unknown> } }).arguments;
            requests.push({ ...request, args });
            const { projectId, result } = answer(action);
            return { machine, project: projectId ? { projectId, name: null, rootPath: "/r" } : null, result: { structuredContent: { domain: "terminal", action, result } } };
          },
          listMachines: vi.fn(async () => ({ state: "unavailable" as const, message: "", machines: [] })),
          listAccountMachines: async () => [{ ...machine, deviceId: "dev", online: true } as unknown as import("../../../../desktop/src/shared/types/account").AdeAccountMachine],
          localMachineKey: () => "mk-here",
        },
      });
      await rpc({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { identity: { callerId: "a", role: "agent", chatSessionId } } });
      const terminal = async (action: string, args: object, scope: object = { kind: "anyProject", originUrl: null }) => (await rpc({
        jsonrpc: "2.0", id: 2, method: "machines.call",
        params: { machine: "Studio", scope, request: { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "terminal", action, args } } } },
      }) as { result: { structuredContent: { result: any } } }).result.structuredContent.result;
      return { requests, terminal };
    }
    const arm = (service: ReturnType<typeof setupCrossScope>["service"], grantId: string, projectId: string, rootPath: string, chat = "chat-1") => {
      service.createProvisionalRemoteTerminalWatch({
        grantId, wakeToken: `token-${grantId}`, callerChatSessionId: chat, callerScope: { kind: "project", projectId: "project-b" },
        machineKey: machine.machineKey, machineName: machine.name, terminalId: `term-${grantId}`, match: null, armedBy: "agent", lifetimeMs: 60_000,
      });
      return service.finalizeRemoteTerminalWatch({
        grantId, watchId: `watch-${grantId}`, projectId, projectRootPath: rootPath, terminalId: `term-${grantId}`, terminalTitle: "t", match: null, expiresAtMs: 1_060_000,
      });
    };
    const project = (selector: string) => ({ kind: "project", selector });

    it("names a watch stopped while that computer was offline again, and never stops one it does not name", async () => {
      const { service, advance } = setupCrossScope({ project: fakeCallerRuntime(["chat-1"]) });
      arm(service, "g1", "p1", "C:\\Repo\\ADE");
      let answer: Parameters<typeof cliOf>[2] = offline;
      const { requests, terminal } = await cliOf(service, "chat-1", (action) => answer(action));
      // "windows", as the account directory spells it, folds case and slashes.
      await expect(terminal("unwatch", {}, project("c:/repo/ade/"))).rejects.toThrow(/offline/);
      expect(service.listRemoteTerminalWatches({ chatSessionId: "chat-1" })).toEqual([]);
      requests.length = 0;
      answer = () => ({ projectId: "p1", result: { stopped: [] } });
      await terminal("unwatch", {}, project("c:/repo/ade"));
      await terminal("unwatch", {});
      answer = () => ({ projectId: "p2", result: { stopped: [] } });
      await terminal("unwatch", {}, project("other"));
      advance(60_001);
      await terminal("unwatch", {});
      expect(requests.map(({ args }) => args.grantIds)).toEqual([["g1"], ["g1"], [], []]);
      expect(requests[2]!.args.projectOnly).toBe(true);
    });

    it("keeps a watch whose project that computer did not confirm, and finds one by the project it names", async () => {
      const { service } = setupCrossScope({ project: fakeCallerRuntime(["chat-1"]) });
      arm(service, "g1", "p1", "/r");
      let projectId: string | null = null;
      const { requests, terminal } = await cliOf(service, "chat-1", () => ({ projectId, result: { stopped: [] } }));
      await terminal("unwatch", {}, { kind: "repo", originUrl: "https://github.com/example/repo.git" });
      expect(service.countActiveRemoteTerminalWatches("chat-1")).toBe(1);
      requests.length = 0;
      projectId = "p1";
      await terminal("unwatch", {}, project("a name only that computer knows"));
      expect(requests.map(({ args }) => args.grantIds)).toEqual([[], ["g1"]]);
      expect(service.countActiveRemoteTerminalWatches("chat-1")).toBe(0);
    });

    it("asks as the chat that armed it, for the Scout that owns it now, and lists it as the Scout's there", async () => {
      const { service } = setupCrossScope({ project: fakeCallerRuntime(["lead", "scout"]) });
      arm(service, "g1", "p1", "/r", "lead");
      service.rebindRemoteChildrenParent("lead", "scout", { kind: "project", projectId: "project-b" });
      const { requests, terminal } = await cliOf(service, "scout", (action) => ({
        projectId: "p1", result: action === "listWatches" ? [{ watchId: "watch-own", chatSessionId: "foreign:scout", terminalId: "t" }] : { stopped: [] },
      }));
      const rows = await terminal("listWatches", {}, project("p1")) as Array<Record<string, unknown>>;
      expect(rows.map(({ watchId, machine: name, machineKey, chatSessionId }) => [watchId, name, machineKey, chatSessionId]))
        .toEqual([["watch-own", "Studio", "mk-studio", "scout"], ["watch-g1", "Studio", "mk-studio", "scout"]]);
      await terminal("unwatch", { watchId: "watch-g1" });
      expect(requests.at(-1)).toMatchObject({ caller: { chatSessionId: "lead" }, ownerChatSessionId: "scout" });
    });

    it("stops a watch there that was stopped here while it was being armed, and does not call it active", async () => {
      const callRemote = vi.fn(async () => null);
      const { service } = setupCrossScope({ project: fakeCallerRuntime(["chat-1"]), callRemote });
      const { terminal } = await cliOf(service, "chat-1", () => {
        service.retireMatchingRemoteTerminalWatches({ machineKey: machine.machineKey, callerChatSessionId: "chat-1" });
        return { projectId: "p1", result: { watch: { watchId: "watch-1", terminalId: "term-1", status: "active" } } };
      });
      expect((await terminal("watch", { terminalId: "term-1" })).watch).toMatchObject({ status: "stopped", stopReason: "unwatched", machine: "Studio" });
      expect(callRemote).toHaveBeenCalledWith(expect.objectContaining({
        machineKey: "mk-studio", scope: project("p1"), callerChatSessionId: "chat-1",
        params: { name: "run_ade_action", arguments: { domain: "terminal", action: "unwatch", args: { grantId: expect.any(String), watchId: "watch-1" } } },
      }));
    });
  });
});

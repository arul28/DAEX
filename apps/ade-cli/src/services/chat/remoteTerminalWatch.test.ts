import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";
import { configureExternalChatStore } from "../../../../desktop/src/main/services/chat/externalChats";
import { createTerminalWatchService } from "../../../../desktop/src/main/services/pty/terminalWatchService";
import { attachVerifiedRemoteTerminalWatcher } from "../../../../desktop/src/shared/terminalWatch";
import { createAdeRpcRequestHandler } from "../../adeRpcServer";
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
}) {
  let clock = 1_000_000;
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
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Load the real project handler during collection. Its first Vite transform
// otherwise runs inside the first scoped RPC's five-second test deadline.
import "./adeRpcServer";
import { resolveAdeLayout } from "../../desktop/src/shared/adeLayout";
import { createSearchService } from "../../desktop/src/main/services/search/searchService";
import { createSessionToolUseRecord } from "../../desktop/src/main/services/sessions/sessionToolUseRecord";
import { createEventBuffer, type BufferedEvent } from "./eventBuffer";
import {
  createMultiProjectRpcRequestHandler,
  readMachineActivePrWatches,
  rearmMachineTimersAfterWake,
} from "./multiProjectRpcServer";
import * as gitModule from "../../desktop/src/main/services/git/git";
import * as projectRoots from "./services/projects/projectRoots";
import { ProjectRegistry } from "./services/projects/projectRegistry";
import { ProjectScopeRegistry } from "./services/projects/projectScope";
import { JsonRpcErrorCode } from "./jsonrpc";
import type { MachineCallRequest } from "./services/account/agentMachineBridge";
import { BOTS_SCOPE_PROJECT_ID } from "./services/bots/botsScopeRouting";
import {
  AGENT_REMOTE_CLIENT_NAME,
  CTO_REMOTE_CLIENT_NAME,
  DESKTOP_CLIENT_NAMES,
} from "../../desktop/src/shared/runtimeClientNames";

const originalAdeHome = process.env.ADE_HOME;
let isolatedAdeHome = "";

beforeEach(() => {
  isolatedAdeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-multi-project-runtime-"));
  process.env.ADE_HOME = isolatedAdeHome;
  // No test here may ask this computer's `gh` (or its hosts file) for a token:
  // that read can take seconds and time a test out.
  vi.stubEnv("ADE_DISABLE_GH_AUTH_FALLBACK", "1");
});

afterEach(() => {
  // Spies and env go back here, not in a test's `finally`: a test that timed
  // out runs its `finally` late, inside the next test, and would undo that
  // test's mock and env.
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (originalAdeHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = originalAdeHome;
  fs.rmSync(isolatedAdeHome, { recursive: true, force: true });
});

function createRegistry() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-multi-project-rpc-"));
  const rawProjectRoot = path.join(root, "project");
  fs.mkdirSync(rawProjectRoot, { recursive: true });
  const projectRoot = fs.realpathSync.native(rawProjectRoot);
  const expectedProjectRoot = projectRoot;
  const registry = new ProjectRegistry({
    adeDir: path.join(root, "home"),
    projectsPath: path.join(root, "home", "projects.json"),
    secretsDir: path.join(root, "home", "secrets"),
    sockDir: path.join(root, "home", "sock"),
    socketPath: path.join(root, "home", "sock", "ade.sock"),
    desktopBridgeSocketPath: path.join(root, "home", "sock", "desktop-bridge.sock"),
    binDir: path.join(root, "home", "bin"),
    runtimeDir: path.join(root, "home", "runtime"),
  });
  return { root, projectRoot, expectedProjectRoot, registry };
}

function makeAccountAuthServiceMock() {
  return {
    startLogin: vi.fn(async () => ({
      sessionId: "test-session",
      authorizeUrl: "https://accounts.example/authorize",
      expiresAt: "2026-05-10T00:05:00.000Z",
    })),
    pollLogin: vi.fn(async () => ({
      status: "pending" as const,
      message: null,
      authStatus: {
        signedIn: false,
        userId: null,
        email: null,
        name: null,
        expiresAt: null,
      },
    })),
    startDeviceLogin: vi.fn(async () => ({
      sessionId: "device-session",
      userCode: "ABCD-EFGH",
      verificationUri: "https://accounts.example/device",
      verificationUriComplete: "https://accounts.example/device?user_code=ABCD-EFGH",
      expiresAt: "2026-05-10T00:10:00.000Z",
      intervalSec: 5,
    })),
    pollDeviceLogin: vi.fn(async () => ({
      status: "pending" as const,
      message: null,
      intervalSec: 5,
      authStatus: {
        signedIn: false,
        userId: null,
        email: null,
        name: null,
        expiresAt: null,
      },
    })),
    getStatus: vi.fn(() => ({
      signedIn: false,
      userId: null,
      email: null,
      name: null,
      expiresAt: null,
    })),
    getSessionReadState: vi.fn(() => "missing" as const),
    getSessionReadFailureReason: vi.fn(() => null),
    getAccessToken: vi.fn(async () => "test-access-token"),
    createToken: vi.fn(async () => ({
      token: "test-refresh-token",
      source: "refresh_token" as const,
      guidance: "Set ADE_ACCOUNT_TOKEN.",
    })),
    cancelLogin: vi.fn(),
    signOut: vi.fn(() => ({
      signedIn: false,
      userId: null,
      email: null,
      name: null,
      expiresAt: null,
    })),
    onSignedIn: vi.fn(() => () => {}),
    consumePairingGrant: vi.fn(() => null),
    dispose: vi.fn(),
  };
}

function restoreEnvVar(key: string, previous: string | undefined) {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
}

function makeRuntime(label: string) {
  return {
    operationService: {
      start: vi.fn(() => ({ operationId: `${label}-operation`, startedAt: "2026-05-10T00:00:00.000Z" })),
      finish: vi.fn(),
    },
    laneService: {
      list: vi.fn(async () => [{ id: `${label}-lane`, name: label }]),
    },
    sessionService: {
      get: vi.fn(() => null),
    },
    syncService: {
      getStatus: vi.fn(async () => ({ role: "brain", label })),
      disconnectFromBrain: vi.fn(async () => ({ disconnected: true })),
      listDevices: vi.fn(async () => [{ deviceId: `${label}-device` }]),
    },
    eventBuffer: createEventBuffer(),
    dispose: vi.fn(),
  };
}

describe("multi-project RPC server", () => {
  it("searches closed project indexes from Home without booting either project or mixing equal PR ids", async () => {
    const { root, registry, projectRoot } = createRegistry();
    // TMPDIR can itself be inside a managed worktree. Never follow it up to
    // the real owner's search index when seeding the two test projects.
    vi.spyOn(projectRoots, "normalizeProjectRootPath").mockImplementation(projectRoots.realpathIfExists);
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    const a = registry.add(projectRoot);
    const b = registry.add(other);
    expect([a.rootPath, b.rootPath]).toEqual([projectRoot, fs.realpathSync.native(other)]);
    const scopeRegistry = new ProjectScopeRegistry(registry);
    const boot = vi.spyOn(scopeRegistry, "get").mockRejectedValue(new Error("search attempted to start a project"));
    const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, scopeRegistry });
    try {
      for (const record of [a, b]) {
        const layout = resolveAdeLayout(record.rootPath);
        expect(layout.cacheDir.startsWith(record.rootPath + path.sep)).toBe(true);
        const search = createSearchService({
          cacheDir: layout.cacheDir, transcriptsDir: layout.transcriptsDir, chatTranscriptsDir: layout.chatTranscriptsDir,
          sessions: { list: async () => [] },
          files: { quickOpen: async () => [{ path: "src/checkout.ts" }], searchText: async () => [] },
          artifacts: { list: () => [{ id: "proof1", title: "Checkout flow", description: null, createdAt: null }] },
          automations: { listRules: () => [{ id: "rule1", name: "Verify checkout" }], listRuns: () => [] },
          prs: { listAll: () => [{
            id: "same", githubPrNumber: 421, title: "Restore checkout", repoOwner: "example", repoName: record.displayName,
            githubUrl: `https://github.com/example/${record.displayName}/pull/421`, updatedAt: "2026-05-01T00:00:00Z",
          } as never] },
        });
        try {
          search.notifyPrChanged("same");
          search.notifyLaneActivity("primary");
          await search.processPendingNow();
        } finally {
          search.dispose();
        }
      }
      const identify = (identity: Record<string, string>) => handler({
        jsonrpc: "2.0", id: 1, method: "ade/initialize",
        params: { clientInfo: { name: DESKTOP_CLIENT_NAMES.local }, identity },
      });
      const page = async (args: Record<string, unknown>) => (await handler({
        jsonrpc: "2.0", id: 2, method: "ade/actions/call",
        params: { projectId: a.projectId, name: "run_ade_action", arguments: { domain: "search", action: "query", args: { ...args, allProjects: true } } },
      }) as { result: { results: Array<{ projectId: string; kind: string }>; nextCursor: string | null } }).result;
      const query = async (args: Record<string, unknown>) => (await page(args)).results;
      // A client name and a requested role cannot lift the runtime ceiling
      // or the restrictions on a session-bound caller, even for cold reads.
      vi.stubEnv("ADE_DEFAULT_ROLE", "agent");
      await identify({ role: "cto" });
      await expect(query({ query: "#421" })).rejects.toThrow(/authorized desktop/);
      vi.stubEnv("ADE_DEFAULT_ROLE", "cto");
      await identify({ role: "cto", chatSessionId: "agent-chat" });
      await expect(query({ query: "#421" })).rejects.toThrow(/authorized desktop/);
      await identify({ role: "cto" });
      const both = await query({ query: "#421", paletteSource: "index" });
      expect(await query({ query: "#421", paletteSource: "live" })).toEqual([]);
      expect(both.map((hit) => hit.projectId)).toEqual([a.projectId, b.projectId]);
      const filtered = await query({ query: "kind:pr checkout", projectFilter: "other" });
      expect(filtered).toMatchObject([{ projectId: b.projectId, kind: "pr" }]);
      expect(await query({ query: "kind:project other" })).toMatchObject([{ projectId: b.projectId, kind: "project" }]);
      const snapshots = await query({ query: "checkout", projectFilter: "other", paletteSource: "index" });
      expect(snapshots.map((hit) => hit.kind).sort()).toEqual(["artifact", "automation", "file", "pr"]);
      expect(snapshots.every((hit) => hit.projectId === b.projectId)).toBe(true);
      const first = await page({ query: "checkout", projectFilter: "other", limit: 2 });
      expect(first.nextCursor).toBeTruthy();
      const second = await page({ query: "checkout", projectFilter: "other", limit: 2, cursor: first.nextCursor });
      expect([...first.results, ...second.results]).toEqual(snapshots);
      expect(second.nextCursor).toBeNull();
      expect(boot).not.toHaveBeenCalled();

      // With one runtime ready, the second pass must call only live services
      // in that project. A file result must keep the matched line and owner.
      const layout = resolveAdeLayout(b.rootPath);
      const service = createSearchService({
        cacheDir: layout.cacheDir, transcriptsDir: layout.transcriptsDir, chatTranscriptsDir: layout.chatTranscriptsDir,
        sessions: { list: async () => [] },
        files: {
          quickOpen: async () => [],
          searchText: async () => [{ path: "src/checkout.ts", line: 18, column: 3, preview: "restoreCheckout()" }],
        },
      });
      try {
        const ready = { registryProjectId: b.projectId, record: b, runtime: { ...makeRuntime("other"), searchService: service } } as never;
        vi.spyOn(scopeRegistry, "getIfReady").mockImplementation((id) => id === b.projectId ? ready : null);
        boot.mockImplementation(async (id) => {
          if (id !== b.projectId) throw new Error("woke the cold project");
          return ready;
        });
        expect(await query({ query: "kind:file checkout", paletteSource: "live" })).toMatchObject([
          { projectId: b.projectId, kind: "file", id: "file:src/checkout.ts:18" },
        ]);
        expect(boot).toHaveBeenCalledTimes(1);
      } finally {
        service.dispose();
      }
    } finally {
      handler.dispose();
      await scopeRegistry.disposeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an unscoped disconnect, even with a failing project, and disconnects nothing", async () => {
    const { root, registry, projectRoot } = createRegistry();
    const projectA = registry.add(projectRoot);
    const projectBRoot = path.join(root, "project-b");
    fs.mkdirSync(projectBRoot, { recursive: true });
    const projectB = registry.add(projectBRoot);
    const runtimeA = makeRuntime("most-recently-opened-a");
    const runtimeB = makeRuntime("failing-b");
    const scopeA = { registryProjectId: projectA.projectId, record: projectA, runtime: runtimeA, dispose: vi.fn() };
    const scopeB = { registryProjectId: projectB.projectId, record: projectB, runtime: runtimeB, dispose: vi.fn() };
    const scopeRegistry = {
      getActiveSyncHostProjectId: vi.fn(() => projectA.projectId),
      getMostRecentFailingSyncHostProjectId: vi.fn(() => projectB.projectId),
      getIfReady: vi.fn((id: string) => id === projectA.projectId ? scopeA : scopeB),
      resolveActiveSyncHost: vi.fn(async () => {
        throw new Error("Sync host activation timed out");
      }),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
      scopeRegistry,
    });
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });

    await expect(handler({ jsonrpc: "2.0", id: 3, method: "sync.disconnectFromBrain", params: {} }))
      .rejects.toThrow("sync.disconnectFromBrain needs a projectId");
    expect(runtimeA.syncService.disconnectFromBrain).not.toHaveBeenCalled();
    expect(runtimeB.syncService.disconnectFromBrain).not.toHaveBeenCalled();
    expect(scopeRegistry.resolveActiveSyncHost).not.toHaveBeenCalled();
    handler.dispose();
  });

  /**
   * Keep-awake is this machine's power policy: Settings reaches it with no
   * project registered, an agent cannot change it, and a brain that does not
   * own it says "not found" so the desktop uses its own service instead.
   */
  it("serves keep-awake machine-wide, for the cto role only", async () => {
    const snapshot = { preferences: { level: "while-away" } };
    const keepAwakeService = {
      getSnapshot: vi.fn(async () => snapshot),
      setLevel: vi.fn(async () => snapshot),
      migrateLegacyPreference: vi.fn(async () => ({ snapshot, handled: true })),
      fixSystemSleep: vi.fn(async () => ({ ok: true })),
    };
    const projectRegistry = { list: () => [], findByRootPath: () => null, add: vi.fn() };
    const previousRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const connect = async (role: string, service: typeof keepAwakeService | null) => {
        const handler = createMultiProjectRpcRequestHandler({
          serverVersion: "test",
          projectRegistry: projectRegistry as never,
          keepAwakeService: service as never,
        });
        await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { identity: { role } } });
        return handler;
      };
      const desktop = await connect("cto", keepAwakeService);
      await expect(desktop({ jsonrpc: "2.0", id: 2, method: "keepAwake.call", params: { action: "getSnapshot" } }))
        .resolves.toBe(snapshot);
      await desktop({ jsonrpc: "2.0", id: 3, method: "keepAwake.call", params: { action: "setLevel", args: { level: "while-away" } } });
      expect(keepAwakeService.setLevel).toHaveBeenCalledWith("while-away");
      await expect(desktop({ jsonrpc: "2.0", id: 4, method: "keepAwake.call", params: { action: "dispose" } }))
        .rejects.toThrow(/Unknown keep-awake action/);
      expect(projectRegistry.add).not.toHaveBeenCalled();
      desktop.dispose();

      const agent = await connect("agent", keepAwakeService);
      await expect(agent({ jsonrpc: "2.0", id: 2, method: "keepAwake.call", params: { action: "setLevel", args: { level: "never" } } }))
        .rejects.toThrow(/require the cto role/);
      expect(keepAwakeService.setLevel).toHaveBeenCalledTimes(1);
      agent.dispose();

      const unmanaged = await connect("cto", null);
      await expect(unmanaged({ jsonrpc: "2.0", id: 2, method: "keepAwake.call", params: { action: "getSnapshot" } }))
        .rejects.toThrow(/^action_not_callable: This runtime does not manage keep-awake/);
      unmanaged.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousRole);
    }
  });

  it("re-arms every service's timers and reads watched PRs after a wake, one failure holding back none", async () => {
    // Timers count the monotonic clock, which stops while the computer sleeps:
    // without this a check due after the timed wake fires late by the whole sleep.
    const calls: string[] = [];
    const runtime = (name: string, failing: boolean) => ({
      agentChatService: {
        rearmScheduledWorkAfterFreeze: async () => {
          calls.push(`${name}:chat`);
          if (failing) throw new Error("chat");
        },
      },
      automationService: {
        rearmSchedulesAfterFreeze: () => {
          calls.push(`${name}:automations`);
          if (failing) throw new Error("automations");
        },
      },
      prWatchService: {
        evaluate: async (options?: { force?: boolean }) => {
          calls.push(`${name}:prs force=${options?.force === true}`);
        },
        listActiveWatchSnapshots: () => {
          if (failing) throw new Error("prs");
          return [{ repoName: `${name}-repo`, githubPrNumber: 7 }];
        },
      },
    });
    const runtimes: Record<string, unknown> = { a: runtime("a", true), b: runtime("b", false) };
    const sources = {
      projectRegistry: { list: () => [{ projectId: "a" }, { projectId: "b" }] } as never,
      scopeRegistry: { getIfBooted: (id: string) => Promise.resolve({ runtime: runtimes[id] }) } as never,
    };
    await rearmMachineTimersAfterWake({
      ...sources,
      personalChatScope: { bootedRuntime: async () => runtime("personal", false) as never },
    });
    expect(calls.sort()).toEqual([
      "a:automations", "a:chat", "a:prs force=true",
      "b:automations", "b:chat", "b:prs force=true",
      "personal:automations", "personal:chat", "personal:prs force=true",
    ]);
    // The watches a resting computer hands the server: a project that can't list them hides no other's.
    // The failure is reported, so the computer keeps its own wake for what it couldn't read.
    expect(await readMachineActivePrWatches(sources)).toEqual({ watches: [{ repoName: "b-repo", githubPrNumber: 7 }], failed: true });
  });

  it("reconciles account-owned client trust on sign-out and account switch", async () => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const productAnalyticsService = {
      identifyAccount: vi.fn(),
      resetAccountIdentity: vi.fn(),
    };
    const reconcileAccountOwnership = vi.fn();
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        accountAuthService,
        productAnalyticsService,
        reconcileAccountOwnership,
      });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: { identity: { role: "cto" } },
      });

      await handler({
        jsonrpc: "2.0",
        id: 2,
        method: "account.call",
        params: { action: "signOut", args: {} },
      });
      expect(reconcileAccountOwnership).toHaveBeenLastCalledWith(null);
      expect(productAnalyticsService.resetAccountIdentity).toHaveBeenCalledTimes(1);

      (accountAuthService.pollLogin as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "signed_in",
        message: null,
        authStatus: {
          signedIn: true,
          userId: "account-b",
          email: null,
          name: null,
          expiresAt: "2026-07-15T22:00:00.000Z",
        },
      });
      await handler({
        jsonrpc: "2.0",
        id: 3,
        method: "account.call",
        params: { action: "pollLogin", args: { sessionId: "test-session" } },
      });
      expect(reconcileAccountOwnership).toHaveBeenLastCalledWith("account-b");
      expect(productAnalyticsService.identifyAccount).toHaveBeenCalledWith("account-b");

      (accountAuthService.getStatus as ReturnType<typeof vi.fn>).mockReturnValue({
        signedIn: true,
        userId: "account-b",
        email: null,
        name: null,
        expiresAt: "2026-07-15T22:00:00.000Z",
      });
      (accountAuthService.getAccessToken as ReturnType<typeof vi.fn>)
        .mockRejectedValueOnce(new Error("ADE account session expired."));
      await handler({
        jsonrpc: "2.0",
        id: 4,
        method: "account.call",
        params: { action: "listMachines", args: {} },
      });
      expect(reconcileAccountOwnership).toHaveBeenLastCalledWith(null);
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it("re-pairs a removed machine on request and automatically after an interactive sign-in", async () => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const repairMachinePairing = vi.fn(async () => ({
      repaired: true,
      wasRevoked: true,
      published: true,
      pushRestored: true,
      state: "published" as const,
      reason: null,
    }));
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        accountAuthService,
        repairMachinePairing,
      });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: { identity: { role: "cto" } },
      });

      // The explicit affordance the desktop's "reconnect this machine" button
      // and `ade machines reconnect` both call.
      const result = await handler({
        jsonrpc: "2.0",
        id: 2,
        method: "account.call",
        params: { action: "repairMachinePairing", args: {} },
      });
      expect(result).toMatchObject({
        domain: "account",
        action: "repairMachinePairing",
        result: { repaired: true, pushRestored: true },
      });
      expect(repairMachinePairing).toHaveBeenLastCalledWith();

      // Completing an interactive sign-in is a deliberate, user-initiated link,
      // so it repairs a gated machine without the user knowing the command —
      // but only when something is actually gated.
      (accountAuthService.pollLogin as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: "signed_in",
        message: null,
        authStatus: {
          signedIn: true,
          userId: "account-b",
          email: null,
          name: null,
          expiresAt: "2026-07-15T22:00:00.000Z",
        },
      });
      await handler({
        jsonrpc: "2.0",
        id: 3,
        method: "account.call",
        params: { action: "pollLogin", args: { sessionId: "test-session" } },
      });
      expect(repairMachinePairing).toHaveBeenLastCalledWith({ onlyIfRevoked: true });
      expect(repairMachinePairing).toHaveBeenCalledTimes(2);

      // A login that has not completed is not a pairing signal.
      await handler({
        jsonrpc: "2.0",
        id: 4,
        method: "account.call",
        params: { action: "pollLogin", args: { sessionId: "test-session" } },
      });
      expect(repairMachinePairing).toHaveBeenCalledTimes(2);
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it("rejects cto-only account actions for a non-cto caller", async () => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "agent";
    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        accountAuthService,
      });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: { identity: { role: "agent" } },
      });
      for (const action of [
        "getToken",
        "createToken",
        "startLogin",
        "startDeviceLogin",
        "pollDeviceLogin",
        "cancelLogin",
        "signOut",
        "listMachines",
        "pairMachine",
        "renameMachine",
        "deleteMachine",
        "repairMachinePairing",
      ]) {
        await expect(
          handler({
            jsonrpc: "2.0",
            id: 2,
            method: "account.call",
            params: { action },
          }),
        ).rejects.toThrow(/requires the cto role/);
      }
      expect(accountAuthService.getAccessToken).not.toHaveBeenCalled();
      expect(accountAuthService.createToken).not.toHaveBeenCalled();
      expect(accountAuthService.startLogin).not.toHaveBeenCalled();
      expect(accountAuthService.startDeviceLogin).not.toHaveBeenCalled();
      expect(accountAuthService.pollDeviceLogin).not.toHaveBeenCalled();
      expect(accountAuthService.cancelLogin).not.toHaveBeenCalled();
      expect(accountAuthService.signOut).not.toHaveBeenCalled();
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it.each([
    ["for a session-bound caller under a cto runtime", "cto", { identity: { callerId: "chat-1", role: "cto", chatSessionId: "chat-1" } }],
    ["when the caller sends no identity", undefined, {}],
  ] as const)("rejects cto-only account actions %s", async (_name, defaultRole, params) => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    restoreEnvVar("ADE_DEFAULT_ROLE", defaultRole);
    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        accountAuthService,
      });
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params });
      await expect(
        handler({ jsonrpc: "2.0", id: 2, method: "account.call", params: { action: "getToken" } }),
      ).rejects.toThrow(/requires the cto role/);
      expect(accountAuthService.getAccessToken).not.toHaveBeenCalled();
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  // A CTO-role agent reaches this action with no dialog in between, so the
  // action itself must ask for the same token `ade machines remove` does.
  it("refuses machine removal without the explicit confirmation token", async () => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        accountAuthService,
      });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: { identity: { role: "cto" } },
      });
      for (const [id, args] of [
        [2, { machine: "mk_studio" }],
        [3, { machine: "mk_studio", confirmation: "remove" }],
        [4, { machine: "mk_studio", confirmation: true }],
      ] as const) {
        await expect(
          handler({
            jsonrpc: "2.0",
            id,
            method: "account.call",
            params: { action: "deleteMachine", args },
          }),
        ).rejects.toThrow(/requires confirmation: "REMOVE"/);
      }
      // With the token it passes the gate and reaches the directory service,
      // whose own key check is the next thing to answer.
      await expect(
        handler({
          jsonrpc: "2.0",
          id: 5,
          method: "account.call",
          params: { action: "deleteMachine", args: { machine: " ", confirmation: "REMOVE" } },
        }),
      ).rejects.toThrow(/Machine key is required/);
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  // An agent could pass the token itself, so the token never put a person in
  // the loop. Removal is for people only.
  it("refuses machine removal from an agent even with the confirmation token", async () => {
    const { registry } = createRegistry();
    const accountAuthService = makeAccountAuthServiceMock();
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      // A chat caller is already demoted to the agent role, so the role check
      // refuses it first. Orchestrator identities keep the CTO role, and the
      // agent check is what refuses them.
      for (const [identity, refusal] of [
        [{ role: "cto", chatSessionId: "chat-1" }, /requires the cto role|not available to agents/],
        [{ role: "cto", runId: "run-1" }, /not available to agents/],
        [{ role: "cto", attemptId: "attempt-1" }, /not available to agents/],
      ] as const) {
        const handler = createMultiProjectRpcRequestHandler({
          serverVersion: "test",
          projectRegistry: registry,
          accountAuthService,
        });
        await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { identity } });
        await expect(
          handler({
            jsonrpc: "2.0",
            id: 2,
            method: "account.call",
            params: { action: "deleteMachine", args: { machine: "mk_studio", confirmation: "REMOVE" } },
          }),
        ).rejects.toThrow(refusal);
        handler.dispose();
      }

      // Signing out removes this machine from the account the same way, so an
      // agent's sign-out signs out but never reaches the directory; a person's does.
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
      (accountAuthService.getStatus as ReturnType<typeof vi.fn>).mockReturnValue({
        signedIn: true,
        userId: "account-a",
        email: null,
        name: null,
        expiresAt: "2026-07-15T22:00:00.000Z",
      });
      for (const [identity, removes] of [
        [{ role: "cto", runId: "run-1" }, false],
        [{ role: "cto", attemptId: "attempt-1" }, false],
        [{ role: "cto" }, true],
      ] as const) {
        const getAccessToken = accountAuthService.getAccessToken as ReturnType<typeof vi.fn>;
        const signOut = accountAuthService.signOut as ReturnType<typeof vi.fn>;
        getAccessToken.mockClear();
        signOut.mockClear();
        const handler = createMultiProjectRpcRequestHandler({
          serverVersion: "test",
          projectRegistry: registry,
          accountAuthService,
        });
        await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { identity } });
        await handler({ jsonrpc: "2.0", id: 2, method: "account.call", params: { action: "signOut", args: {} } });
        expect(signOut).toHaveBeenCalledTimes(1);
        // The directory removal is the only thing on this path that asks for a token.
        expect(getAccessToken.mock.calls.length > 0).toBe(removes);
        handler.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it("never registers a folder the CLI only looked up (requireRegistered), and still answers added projects and their lanes", async () => {
    const { root, projectRoot, registry } = createRegistry();
    const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry });
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientInfo: { name: "ade-cli" }, identity: { callerId: "cli", role: "cto" } } });
    const lookup = (rootPath: string) => handler({
      jsonrpc: "2.0",
      id: 2,
      method: "projects.add",
      params: { rootPath, catalogVisibility: "system", registrationSource: "runtime-auto", withoutIcon: true, requireRegistered: true },
    });
    const stray = path.join(root, "random-folder");
    fs.mkdirSync(stray);
    await expect(lookup(stray)).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidRequest, data: { code: "project_not_registered" } });
    expect(registry.list()).toEqual([]);

    // Added by a person: the lookup answers it, and a lane folder under it folds into it.
    fs.mkdirSync(path.join(projectRoot, ".ade", "worktrees", "lane-a"), { recursive: true });
    const added = registry.add(projectRoot, { catalogVisibility: "recent", registrationSource: "cli-explicit" });
    await expect(lookup(projectRoot)).resolves.toMatchObject({ projectId: added.projectId });
    await expect(lookup(path.join(projectRoot, ".ade", "worktrees", "lane-a"))).resolves.toMatchObject({ projectId: added.projectId });
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]?.catalogVisibility).toBe("recent");
  });

  it("routes a scout's own commands to the bots scope that is up, and no one else's", async () => {
    // A scout's chat carries the bots scope's folder as its project root: it must never become
    // a project, and its id must not open the scope to a caller that is not a chat living there.
    vi.stubEnv("ADE_DEFAULT_ROLE", "agent");
    vi.stubEnv("ADE_CHAT_SESSION_ID", "");
    const { root, registry } = createRegistry();
    const botsRoot = path.join(root, "home", "bots", "state");
    fs.mkdirSync(botsRoot, { recursive: true });
    const alias = path.join(root, "bots-alias");
    fs.symlinkSync(botsRoot, alias, process.platform === "win32" ? "junction" : "dir");
    const botsRuntime = makeRuntime("bots");
    botsRuntime.sessionService.get.mockImplementation(((id: string) => (id === "scout-chat" ? { id, laneId: "bots-lane" } : null)) as never);
    const getStatus = vi.fn(async () => ({ supported: true }));
    const startStream = vi.fn(async (args: { laneId: string }) => ({ laneId: args.laneId, running: true }));
    const [start, startSession] = [vi.fn(async () => ({ supported: true })), vi.fn(async () => ({ sessionId: "oauth-1" }))];
    Object.assign(botsRuntime, { macDesktopService: { getStatus, startStream, start }, linearOAuthService: { startSession, getSession: vi.fn() } });
    let booted: unknown = botsRuntime;
    const hostedScout = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const botsScopeRuntime = {
      stateRoot: botsRoot,
      bootedRuntime: vi.fn(async () => booted as never),
      hostsScout: (botId: string) => botId === hostedScout,
    };
    const scopeRegistry = {
      get: vi.fn(async () => { throw new Error("a bots scope call must not open a project"); }),
      getIfBooted: vi.fn(async () => null),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const connect = async (identity: Record<string, unknown>, clientName = "ade-cli", peerDeviceId: string | null = null) => {
      const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, scopeRegistry, botsScopeRuntime, peerDeviceId });
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientInfo: { name: clientName }, identity } });
      return handler;
    };
    const action = (domain: string, name: string, args: Record<string, unknown> = {}) => ({
      jsonrpc: "2.0" as const,
      id: 2,
      method: "ade/actions/call",
      params: { projectId: BOTS_SCOPE_PROJECT_ID, name: "run_ade_action", arguments: { domain, action: name, args } },
    });

    const scout = await connect({ callerId: "scout-chat", role: "agent", chatSessionId: "scout-chat" });
    // Its folder, however it is spelled, answers the scope's id and registers nothing.
    for (const rootPath of [botsRoot, `${botsRoot}/`, alias, path.join(botsRoot, "..", "state")]) {
      await expect(scout({ jsonrpc: "2.0", id: 3, method: "projects.add", params: { rootPath } }))
        .resolves.toMatchObject({ projectId: BOTS_SCOPE_PROJECT_ID });
    }
    expect(registry.list()).toEqual([]);

    // The scout's chat reaches the scope's runtime; project commands are refused there.
    await expect(scout(action("mac_desktop", "getStatus"))).resolves.toBeTruthy();
    expect(getStatus).toHaveBeenCalledTimes(1);
    await expect(scout(action("lane", "list"))).rejects.toMatchObject({ code: JsonRpcErrorCode.methodNotFound });
    expect(botsRuntime.laneService.list).not.toHaveBeenCalled();

    // A chat that does not live there, a chatless agent shell and another machine's agents are refused.
    const denied = (handler: typeof scout, request: Parameters<typeof scout>[0]) =>
      expect(handler(request)).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });
    const outsider = await connect({ callerId: "project-chat", role: "agent", chatSessionId: "project-chat" });
    await denied(outsider, action("mac_desktop", "getStatus"));
    const shell = await connect({ callerId: "ade-cli:1", role: "agent" });
    await denied(shell, action("mac_desktop", "getStatus"));
    const remote = await connect({ callerId: "scout-chat", role: "agent", chatSessionId: "scout-chat" }, AGENT_REMOTE_CLIENT_NAME);
    await expect(remote(action("mac_desktop", "getStatus"))).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidRequest });
    expect(getStatus).toHaveBeenCalledTimes(1);

    // The person's own app uses a scout's screen and take-overs as a project chat's, and nothing else there.
    vi.stubEnv("ADE_DEFAULT_ROLE", "cto");
    const person = await connect({ callerId: "desktop", role: "cto" }, DESKTOP_CLIENT_NAMES.local);
    await expect(person(action("mac_desktop", "getStatus"))).resolves.toBeTruthy();
    expect(getStatus).toHaveBeenCalledTimes(2);
    await denied(person, action("chat", "listSessions"));
    await expect(person(action("mac_desktop", "startStream", { laneId: hostedScout }))).resolves.toMatchObject({ result: { laneId: hostedScout } });
    await expect(person(action("mac_desktop", "start", { laneId: hostedScout }))).resolves.toBeTruthy();
    // A connect card in a scout's chat signs in there, as in a project chat.
    await expect(person(action("linear_oauth", "startSession"))).resolves.toMatchObject({ result: { sessionId: "oauth-1" } });
    // Not a screen of a scout living elsewhere, nor a take-over or a card of a chat that is not a scout's here.
    for (const call of [action("mac_desktop", "startStream", { laneId: "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb" }), action("mac_desktop", "start"), action("work_tools", "takeOver", { chatSessionId: "project-chat", kind: "screen" }), action("passwords", "answerLoginWithSaved", { sessionId: "project-chat" })]) await denied(person, call);
    // The person's DAEX on another of their computers, over its paired link, does the same.
    const laptop = await connect({ callerId: "desktop", role: "cto" }, DESKTOP_CLIENT_NAMES.remote, "laptop-device");
    await expect(laptop(action("mac_desktop", "startStream", { laneId: hostedScout }))).resolves.toMatchObject({ result: { laneId: hostedScout } });
    // A shell with no chat may be an agent's: the trusted role alone does not make it the person. Never a remote brain.
    const chatless = await connect({ callerId: "ade-cli:2", role: "cto" });
    for (const call of [action("mac_desktop", "start", { laneId: hostedScout }), action("linear_oauth", "startSession"), action("linear_oauth", "cancelSession", { sessionId: "oauth-1" })]) await denied(chatless, call);
    expect([startStream, start, startSession].map((call) => call.mock.calls.length)).toEqual([2, 1, 1]);
    const brain = await connect({ callerId: "desktop", role: "cto" }, CTO_REMOTE_CLIENT_NAME);
    await expect(brain(action("mac_desktop", "startStream", { laneId: hostedScout }))).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidRequest });

    // The person's event feed through the scope's pin carries its screens' events, never its chats'.
    const notifications: Array<{ method: string; params: unknown }> = [];
    person.setNotifier((method, params) => notifications.push({ method, params }));
    await expect(person({ jsonrpc: "2.0", id: 4, method: "runtimeEvents.subscribe", params: { projectId: BOTS_SCOPE_PROJECT_ID } }))
      .resolves.toMatchObject({ hasMore: false });
    botsRuntime.eventBuffer.push({ timestamp: "t", category: "runtime", payload: { type: "chat_event", sessionId: "scout-chat" } } as never);
    botsRuntime.eventBuffer.push({ timestamp: "t", category: "runtime", payload: { type: "mac_desktop_event", event: { laneId: hostedScout } } } as never);
    expect(notifications.map((entry) => ((entry.params as { event: { payload: { type: string } } }).event.payload.type))).toEqual(["mac_desktop_event"]);
    await denied(scout, { jsonrpc: "2.0", id: 5, method: "runtimeEvents.subscribe", params: { projectId: BOTS_SCOPE_PROJECT_ID } });

    // With no scout here the scope is not booted for the call.
    booted = null;
    await expect(scout(action("mac_desktop", "getStatus"))).rejects.toThrow(/lives on this computer/);
    expect(scopeRegistry.get).not.toHaveBeenCalled();
    for (const handler of [scout, outsider, shell, remote, person, chatless, brain, laptop]) handler.dispose();
  });

  it("does not register a subscription for a connection that closed mid-setup", async () => {
    const { registry } = createRegistry();
    const buffer = createEventBuffer();
    let unsubscribed = 0;
    let releaseSubscribe: (() => void) | null = null;
    const personalChatScope = {
      capabilities: vi.fn(() => ({ version: 1 as const, actions: ["list" as const], pushEvents: true })),
      call: vi.fn(async () => ({ action: "list" as const, result: [] })),
      streamEvents: vi.fn(async () => buffer.drain(0)),
      subscribeEvents: vi.fn(async (
        _args: unknown,
        listener: (event: BufferedEvent, eventEpoch: string) => void,
      ) => {
        // Hold the await open so the test can dispose the handler mid-flight —
        // the exact window where the subscription map has already been drained.
        await new Promise<void>((resolve) => {
          releaseSubscribe = resolve;
        });
        const epoch = buffer.epoch();
        const inner = buffer.subscribe((event) => listener(event, epoch));
        return {
          unsubscribe: () => {
            unsubscribed += 1;
            inner();
          },
          replay: buffer.drain(0),
        };
      }),
      transcriptPath: vi.fn(async () => null),
      isTurnActive: vi.fn(async () => false),
      dispose: vi.fn(async () => undefined),
    };
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
      personalChatScope,
    });
    const notifications: unknown[] = [];
    handler.setNotifier((method, params) => notifications.push({ method, params }));
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });

    const pending = handler({
      jsonrpc: "2.0",
      id: 2,
      method: "personalChats.subscribeEvents",
      params: {},
    });
    await vi.waitFor(() => expect(releaseSubscribe).not.toBeNull());
    handler.dispose();
    releaseSubscribe!();

    await expect(pending).rejects.toThrow(/connection closed/i);
    // Registering it now would leak a listener nothing will ever unsubscribe:
    // it would keep emitting into a dead notifier for the life of the process.
    expect(unsubscribed).toBe(1);
    notifications.length = 0;
    buffer.push({
      timestamp: "2026-01-01T00:00:00.000Z",
      category: "runtime",
      payload: { type: "after_dispose" },
    });
    expect(notifications).toEqual([]);
  });

  it("keeps destination GitHub authorization out of preflight command arguments", async () => {
    const { root, registry } = createRegistry();
    const parentDir = path.join(root, "projects");
    fs.mkdirSync(parentDir, { recursive: true });
    const sourceHeadSha = "2".repeat(40);
    const destinationToken = "destination-private-token";
    vi.stubEnv("ADE_HOME", path.join(root, "machine-home"));
    vi.stubEnv("ADE_GITHUB_TOKEN", destinationToken);
    const runGitSpy = vi.spyOn(gitModule, "runGit").mockResolvedValue({
      exitCode: 0,
      stdout: `${sourceHeadSha}\trefs/heads/feature/handoff\n`,
      stderr: "",
    });
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
    });

    try {
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: {},
      });
      const preflight = await handler({
        jsonrpc: "2.0",
        id: 2,
        method: "projects.getHandoffStoragePreflight",
        params: {
          parentDir,
          repoName: "private-repo",
          originUrl: "https://github.com/example/private-repo.git",
          branchRef: "feature/handoff",
          sourceHeadSha,
        },
      }) as { blockingErrors: string[] };

      expect(preflight.blockingErrors).toEqual([]);
      expect(runGitSpy).toHaveBeenCalledOnce();
      const [args, options] = runGitSpy.mock.calls[0] ?? [];
      const expectedAuthorization = `AUTHORIZATION: basic ${Buffer.from(
        `x-access-token:${destinationToken}`,
        "utf8",
      ).toString("base64")}`;
      expect(args).toEqual([
        "ls-remote",
        "--heads",
        "https://github.com/example/private-repo.git",
        "refs/heads/feature/handoff",
      ]);
      expect(args?.join(" ")).not.toContain(destinationToken);
      expect(args?.join(" ")).not.toContain(expectedAuthorization);
      expect(options?.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" });
      // A clone that already stores a header must not send two: the env resets
      // the inherited list first, then sets exactly one Authorization header.
      const env = options?.env ?? {};
      const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, index) => ({
        key: env[`GIT_CONFIG_KEY_${index}`],
        value: env[`GIT_CONFIG_VALUE_${index}`],
      }));
      expect(entries[0]).toEqual({ key: "http.https://github.com/.extraheader", value: "" });
      expect(entries.filter((entry) => entry.key === "http.https://github.com/.extraheader" && entry.value))
        .toEqual([{ key: "http.https://github.com/.extraheader", value: expectedAuthorization }]);
    } finally {
      handler.dispose();
    }
  });

  it("requires projectId for project-scoped methods", async () => {
    const { registry } = createRegistry();
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
    });

    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: {},
    });

    await expect(handler({
      jsonrpc: "2.0",
      id: 2,
      method: "ade/actions/list",
      params: {},
    })).rejects.toThrow("requires params.projectId");

    handler.dispose();
  });

  it("dispatches desktop pairing info through the daemon's trusted local sync surface", async () => {
    const { projectRoot, registry } = createRegistry();
    const added = registry.add(projectRoot);
    const pairingInfo = {
      pairingUrl: "https://app.ade-app.dev/pair#desktop-grant",
      code: "123456",
      pinConfigured: true,
      machineName: "Mac Studio",
      relayEnabled: true,
      hasRelayCandidate: true,
    };
    const executeRemoteCommand = vi.fn(async () => pairingInfo);
    const scopeRegistry = {
      get: vi.fn(),
      ensureSyncHost: vi.fn(),
      switchSyncHost: vi.fn(),
      resolveActiveSyncHost: vi.fn(async () => ({
        registryProjectId: added.projectId,
        record: added,
        runtime: { syncService: { executeRemoteCommand } },
        dispose: vi.fn(),
      })),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
      scopeRegistry,
    });

    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: {},
    });

    await expect(handler({
      jsonrpc: "2.0",
      id: 2,
      method: "sync.getDesktopPairingInfo",
      params: {},
    })).resolves.toEqual(pairingInfo);
    expect(executeRemoteCommand).toHaveBeenCalledWith({
      commandId: expect.stringMatching(/^local-runtime-/),
      action: "sync.getDesktopPairingInfo",
      args: {},
    });
    expect(scopeRegistry.resolveActiveSyncHost).toHaveBeenCalledTimes(1);

    handler.dispose();
  });

  describe("projectless brain pairing PIN", () => {

    it("a handler built without projectlessSyncControls still refuses PIN writes", async () => {
      // Embedded runtimes and tests have no machine pairing stores to write to.
      // They must keep failing loudly rather than silently pretending to host.
      const { registry } = createRegistry();
      const scopeRegistry = {
        get: vi.fn(),
        ensureSyncHost: vi.fn(),
        switchSyncHost: vi.fn(),
        resolveActiveSyncHost: vi.fn(async () => null),
        dispose: vi.fn(),
        disposeAll: vi.fn(),
      } as unknown as ProjectScopeRegistry;
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        scopeRegistry,
      });
      await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });

      for (const [id, method] of [
        [2, "sync.setPin"],
        [3, "sync.generatePin"],
        [4, "sync.getPin"],
        [5, "sync.clearPin"],
        [6, "sync.listDevices"],
        [7, "sync.refreshDiscovery"],
        [8, "sync.getRequireDpop"],
      ] as const) {
        await expect(handler({
          jsonrpc: "2.0",
          id,
          method,
          params: { pin: "123456" },
        })).rejects.toMatchObject({
          message: "Sync service is not available. Register a project first.",
        });
      }

      handler.dispose();
    });
  });

  it("rejects desktop/TUI sync host switches through the runtime RPC", async () => {
    const { root, projectRoot, registry } = createRegistry();
    const first = registry.add(projectRoot);
    const secondRoot = path.join(root, "second-project");
    fs.mkdirSync(secondRoot, { recursive: true });
    const second = registry.add(secondRoot);
    const secondRuntime = makeRuntime("second");
    const scopeRegistry = {
      get: vi.fn(),
      ensureSyncHost: vi.fn(),
      switchSyncHost: vi.fn(async () => ({
        registryProjectId: second.projectId,
        record: second,
        runtime: secondRuntime,
        dispose: vi.fn(),
      })),
      resolveActiveSyncHost: vi.fn(),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
      scopeRegistry,
    });

    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: {},
    });

    await expect(handler({
      jsonrpc: "2.0",
      id: 2,
      method: "sync.switchHost",
      params: { projectId: second.projectId },
    })).rejects.toMatchObject({
      code: -32601,
      message: "Method not found: sync.switchHost",
    });

    expect(scopeRegistry.switchSyncHost).not.toHaveBeenCalled();
    expect(scopeRegistry.resolveActiveSyncHost).not.toHaveBeenCalled();
    expect(scopeRegistry.ensureSyncHost).not.toHaveBeenCalled();
    expect(first.projectId).not.toBe(second.projectId);

    handler.dispose();
  });

  it("preserves session-bound lifecycle scoping through the multi-project router", async () => {
    const { projectRoot, registry } = createRegistry();
    const added = registry.add(projectRoot);
    const runtime = makeRuntime("session-scope");
    const setStatusNote = vi.fn(() => true);
    runtime.sessionService = {
      get: vi.fn(() => ({
        id: "chat-1",
        laneId: "lane-1",
        title: "Tracked CLI",
        toolType: "codex",
      })),
      setStatusNote,
    } as unknown as typeof runtime.sessionService;
    const scopeRegistry = {
      get: vi.fn(async () => ({
        registryProjectId: added.projectId,
        record: added,
        runtime,
        dispose: vi.fn(),
      })),
      ensureSyncHost: vi.fn(),
      switchSyncHost: vi.fn(),
      resolveActiveSyncHost: vi.fn(),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    const previousChatSessionId = process.env.ADE_CHAT_SESSION_ID;
    process.env.ADE_DEFAULT_ROLE = "cto";
    delete process.env.ADE_CHAT_SESSION_ID;

    try {
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: registry,
        scopeRegistry,
      });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: {
          identity: {
            callerId: "chat-1",
            role: "cto",
            chatSessionId: "chat-1",
          },
        },
      });

      const result = await handler({
        jsonrpc: "2.0",
        id: 2,
        method: "ade/actions/call",
        params: {
          projectId: added.projectId,
          name: "run_ade_action",
          arguments: {
            domain: "session",
            action: "setSessionStatusNote",
            args: { note: "Routed through the machine runtime" },
          },
        },
      }) as { result?: { ok?: boolean; sessionId?: string }; isError?: boolean };
      expect(result.isError).toBeUndefined();
      expect(result.result).toEqual({ ok: true, sessionId: "chat-1" });
      expect(setStatusNote).toHaveBeenCalledWith(
        "chat-1",
        "Routed through the machine runtime",
      );

      const denied = await handler({
        jsonrpc: "2.0",
        id: 3,
        method: "ade/actions/call",
        params: {
          projectId: added.projectId,
          name: "run_ade_action",
          arguments: {
            domain: "session",
            action: "setSessionStatusNote",
            args: { sessionId: "chat-2", note: "Cross-session write" },
          },
        },
      }) as {
        ok?: boolean;
        error?: { code?: number; message?: string; data?: Record<string, unknown> };
      };
      expect(denied.ok).toBe(false);
      // A scope denial must not masquerade as a missing capability: it names the
      // boundary and both sessions, and never reuses the "Unsupported chat
      // method" wording that clients match to detect an old host.
      expect(denied.error?.code).toBe(JsonRpcErrorCode.policyDenied);
      expect(denied.error?.data).toMatchObject({
        kind: "session_scope_denied",
        callerSessionId: "chat-1",
        requestedSessionId: "chat-2",
        alternativeAction: "chat.messageSession",
      });
      expect(denied.error?.message).toContain("is not permitted for this caller");
      expect(denied.error?.message).toContain("chat-1");
      expect(denied.error?.message).toContain("chat-2");
      expect(denied.error?.message).not.toContain("Unsupported chat method");
      expect(setStatusNote).not.toHaveBeenCalledWith("chat-2", "Cross-session write");
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
      restoreEnvVar("ADE_CHAT_SESSION_ID", previousChatSessionId);
    }
  });

  describe("App Control frame demand", () => {
    function makeFrameService() {
      const demand = new Map<string, unknown>();
      return {
        demand,
        setFrameDemand: (sourceId: string, value: unknown) => {
          if (value === null) demand.delete(sourceId);
          else demand.set(sourceId, value);
        },
      };
    }

    function makeScopes(projectRoot: string, registry: ReturnType<typeof createRegistry>["registry"]) {
      const added = registry.add(projectRoot);
      let service = makeFrameService();
      const disposeListeners: Array<(projectId: string) => void> = [];
      let nextGet: Promise<void> | null = null;
      const scopeRegistry = {
        get: vi.fn(async () => {
          const gate = nextGet;
          nextGet = null;
          const current = service;
          if (gate) await gate;
          return {
            registryProjectId: added.projectId,
            record: added,
            runtime: { eventBuffer: createEventBuffer(), appControlService: current, dispose: vi.fn() },
            dispose: vi.fn(),
          };
        }),
        onDispose: (listener: (projectId: string) => void) => {
          disposeListeners.push(listener);
          return () => {};
        },
        ensureSyncHost: vi.fn(),
        dispose: vi.fn(),
        disposeAll: vi.fn(),
      } as unknown as ProjectScopeRegistry;
      return {
        added,
        scopeRegistry,
        service: () => service,
        holdNextLookup: (gate: Promise<void>) => { nextGet = gate; },
        restartScope: () => {
          service = makeFrameService();
          for (const listener of disposeListeners) listener(added.projectId);
        },
      };
    }

    async function connect(scopeRegistry: ProjectScopeRegistry, registry: ReturnType<typeof createRegistry>["registry"]) {
      const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, scopeRegistry });
      handler.setNotifier(vi.fn());
      await handler({ jsonrpc: "2.0", id: 0, method: "ade/initialize", params: {} });
      let id = 1;
      return {
        handler,
        call: (method: string, params: Record<string, unknown>) => handler({ jsonrpc: "2.0", id: id++, method, params }),
      };
    }

    it("keeps every lane streaming for an undeclared frame subscriber until it declares, and releases on close", async () => {
      const { projectRoot, registry } = createRegistry();
      const scopes = makeScopes(projectRoot, registry);
      const { handler, call } = await connect(scopes.scopeRegistry, registry);
      const projectId = scopes.added.projectId;

      await call("runtimeEvents.subscribe", { projectId, includeHighVolumeEvents: true });
      expect([...scopes.service().demand.values()]).toEqual(["all"]);

      await call("appControl.setFrameDemand", { projectId, laneIds: ["lane-1"] });
      expect([...scopes.service().demand.values()]).toEqual([["lane-1"]]);

      // A declared connection never falls back to every lane.
      await call("runtimeEvents.subscribe", { projectId, includeHighVolumeEvents: true });
      expect([...scopes.service().demand.values()]).toEqual([["lane-1"]]);

      handler.dispose();
      expect(scopes.service().demand.size).toBe(0);
    });

  });

});

describe("machine.updateAndRestart", () => {
  const makeControls = (overrides: Record<string, unknown> = {}) => ({
    checkForUpdate: vi.fn(async (targetVersion: string | null) => ({
      available: targetVersion !== "1.2.55",
      currentVersion: "1.2.55",
      targetVersion,
      detail: "checked",
    })),
    applyUpdate: vi.fn(async () => ({ ok: true, version: "1.2.56", detail: "installed" })),
    requestRestart: vi.fn(() => ({ ok: true, detail: "restarting" })),
    ...overrides,
  });

  const initialize = async (
    handler: ReturnType<typeof createMultiProjectRpcRequestHandler>,
    role: string,
  ) => {
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { role } },
    });
  };

  it("refuses a caller below the cto role", async () => {
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const controls = makeControls();
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: createRegistry().registry,
        machineUpdateControls: controls,
      });
      await initialize(handler, "agent");
      await expect(handler({
        jsonrpc: "2.0",
        id: 2,
        method: "machine.updateAndRestart",
        params: {},
      })).rejects.toThrow(/requires the cto role/);
      expect(controls.requestRestart).not.toHaveBeenCalled();
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it("machine.diagnostics gates on cto role, blocks agents/remote brains, and returns a bounded report", async () => {
    const prev = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    const mk = () => createMultiProjectRpcRequestHandler({ serverVersion: "1.2.151-beta.3", projectRegistry: createRegistry().registry });
    const req = (id: number, params: Record<string, unknown> = {}) => ({ jsonrpc: "2.0" as const, id, method: "machine.diagnostics", params });
    try {
      for (const initParams of [
        { identity: { role: "agent" } },
        { identity: { role: "cto", runId: "run-1" } },
        { clientInfo: { name: "ade-cto-remote", version: "test" }, identity: { role: "cto" } },
      ]) {
        const denied = mk();
        await denied({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: initParams });
        await expect(denied(req(10))).rejects.toThrow(/requires the cto role/);
        denied.dispose();
      }
      const cto = mk();
      await initialize(cto, "cto");
      const res = await cto(req(12, { surface: "remote_test", maxBytes: 16 * 1024 })) as { report: string; appVersion: string };
      expect(res.appVersion).toBe("1.2.151-beta.3");
      expect(res.report).toContain("# DAEX diagnostic report");
      expect(Buffer.byteLength(res.report, "utf8")).toBeLessThanOrEqual(16 * 1024);
      cto.dispose();
    } finally { restoreEnvVar("ADE_DEFAULT_ROLE", prev); }
  });

  it("runs once when two callers overlap, and hands both the same result", async () => {
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      let releaseApply: () => void = () => {};
      const applyStarted = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      let unblock: () => void = () => {};
      const applyGate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const controls = makeControls({
        applyUpdate: vi.fn(async () => {
          releaseApply();
          await applyGate;
          return { ok: true, version: "1.2.56", detail: "installed" };
        }),
      });
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: createRegistry().registry,
        machineUpdateControls: controls,
      });
      await initialize(handler, "cto");

      const first = handler({
        jsonrpc: "2.0",
        id: 2,
        method: "machine.updateAndRestart",
        params: { targetVersion: "1.2.56" },
      });
      await applyStarted;
      const second = handler({
        jsonrpc: "2.0",
        id: 3,
        method: "machine.updateAndRestart",
        params: { targetVersion: "1.2.56" },
      });
      unblock();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(controls.applyUpdate).toHaveBeenCalledTimes(1);
      expect(controls.requestRestart).toHaveBeenCalledTimes(1);
      expect(secondResult).toBe(firstResult);
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

  it("refuses a track switch while an update runs, so neither installs over the other", async () => {
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      let releaseApply: () => void = () => {};
      const applyStarted = new Promise<void>((resolve) => {
        releaseApply = resolve;
      });
      let unblock: () => void = () => {};
      const applyGate = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const trackSwitch = {
        check: vi.fn(async (target: "stable" | "beta") => ({ allowed: true as const, target, targetVersion: "1.3.0-beta.1" })),
        save: vi.fn(),
      };
      const controls = makeControls({
        applyUpdate: vi.fn(async () => {
          releaseApply();
          await applyGate;
          return { ok: true, version: "1.2.56", detail: "installed" };
        }),
        trackSwitch,
      });
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: createRegistry().registry,
        machineUpdateControls: controls,
      });
      await initialize(handler, "cto");

      const update = handler({
        jsonrpc: "2.0",
        id: 2,
        method: "machine.updateAndRestart",
        params: { targetVersion: "1.2.56" },
      });
      await applyStarted;
      await expect(handler({
        jsonrpc: "2.0",
        id: 3,
        method: "machine.switchUpdateTrack",
        params: { track: "beta" },
      })).rejects.toThrow(/already running/);
      unblock();
      await update;

      expect(trackSwitch.check).not.toHaveBeenCalled();
      expect(trackSwitch.save).not.toHaveBeenCalled();
      expect(controls.applyUpdate).toHaveBeenCalledTimes(1);
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

});

describe("machine.reportPowerTransition", () => {
  const initialize = async (
    handler: ReturnType<typeof createMultiProjectRpcRequestHandler>,
    role: string,
  ) => {
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { role } },
    });
  };

  it("refuses a caller below the cto role", async () => {
    const previousDefaultRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const reportMachinePowerTransition = vi.fn(async () => {});
      const handler = createMultiProjectRpcRequestHandler({
        serverVersion: "test",
        projectRegistry: createRegistry().registry,
        reportMachinePowerTransition,
      });
      await initialize(handler, "agent");
      await expect(handler({
        jsonrpc: "2.0",
        id: 2,
        method: "machine.reportPowerTransition",
        params: { kind: "suspend" },
      })).rejects.toThrow(/requires the cto role/);
      expect(reportMachinePowerTransition).not.toHaveBeenCalled();
      handler.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousDefaultRole);
    }
  });

});

describe("calls from another machine's agents", () => {
  const AGENT_REMOTE_INIT = {
    clientName: "ade-agent-remote",
    clientInfo: { name: "ade-agent-remote", version: "test" },
    identity: { role: "agent" },
  };

  function makeTarget(options: {
    peerDeviceId: string | null;
    initialize?: Record<string, unknown>;
    crossScopeChats?: Parameters<typeof createMultiProjectRpcRequestHandler>[0]["crossScopeChats"];
    bridgeCall?: ReturnType<typeof vi.fn>;
  }) {
    const { projectRoot, registry } = createRegistry();
    const project = registry.add(projectRoot);
    const runtime = makeRuntime("target") as ReturnType<typeof makeRuntime> & {
      agentChatService: Record<string, ReturnType<typeof vi.fn>>;
    };
    runtime.agentChatService = {
      getSessionSummary: vi.fn(async () => null),
      getChatTranscript: vi.fn(async (args: Record<string, unknown>) => ({
        sessionId: args.sessionId,
        entries: [],
        totalEntries: 0,
        truncated: false,
      })),
    };
    const scope = async () => ({ registryProjectId: project.projectId, record: project, runtime, dispose: vi.fn() });
    const scopeRegistry = {
      get: vi.fn(scope),
      getIfBooted: vi.fn(scope),
      dispose: vi.fn(),
      disposeAll: vi.fn(),
    } as unknown as ProjectScopeRegistry;
    const handler = createMultiProjectRpcRequestHandler({
      serverVersion: "test",
      projectRegistry: registry,
      scopeRegistry,
      peerDeviceId: options.peerDeviceId,
      agentMachineBridge: { call: (options.bridgeCall ?? vi.fn()) as never, listMachines: vi.fn() },
      crossScopeChats: options.crossScopeChats ?? null,
      getAccountUserId: () => "user-1",
    });
    const init = handler({
      jsonrpc: "2.0",
      id: 0,
      method: "ade/initialize",
      params: options.initialize ?? AGENT_REMOTE_INIT,
    });
    const readTranscript = (chatSessionId: string | null, id: number) => handler({
      jsonrpc: "2.0",
      id,
      method: "ade/actions/call",
      params: {
        projectId: project.projectId,
        remoteCaller: { chatSessionId },
        name: "run_ade_action",
        arguments: { domain: "chat", action: "readTranscript", args: { sessionId: "target-chat" } },
      },
    });
    return { handler, init, runtime, readTranscript, project };
  }

  it("checks clone parents on the paired target and registers a matching checkout without replacing it", async () => {
    const { root, registry, projectRoot } = createRegistry();
    const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry, peerDeviceId: "device-a" });
    try {
      await handler({ jsonrpc: "2.0", id: 0, method: "ade/initialize", params: AGENT_REMOTE_INIT });
      const clone = (cloneDir: unknown) => handler({
        jsonrpc: "2.0", id: 1, method: "machines.cloneForAgent", params: { originUrl: "https://github.com/example/project", cloneDir },
      });
      await expect(clone("relative")).rejects.toThrow(/full folder path/);
      await expect(clone(42)).rejects.toThrow(/cloneDir/);
      await expect(clone(root)).rejects.toThrow(/already exists/);
      const git = (...args: string[]) => gitModule.runGitOrThrow(args, { cwd: projectRoot, timeoutMs: 10_000 });
      await git("init", "-b", "main");
      await git("remote", "add", "origin", "git@github.com:example/project.git");
      await expect(clone(root)).rejects.toThrow(/already exists/);
      fs.writeFileSync(path.join(projectRoot, "README.md"), "project");
      await git("add", "README.md");
      await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "-m", "initial");
      await expect(clone(root)).resolves.toMatchObject({ rootPath: projectRoot });
      expect(registry.list()).toHaveLength(1);
    } finally {
      handler.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("attributes each call to its own chat on the paired machine, and ignores the claim from anyone else", async () => {
    const remote = makeTarget({ peerDeviceId: "device-a" });
    await remote.init;
    await remote.readTranscript("chat-1", 1);
    await remote.readTranscript("chat-2", 2);
    const callers = remote.runtime.agentChatService.getSessionSummary.mock.calls.map((call) => call[0]);
    expect(callers).toEqual(expect.arrayContaining(["remote:device-a:chat-1", "remote:device-a:chat-2"]));
    expect(remote.runtime.agentChatService.getChatTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "target-chat" }),
    );
    remote.handler.dispose();

    // A desktop over the same paired channel cannot borrow the claim to pass
    // as another machine's chat.
    const desktop = makeTarget({
      peerDeviceId: "device-a",
      initialize: { clientName: "ade-desktop-remote", identity: { role: "cto" } },
    });
    await desktop.init;
    await desktop.readTranscript("chat-1", 1);
    const desktopCallers = desktop.runtime.agentChatService.getSessionSummary.mock.calls.map((call) => call[0]);
    expect(desktopCallers.some((caller) => String(caller).startsWith("remote:"))).toBe(false);
    desktop.handler.dispose();
  });

  it("routes history writes only from this desktop, even if a paired client claims its name", async () => {
    for (const [peerDeviceId, chatSessionId] of [[null, null], ["device-a", null], [null, "agent-1"]] as const) {
      const target = makeTarget({
        peerDeviceId, initialize: { clientName: DESKTOP_CLIENT_NAMES.local, identity: { role: "cto", chatSessionId } },
      });
      await target.init;
      for (const name of ["importT3History", "forkT3History"] as const) {
        const run = target.runtime.agentChatService[name] = vi.fn(async () => name);
        const call = target.handler({
          jsonrpc: "2.0", id: 1, method: `desktop.${name}`, params: { projectId: target.project.projectId, histories: [], fork: {} },
        });
        if (peerDeviceId || chatSessionId) await expect(call).rejects.toThrow(/local desktop/);
        else await expect(call).resolves.toBe(name);
        expect(run).toHaveBeenCalledTimes(peerDeviceId || chatSessionId ? 0 : 1);
      }
      target.handler.dispose();
    }
  });

  it("maps only the paired caller's own wait to its remote chat identity", async () => {
    const remote = makeTarget({ peerDeviceId: "device-a" });
    const armWait = vi.fn(async (args: Record<string, unknown>) => ({ id: "wait", ...args }));
    remote.runtime.agentChatService.armWait = armWait;
    await remote.init;
    const arm = (callerSessionId: string) => remote.handler({
      jsonrpc: "2.0", id: 1, method: "ade/actions/call",
      params: {
        projectId: remote.project.projectId,
        remoteCaller: { chatSessionId: "chat-1" },
        name: "run_ade_action",
        arguments: { domain: "chat", action: "armWait", args: { targetSessionIds: ["child"], callerSessionId } },
      },
    });
    await arm("chat-1");
    await expect(arm("other")).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidParams });
    expect(armWait.mock.calls.map(([args]) => args.callerSessionId)).toEqual(["remote:device-a:chat-1"]);
  });

  it("makes a remote caller the parent of the child it starts here, keeps its token, and refuses any other parent", async () => {
    const { childWakeToken, configureExternalChatStore, externalChatContext } = await import(
      "../../desktop/src/main/services/chat/externalChats"
    );
    configureExternalChatStore(null);
    const remote = makeTarget({ peerDeviceId: "device-a" });
    const createSession = vi.fn(async (args: Record<string, unknown>) => ({ id: "child-1", ...args }));
    remote.runtime.agentChatService.createSession = createSession;
    await remote.init;
    const create = (parent: string, id: number) => remote.handler({
      jsonrpc: "2.0",
      id,
      method: "ade/actions/call",
      params: {
        projectId: remote.project.projectId,
        remoteCaller: {
          chatSessionId: "chat-1",
          machineKey: "machine-a",
          machineName: "MacBook Pro",
          permissionLevel: "auto-edit", childReportMode: "on_milestone",
          wakeToken: "token-for-child-1",
        },
        name: "run_ade_action",
        arguments: {
          domain: "chat",
          action: "createSession",
          args: { provider: "claude", model: "anthropic/claude-opus-5", orchestrationParentSessionId: parent, spawnKind: "subagent" },
        },
      },
    });

    await create("chat-1", 1);
    // A chat here (or another machine's) can't be made the one a remote
    // caller's child reports to.
    await expect(create("someone-else", 2)).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidParams });

    expect(createSession.mock.calls.map((call) => call[0]?.orchestrationParentSessionId)).toEqual([
      "remote:device-a:chat-1",
    ]);
    expect(externalChatContext("remote:device-a:chat-1")).toMatchObject({
      machineKey: "machine-a",
      machineName: "MacBook Pro",
      permissionLevel: "auto-edit", childReportMode: "on_milestone",
    });
    expect(childWakeToken("child-1")).toBe("token-for-child-1");
    remote.handler.dispose();
  });

  it("refuses another machine's agents without a paired peer to attribute them to", async () => {
    const local = makeTarget({ peerDeviceId: null });
    await local.init;
    await expect(local.readTranscript("chat-1", 1)).rejects.toThrow(/must arrive over a paired connection/);
    expect(local.runtime.agentChatService.getChatTranscript).not.toHaveBeenCalled();
    local.handler.dispose();
  });

  it("routes remote device probes without marking the chat as driving an existing work copy", async () => {
    const machine = { machineKey: "m-2", name: "Mac mini", platform: "macOS" };
    const sessionId = "chat-1";
    const onChanged = vi.fn();
    const activity = createSessionToolUseRecord({ onChanged });
    const bridgeCall = vi.fn(async ({ onSend }: MachineCallRequest) => {
      onSend?.(machine);
      return { machine, project: null, result: { workCopy: { laneId: "remote-work-0a1b2c3d4e5f" } } };
    });
    const locateChat = vi.fn();
    const home = makeTarget({
      peerDeviceId: null, bridgeCall, crossScopeChats: { locateChat } as never,
      initialize: { clientName: "ade-cli:1", identity: { role: "agent", chatSessionId: sessionId } },
    });
    Object.assign(home.runtime, { sessionToolUse: activity });
    const noteRemoteWork = vi.fn();
    Object.assign(home.runtime.agentChatService, { noteRemoteWork, permissionLevelOf: vi.fn(), remoteTurnIdOf: vi.fn() });
    locateChat.mockResolvedValue({ runtime: home.runtime });
    const call = (domain: string, action: string) => home.handler({
      jsonrpc: "2.0", id: 1, method: "machines.call",
      params: {
        machine: machine.name, scope: { kind: "anyProject" },
        request: { method: "ade/actions/call", params: {
          name: "run_ade_action", arguments: { domain, action, args: { remoteWork: { sync: "none" } } },
        } },
      },
    });
    try {
      await home.init;
      for (const domain of ["android_emulator", "mac_desktop", "app_control", "ios_simulator"]) {
        await call(domain, "getStatus");
      }
      expect(bridgeCall).toHaveBeenCalledTimes(4);
      // Neither a transient flash while sending, nor a persisted remote device pin.
      expect(onChanged).not.toHaveBeenCalled();
      expect(noteRemoteWork).not.toHaveBeenCalled();
      await call("android_emulator", "tap");
      expect(activity.forSession({ id: sessionId, runtimeState: "running" })).toMatchObject([
        { tool: "android-emulator", machineKey: machine.machineKey },
      ]);
      expect(noteRemoteWork).toHaveBeenCalledWith(expect.objectContaining({ sessionId, usesAndroidEmulator: true }));
    } finally {
      home.handler.dispose();
    }
  });

  it("deletes a chat's code on another machine by its id as that chat, and only for it, a chat above it, or the person", async () => {
    const laneId = "remote-work-0a1b2c3d4e5f";
    const parents: Record<string, string> = { below: "child", child: "middle", middle: "coordinator" };
    const bridgeCall = vi.fn(async (_input: Record<string, unknown>) => ({ machine: { machineKey: "m-2", name: "Mac mini" }, project: null, result: null }));
    const ask = async (identity: Record<string, unknown>, args: Record<string, unknown>) => {
      const home = makeTarget({ peerDeviceId: null, initialize: { clientName: "ade-cli:1", identity }, bridgeCall });
      home.runtime.agentChatService.findRemoteWorkCopyOwner = vi.fn(async (id: string) =>
        id === laneId ? { sessionId: "child", machineKey: "m-2", machineName: "Mac mini" } : null);
      home.runtime.agentChatService.getChatParentSessionId = vi.fn((id: string) => parents[id] ?? null);
      home.runtime.agentChatService.permissionLevelOf = vi.fn(() => null);
      home.runtime.agentChatService.remoteTurnIdOf = vi.fn(() => null);
      await home.init;
      try {
        await home.handler({
          jsonrpc: "2.0",
          id: 1,
          method: "machines.call",
          params: {
            machine: "Mac mini",
            scope: { kind: "anyProject" },
            request: { method: "ade/actions/call", params: { name: "delete_remote_work_copy", arguments: args } },
          },
        });
      } finally {
        home.handler.dispose();
      }
    };

    for (const identity of [
      { role: "agent", chatSessionId: "child" },
      { role: "agent", chatSessionId: "coordinator" },
      { role: "cto" },
    ]) {
      bridgeCall.mockClear();
      await ask(identity, { laneId });
      // Sent as the owner's own release, so an older machine there deletes that chat's copy and no other.
      expect(bridgeCall.mock.calls[0]?.[0]).toMatchObject({
        caller: { chatSessionId: "child" },
        params: { name: "release_remote_work_copy", arguments: { laneId, keepUnsynced: true } },
      });
    }

    bridgeCall.mockClear();
    for (const identity of [
      { role: "agent", chatSessionId: "stranger" },
      { role: "agent", chatSessionId: "below" },
      { role: "agent", runId: "run-1" },
    ]) {
      await expect(ask(identity, { laneId, force: true })).rejects.toMatchObject({ code: JsonRpcErrorCode.policyDenied });
    }
    // An id no chat here owns is never passed on: the machine there would delete the asker's own copy.
    await expect(ask({ role: "agent", chatSessionId: "coordinator" }, { laneId: "remote-work-ffffffffffff" })).rejects.toThrow(/No chat open on this computer/);
    expect(bridgeCall).not.toHaveBeenCalled();
  });

  it("does not relay a request that came from another machine on to a third", async () => {
    const desktop = makeTarget({
      peerDeviceId: "device-a",
      initialize: { clientName: "ade-desktop-remote", identity: { role: "cto" } },
    });
    await desktop.init;
    await expect(desktop.handler({
      jsonrpc: "2.0",
      id: 1,
      method: "machines.call",
      params: { machine: "Mac mini", scope: { kind: "machine" }, request: { method: "projects.list" } },
    })).rejects.toThrow(/can't be relayed to a third one/);
    desktop.handler.dispose();
  });

  it("stamps verified cloud.call approval without trusting caller claims, and gates personalChats.call userClient by role and runtime profile", async () => {
    const { registry } = createRegistry();
    const wake = vi.fn(async (args: Record<string, unknown>) => ({ ok: true, received: args }));
    const access = vi.fn(async () => ({ enabled: true, available: true }));
    const personalCall = vi.fn(async (_action: unknown, _args: unknown, _options?: unknown) => ({
      action: "respondToInput" as const,
      result: { ok: true },
    }));
    const buffer = createEventBuffer();
    const personalChatScope = {
      capabilities: vi.fn(() => ({ version: 1 as const, actions: ["respondToInput" as const], pushEvents: true })),
      call: personalCall,
      streamEvents: vi.fn(async () => buffer.drain(0)),
      subscribeEvents: vi.fn(async () => ({ unsubscribe: () => {}, replay: buffer.drain(0) })),
      transcriptPath: vi.fn(async () => null),
      isTurnActive: vi.fn(async () => false),
      dispose: vi.fn(async () => undefined),
    };
    const machineAccountDomains = vi.fn(async () => ({ cloud: { access, wake } }));
    // A scout chat's card answer: the caller the scouts host sees decides
    // whether a user-only consent card may be answered.
    const botsCall = vi.fn(async (_params: unknown, _caller: unknown) => ({ ok: true }));
    const bots = { call: botsCall, list: vi.fn(() => ({ bots: [] })), subscribe: vi.fn(() => () => {}) };
    const cardAnswer = { botId: "bot_scout", method: "chat.respondToInput", args: { itemId: "item-1", decision: "accept" } };
    const previousRole = process.env.ADE_DEFAULT_ROLE;
    process.env.ADE_DEFAULT_ROLE = "cto";
    try {
      const connect = async (init: Record<string, unknown>, runtimeProfile?: "embedded" | "full") => {
        const handler = createMultiProjectRpcRequestHandler({
          serverVersion: "test",
          projectRegistry: registry,
          machineAccountDomains,
          personalChatScope,
          bots: bots as never,
          ...(runtimeProfile ? { runtimeProfile } : {}),
        });
        await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: init });
        return handler;
      };

      const agent = await connect({
        clientName: "ade-cli",
        identity: { role: "agent", chatSessionId: "scout-chat-1" },
      });
      await agent({
        jsonrpc: "2.0",
        id: 2,
        method: "cloud.call",
        params: {
          action: "wake",
          args: { machine: "vm-1", approval: { by: "person", chatSessionId: "forged-chat" } },
        },
      });
      expect(wake).toHaveBeenLastCalledWith({
        machine: "vm-1",
        approval: { by: "agent", chatSessionId: "scout-chat-1" },
      });
      await expect(agent({
        jsonrpc: "2.0",
        id: 3,
        method: "cloud.call",
        params: { action: "wake", argsList: [{ machine: "vm-1", approval: { by: "person" } }] },
      })).rejects.toMatchObject({ code: JsonRpcErrorCode.invalidParams });
      await agent({
        jsonrpc: "2.0",
        id: 4,
        method: "personalChats.call",
        params: { action: "respondToInput", args: { itemId: "item-1" } },
      });
      expect(personalCall).toHaveBeenLastCalledWith("respondToInput", { itemId: "item-1" }, { callerSessionId: "scout-chat-1" });
      await agent({ jsonrpc: "2.0", id: 5, method: "bots.call", params: cardAnswer });
      expect(botsCall).toHaveBeenLastCalledWith(cardAnswer, expect.objectContaining({ userClient: false, thisDesktop: false }));
      agent.dispose();

      const desktop = await connect({
        clientName: DESKTOP_CLIENT_NAMES.local,
        identity: { role: "cto" },
      });
      await desktop({
        jsonrpc: "2.0",
        id: 2,
        method: "cloud.call",
        params: { action: "wake", args: { machine: "vm-1" } },
      });
      expect(wake).toHaveBeenLastCalledWith({
        machine: "vm-1",
        approval: { by: "person" },
      });
      await desktop({
        jsonrpc: "2.0",
        id: 3,
        method: "personalChats.call",
        params: { action: "respondToInput", args: { itemId: "item-1" } },
      });
      expect(personalCall).toHaveBeenLastCalledWith("respondToInput", { itemId: "item-1" }, { userClient: true });
      // The person clicking a scout chat's card in the desktop is the user.
      await desktop({ jsonrpc: "2.0", id: 4, method: "bots.call", params: cardAnswer });
      expect(botsCall).toHaveBeenLastCalledWith(cardAnswer, { role: "cto", userClient: true, remoteBrain: false, thisDesktop: true });
      desktop.dispose();

      const embedded = await connect({
        clientName: DESKTOP_CLIENT_NAMES.local,
        identity: { role: "cto" },
      }, "embedded");
      await embedded({
        jsonrpc: "2.0",
        id: 2,
        method: "personalChats.call",
        params: { action: "respondToInput", args: { itemId: "item-1" } },
      });
      expect(personalCall).toHaveBeenLastCalledWith("respondToInput", { itemId: "item-1" });
      embedded.dispose();
    } finally {
      restoreEnvVar("ADE_DEFAULT_ROLE", previousRole);
    }
  });
});


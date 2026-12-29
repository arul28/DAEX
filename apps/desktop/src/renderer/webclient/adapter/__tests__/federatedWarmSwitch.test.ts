import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectedErrorKind } from "../../../../shared/expectedError";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { BrowserAccountClient } from "../../account/client";
import { AdeSyncError, type AdeSyncClient } from "../../sync";
import type { WebMachineSessionManager } from "../../workspace/WebMachineSessionManager";
import { createFederatedWebAdapter } from "../federated";

const adapters = vi.hoisted(() => new Map<object, {
  ade: Window["ade"];
  bindProject: ReturnType<typeof vi.fn>;
  replaceProject: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}>());

vi.mock("../index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../index")>();
  return {
    ...actual,
    createAdeWebAdapter: (client: object, ...rest: unknown[]) =>
      adapters.get(client) ?? actual.createAdeWebAdapter(client as never, ...(rest as [never, never])),
  };
});

function fakeAdapter(label: string) {
  const laneListeners = new Set<(event: unknown) => void>();
  const onLanesChanged = vi.fn((listener: (event: unknown) => void) => {
    laneListeners.add(listener);
    return () => {
      laneListeners.delete(listener);
    };
  });
  const stageFile = vi.fn(async () => ({ operationId: label, preHeadSha: null, postHeadSha: null }));
  const signOut = vi.fn(async () => ({ signedOut: true, label }));
  const setDataSubscriptions = vi.fn(async (args: { ptyIds?: string[] }) => ({ label, ptyIds: args?.ptyIds ?? [] }));
  const setModelPriceOverride = vi.fn(async (args: unknown) => ({ label, args }));
  const adapter = {
    ade: {
      app: {},
      account: { signOut },
      project: {},
      remoteRuntime: {},
      lanes: { onChanged: onLanesChanged },
      git: { stageFile },
      pty: { setDataSubscriptions },
      usage: { setModelPriceOverride },
    } as unknown as Window["ade"],
    bindProject: vi.fn(),
    replaceProject: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    adapter,
    stageFile,
    signOut,
    setDataSubscriptions,
    setModelPriceOverride,
    laneListenerCount: () => laneListeners.size,
    emitLaneChange(event: unknown) {
      for (const listener of laneListeners) listener(event);
    },
  };
}

function remoteBinding(targetId: string, projectId = `project-${targetId}`): Extract<OpenProjectBinding, { kind: "remote" }> {
  return {
    kind: "remote",
    key: `remote:${targetId}:${projectId}`,
    targetId,
    runtimeName: targetId,
    projectId,
    rootPath: `/repos/${projectId}`,
    displayName: projectId,
  };
}

function makeFixture(options?: { liveReadyTargets?: ReadonlySet<string> }) {
  const makeClient = (targetId: string, activeProjectId = `project-${targetId}`) => ({
    getStatus: () => ({
      state: "connected",
      readiness: "ready",
      selectedEnvId: targetId,
      activeProjectId,
      endpoint: `wss://${targetId}.example`,
      envId: targetId,
      hostDeviceId: `dev-${targetId}`,
      hostName: targetId,
      connectedAt: null,
      lastSeenAt: null,
      error: null,
    }),
  }) as unknown as AdeSyncClient;
  const fallbackClient = makeClient("fallback");
  const clientA = makeClient("machine-a", "project-machine-a");
  const clientB = makeClient("machine-b", "project-machine-b");
  const clientC = makeClient("machine-c", "project-machine-c");
  const clientD = makeClient("machine-d", "project-machine-d");
  const fallback = fakeAdapter("fallback");
  const targetA = fakeAdapter("machine-a");
  const targetB = fakeAdapter("machine-b");
  const targetC = fakeAdapter("machine-c");
  const targetD = fakeAdapter("machine-d");
  adapters.set(fallbackClient, fallback.adapter);
  adapters.set(clientA, targetA.adapter);
  adapters.set(clientB, targetB.adapter);
  adapters.set(clientC, targetC.adapter);
  adapters.set(clientD, targetD.adapter);
  const clients = new Map([
    ["machine-a", clientA],
    ["machine-b", clientB],
    ["machine-c", clientC],
    ["machine-d", clientD],
  ]);
  const makeProjectSummary = (id: string, isOpen: boolean) => ({
    id,
    displayName: id,
    rootPath: `/repos/${id}`,
    defaultBaseRef: "main",
    lastOpenedAt: null,
    laneCount: 0,
    isAvailable: true,
    isCached: true,
    isOpen,
  });
  const sessions = [
    {
      targetId: "machine-a",
      environment: { envId: "machine-a", machineName: "machine-a", addressCandidates: [] },
      state: "live" as const,
      projects: [
        makeProjectSummary("project-machine-a", true),
        makeProjectSummary("project-machine-a-2", false),
      ],
      activeProjectId: "project-machine-a",
    },
    {
      targetId: "machine-b",
      environment: { envId: "machine-b", machineName: "machine-b", addressCandidates: [] },
      state: "live" as const,
      projects: [makeProjectSummary("project-machine-b", true)],
      activeProjectId: "project-machine-b",
    },
    {
      targetId: "machine-c",
      environment: { envId: "machine-c", machineName: "machine-c", addressCandidates: [] },
      state: "live" as const,
      projects: [makeProjectSummary("project-machine-c", true)],
      activeProjectId: "project-machine-c",
    },
    {
      targetId: "machine-d",
      environment: { envId: "machine-d", machineName: "machine-d", addressCandidates: [] },
      state: "live" as const,
      projects: [makeProjectSummary("project-machine-d", true)],
      activeProjectId: "project-machine-d",
    },
  ];
  const snapshotListeners = new Set<(snapshot: { sessions: typeof sessions }) => void>();
  const sessionClearedListeners = new Set<() => void>();
  const accountClient = {
    getSnapshot: () => ({ state: "signed_in", userId: "user-1", machines: [] }),
    onMachinesChanged: () => () => {},
    onSessionCleared: (cb: () => void) => {
      sessionClearedListeners.add(cb);
      return () => sessionClearedListeners.delete(cb);
    },
  } as unknown as BrowserAccountClient;
  const manager = {
    subscribe: vi.fn((listener: (snapshot: { sessions: typeof sessions }) => void) => {
      snapshotListeners.add(listener);
      listener({ sessions });
      return () => {
        snapshotListeners.delete(listener);
      };
    }),
    getConnectionSnapshot: vi.fn(() => ({ connections: [], connectedCount: 0, updatedAt: 0 })),
    getClient: vi.fn((targetId: string) => clients.get(targetId) ?? null),
    getCatalog: vi.fn((targetId: string) => sessions.find((s) => s.targetId === targetId)?.projects ?? []),
    getSnapshot: vi.fn(() => ({ sessions })),
    getSession: vi.fn((targetId: string) => sessions.find((s) => s.targetId === targetId) ?? null),
    connectEnvironment: vi.fn(async (targetId: string) => sessions.find((s) => s.targetId === targetId)),
    isLiveProjectReady: vi.fn((targetId: string, projectId: string) => {
      if (!options?.liveReadyTargets?.has(targetId)) return null;
      return sessions.find((s) => s.targetId === targetId)?.projects.find((p) => p.id === projectId) ?? null;
    }),
    openProject: vi.fn(async (targetId: string, projectId: string) => {
      const session = sessions.find((s) => s.targetId === targetId)!;
      const project = session.projects.find((p) => p.id === projectId)!;
      session.activeProjectId = projectId;
      return { session, project };
    }),
    activateLiveSession: vi.fn((targetId: string) => clients.has(targetId)),
    endChoice() {},
    setProtectedTargetId: vi.fn(),
    subscribeEnvironmentInvalidation: vi.fn(() => () => {}),
    forgetEnvironment: vi.fn(async (targetId: string) => {
      clients.delete(targetId);
      const idx = sessions.findIndex((s) => s.targetId === targetId);
      if (idx >= 0) sessions.splice(idx, 1);
    }),
    listEnvironments: vi.fn(() => sessions.map((s) => s.environment)),
  } as unknown as WebMachineSessionManager;
  return {
    manager,
    sessions,
    clients,
    accountClient,
    fallbackClient,
    fallback,
    targetA,
    targetB,
    targetC,
    targetD,
    emitSnapshot: () => {
      for (const listener of snapshotListeners) listener({ sessions });
    },
    clearAccountSession: () => {
      for (const listener of sessionClearedListeners) listener();
    },
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
  };
}

let storage: ReturnType<typeof makeMemoryStorage>;

beforeEach(() => {
  storage = makeMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", {
    addEventListener: () => {},
    removeEventListener: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  adapters.clear();
});

describe("federated web warm project switching contracts", () => {
  it("gates unpinned and same-machine pinned calls during warm switch and detaches outgoing subscriptions", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-pending-front",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    const seenEvents: unknown[] = [];
    const unsubscribe = (federated.ade.lanes as unknown as { onChanged: (cb: (e: unknown) => void) => () => void }).onChanged((e) => {
      seenEvents.push(e);
    });
    expect(fixture.targetA.laneListenerCount()).toBe(1);

    let resolveOpenB!: (value: { session: unknown; project: unknown }) => void;
    const openBDeferred = new Promise<{ session: unknown; project: unknown }>((resolve) => {
      resolveOpenB = resolve;
    });
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") return await openBDeferred as never;
      return await originalOpen(targetId, projectId, opts);
    });

    const switchingB = federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });
    expect(fixture.targetA.laneListenerCount()).toBe(0);
    fixture.targetA.emitLaneChange({ from: "a" });
    expect(seenEvents).toEqual([]);

    const unpinnedCall = (federated.ade.git as unknown as { stageFile: () => Promise<{ operationId: string }> }).stageFile();
    const pinnedCall = (federated.ade.git as unknown as { stageFile: (arg: unknown, pin: OpenProjectBinding) => Promise<{ operationId: string }> }).stageFile({}, bindingB);
    // Account-level calls (such as signOut) remain immediately callable while a warm switch is in flight.
    await expect((federated.ade.account as unknown as { signOut: () => Promise<unknown> }).signOut()).resolves.toMatchObject({ signedOut: true });
    expect(fixture.targetA.stageFile).not.toHaveBeenCalled();
    expect(fixture.targetB.stageFile).not.toHaveBeenCalled();

    resolveOpenB({
      session: { targetId: "machine-b", environment: { envId: "machine-b", machineName: "machine-b" }, projects: [] },
      project: { id: "project-machine-b", rootPath: "/repos/project-machine-b", displayName: "project-machine-b", isAvailable: true },
    });
    await switchingB;
    await expect(unpinnedCall).resolves.toEqual({ operationId: "machine-b", preHeadSha: null, postHeadSha: null });
    await expect(pinnedCall).resolves.toEqual({ operationId: "machine-b", preHeadSha: null, postHeadSha: null });
    expect(fixture.targetA.stageFile).not.toHaveBeenCalled();
    expect(fixture.targetB.laneListenerCount()).toBe(1);
    fixture.targetB.emitLaneChange({ from: "b" });
    expect(seenEvents).toEqual([{ from: "b" }]);

    unsubscribe();
    federated.dispose();
  });

  it("cancels superseded sends with project_changed code on rapid B -> A -> B switch and prevents delayed unpinned writes from retargeting", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-rapid-cancel",
      fallbackClient: fixture.fallbackClient,
    });
    const bindingA = await federated.openProject("machine-a", "project-machine-a");
    const bindingB = await federated.openProject("machine-b", "project-machine-b");

    const unsubscribe = (federated.ade.lanes as unknown as { onChanged: (cb: (e: unknown) => void) => () => void }).onChanged(() => {});
    expect(fixture.targetB.laneListenerCount()).toBe(1);

    let resolveOpenA!: (value: { session: unknown; project: unknown }) => void;
    const openADeferred = new Promise<{ session: unknown; project: unknown }>((resolve) => {
      resolveOpenA = resolve;
    });
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-a") return await openADeferred as never;
      return await originalOpen(targetId, projectId, opts);
    });

    const switchingA = federated.openProject("machine-a", "project-machine-a", null, { frontOnFailure: bindingA });
    const stalePinnedSend = (federated.ade.git as unknown as { stageFile: (arg: unknown, pin: OpenProjectBinding) => Promise<unknown> }).stageFile({}, bindingA);
    const stalePriceWrite = (federated.ade.usage as unknown as { setModelPriceOverride: (arg: unknown) => Promise<unknown> }).setModelPriceOverride({ model: "gpt-5.4", inputPerMillion: 9 });

    await federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });

    const pinnedErr = await stalePinnedSend.catch((err) => err);
    expect(pinnedErr).toBeInstanceOf(AdeSyncError);
    expect((pinnedErr as AdeSyncError).code).toBe("project_changed");
    expect((pinnedErr as AdeSyncError).details).toBeUndefined();
    expect(expectedErrorKind(pinnedErr)).toBe("user");

    const writeErr = await stalePriceWrite.catch((err) => err);
    expect(writeErr).toBeInstanceOf(AdeSyncError);
    expect((writeErr as AdeSyncError).code).toBe("project_changed");
    expect((writeErr as AdeSyncError).details).toBeUndefined();
    expect(fixture.targetA.stageFile).not.toHaveBeenCalled();
    expect(fixture.targetA.setModelPriceOverride).not.toHaveBeenCalled();
    expect(fixture.targetB.setModelPriceOverride).not.toHaveBeenCalled();
    expect(fixture.targetB.laneListenerCount()).toBe(1);

    resolveOpenA({
      session: { targetId: "machine-a", environment: { envId: "machine-a", machineName: "machine-a" }, projects: [] },
      project: { id: "project-machine-a", rootPath: "/repos/project-machine-a", displayName: "project-machine-a", isAvailable: true },
    });
    await expect(switchingA).rejects.toThrow(/cancelled/i);
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);

    unsubscribe();
    federated.dispose();
  });

  it("keeps latest pty.setDataSubscriptions per binding across same-machine rapid A -> B -> A switch so old empty list never replays after visible list", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-pty-rapid",
      fallbackClient: fixture.fallbackClient,
    });
    const bindingA1 = await federated.openProject("machine-a", "project-machine-a");
    const bindingA2 = remoteBinding("machine-a", "project-machine-a-2");

    const ptyApi = federated.ade.pty as unknown as {
      setDataSubscriptions: (args: { ptyIds: string[] }, pin: OpenProjectBinding) => Promise<unknown>;
    };
    await ptyApi.setDataSubscriptions({ ptyIds: ["pty-a1"] }, bindingA1);
    fixture.targetA.setDataSubscriptions.mockClear();

    let resolveOpenA2!: (value: { session: unknown; project: unknown }) => void;
    const openA2Deferred = new Promise<{ session: unknown; project: unknown }>((resolve) => {
      resolveOpenA2 = resolve;
    });
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (projectId === "project-machine-a-2") return await openA2Deferred as never;
      return await originalOpen(targetId, projectId, opts);
    });

    // Warm switch to project 2 on the same computer: hiding A1 queues [] while B opens.
    const switchingA2 = federated.openProject("machine-a", "project-machine-a-2", null, { frontOnFailure: bindingA2 });
    const oldHideA1 = ptyApi.setDataSubscriptions({ ptyIds: [] }, bindingA1);
    const oldShowA2 = ptyApi.setDataSubscriptions({ ptyIds: ["pty-a2"] }, bindingA2);
    expect(fixture.targetA.setDataSubscriptions).not.toHaveBeenCalled();

    // Rapidly switch back to A1 before A2 finishes: A1 becomes visible again with ["pty-a1"].
    const returningA1 = federated.openProject("machine-a", "project-machine-a", null, { frontOnFailure: bindingA1 });
    const newShowA1 = ptyApi.setDataSubscriptions({ ptyIds: ["pty-a1"] }, bindingA1);

    await returningA1;
    await oldHideA1;
    await newShowA1;
    const staleA2Err = await oldShowA2.catch((err) => err);
    expect(staleA2Err).toBeInstanceOf(AdeSyncError);
    expect((staleA2Err as AdeSyncError).code).toBe("project_changed");

    // Old empty list for A1 must NEVER replay after A1's newer visible list.
    const sentLists = fixture.targetA.setDataSubscriptions.mock.calls.map((call) => (call[0] as { ptyIds: string[] }).ptyIds);
    expect(sentLists.length).toBeGreaterThan(0);
    expect(sentLists.at(-1)).toEqual(["pty-a1"]);
    expect(sentLists).not.toContainEqual([]);

    resolveOpenA2({
      session: fixture.sessions[0],
      project: fixture.sessions[0].projects[1],
    });
    await expect(switchingA2).rejects.toThrow(/cancelled/i);
    federated.dispose();
  });

  it("replays desired pty.setDataSubscriptions after a failed warm open retries and forgets on tab disposal or account change", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-pty-retry",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    let failB = true;
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b" && failB) throw new Error("Studio B offline");
      return await originalOpen(targetId, projectId, opts);
    });

    const ptyApi = federated.ade.pty as unknown as {
      setDataSubscriptions: (args: { ptyIds: string[] }, pin: OpenProjectBinding) => Promise<unknown>;
    };
    const failedOpen = federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });
    const initialSub = ptyApi.setDataSubscriptions({ ptyIds: ["pty-b1"] }, bindingB);
    await expect(failedOpen).rejects.toThrow("Studio B offline");
    await expect(initialSub).rejects.toThrow("Studio B offline");
    expect(fixture.targetB.setDataSubscriptions).not.toHaveBeenCalled();

    // Retry succeeds: federated adapter replays B's latest desired list automatically.
    failB = false;
    await federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });
    await Promise.resolve();
    expect(fixture.targetB.setDataSubscriptions).toHaveBeenCalledTimes(1);
    expect(fixture.targetB.setDataSubscriptions).toHaveBeenLastCalledWith({ ptyIds: ["pty-b1"] }, expect.objectContaining({ key: bindingB.key }));

    // Closing tab B forgets its desired PTY subscriptions; reopening does not replay stale PTY IDs.
    fixture.targetB.setDataSubscriptions.mockClear();
    await (federated.ade.app as unknown as { setWindowProjectBindings: (b: OpenProjectBinding[]) => Promise<unknown> }).setWindowProjectBindings([]);
    await federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });
    await Promise.resolve();
    expect(fixture.targetB.setDataSubscriptions).not.toHaveBeenCalled();

    // Account session clear also forgets desired PTY subscriptions.
    await ptyApi.setDataSubscriptions({ ptyIds: ["pty-b2"] }, bindingB);
    fixture.targetB.setDataSubscriptions.mockClear();
    fixture.clearAccountSession();
    await federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });
    await Promise.resolve();
    expect(fixture.targetB.setDataSubscriptions).not.toHaveBeenCalled();

    federated.dispose();
  });

  it("preserves failed or stalled warm front B when a cold open C or activateChats fails or is cancelled, including across subsequent snapshots and reload", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-preserve-unconfirmed",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    const seenEvents: unknown[] = [];
    const unsubscribe = (federated.ade.lanes as unknown as { onChanged: (cb: (e: unknown) => void) => () => void }).onChanged((e) => {
      seenEvents.push(e);
    });
    expect(fixture.targetA.laneListenerCount()).toBe(1);

    let failB = true;
    let failC = true;
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b" && failB) throw new Error("Machine B offline");
      if (targetId === "machine-c" && failC) throw new Error("Machine C offline");
      return await originalOpen(targetId, projectId, opts);
    });

    // 1) A active -> B warm fails -> cold C fails without fallback: B stays activeBinding, failedFront restored, A subscriptions stay off!
    await expect(federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB })).rejects.toThrow("Machine B offline");
    await expect(federated.openProject("machine-c", "project-machine-c")).rejects.toThrow("Machine C offline");

    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({ bindingKey: bindingB.key, message: "Machine B offline" });
    expect(fixture.targetA.laneListenerCount()).toBe(0);

    // Subsequent manager snapshot must NOT restore A's adapter or overwrite activeBinding.
    fixture.emitSnapshot();
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({ bindingKey: bindingB.key, message: "Machine B offline" });
    expect(fixture.targetA.laneListenerCount()).toBe(0);
    fixture.targetA.emitLaneChange({ leaked: true });
    expect(seenEvents).toEqual([]);

    // Persisted workspace reflects B (never A) so the next reload targets B.
    const saved = JSON.parse(storage.getItem("ade-web:workspace:v1:warm-preserve-unconfirmed") || "{}");
    expect(saved.activeBindingKey).toBe(bindingB.key);

    // 2) Failed activateChats while B is failedFront preserves B instead of reverting to A.
    fixture.manager.activateLiveSession = vi.fn(() => false);
    fixture.manager.connectEnvironment = vi.fn(async () => {
      throw new Error("Chats machine unreachable");
    });
    await expect(federated.activateChats("machine-c")).rejects.toThrow("Chats machine unreachable");
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({ bindingKey: bindingB.key, message: "Machine B offline" });

    // 3) Stalled warm B -> cold C fails without fallback -> retries warm B and lands on B when B recovers.
    const resolvers: {
      stalledB: ((value: { session: unknown; project: unknown }) => void) | null;
      coldC: ((value: { session: unknown; project: unknown }) => void) | null;
    } = { stalledB: null, coldC: null };
    let bCalls = 0;
    let failColdC = true;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") {
        bCalls += 1;
        if (bCalls === 1) {
          return await new Promise((resolve) => { resolvers.stalledB = resolve as never; }) as never;
        }
        return await originalOpen(targetId, projectId, opts);
      }
      if (targetId === "machine-c") {
        if (failColdC) throw new Error("Machine C cold fail");
        return await new Promise((resolve) => { resolvers.coldC = resolve as never; }) as never;
      }
      return await originalOpen(targetId, projectId, opts);
    });
    const stalledB = federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB }).catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    await expect(federated.openProject("machine-c", "project-machine-c")).rejects.toThrow("Machine C cold fail");
    resolvers.stalledB?.({ session: fixture.sessions[1], project: fixture.sessions[1].projects[0] });
    await stalledB;
    await Promise.resolve();
    await Promise.resolve();
    expect(bCalls).toBe(2);
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toBeNull();
    expect(fixture.targetB.laneListenerCount()).toBe(1);
    expect(fixture.targetA.laneListenerCount()).toBe(0);

    // 4) Stalled warm B -> cold C cancelled via cancelOpen() -> retries warm B and lands on B cleanly.
    bCalls = 0;
    failColdC = false;
    const resetResolvers = () => {
      resolvers.stalledB = null;
      resolvers.coldC = null;
    };
    resetResolvers();
    const stalledB2 = federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB }).catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    const coldC2 = federated.openProject("machine-c", "project-machine-c").catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    federated.ade.remoteRuntime.cancelOpen!();
    resolvers.stalledB?.({ session: fixture.sessions[1], project: fixture.sessions[1].projects[0] });
    resolvers.coldC?.({ session: fixture.sessions[2], project: fixture.sessions[2].projects[0] });
    await stalledB2;
    await coldC2;
    await Promise.resolve();
    await Promise.resolve();
    expect(bCalls).toBe(2);
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toBeNull();
    expect(fixture.targetB.laneListenerCount()).toBe(1);
    expect(fixture.targetA.laneListenerCount()).toBe(0);

    unsubscribe();
    federated.dispose();
  });

  it("publishes failedFront on warm open failure, blocks cross-project fallback, allows sign-out, and clears on account switch", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-failed-front",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    const failedEvents: Array<{ bindingKey: string; message: string } | null> = [];
    const offFailed = federated.ade.remoteRuntime.onFailedFrontChanged!((front) => failedEvents.push(front));

    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") throw new Error("Studio B is offline");
      return await originalOpen(targetId, projectId, opts);
    });

    await expect(
      federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB }),
    ).rejects.toThrow("Studio B is offline");

    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({
      bindingKey: bindingB.key,
      message: "Studio B is offline",
    });
    expect(failedEvents).toEqual([{ bindingKey: bindingB.key, message: "Studio B is offline" }]);

    // Project calls never fall back to outgoing machine A while B is the failed front.
    await expect((federated.ade.git as unknown as { stageFile: () => Promise<unknown> }).stageFile()).rejects.toThrow("Studio B is offline");
    await expect((federated.ade.git as unknown as { stageFile: (arg: unknown, pin: OpenProjectBinding) => Promise<unknown> }).stageFile({}, bindingB)).rejects.toThrow("Studio B is offline");
    expect(fixture.targetA.stageFile).not.toHaveBeenCalled();

    // Account sign-out still works while failedFront is active, and session clear drops failedFront.
    await expect((federated.ade.account as unknown as { signOut: () => Promise<unknown> }).signOut()).resolves.toMatchObject({ signedOut: true });
    fixture.clearAccountSession();
    expect(federated.ade.remoteRuntime.failedFront!()).toBeNull();
    expect(failedEvents.at(-1)).toBeNull();

    offFailed();
    federated.dispose();
  });

  it("takes the synchronous live-ready fast path when the target machine already has the project active", async () => {
    const fixture = makeFixture({ liveReadyTargets: new Set(["machine-b"]) });
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-live-fast-path",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    (fixture.manager.openProject as ReturnType<typeof vi.fn>).mockClear();

    const bindingB = await federated.openProject("machine-b", "project-machine-b", null, {
      frontOnFailure: remoteBinding("machine-b"),
    });
    expect(bindingB.key).toBe("remote:machine-b:project-machine-b");
    expect(fixture.manager.openProject).not.toHaveBeenCalled();
    expect(fixture.manager.activateLiveSession).toHaveBeenCalledWith("machine-b");
    await expect((federated.ade.git as unknown as { stageFile: () => Promise<{ operationId: string }> }).stageFile()).resolves.toMatchObject({
      operationId: "machine-b",
    });

    federated.dispose();
  });

  it("preserves original warm front B across chained cold opens C -> D on failure, cancellation, and subsequent snapshots", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-chain-c-d",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    const originalOpen = fixture.manager.openProject;
    let failB = true;
    const coldResolvers: { c: ((v: unknown) => void) | null } = { c: null };
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b" && failB) throw new Error("Machine B down");
      if (targetId === "machine-c") {
        return await new Promise<unknown>((resolve) => { coldResolvers.c = resolve; }) as never;
      }
      if (targetId === "machine-d") throw new Error("Machine D down");
      return await originalOpen(targetId, projectId, opts);
    });

    // 1) Failed warm B -> cold C (stalled) -> cold D (fails): original failed B is preserved across chain and snapshots.
    await expect(federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB })).rejects.toThrow("Machine B down");
    const coldC = federated.openProject("machine-c", "project-machine-c").catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    await expect(federated.openProject("machine-d", "project-machine-d")).rejects.toThrow("Machine D down");
    coldResolvers.c?.({ session: fixture.sessions[2], project: fixture.sessions[2].projects[0] });
    await coldC;

    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({ bindingKey: bindingB.key, message: "Machine B down" });
    fixture.emitSnapshot();
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toEqual({ bindingKey: bindingB.key, message: "Machine B down" });

    // 2) Stalled warm B -> cold C -> cold D cancelled via cancelOpen(): original stalled B retries and binds when B recovers.
    failB = false;
    let bCalls = 0;
    const chainResolvers: { b: ((v: unknown) => void) | null; c: ((v: unknown) => void) | null; d: ((v: unknown) => void) | null } = { b: null, c: null, d: null };
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") {
        bCalls += 1;
        if (bCalls === 1) return await new Promise<unknown>((resolve) => { chainResolvers.b = resolve; }) as never;
        return await originalOpen(targetId, projectId, opts);
      }
      if (targetId === "machine-c") return await new Promise<unknown>((resolve) => { chainResolvers.c = resolve; }) as never;
      if (targetId === "machine-d") return await new Promise<unknown>((resolve) => { chainResolvers.d = resolve; }) as never;
      return await originalOpen(targetId, projectId, opts);
    });
    const stalledB = federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB }).catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    const c2 = federated.openProject("machine-c", "project-machine-c").catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    const d2 = federated.openProject("machine-d", "project-machine-d").catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    federated.ade.remoteRuntime.cancelOpen!();
    chainResolvers.b?.({ session: fixture.sessions[1], project: fixture.sessions[1].projects[0] });
    chainResolvers.c?.({ session: fixture.sessions[2], project: fixture.sessions[2].projects[0] });
    chainResolvers.d?.({ session: fixture.sessions[3], project: fixture.sessions[3].projects[0] });
    await Promise.all([stalledB, c2, d2]);
    await Promise.resolve();
    await Promise.resolve();
    expect(bCalls).toBe(2);
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);
    expect(federated.ade.remoteRuntime.failedFront!()).toBeNull();

    federated.dispose();
  });

  it("clears replacement when B is forgotten/unpaired while cold C or activateChats is in flight so C failing or cancelling never revives or dials B", async () => {
    const fixture = makeFixture();
    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-forget-while-c",
      fallbackClient: fixture.fallbackClient,
    });
    await federated.openProject("machine-a", "project-machine-a");
    const bindingB = remoteBinding("machine-b");

    let bOpenCalls = 0;
    const cDeferred: { reject: ((err: Error) => void) | null } = { reject: null };
    const originalOpen = fixture.manager.openProject;
    fixture.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") {
        bOpenCalls += 1;
        throw new Error("Machine B offline");
      }
      if (targetId === "machine-c") {
        return await new Promise((_, reject) => { cDeferred.reject = reject; }) as never;
      }
      return await originalOpen(targetId, projectId, opts);
    });

    // B warm fails -> cold C starts -> forgetEnvironment("machine-b") runs while C is in flight -> C fails!
    await expect(federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB })).rejects.toThrow("Machine B offline");
    expect(bOpenCalls).toBe(1);
    const openingC = federated.openProject("machine-c", "project-machine-c");
    await Promise.resolve();
    await Promise.resolve();
    await federated.forgetEnvironment("machine-b");
    cDeferred.reject?.(new Error("Machine C failed"));
    await expect(openingC).rejects.toThrow("Machine C failed");

    // Forgotten B must NEVER be revived as activeBinding/failedFront or re-dialed.
    expect(bOpenCalls).toBe(1);
    expect(federated.getActiveBinding()).toBeNull();
    expect(federated.ade.remoteRuntime.failedFront!()).toBeNull();
    expect(federated.getOpenBindings().some((entry) => entry.targetId === "machine-b")).toBe(false);

    // Same check when activateChats fails after B was forgotten while activateChats was in flight.
    const fixture2 = makeFixture();
    const federated2 = createFederatedWebAdapter({
      manager: fixture2.manager,
      accountClient: fixture2.accountClient,
      accountKey: "warm-forget-while-chats",
      fallbackClient: fixture2.fallbackClient,
    });
    await federated2.openProject("machine-a", "project-machine-a");
    let bCalls2 = 0;
    const chatsDeferred: { reject: ((err: Error) => void) | null } = { reject: null };
    fixture2.manager.openProject = vi.fn(async (targetId: string, projectId: string, opts) => {
      if (targetId === "machine-b") {
        bCalls2 += 1;
        throw new Error("B offline");
      }
      return await fixture2.manager.openProject(targetId, projectId, opts);
    });
    fixture2.manager.activateLiveSession = vi.fn(() => false);
    fixture2.manager.connectEnvironment = vi.fn(async () => await new Promise((_, reject) => { chatsDeferred.reject = reject; }) as never);
    await expect(federated2.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB })).rejects.toThrow("B offline");
    const openingChats = federated2.activateChats("machine-c");
    await Promise.resolve();
    await Promise.resolve();
    await federated2.forgetEnvironment("machine-b");
    chatsDeferred.reject?.(new Error("Chats failed"));
    await expect(openingChats).rejects.toThrow("Chats failed");
    expect(bCalls2).toBe(1);
    expect(federated2.getActiveBinding()).toBeNull();
    expect(federated2.ade.remoteRuntime.failedFront!()).toBeNull();

    federated.dispose();
    federated2.dispose();
  });

  it("replays desired PTY subscriptions onto a newly replaced real sessionsPty adapter on reconnect, retries pending ids on registry fill, and isolates ids across projects", async () => {
    const makeRealSyncClient = (envId: string, projectId: string, terminalRows: Array<{ id: string; ptyId: string }>) => {
      const subscribedSessions: string[] = [];
      const activeSubs = new Set<string>();
      const client = {
        getStatus: () => ({
          state: "connected",
          readiness: "ready",
          selectedEnvId: envId,
          activeProjectId: projectId,
          endpoint: `wss://${envId}.example`,
          envId,
          hostDeviceId: `dev-${envId}`,
          hostName: envId,
          connectedAt: "2026-12-28T10:00:00.000Z",
          lastSeenAt: "2026-12-28T10:00:00.000Z",
          error: null,
        }),
        getCommandDescriptors: () => [
          { action: "terminal.list", scope: "project", policy: { viewerAllowed: true, controllerAllowed: true } },
        ],
        getFeatures: () => ({}),
        subscribe: () => () => {},
        onStatus: () => () => {},
        onBrainStatus: () => () => {},
        onTablesChanged: () => () => {},
        onProjectCatalog: () => () => {},
        onInvalidation: () => () => {},
        onChatEvent: () => () => {},
        onActiveProjectChanged: () => () => {},
        sendCommand: vi.fn(async (action: string) => {
          if (action === "terminal.list") return terminalRows;
          return null;
        }),
        subscribeTerminal: vi.fn((sessionId: string) => {
          subscribedSessions.push(sessionId);
          activeSubs.add(sessionId);
          return () => {
            activeSubs.delete(sessionId);
          };
        }),
        hasTerminalSubscription: (sessionId: string) => activeSubs.has(sessionId),
        sendTerminalInput: vi.fn(async () => {}),
        sendTerminalResize: vi.fn(async () => {}),
        requestTerminalHistory: vi.fn(async () => ({ sessionId: "", data: "", endOffset: 0 })),
      };
      return { client: client as unknown as AdeSyncClient, subscribedSessions, activeSubs };
    };

    const fixture = makeFixture();
    // Do NOT register these real sync clients in `adapters`, so `createAdeWebAdapter` uses the REAL implementation!
    const realA = makeRealSyncClient("machine-a", "project-machine-a", [{ id: "term-a-shared", ptyId: "pty-shared" }]);
    const realB1 = makeRealSyncClient("machine-b", "project-machine-b", [{ id: "term-b1", ptyId: "pty-b1" }]);
    const realB2 = makeRealSyncClient("machine-b", "project-machine-b", [
      { id: "term-b1-reconnected", ptyId: "pty-b1" },
      { id: "term-b-shared", ptyId: "pty-shared" },
    ]);
    fixture.clients.set("machine-a", realA.client);
    fixture.clients.set("machine-b", realB1.client);

    const federated = createFederatedWebAdapter({
      manager: fixture.manager,
      accountClient: fixture.accountClient,
      accountKey: "warm-real-pty-registry",
      fallbackClient: fixture.fallbackClient,
    });
    const bindingA = await federated.openProject("machine-a", "project-machine-a");
    const bindingB = await federated.openProject("machine-b", "project-machine-b");

    // Populate Project A's real TerminalRegistry with pty-shared -> term-a-shared.
    await (federated.ade.terminal as unknown as { list: (args: unknown, pin: OpenProjectBinding) => Promise<unknown> }).list({}, bindingA);
    // Subscribe pty-b1 on Project B (first client).
    await (federated.ade.terminal as unknown as { list: (args: unknown, pin: OpenProjectBinding) => Promise<unknown> }).list({}, bindingB);
    await (federated.ade.pty as unknown as { setDataSubscriptions: (args: { ptyIds: string[] }, pin: OpenProjectBinding) => Promise<unknown> }).setDataSubscriptions({ ptyIds: ["pty-b1", "pty-shared"] }, bindingB);
    expect(realB1.subscribedSessions).toEqual(["term-b1"]);
    // Project B MUST NOT reuse Project A's "term-a-shared" mapping for "pty-shared"!
    expect(realB1.subscribedSessions).not.toContain("term-a-shared");

    // Machine B reconnects with a BRAND-NEW AdeSyncClient (empty TerminalRegistry!).
    fixture.clients.set("machine-b", realB2.client);
    fixture.emitSnapshot();
    await Promise.resolve();
    // Before terminal.list populates realB2's registry, nothing could subscribe yet (and A's id was never reused).
    expect(realB2.subscribedSessions).toEqual([]);

    // As soon as terminal.list populates realB2's TerminalRegistry, BOTH pending ptyIds subscribe automatically!
    await (federated.ade.terminal as unknown as { list: (args: unknown, pin: OpenProjectBinding) => Promise<unknown> }).list({}, bindingB);
    expect(realB2.subscribedSessions).toEqual(["term-b1-reconnected", "term-b-shared"]);
    expect(realB2.subscribedSessions).not.toContain("term-a-shared");

    federated.dispose();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { BrowserAccountClient } from "../../account/client";
import type { AdeSyncClient } from "../../sync";
import type { WebMachineSessionManager } from "../../workspace/WebMachineSessionManager";
import { createFederatedWebAdapter } from "../federated";

const adapters = vi.hoisted(() => new Map<object, {
  ade: Window["ade"];
  bindProject: ReturnType<typeof vi.fn>;
  replaceProject: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
}>());

vi.mock("../index", () => ({
  createAdeWebAdapter: (client: object) => adapters.get(client) ?? fakeAdapter("fallback").adapter,
}));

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
  const adapter = {
    ade: {
      app: {},
      account: { signOut },
      project: {},
      remoteRuntime: {},
      lanes: { onChanged: onLanesChanged },
      git: { stageFile },
    } as unknown as Window["ade"],
    bindProject: vi.fn(),
    replaceProject: vi.fn(),
    dispose: vi.fn(),
  };
  return {
    adapter,
    stageFile,
    signOut,
    laneListenerCount: () => laneListeners.size,
    emitLaneChange(event: unknown) {
      for (const listener of laneListeners) listener(event);
    },
  };
}

function remoteBinding(targetId: string): Extract<OpenProjectBinding, { kind: "remote" }> {
  return {
    kind: "remote",
    key: `remote:${targetId}:project-${targetId}`,
    targetId,
    runtimeName: targetId,
    projectId: `project-${targetId}`,
    rootPath: `/repos/${targetId}`,
    displayName: targetId,
  };
}

function makeFixture(options?: { liveReadyTargets?: ReadonlySet<string> }) {
  const makeClient = (targetId: string) => ({
    getStatus: () => ({
      state: "connected",
      readiness: "ready",
      selectedEnvId: targetId,
      activeProjectId: `project-${targetId}`,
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
  const clientA = makeClient("machine-a");
  const clientB = makeClient("machine-b");
  const fallback = fakeAdapter("fallback");
  const targetA = fakeAdapter("machine-a");
  const targetB = fakeAdapter("machine-b");
  adapters.set(fallbackClient, fallback.adapter);
  adapters.set(clientA, targetA.adapter);
  adapters.set(clientB, targetB.adapter);
  const clients = new Map([
    ["machine-a", clientA],
    ["machine-b", clientB],
  ]);
  const sessions = ["machine-a", "machine-b"].map((targetId) => ({
    targetId,
    environment: { envId: targetId, machineName: targetId, addressCandidates: [] },
    state: "live" as const,
    projects: [{
      id: `project-${targetId}`,
      displayName: targetId,
      rootPath: `/repos/${targetId}`,
      defaultBaseRef: "main",
      lastOpenedAt: null,
      laneCount: 0,
      isAvailable: true,
      isCached: true,
      isOpen: true,
    }],
    activeProjectId: `project-${targetId}`,
  }));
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
      listener({ sessions });
      return () => {};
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
    listEnvironments: vi.fn(() => []),
  } as unknown as WebMachineSessionManager;
  return {
    manager,
    accountClient,
    fallbackClient,
    fallback,
    targetA,
    targetB,
    clearAccountSession: () => {
      for (const listener of sessionClearedListeners) listener();
    },
  };
}

beforeEach(() => {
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
      project: { id: "project-machine-b", rootPath: "/repos/machine-b", displayName: "machine-b", isAvailable: true },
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

  it("cancels superseded sends on rapid B -> A -> B switch and re-attaches returning subscriptions", async () => {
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
    await federated.openProject("machine-b", "project-machine-b", null, { frontOnFailure: bindingB });

    await expect(stalePinnedSend).rejects.toThrow(/superseded/i);
    expect(fixture.targetA.stageFile).not.toHaveBeenCalled();
    expect(fixture.targetB.laneListenerCount()).toBe(1);

    resolveOpenA({
      session: { targetId: "machine-a", environment: { envId: "machine-a", machineName: "machine-a" }, projects: [] },
      project: { id: "project-machine-a", rootPath: "/repos/machine-a", displayName: "machine-a", isAvailable: true },
    });
    await expect(switchingA).rejects.toThrow(/cancelled/i);
    expect(federated.getActiveBinding()?.key).toBe(bindingB.key);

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
});

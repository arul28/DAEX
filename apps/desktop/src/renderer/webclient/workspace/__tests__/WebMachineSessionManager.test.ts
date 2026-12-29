import { afterEach, describe, expect, it, vi } from "vitest";
import { expectedErrorKind } from "../../../../shared/expectedError";
import { AdeSyncError } from "../../sync";
import type { BrowserAccountClient } from "../../account/client";
import type {
  AdeSyncClient,
  AdeSyncClientStatus,
  WebClientEnvironmentRecord,
} from "../../sync";
import {
  applyProjectHostHello,
  getProjectHostRecoveryState,
  recoverProjectHost,
  resetProjectHostRecoveryStore,
} from "../../sync/projectHostRecoveryStore";
import { holdMachineSlot } from "../../../lib/machineSlotHolds";
import { createFederatedWebAdapter } from "../../adapter/federated";
import { WEB_MACHINE_SESSION_LIMIT, WebMachineSessionManager } from "../WebMachineSessionManager";

vi.mock("../../adapter/index", () => ({
  createAdeWebAdapter: () => ({ ade: {}, bindProject() {}, replaceProject() {}, dispose() {} }),
}));

function environment(index: number): WebClientEnvironmentRecord {
  return {
    envId: `machine-${index}`,
    machineName: `Machine ${index}`,
    hostDeviceId: `device-${index}`,
    accountOwnerUserId: null,
    relayUrl: null,
    machineKeyUrl: null,
    addressCandidates: [],
    explicitWssEndpoints: [`wss://machine-${index}.example/sync`],
    port: 8787,
    pairedDeviceId: "browser-device",
    secret: "secret",
    dpopKeys: {} as CryptoKeyPair,
    siteId: "site-id",
    localDeviceId: "browser-device",
    localDeviceName: "ADE Web",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function idleStatus(): AdeSyncClientStatus {
  return {
    state: "idle",
    endpoint: null,
    envId: null,
    hostDeviceId: null,
    hostName: null,
    connectedAt: null,
    lastSeenAt: null,
    error: null,
    activeProjectId: null,
    selectedEnvId: null,
    readiness: "disconnected",
  };
}

class FakeSyncClient {
  status = idleStatus();
  connect = vi.fn(async (envId: string) => {
    this.status = {
      ...idleStatus(),
      state: "connected",
      endpoint: `wss://${envId}.example/sync`,
      envId,
      hostDeviceId: envId,
      hostName: envId,
      connectedAt: new Date(Date.now()).toISOString(),
      lastSeenAt: new Date(Date.now()).toISOString(),
      selectedEnvId: envId,
      activeProjectId: `project-${envId}`,
      readiness: "ready",
    };
    this.statusListeners.forEach((listener) => listener(this.status));
  });
  disconnect = vi.fn(() => {
    this.status = idleStatus();
    this.statusListeners.forEach((listener) => listener(this.status));
  });
  switchProject = vi.fn(async (projectId: string) => {
    this.status = { ...this.status, activeProjectId: projectId };
    return {
      ok: true,
      project: this.project(projectId),
    };
  });
  removeEnvironment = vi.fn(async () => undefined);
  removeEnvironmentIfMatching = vi.fn(async (): Promise<"removed" | "changed" | "absent"> => "removed");
  sendCommand = vi.fn(async () => ({
    operationId: "op-1",
    ok: true,
    status: "succeeded",
    snapshot: {
      state: "ready",
      headline: "Connected",
      body: "This machine's project connection is ready.",
      conflict: null,
      recoveryEligible: false,
    },
    steps: [{ id: "stop", status: "done" }],
    message: "Project connection is ready.",
  }));
  listEnvironments = vi.fn(async () => []);
  private readonly statusListeners = new Set<(status: AdeSyncClientStatus) => void>();
  private readonly catalogListeners = new Set<(payload: {
    projects: ReturnType<FakeSyncClient["project"]>[];
  }) => void>();

  hostUpdating: { targetVersion: string; startedAt: string; phase: "downloading" | "installing" | "restarting" } | null = null;
  hostGoingAway: { reason: "restart" | "shutdown" | "sleep" | "cloud_rest" | "update" | "unknown"; at: string } | null = null;
  descriptors: Array<{ action: string; scope: "runtime" | "project"; policy: { viewerAllowed: boolean } }> = [];

  getStatus() {
    return this.status;
  }

  getBrainAppVersion(): string | null {
    return null;
  }

  isRetryingDial(): boolean {
    return false;
  }

  getHostUpdating() {
    return this.hostUpdating;
  }

  getHostGoingAway() {
    return this.hostGoingAway;
  }

  getCommandDescriptors() {
    return this.descriptors;
  }

  emitStatus(): void {
    this.statusListeners.forEach((listener) => listener(this.status));
  }

  getProjectCatalog = vi.fn(async () => ({
    projects: [
      this.project(`project-${this.status.selectedEnvId}`),
      this.project(`alternate-${this.status.selectedEnvId}`),
    ],
  }));

  subscribe(listener: (status: AdeSyncClientStatus) => void) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onProjectCatalog(listener: (payload: {
    projects: ReturnType<FakeSyncClient["project"]>[];
  }) => void) {
    this.catalogListeners.add(listener);
    return () => this.catalogListeners.delete(listener);
  }

  onAccountProjectsChanged(_listener: () => void) {
    return () => undefined;
  }

  emitProjectCatalog(projects: Array<{ id: string; displayName?: string }>) {
    const payload = {
      projects: projects.map(({ id, displayName }) => ({
        ...this.project(id),
        ...(displayName ? { displayName } : {}),
      })),
    };
    this.catalogListeners.forEach((listener) => listener(payload));
  }

  failAuthentication() {
    this.status = {
      ...this.status,
      state: "auth_failed",
      readiness: "failed",
      error: "Pairing revoked",
    };
    this.statusListeners.forEach((listener) => listener(this.status));
  }

  private project(id: string) {
    return {
      id,
      displayName: id,
      rootPath: `/repos/${id}`,
      defaultBaseRef: "main",
      lastOpenedAt: null,
      iconDataUrl: null,
      laneCount: 1,
      isAvailable: true,
      isCached: true,
      isOpen: true,
    };
  }

  asClient(): AdeSyncClient {
    return this as unknown as AdeSyncClient;
  }
}

const sessionCleared = new Set<() => void>();
const accountClient = {
  getAccessToken: vi.fn(async () => "token"),
  getSnapshot: () => ({ machines: [] }),
  onMachinesChanged: () => () => {},
  onSessionCleared: (listener: () => void) => {
    sessionCleared.add(listener);
    return () => sessionCleared.delete(listener);
  },
} as unknown as BrowserAccountClient;

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetProjectHostRecoveryStore();
});

const conflictSnapshot = {
  state: "conflict" as const,
  headline: "Another ADE is blocking this machine",
  body: "A development runtime is using the connection your phone needs.",
  recoveryEligible: true,
  conflict: {
    reason: "listener" as const,
    ownerKind: "development" as const,
    ownerLabel: "Development runtime",
    projectLabel: "improving-browser lane",
    impact: "May interrupt improving-browser lane.",
    recoveryEligible: true,
    technicalDetail: "pid: 4242",
  },
};

describe("WebMachineSessionManager", () => {
  it("parks the least recently used machine when the four-session pool is full", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    const clients = Array.from(
      { length: WEB_MACHINE_SESSION_LIMIT + 1 },
      () => new FakeSyncClient(),
    );
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments(clients.map((_, index) => environment(index + 1)));

    for (let index = 1; index <= clients.length; index += 1) {
      await manager.connectEnvironment(`machine-${index}`);
    }

    const snapshot = manager.getSnapshot();
    expect(snapshot.sessions.filter((session) => session.state === "live")).toHaveLength(
      WEB_MACHINE_SESSION_LIMIT,
    );
    expect(manager.getSession("machine-1")?.state).toBe("parked");
    expect(clients[0].disconnect).toHaveBeenCalledOnce();
    expect(manager.getConnectionSnapshot().connections.find(
      (entry) => entry.target.id === "machine-1",
    )?.state).toBe("parked");
  });

  it("resumes a parked machine on demand and parks the next LRU session", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    const clients = Array.from(
      { length: WEB_MACHINE_SESSION_LIMIT + 1 },
      () => new FakeSyncClient(),
    );
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments(clients.map((_, index) => environment(index + 1)));
    for (let index = 1; index <= clients.length; index += 1) {
      await manager.connectEnvironment(`machine-${index}`);
    }

    await manager.connectEnvironment("machine-1");

    expect(manager.getSession("machine-1")?.state).toBe("live");
    expect(clients.slice(0, WEB_MACHINE_SESSION_LIMIT).reduce(
      (count, client) => count + client.connect.mock.calls.length,
      0,
    )).toBe(WEB_MACHINE_SESSION_LIMIT + 2);
    expect(clients[WEB_MACHINE_SESSION_LIMIT].connect).not.toHaveBeenCalled();
    expect(manager.getSnapshot().sessions.filter(
      (session) => session.state === "parked",
    )).toHaveLength(1);
  });

  // Two ways a computer is in use: the tab's own copy, and a computer whose
  // chat or terminal is open on screen (its draft and running turn with it).
  it.each([
    ["the target protected by the federated workspace", (manager: WebMachineSessionManager) => {
      manager.setProtectedTargetId("machine-1");
      return () => undefined;
    }],
    ["a computer an open chat holds", () => holdMachineSlot("machine-1")],
  ])("never automatically parks %s", async (_label, protect) => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    const clients = Array.from(
      { length: WEB_MACHINE_SESSION_LIMIT + 1 },
      () => new FakeSyncClient(),
    );
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments(clients.map((_, index) => environment(index + 1)));
    for (let index = 1; index <= WEB_MACHINE_SESSION_LIMIT; index += 1) {
      await manager.connectEnvironment(`machine-${index}`);
    }
    const release = protect(manager);

    await manager.connectEnvironment(`machine-${WEB_MACHINE_SESSION_LIMIT + 1}`);
    release();

    expect(manager.getSession("machine-1")?.state).toBe("live");
    expect(manager.getSession("machine-2")?.state).toBe("parked");
  });

  it("keeps a background connect out of the person's way: no parking for room, and their Disconnect wins", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    // The browser's storage, so the Disconnect can outlive a reload.
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
    try {
      const clients = Array.from({ length: WEB_MACHINE_SESSION_LIMIT + 1 }, () => new FakeSyncClient());
      let nextClient = 1;
      const manager = new WebMachineSessionManager(
        clients[0].asClient(),
        accountClient,
        () => clients[nextClient++].asClient(),
      );
      const environments = clients.map((_, index) => environment(index + 1));
      manager.replaceEnvironments(environments);
      for (let index = 1; index <= WEB_MACHINE_SESSION_LIMIT; index += 1) {
        await manager.connectEnvironment(`machine-${index}`);
      }
      const connectCalls = () => clients.reduce((count, client) => count + client.connect.mock.calls.length, 0);
      const newest = `machine-${WEB_MACHINE_SESSION_LIMIT + 1}`;

      // A full pool: the background connect is skipped and nobody is parked for it.
      await expect(manager.connectEnvironment(newest, { background: true })).rejects.toMatchObject({ reason: "no_room" });
      expect(manager.getSnapshot().sessions.filter((session) => session.state === "parked")).toHaveLength(0);

      // The person disconnects a machine: a background connect leaves it parked.
      await manager.disconnectByUser("machine-2");
      await expect(manager.connectEnvironment("machine-2", { background: true })).rejects.toMatchObject({
        reason: "user_disconnected",
      });
      expect(manager.getSession("machine-2")?.state).toBe("parked");

      // A Disconnect pressed while a background connect waits for its turn wins.
      const waiting = manager.connectEnvironment(newest, { background: true });
      const pressed = manager.disconnectByUser(newest);
      await expect(waiting).rejects.toMatchObject({ reason: "user_disconnected" });
      await pressed;
      expect(connectCalls()).toBe(WEB_MACHINE_SESSION_LIMIT);

      // The choice holds across a reload, until the person connects the machine.
      const reloaded = new WebMachineSessionManager(new FakeSyncClient().asClient(), accountClient, () => new FakeSyncClient().asClient());
      reloaded.replaceEnvironments(environments);
      await expect(reloaded.connectEnvironment("machine-2", { background: true })).rejects.toMatchObject({
        reason: "user_disconnected",
      });
      expect(reloaded.getConnectionSnapshot().connections.find((entry) => entry.target.id === "machine-2")?.reconnectBlocked)
        .toBe("disconnected");
      await manager.connectEnvironment("machine-2");
      expect(manager.getSession("machine-2")?.state).toBe("live");
      expect(manager.getConnectionSnapshot().connections.find((entry) => entry.target.id === "machine-2")?.reconnectBlocked)
        .toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives two requests that arrive during a background connect one shared dial of their own", async () => {
    const clients = Array.from({ length: 3 }, () => new FakeSyncClient());
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments([environment(1)]);
    // Every dial takes a while to finish, so a second dial would overlap the first.
    let openDials!: () => void;
    const dialsOpen = new Promise<void>((resolve) => { openDials = resolve; });
    for (const client of clients) {
      const dial = client.connect.getMockImplementation()!;
      client.connect.mockImplementation(async (envId: string) => {
        await dialsOpen;
        await dial(envId);
      });
    }
    let failBackgroundDial!: (error: Error) => void;
    clients[0].connect.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      failBackgroundDial = reject;
    }));
    const dials = () => clients.reduce((count, client) => count + client.connect.mock.calls.length, 0);

    const background = manager.connectEnvironment("machine-1", { background: true });
    await vi.waitFor(() => expect(dials()).toBe(1));
    const first = manager.connectEnvironment("machine-1");
    const second = manager.connectEnvironment("machine-1");
    failBackgroundDial(new Error("The background dial failed."));
    await expect(background).rejects.toThrow("The background dial failed.");
    // The receipt that both requests passed admission: the follow-up dial has
    // started, and only one (a dial per request would make three), before any
    // dial finishes.
    await vi.waitFor(() => expect(dials()).toBe(2));
    openDials();

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ targetId: "machine-1", state: "live" }),
      expect.objectContaining({ targetId: "machine-1", state: "live" }),
    ]);
    // One dial for the background connect, one for both requests: a second
    // dial of the same client would cancel the first.
    expect(dials()).toBe(2);
    expect(manager.getSession("machine-1")?.state).toBe("live");
  });

  it("reconnects a protected target after it was explicitly parked", async () => {
    const clients = Array.from(
      { length: WEB_MACHINE_SESSION_LIMIT },
      () => new FakeSyncClient(),
    );
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments(clients.map((_, index) => environment(index + 1)));
    await manager.connectEnvironment("machine-1");
    manager.setProtectedTargetId("machine-1");
    await manager.park("machine-1");

    await manager.connectEnvironment("machine-1");

    expect(manager.getSession("machine-1")?.state).toBe("live");
    expect(clients[0].connect).toHaveBeenCalledTimes(2);
  });

  it("switches projects inside one machine without disturbing other sessions", async () => {
    const primary = new FakeSyncClient();
    const secondary = new FakeSyncClient();
    const manager = new WebMachineSessionManager(
      primary.asClient(),
      accountClient,
      () => secondary.asClient(),
    );
    manager.replaceEnvironments([environment(1), environment(2)]);
    await manager.connectEnvironment("machine-1");
    await manager.connectEnvironment("machine-2");

    const result = await manager.openProject("machine-1", "alternate-machine-1");

    expect(result.project.id).toBe("alternate-machine-1");
    expect(primary.switchProject).toHaveBeenCalledWith("alternate-machine-1");
    expect(manager.getSession("machine-2")?.state).toBe("live");
  });

  it("keeps the last project asked for when it is the open one and a switch away is on its way", async () => {
    const primary = new FakeSyncClient();
    const manager = new WebMachineSessionManager(primary.asClient(), accountClient);
    manager.replaceEnvironments([environment(1)]);
    await manager.connectEnvironment("machine-1");
    const answer = primary.switchProject.getMockImplementation()!;
    let finishFirst!: () => void;
    const first = new Promise<void>((resolve) => { finishFirst = resolve; });
    primary.switchProject.mockImplementation(async (projectId: string) => {
      await first;
      return await answer(projectId);
    });

    const away = manager.openProject("machine-1", "alternate-machine-1");
    await vi.waitFor(() => expect(primary.switchProject).toHaveBeenCalledTimes(1));
    const back = manager.openProject("machine-1", "project-machine-1");
    await vi.waitFor(() => expect(primary.switchProject).toHaveBeenCalledTimes(2));
    finishFirst();
    await Promise.all([away, back]);

    expect(primary.switchProject.mock.calls.map(([projectId]) => projectId))
      .toEqual(["alternate-machine-1", "project-machine-1"]);
    expect(manager.getSession("machine-1")?.activeProjectId).toBe("project-machine-1");
  });

  it("opens a project without a second catalog round-trip and converges on the push", async () => {
    const primary = new FakeSyncClient();
    const manager = new WebMachineSessionManager(primary.asClient(), accountClient);
    manager.replaceEnvironments([environment(1)]);
    await manager.connectEnvironment("machine-1");
    const catalogCallsAfterConnect = primary.getProjectCatalog.mock.calls.length;

    const result = await manager.openProject("machine-1", "alternate-machine-1");

    // The switch result is authoritative for the project we asked for, so the
    // activation path must not wait on another catalog fetch.
    expect(primary.getProjectCatalog).toHaveBeenCalledTimes(catalogCallsAfterConnect);
    expect(result.project.id).toBe("alternate-machine-1");
    expect(manager.getSession("machine-1")?.activeProjectId).toBe("alternate-machine-1");
    // One machine hosts one open project.
    expect(
      manager.getCatalog("machine-1").filter((entry) => entry.isOpen).map((entry) => entry.id),
    ).toEqual(["alternate-machine-1"]);

    primary.emitProjectCatalog([
      { id: "alternate-machine-1", displayName: "Renamed by the host" },
    ]);

    expect(manager.getCatalog("machine-1").map((entry) => entry.displayName)).toEqual([
      "Renamed by the host",
    ]);
  });

  it("rejects a fifth concurrent admission instead of exceeding the pool", async () => {
    const clients = Array.from(
      { length: WEB_MACHINE_SESSION_LIMIT + 1 },
      () => new FakeSyncClient(),
    );
    const releases: Array<() => void> = [];
    for (const client of clients.slice(0, WEB_MACHINE_SESSION_LIMIT)) {
      client.connect.mockImplementation(async (envId: string) => {
        await new Promise<void>((resolve) => releases.push(resolve));
        client.status = {
          ...idleStatus(),
          state: "connected",
          readiness: "ready",
          selectedEnvId: envId,
          envId,
          activeProjectId: `project-${envId}`,
        };
      });
    }
    let nextClient = 1;
    const manager = new WebMachineSessionManager(
      clients[0].asClient(),
      accountClient,
      () => clients[nextClient++].asClient(),
    );
    manager.replaceEnvironments(clients.map((_, index) => environment(index + 1)));

    const attempts = clients.map((_, index) => manager.connectEnvironment(`machine-${index + 1}`));
    await expect(attempts[WEB_MACHINE_SESSION_LIMIT]).rejects.toThrow();
    for (const release of releases) release();
    await Promise.all(attempts.slice(0, WEB_MACHINE_SESSION_LIMIT));

    expect(manager.getSnapshot().sessions.filter(
      (session) => session.state === "live",
    )).toHaveLength(WEB_MACHINE_SESSION_LIMIT);
    expect(clients[WEB_MACHINE_SESSION_LIMIT].connect).not.toHaveBeenCalled();
  });

  it("points the destructive host repair at the active machine, not the newest client", async () => {
    const primary = new FakeSyncClient();
    const secondary = new FakeSyncClient();
    const manager = new WebMachineSessionManager(
      primary.asClient(),
      accountClient,
      () => secondary.asClient(),
    );
    manager.replaceEnvironments([environment(1), environment(2)]);
    await manager.connectEnvironment("machine-1");
    await manager.connectEnvironment("machine-2");

    // Machine 2 connected last, so the store must now answer for it — and the
    // parked-but-still-live machine 1 must not be able to write to the screen.
    applyProjectHostHello(conflictSnapshot, primary.asClient());
    applyProjectHostHello(conflictSnapshot, secondary.asClient());
    await recoverProjectHost();
    expect(secondary.sendCommand).toHaveBeenCalledWith("sync.recoverHost", {}, { projectId: null });
    expect(primary.sendCommand).not.toHaveBeenCalled();

    // Switching back re-aims it.
    await manager.connectEnvironment("machine-1");
    applyProjectHostHello(conflictSnapshot, primary.asClient());
    await recoverProjectHost();
    expect(primary.sendCommand).toHaveBeenCalledWith("sync.recoverHost", {}, { projectId: null });
    expect(secondary.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("disarms the host repair when the active session is parked", async () => {
    const primary = new FakeSyncClient();
    const manager = new WebMachineSessionManager(primary.asClient(), accountClient);
    manager.replaceEnvironments([environment(1)]);
    await manager.connectEnvironment("machine-1");
    applyProjectHostHello(conflictSnapshot, primary.asClient());

    await manager.park("machine-1");

    await recoverProjectHost();
    expect(primary.sendCommand).not.toHaveBeenCalled();
  });

  it("evicts only a missing browser pairing and returns its slot without losing the active computer", async () => {
    const live = new FakeSyncClient();
    const stale = new FakeSyncClient();
    const factory = vi.fn(() => stale.asClient());
    const manager = new WebMachineSessionManager(live.asClient(), accountClient, factory);
    const [first, second, third] = [environment(1), environment(2), environment(3)];
    manager.replaceEnvironments([first, second, third]);
    await manager.connectEnvironment(first.envId);
    stale.connect.mockRejectedValueOnce(new AdeSyncError("gone", "unknown_environment"));

    const error = await manager.openProject(second.envId, "project").catch((reason: unknown) => reason);
    expect(expectedErrorKind(error)).toBe("environment");
    expect(error).toMatchObject({ message: "That machine is no longer saved in this browser." });
    expect(manager.listEnvironments()).toEqual([first, third]);
    expect(manager.getSession(second.envId)).toBeNull();
    expect(manager.getConnectionSnapshot().connections.map((entry) => entry.target.id)).toEqual([first.envId, third.envId]);
    expect(manager.getActiveTargetId()).toBe(first.envId);
    expect(manager.getSession(first.envId)?.state).toBe("live");
    expect(live.disconnect).not.toHaveBeenCalled();
    expect(stale.disconnect).toHaveBeenCalledOnce();
    expect(stale.removeEnvironment).not.toHaveBeenCalled();
    await manager.connectEnvironment(third.envId);
    expect(manager.getClient(third.envId)).toBe(stale.asClient());
    expect(factory).toHaveBeenCalledOnce();
  });

  it.each([
    ["admission", "replace"],
    ["connect", "resolve"],
    ["connect", "reject"],
    ["connect", "missing"],
    ["catalog", "resolve"],
    ["catalog", "reject"],
    ["refresh", "missing"],
  ])("releases the old slot after an in-place pairing update during %s (%s)", async (stage, outcome) => {
    const live = new FakeSyncClient();
    const client = new FakeSyncClient();
    const factory = vi.fn(() => client.asClient());
    const manager = new WebMachineSessionManager(live.asClient(), accountClient, factory);
    const first = environment(1);
    const saved = environment(2);
    const refreshed = stage === "refresh"
      ? { ...saved, machineName: "Renamed" }
      : { ...saved, pairedDeviceId: "new-pairing" };
    manager.replaceEnvironments([first, saved]);
    await manager.connectEnvironment(first.envId);
    const activeKey = manager.getLastActiveMachineKey();
    const failure = new AdeSyncError("original", outcome === "missing" ? "unknown_environment" : "not_connected");
    const invalidate = vi.fn();
    manager.subscribeEnvironmentInvalidation(invalidate);
    const replace = () => {
      manager.replaceEnvironments([first, refreshed]);
      if (stage !== "refresh") {
        // A push and auth failure can precede settlement of the old request.
        client.emitProjectCatalog([{ id: "stale" }]);
        client.failAuthentication();
      }
    };
    if (stage === "admission") {
      // The admission notification runs before the caller resumes to start its dial.
      const unsubscribe = manager.subscribe((snapshot) => {
        if (snapshot.activeTargetId !== saved.envId) return;
        unsubscribe();
        replace();
      });
    } else if (stage === "catalog") {
      const catalog = client.getProjectCatalog.getMockImplementation()!;
      client.getProjectCatalog.mockImplementationOnce(async () => {
        const result = await catalog();
        replace();
        if (outcome === "reject") throw failure;
        return result;
      });
    } else {
      const dial = client.connect.getMockImplementation()!;
      client.connect.mockImplementationOnce(async (envId) => {
        if (outcome === "resolve") await dial(envId);
        replace();
        if (outcome !== "resolve") throw failure;
      });
    }

    const error = await manager.connectEnvironment(saved.envId).catch((reason: unknown) => reason);
    if (outcome === "reject") expect(error).toBe(failure);
    else expect(expectedErrorKind(error)).toBe("environment");
    expect(invalidate).not.toHaveBeenCalled();
    expect(client.connect).toHaveBeenCalledTimes(stage === "admission" ? 0 : 1);
    expect(client.getProjectCatalog).toHaveBeenCalledTimes(stage === "catalog" ? 1 : 0);
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(manager.getSession(saved.envId)).toBeNull();
    expect(manager.listEnvironments()).toEqual([first, refreshed]);
    expect(manager.listCatalogs().map((record) => record.envId)).toEqual([first.envId]);
    expect(manager.getActiveTargetId()).toBe(first.envId);
    expect(manager.getLastActiveMachineKey()).toBe(activeKey);
    expect(live.disconnect).not.toHaveBeenCalled();

    client.connect.mockClear();
    await expect(manager.connectEnvironment(saved.envId)).resolves.toMatchObject({
      state: "live", environment: refreshed, activeProjectId: `project-${saved.envId}`,
    });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(manager.getClient(saved.envId)).toBe(client.asClient());
    expect(factory).toHaveBeenCalledOnce();
  });

  it.each(["queued", "parking"])("does not admit a machine removed while %s", async (stage) => {
    const saved = Array.from({ length: WEB_MACHINE_SESSION_LIMIT }, (_, index) => environment(index));
    const removed = environment(saved.length);
    const clients = saved.map(() => new FakeSyncClient());
    let next = 1;
    const manager = new WebMachineSessionManager(clients[0].asClient(), accountClient, () => clients[next++].asClient());
    manager.replaceEnvironments([...saved, removed]);
    for (const entry of saved) await manager.connectEnvironment(entry.envId);
    if (stage === "parking") {
      const park = manager.park.bind(manager);
      vi.spyOn(manager, "park").mockImplementationOnce(async (targetId) => {
        await park(targetId);
        manager.replaceEnvironments(saved);
      });
    }
    const attempt = manager.connectEnvironment(removed.envId);
    if (stage === "queued") manager.replaceEnvironments(saved);
    expect(expectedErrorKind(await attempt.catch((error: unknown) => error))).toBe("environment");
    expect(manager.getSession(removed.envId)).toBeNull();
    for (const client of clients) {
      expect(client.connect).toHaveBeenCalledOnce();
      if (stage === "queued") expect(client.disconnect).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["connect", new AdeSyncError("offline", "not_connected")],
    ["connect", new AdeSyncError("peer", "unknown_environment", { remote: true })],
    ["connect", Object.assign(new Error("other"), { code: "unknown_environment" })],
    ["catalog", new AdeSyncError("catalog", "unknown_environment")],
  ])("keeps the original %s error and browser pairing for %s", async (stage, error) => {
    const client = new FakeSyncClient();
    const manager = new WebMachineSessionManager(client.asClient(), accountClient);
    const saved = environment(1);
    manager.replaceEnvironments([saved]);
    if (stage === "connect") client.connect.mockRejectedValueOnce(error);
    else client.getProjectCatalog.mockRejectedValueOnce(error);
    await expect(manager.connectEnvironment(saved.envId)).rejects.toBe(error);
    expect(expectedErrorKind(error)).toBeNull();
    expect(manager.listEnvironments()).toEqual([saved]);
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it.each([
    ["connect", "removed"],
    ["catalog", "removed"],
    ["connect", "replaced"],
    ["catalog", "replaced"],
    ["connect", "late miss"],
    ["catalog", "late failure"],
  ])("ignores a stale %s completion after the pairing changes (%s)", async (stage, outcome) => {
    const saved = environment(1);
    const replacement = { ...saved, pairedDeviceId: "new-pairing", machineName: "Replacement" };
    const client = new FakeSyncClient();
    const store = {
      listMachineCatalogs: async () => [],
      saveMachineCatalog: vi.fn(async () => undefined),
      removeMachineCatalog: vi.fn(async () => undefined),
      getLastActiveMachineKey: async () => null,
      setLastActiveMachineKey: vi.fn(async () => undefined),
    };
    const account = Object.assign({}, accountClient, {
      captureSessionLease: () => ({ userId: "user", generation: 1 }),
      getRelayBaseUrls: () => [],
    });
    const manager = new WebMachineSessionManager(client.asClient(), account, undefined, store);
    manager.replaceEnvironments([saved]);
    let started!: () => void;
    const pending = new Promise<void>((resolve) => { started = resolve; });
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    const failure = new AdeSyncError("late", "unknown_environment");
    const wait = async () => {
      started();
      await blocked;
      if (outcome.startsWith("late")) throw failure;
    };
    if (stage === "connect") client.connect.mockImplementationOnce(wait);
    else {
      const catalog = client.getProjectCatalog.getMockImplementation()!;
      client.getProjectCatalog.mockImplementationOnce(async () => {
        const result = await catalog();
        await wait();
        return result;
      });
    }
    const attempt = manager.connectEnvironment(saved.envId);
    await pending;
    await manager.forgetEnvironment(saved.envId);
    if (outcome !== "removed") {
      // A new pairing can take the same slot and target before the old dial settles.
      Object.assign(client, {
        pairWithAccountMachine: async () => {
          await client.connect(replacement.envId);
          return replacement;
        },
      });
      vi.stubGlobal("window", { location: { hostname: "browser" } });
      try {
        await manager.connectAccountMachine({
          machineKey: "machine", deviceId: replacement.hostDeviceId, name: null, platform: null,
          deviceType: null, reachableEndpoints: [], lastSeenAt: null, online: true,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    }
    const catalogs = client.getProjectCatalog.mock.calls.length;
    store.saveMachineCatalog.mockClear();
    store.setLastActiveMachineKey.mockClear();
    finish();
    const error = await attempt.catch((reason: unknown) => reason);
    if (outcome === "late failure") expect(error).toBe(failure);
    else expect(expectedErrorKind(error)).toBe("environment");
    expect(client.getProjectCatalog).toHaveBeenCalledTimes(catalogs);
    expect(store.saveMachineCatalog).not.toHaveBeenCalled();
    expect(store.setLastActiveMachineKey).not.toHaveBeenCalled();
    if (outcome === "removed") {
      expect(manager.listCatalogs()).toEqual([]);
      expect(manager.getLastActiveMachineKey()).toBeNull();
      expect(manager.getSession(saved.envId)).toBeNull();
    } else {
      expect(manager.listEnvironments()).toEqual([replacement]);
      expect(manager.getActiveTargetId()).toBe(replacement.envId);
      expect(manager.getSession(replacement.envId)?.state).toBe("live");
      expect(client.disconnect).toHaveBeenCalledOnce();
    }
  });

  it.each([
    { pairedDeviceId: "new-device" },
    { hostDeviceId: "new-host" },
    { accountOwnerUserId: "new-owner" },
  ])("keeps a rename live but detaches the old pairing and its callbacks on %o", async (change) => {
    const client = new FakeSyncClient();
    const accountEvents = vi.spyOn(client, "onAccountProjectsChanged");
    const catalogs = vi.spyOn(client, "onProjectCatalog");
    const statuses = vi.spyOn(client, "subscribe");
    const invalidate = vi.fn();
    const changed = vi.fn();
    const manager = new WebMachineSessionManager(client.asClient(), accountClient);
    manager.subscribeEnvironmentInvalidation(invalidate);
    manager.subscribeAccountProjectsChanged(changed);
    const saved = environment(1);
    manager.replaceEnvironments([saved]);
    await manager.connectEnvironment(saved.envId);
    const renamed = { ...saved, machineName: "Renamed" };
    manager.replaceEnvironments([renamed]);
    expect(manager.getSession(saved.envId)).toMatchObject({ state: "live", environment: renamed });
    expect(client.disconnect).not.toHaveBeenCalled();
    accountEvents.mock.calls[0][0]();
    expect(changed).toHaveBeenCalledOnce();
    const before = manager.listCatalogs();
    const oldCatalog = await client.getProjectCatalog();
    manager.replaceEnvironments([{ ...renamed, ...change }]);
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(manager.getSession(saved.envId)).toBeNull();
    // Even notifications queued before unsubscription cannot act on the new record.
    client.failAuthentication();
    statuses.mock.calls[0][0](client.getStatus());
    catalogs.mock.calls[0][0]({ projects: oldCatalog.projects.slice(1) });
    accountEvents.mock.calls[0][0]();
    expect(manager.listCatalogs()).toEqual(before);
    expect(invalidate).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    await manager.connectEnvironment(saved.envId);
    expect(client.connect).toHaveBeenCalledTimes(2);
    await manager.forgetEnvironment(saved.envId);
    expect(client.removeEnvironment).toHaveBeenCalledWith(saved.envId);
    expect(client.removeEnvironmentIfMatching).not.toHaveBeenCalled();
    expect(manager.listEnvironments()).toEqual([]);
  });

  it.each(["removed", "absent", "changed"] as const)("handles terminal authentication failure with %s storage", async (result) => {
    const client = new FakeSyncClient();
    client.removeEnvironmentIfMatching.mockResolvedValueOnce(result);
    const manager = new WebMachineSessionManager(client.asClient(), accountClient);
    const saved = environment(1);
    manager.replaceEnvironments([saved]);
    await manager.connectEnvironment(saved.envId);
    const cleanup = vi.spyOn(manager, "forgetInvalidatedEnvironment");
    client.failAuthentication();
    await expect(cleanup.mock.results[0].value).resolves.toBe(result !== "changed");
    expect(client.removeEnvironmentIfMatching).toHaveBeenCalledWith(saved.envId, {
      hostDeviceId: saved.hostDeviceId, pairedDeviceId: saved.pairedDeviceId, accountOwnerUserId: null,
    });
    expect(manager.listEnvironments()).toEqual(result === "changed" ? [saved] : []);
    if (result !== "changed") expect(manager.getSession(saved.envId)).toBeNull();
    expect(client.removeEnvironment).not.toHaveBeenCalled();
  });

  it("leaves a new pairing and session alone when a previous rejection finishes", async () => {
    const client = new FakeSyncClient();
    const manager = new WebMachineSessionManager(client.asClient(), accountClient);
    const saved = environment(1);
    const replacement = { ...saved, pairedDeviceId: "new-pairing" };
    manager.replaceEnvironments([saved]);
    await manager.connectEnvironment(saved.envId);
    let finish!: () => void;
    client.removeEnvironmentIfMatching.mockImplementationOnce(() => new Promise<"removed">((resolve) => {
      finish = () => resolve("removed");
    }));
    const cleanup = vi.spyOn(manager, "forgetInvalidatedEnvironment");
    manager.subscribeEnvironmentInvalidation(async (event) => {
      await manager.forgetInvalidatedEnvironment(event);
    });
    client.failAuthentication();
    expect(Object.keys(cleanup.mock.calls[0][0].pairing).sort()).toEqual(["accountOwnerUserId", "hostDeviceId", "pairedDeviceId"]);
    manager.replaceEnvironments([replacement]);
    await manager.connectEnvironment(saved.envId);
    finish();
    await expect(cleanup.mock.results[0].value).resolves.toBe(false);
    expect(manager.getSession(saved.envId)).toMatchObject({ state: "live", environment: replacement });
    expect(manager.getActiveTargetId()).toBe(saved.envId);
    expect(client.disconnect).toHaveBeenCalledOnce();
  });

  it("reads a cloud computer that announced its rest as asleep at once, and finds it again when the sleep was refused", async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSyncClient();
      const manager = new WebMachineSessionManager(client.asClient(), accountClient);
      manager.replaceEnvironments([environment(1)]);
      const state = () => manager.getConnectionSnapshot().connections[0]?.state;
      const rest = () => {
        client.hostGoingAway = { reason: "cloud_rest", at: new Date().toISOString() };
        client.status = { ...client.status, state: "disconnected", readiness: "disconnected" };
        client.emitStatus();
        client.hostGoingAway = null;
      };
      const answer = client.connect.getMockImplementation()!;
      const dialing = async () => {
        client.status = { ...client.status, state: "connecting" };
        client.emitStatus();
        await new Promise((resolve) => setTimeout(resolve, 500));
      };
      await manager.connectEnvironment("machine-1");

      // Refused: the link is open again at the first look.
      rest();
      expect(state()).toBe("idle");
      expect(manager.getClient("machine-1")).toBeNull();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(state()).toBe("connected");
      expect(client.connect).toHaveBeenCalledTimes(2);

      // Asleep: a few looks that never read as "connecting", no dial for a
      // read, and none at all after the last look.
      client.connect.mockImplementation(async () => {
        await dialing();
        throw new Error("Host offline");
      });
      rest();
      const seen = new Set<string | undefined>();
      const stop = manager.subscribe(() => seen.add(state()));
      await expect(manager.connectEnvironment("machine-1", { activate: false, background: true }))
        .rejects.toMatchObject({ reason: "asleep" });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      stop();
      expect([...seen]).toEqual(["idle"]);
      await expect(manager.connectEnvironment("machine-1", { activate: false, background: true }))
        .rejects.toMatchObject({ reason: "asleep" });
      expect(client.connect).toHaveBeenCalledTimes(5);

      // A person's connect during the rest reads as one, and ends the looks.
      client.connect.mockImplementation(answer);
      await manager.connectEnvironment("machine-1");
      rest();
      client.connect.mockImplementation(async (envId: string) => {
        await dialing();
        await answer(envId);
      });
      const connecting = manager.connectEnvironment("machine-1");
      await vi.advanceTimersByTimeAsync(100);
      expect(state()).toBe("connecting");
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      await connecting;
      expect(state()).toBe("connected");
      expect(client.connect).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates host health and capability updates while skipping heartbeat-only lastSeenAt pings", async () => {
    const client = new FakeSyncClient();
    const manager = new WebMachineSessionManager(client.asClient(), accountClient);
    manager.replaceEnvironments([environment(1)]);
    await manager.connectEnvironment("machine-1");
    await Promise.resolve();

    let emits = 0;
    const unsubscribe = manager.subscribe(() => {
      emits += 1;
    });
    // Initial synchronous subscribe callback counts as 1.
    expect(emits).toBe(1);

    // Heartbeat-only lastSeenAt change must not re-emit.
    client.status = { ...client.status, lastSeenAt: new Date(Date.now() + 5_000).toISOString() };
    client.emitStatus();
    await Promise.resolve();
    expect(emits).toBe(1);

    // Host update notice mutated on client before emitStatus() MUST emit and surface in connection snapshot.
    client.hostUpdating = { targetVersion: "1.2.3", startedAt: "2026-07-20T00:00:00.000Z", phase: "installing" };
    client.emitStatus();
    await Promise.resolve();
    expect(emits).toBe(2);
    expect(manager.getConnectionSnapshot().connections[0]?.hostUpdating).toMatchObject({ targetVersion: "1.2.3" });

    // Same-length descriptor swap adding `machine.updateAndRestart` MUST emit.
    client.descriptors = [{ action: "lanes.list", scope: "project", policy: { viewerAllowed: true } }];
    client.emitStatus();
    await Promise.resolve();
    expect(emits).toBe(3);
    expect(manager.getConnectionSnapshot().connections[0]?.capabilities?.remoteUpdate).toBe(false);

    client.descriptors = [{ action: "machine.updateAndRestart", scope: "runtime", policy: { viewerAllowed: false } }];
    client.emitStatus();
    await Promise.resolve();
    expect(emits).toBe(4);
    expect(manager.getConnectionSnapshot().connections[0]?.capabilities?.remoteUpdate).toBe(true);

    // Non-sleep hostGoingAway MUST emit.
    client.hostGoingAway = { reason: "restart", at: "2026-07-20T00:00:05.000Z" };
    client.emitStatus();
    await Promise.resolve();
    expect(emits).toBe(5);

    unsubscribe();
  });

  describe("the choice of a Chats machine or a project", () => {
    async function chatsRig() {
      const clients = [new FakeSyncClient(), new FakeSyncClient()];
      const [first, second] = clients;
      const manager = new WebMachineSessionManager(first.asClient(), accountClient, () => second.asClient());
      manager.replaceEnvironments([environment(1), environment(2)]);
      const federated = createFederatedWebAdapter({
        manager,
        accountClient,
        accountKey: "chats-choice",
        fallbackClient: first.asClient(),
      });
      const pick = (targetId: string) => federated.activateChats(
        async (choice) => (await manager.connectEnvironment(targetId, { choice })).targetId,
      );
      await pick("machine-1");
      /** The second machine's next dial, held until the test answers it. */
      const holdDial = () => {
        const dial = deferred();
        const connect = second.connect.getMockImplementation()!;
        second.connect.mockImplementationOnce(async (envId) => { await dial.promise; await connect(envId); });
        return dial;
      };
      const shown = () => [federated.getSelectedChatsTargetId(), manager.getActiveTargetId()];
      return { manager, federated, second, pick, holdDial, shown };
    }

    it("stays with the newest one, whatever order the connects end in", async () => {
      const { manager, federated, pick, holdDial, shown } = await chatsRig();

      // Back to the connected machine before the slow one answers.
      const slow = holdDial();
      const replaced = pick("machine-2");
      await expect(federated.activateChats("machine-1")).resolves.toBe(true);
      slow.resolve();
      await expect(replaced).resolves.toBe(false);
      expect(shown()).toEqual(["machine-1", "machine-1"]);

      // The newest choice reports its own failure and leaves the screen's machine active.
      await manager.park("machine-2");
      const failing = holdDial();
      const failed = pick("machine-2");
      failing.reject(new Error("unreachable"));
      await expect(failed).rejects.toThrow("unreachable");
      expect(shown()).toEqual(["machine-1", "machine-1"]);

      // A connect that ends after the account's workspace closed binds nothing.
      const late = holdDial();
      const closed = pick("machine-2");
      federated.dispose();
      const protect = vi.spyOn(manager, "setProtectedTargetId");
      late.resolve();
      await expect(closed).resolves.toBe(false);
      expect(protect).not.toHaveBeenCalled();
    });

    it.each([
      ["Home", (rig: Awaited<ReturnType<typeof chatsRig>>) => rig.federated.activateHub()],
      ["the end of the account's session", () => sessionCleared.forEach((listener) => listener())],
    ])("never makes a machine active, or the one to dial at the next load, after %s replaced it", async (_name, replace) => {
      const rig = await chatsRig();
      const { manager, federated, second, pick, holdDial } = rig;
      const remembered = manager.getLastActiveMachineKey();
      const dial = holdDial();
      const replaced = pick("machine-2");
      await vi.waitFor(() => expect(second.connect).toHaveBeenCalled());
      replace(rig);
      dial.resolve();
      await expect(replaced).resolves.toBe(false);
      expect(federated.getSelectedChatsTargetId()).toBe("machine-1");
      expect(manager.getActiveTargetId()).toBe("machine-1");
      expect(manager.getLastActiveMachineKey()).toBe(remembered);
    });

    it.each([
      ["Home", (rig: Awaited<ReturnType<typeof chatsRig>>) => rig.federated.activateHub()],
      ["Cancel", (rig: Awaited<ReturnType<typeof chatsRig>>) => rig.federated.ade.remoteRuntime.cancelOpen!()],
      ["the end of the account's session", () => sessionCleared.forEach((listener) => listener())],
    ])("a project open that %s replaced switches no host project after its dial, and never takes the focus", async (_name, replace) => {
      const rig = await chatsRig();
      const { manager, federated, second, holdDial } = rig;
      const remembered = manager.getLastActiveMachineKey();
      const focus = () => [manager.getActiveTargetId(), manager.getLastActiveMachineKey(), federated.getActiveBinding()];

      const dial = holdDial();
      const replaced = federated.openProject("machine-2", "alternate-machine-2");
      await vi.waitFor(() => expect(second.connect).toHaveBeenCalled());
      replace(rig);
      dial.resolve();
      await expect(replaced).resolves.toMatchObject({ projectId: "alternate-machine-2" });
      expect(second.switchProject).not.toHaveBeenCalled();
      expect(focus()).toEqual(["machine-1", remembered, null]);
      expect(manager.getSession("machine-2")).toMatchObject({ state: "live", activeProjectId: "project-machine-2" });

      // A switch already sent to the host ends there, and still takes no focus.
      const sent = deferred();
      const answer = second.switchProject.getMockImplementation()!;
      second.switchProject.mockImplementationOnce(async (projectId) => { await sent.promise; return await answer(projectId); });
      const late = federated.openProject("machine-2", "alternate-machine-2");
      await vi.waitFor(() => expect(second.switchProject).toHaveBeenCalledTimes(1));
      replace(rig);
      sent.resolve();
      await late;
      expect(focus()).toEqual(["machine-1", remembered, null]);
      expect(manager.getSession("machine-2")?.activeProjectId).toBe("alternate-machine-2");
      expect(second.disconnect).not.toHaveBeenCalled();

      // The one that still counts takes both.
      await federated.openProject("machine-2", "project-machine-2");
      expect(second.switchProject).toHaveBeenLastCalledWith("project-machine-2");
      expect(manager.getActiveTargetId()).toBe("machine-2");
      expect(federated.getActiveBinding()?.projectId).toBe("project-machine-2");
    });

    it("a project open that was replaced before it started keeps a Disconnect pressed meanwhile", async () => {
      const { manager, second } = await chatsRig();
      await manager.disconnectByUser("machine-2");
      await expect(manager.openProject("machine-2", "project-machine-2", { choice: { isCurrent: () => false } })).rejects.toThrow();
      expect(second.connect).not.toHaveBeenCalled();
      await expect(manager.connectEnvironment("machine-2", { background: true })).rejects.toThrow("You disconnected this computer");
    });

    it("keeps the repair prompt of a machine that reports it while it connects", async () => {
      const { manager, second, pick } = await chatsRig();
      const connect = second.connect.getMockImplementation()!;
      second.connect.mockImplementationOnce(async (envId) => {
        applyProjectHostHello(conflictSnapshot, second.asClient());
        await connect(envId);
      });
      await pick("machine-2");
      expect(getProjectHostRecoveryState().phase).toBe("takeover");
      expect(manager.getActiveTargetId()).toBe("machine-2");
    });

    it.each([true, false])("moves to a connected machine while its projects still load, and keeps it when that read fails (background: %s)", async (background) => {
      const { manager, federated, second, shown } = await chatsRig();
      const catalog = deferred();
      second.getProjectCatalog.mockImplementationOnce(async () => {
        await catalog.promise;
        return { projects: [] };
      });
      const connecting = manager.connectEnvironment("machine-2", { background });
      await vi.waitFor(() => expect(manager.getSession("machine-2")?.state).toBe("live"));

      await expect(federated.activateChats("machine-2")).resolves.toBe(true);
      expect(shown()).toEqual(["machine-2", "machine-2"]);

      catalog.reject(new Error("catalog read failed"));
      await expect(connecting).rejects.toThrow("catalog read failed");
      expect(shown()).toEqual(["machine-2", "machine-2"]);
      expect(manager.getSession("machine-2")?.state).toBe("live");
      expect(second.disconnect).not.toHaveBeenCalled();

      // The next connect reads the projects that the failed read did not bring.
      expect((await manager.connectEnvironment("machine-2")).projects).toHaveLength(2);
    });

    it("keeps connectedAt stable across live tab switches and reports isLiveProjectReady accurately", async () => {
      const { manager, second } = await chatsRig();
      await manager.connectEnvironment("machine-2");
      const snap1 = manager.getConnectionSnapshot();
      const m1ConnectedAt = snap1.connections.find((c) => c.target.id === "machine-1")?.connectedAt;
      const m2ConnectedAt = snap1.connections.find((c) => c.target.id === "machine-2")?.connectedAt;
      expect(typeof m1ConnectedAt).toBe("number");
      expect(typeof m2ConnectedAt).toBe("number");
      expect(manager.isLiveProjectReady("machine-2", "project-machine-2")?.id).toBe("project-machine-2");
      expect(manager.isLiveProjectReady("machine-2", "alternate-machine-2")).toBeNull();

      // Switching between already-live sessions touches lastUsedAt without changing connectedAt.
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue((m1ConnectedAt ?? 0) + 5_000);
      try {
        expect(manager.activateLiveSession("machine-2")).toBe(true);
        nowSpy.mockReturnValue((m1ConnectedAt ?? 0) + 10_000);
        expect(manager.activateLiveSession("machine-1")).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
      const snap2 = manager.getConnectionSnapshot();
      expect(snap2.connections.find((c) => c.target.id === "machine-1")?.connectedAt).toBe(m1ConnectedAt);
      expect(snap2.connections.find((c) => c.target.id === "machine-2")?.connectedAt).toBe(m2ConnectedAt);

      // While a project switch is in flight on machine-2, isLiveProjectReady refuses the fast path.
      const gate = deferred();
      const origSwitch = second.switchProject.getMockImplementation()!;
      second.switchProject.mockImplementationOnce(async (projectId: string) => {
        await gate.promise;
        return await origSwitch(projectId);
      });
      const switching = manager.openProject("machine-2", "alternate-machine-2");
      await vi.waitFor(() => expect(second.switchProject).toHaveBeenCalledTimes(1));
      expect(manager.isLiveProjectReady("machine-2", "project-machine-2")).toBeNull();
      expect(manager.isLiveProjectReady("machine-2", "alternate-machine-2")).toBeNull();
      gate.resolve();
      await switching;
      expect(manager.isLiveProjectReady("machine-2", "alternate-machine-2")?.id).toBe("alternate-machine-2");
    });
  });
});

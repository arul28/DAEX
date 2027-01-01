import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttachmentUploadRegistry } from "../../../../../ade-cli/src/services/sync/attachmentUploadService";
import { MAX_CHAT_ATTACHMENT_BYTES } from "../../../shared/chatAttachmentLimits";
import { projectAttachmentsDir } from "../../../shared/chatAttachmentStagingFs";
import {
  getAdeActionDomainServices,
  isAllowedAdeAction,
} from "../adeActions/registry";
import type {
  RemoteRuntimeConnectResult,
  RemoteRuntimeTarget,
} from "../../../shared/types/remoteRuntime";
import { RemoteRuntimeConnectError } from "../../../shared/types/remoteRuntime";
import {
  buildPairingQrPayload,
  encodePairingQrUrl,
} from "../../../shared/pairingQr";
import type { WokeForUse } from "../../../shared/wokenMachine";
import type { RemoteConnectionPool } from "./remoteConnectionPool";
import {
  automaticReconnectBackoffMs,
  RemoteConnectionService,
} from "./remoteConnectionService";
import type { RemoteTargetRegistry } from "./remoteTargetRegistry";
import { RemoteLinkSilentError } from "./remoteLinkLiveness";
import {
  PairedRuntimeRelayAuthRequiredError,
  PairedRuntimeSshTrustRequiredError,
  PairedRuntimeTransportUnavailableError,
  PairedRuntimeSupersededError,
  RemoteActionOutcomeUnknownError,
  RemoteConnectBackoffError,
} from "./pairedRuntimeErrors";

const getSshHostKeyTrustForTargetMock = vi.hoisted(() => vi.fn());
const trustSshHostKeyForTargetMock = vi.hoisted(() => vi.fn());

const forwardSignalToSentryMock = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/sentry/logBridge", async (actual) => ({
  ...(await actual<object>()),
  forwardSignalToSentry: forwardSignalToSentryMock,
}));

vi.mock("./sshTransport", () => ({
  getSshHostKeyTrustForTarget: getSshHostKeyTrustForTargetMock,
  trustSshHostKeyForTarget: trustSshHostKeyForTargetMock,
}));

function target(
  id: string,
  lastConnectedAt: number | null,
): RemoteRuntimeTarget {
  return {
    id,
    name: id,
    hostname: `${id}.example.test`,
    sshUser: "ade",
    port: 22,
    sshKeyPath: null,
    lastSeenArch: null,
    runtimeBinaryVersion: null,
    lastConnectedAt,
    autoConnect: lastConnectedAt != null,
  };
}

/** The pool's connect-state queries, for pool mocks that do not model them. */
/**
 * In-memory stand-in for the paired-machine store. Every service in this file
 * gets one: the default store is the developer's live
 * ~/.ade/secrets/desktop-paired-machines.json when ADE_HOME is unset (a run
 * from the repo root skips src/test/setup.ts), and pruneAccountOwned once
 * wiped real pairings that way.
 */
function pairedStoreStub() {
  return {
    get: vi.fn(() => null),
    getForReference: vi.fn(() => null),
    save: vi.fn((credentials: unknown) => credentials),
    remove: vi.fn(() => false),
    pruneAccountOwned: vi.fn(() => []),
    forgetEndpoint: vi.fn(() => false),
    markEndpointsDiscovered: vi.fn(() => null),
  } as never;
}

function poolConnectStateStubs() {
  return {
    hasEntry: () => false,
    forgetResults: () => {},
    lastInboundAt: () => null,
    // The pool runs one link check at a time; a fake runs each one it is given.
    shareLinkCheck: (_targetId: string, start: () => Promise<unknown>) => ({ check: start(), started: true, current: () => true }),
    pingOpenLink: async () => ({ pong: true }),
    needsUserAction: () => false,
    isLastConnectFailure: () => false,
    clearConnectFailure: () => {},
    clearRetryConnectFailure: () => {},
    assertConnectNotBackingOff: () => {},
  };
}

function connectResult(
  target: RemoteRuntimeTarget,
): RemoteRuntimeConnectResult {
  return {
    target,
    arch: "darwin-arm64",
    version: "1.0.0",
    projects: [],
    capabilities: {
      projects: true,
      machineProjects: {
        browseDirectories: true,
        getDetail: true,
        getWorkSummary: true,
        getDefaultParentDir: true,
        create: true,
        clone: true,
        listMyGitHubRepos: true,
      },
    },
  };
}

describe("RemoteConnectionService", () => {
  beforeEach(() => {
    getSshHostKeyTrustForTargetMock.mockReset();
    trustSshHostKeyForTargetMock.mockReset();
    forwardSignalToSentryMock.mockClear();
  });

  it("does not send a Relay PIN pairing request while signed out", async () => {
    const registry = {
      list: vi.fn(() => []),
      get: vi.fn(() => null),
      save: vi.fn(),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = {
      pairWithMachine: vi.fn(),
    };
    const service = new RemoteConnectionService(
      registry,
      pool,
      { getAccountRelayProof: vi.fn(async () => null) },
      pairedStore as any,
    );
    const input = encodePairingQrUrl(buildPairingQrPayload({
      connectInfo: {
        hostIdentity: {
          deviceId: "relay-host",
          siteId: "relay-host-site",
          name: "Relay host",
          platform: "macOS",
          deviceType: "desktop",
        },
        port: 8787,
        addressCandidates: [],
      },
      relayUrl: "wss://relay.example/connect/machine-1",
    }));

    await expect(service.pairWithMachine({
      input,
      pin: "123456",
      deviceName: "Laptop",
    })).rejects.toBeInstanceOf(PairedRuntimeRelayAuthRequiredError);
    expect(pairedStore.pairWithMachine).not.toHaveBeenCalled();
  });

  it("sends the ephemeral account proof for Relay PIN pairing and saves it as manual", async () => {
    const savedCredentials = {
      version: 1 as const,
      hostIdentity: {
        deviceId: "relay-host",
        siteId: "relay-host-site",
        name: "Relay host",
        platform: "macOS" as const,
        deviceType: "desktop" as const,
      },
      machineKey: "machine-1",
      accountOwnerUserId: null,
      deviceId: "desktop-device",
      siteId: "desktop-site",
      deviceName: "Laptop",
      secret: "secret",
      dpopPrivateKey: "private",
      dpopPublicKey: "public",
      endpoints: ["wss://relay.example/connect/machine-1"],
      relayUrl: "wss://relay.example/connect/machine-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const registry = {
      list: vi.fn(() => []),
      get: vi.fn(() => null),
      save: vi.fn((input) => ({
        id: "relay-target",
        ...input,
        lastSeenArch: null,
        runtimeBinaryVersion: null,
        lastConnectedAt: null,
      })),
      removeAll: vi.fn(() => []),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = {
      pairWithMachine: vi.fn(async () => savedCredentials),
      save: vi.fn((value) => value),
      remove: vi.fn(),
      removeAll: vi.fn(() => []),
    };
    const service = new RemoteConnectionService(
      registry,
      pool,
      { getAccountRelayProof: vi.fn(async () => ({ userId: "user-1", token: "short-lived" })) },
      pairedStore as any,
    );
    const input = encodePairingQrUrl(buildPairingQrPayload({
      connectInfo: {
        hostIdentity: savedCredentials.hostIdentity,
        port: 8787,
        addressCandidates: [],
      },
      relayUrl: savedCredentials.relayUrl,
    }));

    await expect(service.pairWithMachine({
      input,
      pin: "123456",
      deviceName: "Laptop",
    })).resolves.toEqual({ targetId: "relay-target" });
    expect(pairedStore.pairWithMachine).toHaveBeenCalledWith(
      "wss://relay.example/connect/machine-1",
      "123456",
      "Laptop",
      expect.objectContaining({ relayAccountToken: "short-lived" }),
    );
    expect(registry.save).toHaveBeenCalledWith(expect.objectContaining({
      accountOwnerUserId: null,
    }));

    // A sign-out that lands while a pairing waits on the machine: the pairing
    // saves no machine and takes back the credentials the store just wrote.
    let finishPairing!: (value: typeof savedCredentials) => void;
    pairedStore.pairWithMachine.mockImplementationOnce(() => new Promise<typeof savedCredentials>((resolve) => { finishPairing = resolve; }));
    const pairing = service.pairWithMachine({ input, pin: "123456", deviceName: "Laptop" });
    await vi.waitFor(() => expect(pairedStore.pairWithMachine).toHaveBeenCalledTimes(2));
    service.reconcileAccountOwnership(null, { signedOut: true });
    finishPairing(savedCredentials);
    await expect(pairing).rejects.toThrow("signed out while pairing");
    expect(pairedStore.remove).toHaveBeenCalledWith("relay-host");
    expect(registry.save).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "records a sighting taken after the route's last failure, even inside the refresh window",
      lastDiscoveredAgoMs: 40_000,
      lastFailedAgoMs: 20_000,
      recorded: true,
    },
    {
      name: "skips a sighting that already post-dates the failure and is inside the refresh window",
      lastDiscoveredAgoMs: 20_000,
      lastFailedAgoMs: 40_000,
      recorded: false,
    },
  ])("$name", ({ lastDiscoveredAgoMs, lastFailedAgoMs, recorded }) => {
    const now = Date.now();
    const endpoints = [
      "ws://192.168.1.20:8787/",
      "ws://100.70.0.2:8787/",
      "ws://studio.local:8787/",
    ];
    const markEndpointsDiscovered = vi.fn();
    const pairedStore = {
      get: vi.fn(() => ({
        hostIdentity: { deviceId: "host-1" },
        endpoints,
        endpointStates: endpoints.map((endpoint) => ({
          endpoint,
          lastSucceededAt: null,
          lastDiscoveredAt: now - lastDiscoveredAgoMs,
          lastFailedAt: now - lastFailedAgoMs,
          consecutiveFailures: 2,
        })),
      })),
      markEndpointsDiscovered,
    };
    const pool = {
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(
      { list: vi.fn(() => []) } as unknown as RemoteTargetRegistry,
      pool,
      {},
      pairedStore as any,
    );

    service.rememberDiscoveredMachines([{
      id: "host-1::service",
      serviceName: "ADE Sync Studio",
      machineName: "Studio",
      hostIdentity: "host-1",
      hostName: "studio.local",
      port: 8787,
      addresses: ["192.168.1.20", "100.70.0.2"],
      primaryRoute: "192.168.1.20",
      tailscaleAddress: "100.70.0.2",
      runtimeKind: "brain",
      runtimeVersion: "1.0.0",
      connectable: true,
      projectIds: [],
      projectCount: 0,
      lastSeenAt: 1,
    }], now);

    if (recorded) {
      expect(markEndpointsDiscovered).toHaveBeenCalledWith("host-1", endpoints, now);
    } else {
      expect(markEndpointsDiscovered).not.toHaveBeenCalled();
    }
  });

  it("requires explicit reconnection after another client takes the machine", async () => {
    // Two ADEs sharing this computer's pairing each reconnected the moment the
    // host closed them with "Superseded by a newer connection", and took the
    // MacBook from each other every few seconds (2026-09-23).
    const remote = target("studio", 1);
    const registry = {
      list: vi.fn(() => [remote]),
      get: vi.fn((id: string) => id === remote.id ? remote : null),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({ ...remote, ...patch })),
    } as unknown as RemoteTargetRegistry;
    let evicted: ((targetId: string, error: Error) => void) | null = null;
    const pool = {
      connect: vi.fn(async () => connectResult(remote)),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn((listener: (targetId: string, error: Error) => void) => {
        evicted = listener;
        return () => {};
      }),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    vi.useFakeTimers();
    try {
      const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
      await service.connect(remote.id, { explicit: true });

      evicted!(remote.id, new Error("Remote ADE service connection closed.", { cause: new PairedRuntimeSupersededError() }));

      const status = service.snapshot().connections[0]!;
      expect(status.state).toBe("error");
      expect(status.recovery).toBe("held_elsewhere");
      // The person has to know which machine is held elsewhere.
      expect(status.lastError).toContain(remote.name);
      // Well past every reconnect and host-return window: nothing reconnects on its own.
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(pool.connect).toHaveBeenCalledTimes(1);
      await expect(service.connect(remote.id)).rejects.toThrow(/manually disconnected/);
      expect(pool.connect).toHaveBeenCalledTimes(1);
      // Nothing was written to the saved machine: the hold lives in memory only.
      expect(registry.update).not.toHaveBeenCalledWith(remote.id, expect.objectContaining({ manuallyDisconnectedAt: expect.any(Number) }));

      await service.connect(remote.id, { explicit: true });
      expect(pool.connect).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes paired fallback SSH trust only after connect fails and clears it after trust", async () => {
    const remote: RemoteRuntimeTarget = {
      ...target("paired-trust", null),
      transport: "paired",
      pairedMachine: { hostIdentity: "host-1", machineKey: "machine-1" },
      routes: [{
        hostname: "studio.local",
        port: 22,
        source: "bonjour",
        lastSucceededAt: null,
      }],
    };
    const trustStatus = {
      state: "needs_trust" as const,
      targetId: remote.id,
      host: "studio.local",
      port: 22,
      route: remote.routes![0]!,
      keyType: "ssh-ed25519",
      fingerprintSha256: "SHA256:paired-fallback",
      knownHostsPath: "/home/test/.ssh/known_hosts",
    };
    const registry = {
      list: vi.fn(() => [remote]),
      get: vi.fn((id: string) => id === remote.id ? remote : null),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async () => {
        throw new PairedRuntimeSshTrustRequiredError(trustStatus);
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const credentials = { hostIdentity: { deviceId: "host-1" } };
    const pairedStore = {
      get: vi.fn(() => credentials),
      getForReference: vi.fn(() => credentials),
    };
    trustSshHostKeyForTargetMock.mockResolvedValue({
      trusted: true,
      identity: trustStatus,
    });
    const service = new RemoteConnectionService(registry, pool, {}, pairedStore as any);

    await expect(service.getSshHostKeyTrust(remote.id)).resolves.toEqual({ state: "trusted" });
    expect(getSshHostKeyTrustForTargetMock).not.toHaveBeenCalled();

    await expect(service.connect(remote.id, { explicit: true })).rejects.toBeInstanceOf(
      PairedRuntimeSshTrustRequiredError,
    );
    await expect(service.getSshHostKeyTrust(remote.id)).resolves.toEqual(trustStatus);

    await service.trustSshHostKey(remote.id, trustStatus.fingerprintSha256);
    expect(trustSshHostKeyForTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        hostname: "studio.local",
        routes: [trustStatus.route],
      }),
      trustStatus.fingerprintSha256,
    );
    await expect(service.getSshHostKeyTrust(remote.id)).resolves.toEqual({ state: "trusted" });
  });

  it("forgets paired credentials when removing a paired target", () => {
    const remote: RemoteRuntimeTarget = {
      ...target("paired-remove", null),
      transport: "paired",
      pairedMachine: { hostIdentity: "host-1", machineKey: "machine-1" },
    };
    const credentials = { hostIdentity: { deviceId: "host-1" } };
    const registry = {
      list: vi.fn(() => []),
      get: vi.fn((id: string) => id === remote.id ? remote : null),
      remove: vi.fn(() => true),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = {
      getForReference: vi.fn(() => credentials),
      remove: vi.fn(() => true),
    };
    const service = new RemoteConnectionService(registry, pool, {}, pairedStore as any);

    expect(service.removeTarget(remote.id)).toBe(true);
    expect(pairedStore.getForReference).toHaveBeenCalledWith(remote.pairedMachine);
    expect(pairedStore.remove).toHaveBeenCalledWith("host-1");
  });

  it("only autoconnects targets that have connected successfully before", async () => {
    const neverConnected = target("never-connected", null);
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [neverConnected, previouslyConnected]),
      get: vi.fn((id: string) =>
        id === neverConnected.id
          ? neverConnected
          : id === previouslyConnected.id
            ? previouslyConnected
            : null,
      ),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) =>
        connectResult(target),
      ),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    service.startAutoconnect();
    await Promise.resolve();
    service.stopAutoconnect();

    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.connect).toHaveBeenCalledWith(previouslyConnected, { initiatedBy: "background" });
  });

  it("keeps redialing a machine nothing answered, and stops for a rejected pairing until the person connects", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const saved = target("saved-machine", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [saved]),
      get: vi.fn((id: string) => (id === saved.id ? saved : null)),
    } as unknown as RemoteTargetRegistry;
    let failure: Error | null = new RemoteRuntimeConnectError({
      kind: "unreachable",
      failure: "unreachable",
      message: "Nothing answered at saved-machine.example.test.",
    });
    const pool = {
      connect: vi.fn(async (t: RemoteRuntimeTarget) => {
        if (failure) throw failure;
        return connectResult(t);
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    const status = () => service.snapshot().connections[0];

    try {
      service.startAutoconnect();
      await vi.waitFor(() => expect(pool.connect).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(status()?.state).toBe("error"));
      // Nothing answered: no redial fixes it yet, but the person's link may,
      // so the automatic redials keep going and the windows say so.
      expect(status()?.recovery).toBe("reconnecting");

      // Its backoff comes due and the maintenance pass dials again.
      vi.setSystemTime(Date.now() + automaticReconnectBackoffMs(1));
      service.probeSavedConnections();
      await vi.waitFor(() => expect(vi.mocked(pool.connect).mock.calls.length).toBeGreaterThan(1));

      // The machine now rejects this device's pairing: no redial fixes that.
      failure = new RemoteRuntimeConnectError({
        kind: "generic",
        failure: "pairing",
        message: "This machine rejected this device's pairing.",
      });
      const beforeRejection = vi.mocked(pool.connect).mock.calls.length;
      vi.setSystemTime(Date.now() + automaticReconnectBackoffMs(9));
      service.probeSavedConnections();
      await vi.waitFor(() => expect(vi.mocked(pool.connect).mock.calls.length).toBe(beforeRejection + 1));
      await vi.waitFor(() => expect(status()?.recovery ?? null).toBeNull());
      expect(status()?.lastErrorInfo?.failure).toBe("pairing");

      // Twenty maintenance passes over ten minutes: nothing dials the machine.
      for (let pass = 0; pass < 20; pass += 1) {
        vi.setSystemTime(Date.now() + 30_000);
        service.probeSavedConnections();
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(vi.mocked(pool.connect).mock.calls.length).toBe(beforeRejection + 1);

      // Calls pinned to the machine, a window's background connect and an
      // implicit connect say why without dialing it either.
      const callMachineForTarget = vi.fn(async () => ({}));
      (pool as unknown as { callMachineForTarget: typeof callMachineForTarget }).callMachineForTarget = callMachineForTarget;
      for (const attempt of [
        () => service.callMachineMethod(saved.id, "ping"),
        () => service.connect(saved.id, { explicit: true, background: true }),
        () => service.connect(saved.id),
      ]) {
        await expect(attempt()).rejects.toBeInstanceOf(RemoteConnectBackoffError);
      }
      expect(callMachineForTarget).not.toHaveBeenCalled();
      expect(vi.mocked(pool.connect).mock.calls.length).toBe(beforeRejection + 1);
      expect(status()?.lastErrorInfo?.failure).toBe("pairing");

      // The person presses Connect: it dials now, and the machine answers.
      failure = null;
      await service.connect(saved.id, { explicit: true });
      expect(vi.mocked(pool.connect).mock.calls.length).toBe(beforeRejection + 2);
      expect(status()?.state).toBe("connected");
    } finally {
      service.stopAutoconnect();
      service.stopHostReturnWatches();
      vi.useRealTimers();
    }
  });

  it("ends a slow connect's \"connecting\" as still trying, for the newest attempt only, with one dial and a late success", async () => {
    vi.useFakeTimers();
    const computer = target("slow-computer", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [computer]),
      get: vi.fn((id: string) => (id === computer.id ? computer : null)),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (t: RemoteRuntimeTarget) => connectResult(t)),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    // Each person's Connect waits on a cloud wake that answers only when the test says so.
    const wakes: Array<(woke: boolean) => void> = [];
    const wakeForUse = vi.fn(() => new Promise<boolean>((resolve) => wakes.push(resolve)));
    const service = new RemoteConnectionService(registry, pool, { wakeForUse }, pairedStoreStub());
    const status = () => service.snapshot().connections[0];

    try {
      const first = service.connect(computer.id, { explicit: true });
      await vi.advanceTimersByTimeAsync(100_000);
      // Connect pressed again: this attempt supersedes the first, whose deadline must not end it.
      const second = service.connect(computer.id, { explicit: true });
      await vi.advanceTimersByTimeAsync(100_000);
      expect(status()?.state).toBe("connecting");

      // The newest attempt's deadline: the windows stop reading "connecting", told the dial goes on.
      await vi.advanceTimersByTimeAsync(100_000);
      expect(status()?.state).toBe("error");
      expect(status()?.recovery ?? null).toBeNull();
      expect(status()?.lastError).toMatch(/taking longer than expected.*still trying/i);

      // The maintenance does not skip an errored machine: it joins the dial in flight.
      service.probeSavedConnections();
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.connect).not.toHaveBeenCalled();
      expect(status()?.state).toBe("error");

      // The wakes land: the status turns connected with nobody pressing anything.
      for (const wake of wakes) wake(true);
      await Promise.all([first, second]);
      expect(status()?.state).toBe("connected");
      expect(status()?.lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    // A Mac this Connect starts: its start request alone can take minutes, and
    // "connecting" holds through that and the Mac's own wait. A Mac that never
    // answers still ends in its real failure, not in "still trying".
    vi.useFakeTimers();
    const mac = target("cloud-mac", 1_700_000_000);
    const macRegistry = {
      list: vi.fn(() => [mac]),
      get: vi.fn((id: string) => (id === mac.id ? mac : null)),
    } as unknown as RemoteTargetRegistry;
    let macUp = false;
    const macPool = {
      connect: vi.fn(async (t: RemoteRuntimeTarget) => {
        if (!macUp) throw new PairedRuntimeTransportUnavailableError("Can't reach cloud-mac.");
        return connectResult(t);
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    // The start request goes out (the hook says it starts a Mac) and answers 160 s later.
    const macWake = vi.fn(async (_t: RemoteRuntimeTarget, use?: { onStarting?: (start: { mac: boolean }) => void }) => {
      use?.onStarting?.({ mac: true });
      await new Promise((resolve) => setTimeout(resolve, 160_000));
      return { mac: true } as const;
    });
    const macService = new RemoteConnectionService(macRegistry, macPool, { wakeForUse: macWake });
    const macStatus = () => macService.snapshot().connections[0];
    try {
      const up = macService.connect(mac.id, { explicit: true });
      await vi.advanceTimersByTimeAsync(160_000 + 3 * 60_000);
      expect(macStatus()?.state).toBe("connecting");
      expect(macStatus()?.lastError ?? null).toBeNull();
      macUp = true;
      await vi.advanceTimersByTimeAsync(2_000);
      await up;
      expect(macStatus()?.state).toBe("connected");

      macUp = false;
      const failed = expect(macService.connect(mac.id, { explicit: true })).rejects.toThrow(/didn't answer within 6 minutes/);
      await vi.advanceTimersByTimeAsync(160_000 + 6 * 60_000 + 5_000);
      await failed;
      expect(macStatus()?.state).toBe("error");
      expect(macStatus()?.lastError).toMatch(/didn't answer within 6 minutes/);
    } finally {
      vi.useRealTimers();
    }

    // A redial of a machine the maintenance brings back ("reconnecting") keeps saying so past the deadline.
    vi.useFakeTimers();
    const saved = target("redialed-machine", 1_700_000_000);
    const savedRegistry = {
      list: vi.fn(() => [saved]),
      get: vi.fn((id: string) => (id === saved.id ? saved : null)),
    } as unknown as RemoteTargetRegistry;
    let answer: ((result: RemoteRuntimeConnectResult) => void) | null = null;
    const redialPool = {
      connect: vi.fn(async (t: RemoteRuntimeTarget) => {
        if (vi.mocked(redialPool.connect).mock.calls.length === 1) {
          throw new RemoteRuntimeConnectError({ kind: "unreachable", failure: "unreachable", message: "Nothing answered." });
        }
        return await new Promise<RemoteRuntimeConnectResult>((resolve) => {
          answer = resolve;
        }).then(() => connectResult(t));
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const redialService = new RemoteConnectionService(savedRegistry, redialPool, {}, pairedStoreStub());
    const redialStatus = () => redialService.snapshot().connections[0];
    try {
      redialService.startAutoconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(redialStatus()?.recovery).toBe("reconnecting");
      // The maintenance redials once its backoff is due, and that dial hangs.
      for (let pass = 0; pass < 40 && vi.mocked(redialPool.connect).mock.calls.length < 2; pass += 1) {
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(redialStatus()?.state).toBe("connecting");
      await vi.advanceTimersByTimeAsync(200_000);
      expect(redialStatus()?.state).toBe("error");
      expect(redialStatus()?.lastError).toMatch(/still trying/i);
      expect(redialStatus()?.recovery).toBe("reconnecting");
      expect(redialPool.connect).toHaveBeenCalledTimes(2);
      answer!(connectResult(saved));
      await vi.advanceTimersByTimeAsync(0);
      expect(redialStatus()?.state).toBe("connected");
    } finally {
      redialService.stopAutoconnect();
      redialService.stopHostReturnWatches();
      vi.useRealTimers();
    }
  });

  it("redials a machine whose sign-in failed once the signed-in account changes, through the call after the pass too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const saved = target("signin-machine", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [saved]),
      get: vi.fn((id: string) => (id === saved.id ? saved : null)),
      pruneAccountOwned: vi.fn(() => []),
      remove: vi.fn(() => false),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (_t: RemoteRuntimeTarget) => {
        throw new RemoteRuntimeConnectError({
          kind: "generic",
          failure: "authentication",
          message: "Sign in to ADE to reach this machine.",
        });
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let owner: string | null = null;
    const service = new RemoteConnectionService(registry, pool, {
      getAuthorizedAccountOwnerId: vi.fn(async () => owner),
    }, pairedStoreStub());
    const dials = () => vi.mocked(pool.connect).mock.calls.length;
    const pass = async () => {
      vi.setSystemTime(Date.now() + automaticReconnectBackoffMs(9));
      service.probeSavedConnections();
      for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      service.startAutoconnect();
      await vi.waitFor(() => expect(service.snapshot().connections[0]?.lastErrorInfo?.failure).toBe("authentication"));
      await pass();
      await pass();
      expect(dials(), "signed out: no redial").toBe(1);

      // The person signs in: the next pass dials, and so does the call after it.
      owner = "account-1";
      await pass();
      await vi.waitFor(() => expect(dials()).toBe(2));
    } finally {
      service.stopAutoconnect();
      service.stopHostReturnWatches();
      vi.useRealTimers();
    }
  });

  it("reconciles a different account's target, credentials, and live pool entry as one command", () => {
    const accountOwned = {
      ...target("account-owned", 1_700_000_000),
      transport: "paired" as const,
      pairedMachine: { hostIdentity: "owned-host", machineKey: "owned-key" },
      accountOwnerUserId: "account-a",
    };
    const localOwned = {
      ...target("local-owned", 1_700_000_000),
      transport: "paired" as const,
      pairedMachine: { hostIdentity: "local-host", machineKey: "local-key" },
      accountOwnerUserId: null,
    };
    let targets = [accountOwned, localOwned];
    const registry = {
      list: vi.fn(() => targets),
      get: vi.fn((id: string) => targets.find((entry) => entry.id === id) ?? null),
      pruneAccountOwned: vi.fn((owner: string | null) => {
        const removed = targets.filter((entry) => (
          entry.accountOwnerUserId != null && entry.accountOwnerUserId !== owner
        ));
        targets = targets.filter((entry) => !removed.includes(entry));
        return removed;
      }),
      remove: vi.fn((id: string) => {
        const before = targets.length;
        targets = targets.filter((entry) => entry.id !== id);
        return targets.length !== before;
      }),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = {
      pruneAccountOwned: vi.fn(() => [{
        hostIdentity: { deviceId: "owned-host", name: "Owned Host" },
        machineKey: "owned-key",
        accountOwnerUserId: "account-a",
      }]),
    };
    const service = new RemoteConnectionService(registry, pool, {}, pairedStore as any);
    const snapshots: unknown[] = [];
    service.onSnapshotChanged((snapshot) => snapshots.push(snapshot));

    expect(service.reconcileAccountOwnership("account-b")).toEqual({
      removedTargetIds: [accountOwned.id],
      removedCredentialHostIds: ["owned-host"],
      // Detail the prune log needs to name what trust it destroyed.
      removedCredentials: [{
        hostDeviceId: "owned-host",
        hostName: "Owned Host",
        previousOwnerUserId: "account-a",
      }],
      currentOwnerUserId: "account-b",
    });
    expect(pool.disconnect).toHaveBeenCalledWith(accountOwned.id);
    expect(pool.disconnect).not.toHaveBeenCalledWith(localOwned.id);
    expect(targets).toEqual([localOwned]);
    expect(snapshots).toHaveLength(1);
  });

  it("keeps account paired trust for a session that is only gone for now, and forgets it on a real sign-out", () => {
    const accountOwned = {
      ...target("account-owned", null),
      transport: "paired" as const,
      pairedMachine: { hostIdentity: "owned-host", machineKey: "owned-key" },
      accountOwnerUserId: "account-a",
    };
    const registry = {
      list: vi.fn(() => [accountOwned]),
      get: vi.fn(() => accountOwned),
      pruneAccountOwned: vi.fn(() => [accountOwned]),
      removeAll: vi.fn(() => [accountOwned]),
      remove: vi.fn(),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      reconcileAccountRelayOwner: vi.fn(() => [accountOwned.id]),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = { pruneAccountOwned: vi.fn(() => []), removeAll: vi.fn(() => []) };
    const service = new RemoteConnectionService(registry, pool, {}, pairedStore as any);

    expect(service.reconcileAccountOwnership(null)).toEqual({
      removedTargetIds: [],
      removedCredentialHostIds: [],
      removedCredentials: [],
      currentOwnerUserId: null,
    });
    expect(pool.reconcileAccountRelayOwner).toHaveBeenCalledWith(null);
    expect(registry.pruneAccountOwned).not.toHaveBeenCalled();
    expect(registry.removeAll).not.toHaveBeenCalled();
    expect(pairedStore.pruneAccountOwned).not.toHaveBeenCalled();
    expect(pairedStore.removeAll).not.toHaveBeenCalled();
    expect(registry.remove).not.toHaveBeenCalled();

    // A real sign-out leaves this computer no way into any saved machine,
    // however it was added.
    expect(service.reconcileAccountOwnership(null, { signedOut: true }).removedTargetIds)
      .toEqual([accountOwned.id]);
    expect(registry.removeAll).toHaveBeenCalledOnce();
    expect(pairedStore.removeAll).toHaveBeenCalledOnce();
    expect(pool.disconnect).toHaveBeenCalledWith(accountOwned.id);
  });

  it("closes every machine on a real sign-out even when the brain emptied the files first and a write fails", async () => {
    const live = { ...target("pin-paired", 1_700_000_000), transport: "paired" as const };
    let targets = [live];
    const registry = {
      list: vi.fn(() => targets),
      get: vi.fn((id: string) => targets.find((entry) => entry.id === id) ?? null),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({ ...live, ...patch })),
      removeAll: vi.fn((): RemoteRuntimeTarget[] => { throw new Error("disk full"); }),
      remove: vi.fn(),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      reconcileAccountRelayOwner: vi.fn(() => []),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = {
      pruneAccountOwned: vi.fn(() => []),
      removeAll: vi.fn(() => []),
    };
    const service = new RemoteConnectionService(registry, pool, {}, pairedStore as any);
    await service.connect(live.id, { explicit: true });
    expect(service.snapshot().connections.map((entry) => entry.target.id)).toEqual([live.id]);

    // The brain signed out first: the shared target file is already empty.
    targets = [];
    vi.mocked(pool.disconnect).mockClear();
    expect(() => service.reconcileAccountOwnership(null, { signedOut: true })).toThrow("disk full");

    expect(pool.disconnect).toHaveBeenCalledWith(live.id);
    // The target file's failed write never keeps the pairing secrets.
    expect(pairedStore.removeAll).toHaveBeenCalledOnce();
  });

  it("stops a connect whose cancel lands during the account ownership check", async () => {
    const accountOwned = {
      ...target("account-owned-cancel", 1_700_000_000),
      accountOwnerUserId: "account-1",
    };
    const registry = {
      list: vi.fn(() => [accountOwned]),
      get: vi.fn((id: string) => (id === accountOwned.id ? accountOwned : null)),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({
        ...accountOwned,
        ...patch,
      })),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let answerOwnerCheck!: (owner: string) => void;
    const service = new RemoteConnectionService(registry, pool, {
      getAuthorizedAccountOwnerId: vi.fn(
        () => new Promise<string>((resolve) => { answerOwnerCheck = resolve; }),
      ),
    }, pairedStoreStub());

    const pendingConnect = service.connect(accountOwned.id, { explicit: true });
    // Cancel (a manual disconnect) while the ownership check is still out.
    service.disconnect(accountOwned.id, { manual: true });
    answerOwnerCheck("account-1");

    await expect(pendingConnect).rejects.toThrow(
      /disconnected before DAEX finished connecting/i,
    );
    expect(pool.connect).not.toHaveBeenCalled();
    expect(service.snapshot().connections[0]?.state).not.toBe("connecting");
    expect(service.snapshot().connectedCount).toBe(0);
  });

  it("stops a machine call whose machine is removed while the call waits", async () => {
    const accountOwned = {
      ...target("account-owned-call-cancel", 1_700_000_000),
      accountOwnerUserId: "account-1",
    };
    let targets = [accountOwned];
    const registry = {
      list: vi.fn(() => targets),
      get: vi.fn((id: string) => targets.find((entry) => entry.id === id) ?? null),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({
        ...accountOwned,
        ...patch,
      })),
      remove: vi.fn(() => {
        targets = [];
        return true;
      }),
    } as unknown as RemoteTargetRegistry;
    const callMachineForTarget = vi.fn(async () => ({ entries: [] }));
    const pool = {
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(),
      callMachineForTarget,
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let answerOwnerCheck!: (owner: string) => void;
    const service = new RemoteConnectionService(registry, pool, {
      getAuthorizedAccountOwnerId: vi.fn(
        () => new Promise<string>((resolve) => { answerOwnerCheck = resolve; }),
      ),
    }, pairedStoreStub());

    const pendingBrowse = service.browseDirectories(accountOwned.id, {});
    expect(service.removeTarget(accountOwned.id)).toBe(true);
    answerOwnerCheck("account-1");

    await expect(pendingBrowse).rejects.toThrow();
    expect(callMachineForTarget).not.toHaveBeenCalled();
  });

  it("never opens the pool for an unauthorized account-owned target but preserves local autoconnect", async () => {
    const accountOwned = {
      ...target("account-owned", 1_700_000_000),
      accountOwnerUserId: "expired-account",
    };
    const localOwned = {
      ...target("local-owned", 1_700_000_000),
      accountOwnerUserId: null,
    };
    let targets = [accountOwned, localOwned];
    const registry = {
      list: vi.fn(() => targets),
      get: vi.fn((id: string) => targets.find((entry) => entry.id === id) ?? null),
      pruneAccountOwned: vi.fn((owner: string | null) => {
        const removed = targets.filter((entry) => (
          entry.accountOwnerUserId != null && entry.accountOwnerUserId !== owner
        ));
        targets = targets.filter((entry) => !removed.includes(entry));
        return removed;
      }),
      remove: vi.fn(() => false),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const pairedStore = { pruneAccountOwned: vi.fn(() => []) };
    const service = new RemoteConnectionService(
      registry,
      pool,
      { getAuthorizedAccountOwnerId: vi.fn(async () => "different-account") },
      pairedStore as any,
    );

    await expect(service.connect(accountOwned.id, { explicit: true })).rejects.toBeInstanceOf(
      PairedRuntimeRelayAuthRequiredError,
    );
    service.startAutoconnect();
    await Promise.resolve();
    service.stopAutoconnect();

    expect(pool.disconnect).toHaveBeenCalledWith(accountOwned.id);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.connect).toHaveBeenCalledWith(localOwned, { initiatedBy: "background" });
  });

  it("allows a signed-out account-created target to reconnect over device-bound trust", async () => {
    const accountOwned = {
      ...target("account-owned", 1_700_000_000),
      transport: "paired" as const,
      pairedMachine: { hostIdentity: "owned-host", machineKey: "owned-key" },
      accountOwnerUserId: "expired-account",
    };
    const registry = {
      list: vi.fn(() => [accountOwned]),
      get: vi.fn(() => accountOwned),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async () => ({
        ...connectResult(accountOwned),
        route: {
          kind: "lan" as const,
          endpoint: "ws://studio.local:8805/",
        },
      })),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(
      registry,
      pool,
      { getAuthorizedAccountOwnerId: vi.fn(async () => null) }, pairedStoreStub(),
    );

    await expect(service.connect(accountOwned.id)).resolves.toMatchObject({
      route: { kind: "lan" },
    });
    expect(pool.connect).toHaveBeenCalledWith(accountOwned, { initiatedBy: "background" });
  });

  it("keeps auto-connect disabled after a manual Connect succeeds", async () => {
    let persisted = { ...target("saved", 1_700_000_000), autoConnect: false };
    const registry = {
      list: vi.fn(() => [persisted]),
      get: vi.fn(() => persisted),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => {
        persisted = { ...persisted, ...patch };
        return persisted;
      }),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (savedTarget: RemoteRuntimeTarget) =>
        connectResult(savedTarget),
      ),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());

    await expect(
      service.connect(persisted.id, { explicit: true }),
    ).resolves.toMatchObject({ target: { autoConnect: false } });
    expect(persisted.autoConnect).toBe(false);
    expect(registry.update).not.toHaveBeenCalledWith(persisted.id, {
      autoConnect: true,
      manuallyDisconnectedAt: null,
    });
  });

  it("disconnects the pool even when persisting the manual marker fails", () => {
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [previouslyConnected]),
      get: vi.fn((id: string) =>
        id === previouslyConnected.id ? previouslyConnected : null,
      ),
      update: vi.fn(() => {
        throw new Error("disk full");
      }),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());

    expect(() => service.disconnect(previouslyConnected.id, { manual: true }))
      .toThrow(/disk full/i);
    expect(pool.disconnect).toHaveBeenCalledWith(previouslyConnected.id);
    expect(service.snapshot().connections[0]).toMatchObject({
      target: { id: previouslyConnected.id },
      state: "idle",
      lastError: null,
    });
  });

  it("blocks implicit RPC reconnect after manual disconnect until explicit connect", async () => {
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [previouslyConnected]),
      get: vi.fn((id: string) =>
        id === previouslyConnected.id ? previouslyConnected : null,
      ),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({
        ...previouslyConnected,
        ...patch,
      })),
    } as unknown as RemoteTargetRegistry;
    const actionResult = {
      domain: "file",
      action: "read",
      result: { ok: true },
      statusHints: {},
    };
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) =>
        connectResult(target),
      ),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(async () => actionResult),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    service.disconnect(previouslyConnected.id, { manual: true });

    await expect(
      service.callAction(previouslyConnected.id, "project-1", {
        domain: "file",
        action: "read",
      }),
    ).rejects.toThrow(/manually disconnected/i);
    expect(pool.callActionForTarget).not.toHaveBeenCalled();
    // A window's connect that no person asked for (a project tab joining every
    // computer with a copy) leaves the Disconnect standing.
    await expect(
      service.connect(previouslyConnected.id, { explicit: true, background: true }),
    ).rejects.toThrow(/manually disconnected/i);
    expect(pool.connect).not.toHaveBeenCalled();

    await service.connect(previouslyConnected.id, { explicit: true });
    await expect(
      service.callAction(previouslyConnected.id, "project-1", {
        domain: "file",
        action: "read",
      }),
    ).resolves.toEqual(actionResult);

    expect(pool.connect).toHaveBeenCalledWith(previouslyConnected, {
      bypassFailureBackoff: true,
      initiatedBy: "user",
    });
    expect(pool.callActionForTarget).toHaveBeenCalledTimes(1);
  });

  it("lets a development build dial in the background only a machine the person connected in it", async () => {
    const saved = target("saved-elsewhere", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [saved]),
      get: vi.fn((id: string) => (id === saved.id ? saved : null)),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({ ...saved, ...patch })),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(registry, pool, { explicitConnectOnly: true }, pairedStoreStub());

    // A project tab joining every computer with a copy: the installed ADE on
    // this computer keeps its connection.
    await expect(service.connect(saved.id, { explicit: true, background: true }))
      .rejects.toThrow(/only when you press Connect/i);
    expect(pool.connect).not.toHaveBeenCalled();

    await service.connect(saved.id, { explicit: true });
    await service.connect(saved.id, { explicit: true, background: true });
    expect(pool.connect).toHaveBeenLastCalledWith(saved, { bypassFailureBackoff: true, initiatedBy: "background" });
  });

  it("does not publish connected after a manual disconnect during pending connect", async () => {
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [previouslyConnected]),
      get: vi.fn((id: string) =>
        id === previouslyConnected.id ? previouslyConnected : null,
      ),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => ({
        ...previouslyConnected,
        ...patch,
      })),
    } as unknown as RemoteTargetRegistry;
    let resolveConnect!: (result: RemoteRuntimeConnectResult) => void;
    const pool = {
      connect: vi.fn(
        () =>
          new Promise<RemoteRuntimeConnectResult>((resolve) => {
            resolveConnect = resolve;
          }),
      ),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    const pendingConnect = service.connect(previouslyConnected.id, {
      explicit: true,
    });
    await Promise.resolve();
    expect(service.snapshot().connections[0]?.state).toBe("connecting");

    service.disconnect(previouslyConnected.id, { manual: true });
    resolveConnect(connectResult(previouslyConnected));

    await expect(pendingConnect).rejects.toThrow(
      /disconnected before DAEX finished connecting/i,
    );
    expect(service.snapshot().connections[0]).toMatchObject({
      state: "idle",
      lastError: null,
    });
    expect(service.snapshot().connectedCount).toBe(0);
    expect(pool.disconnect).toHaveBeenCalledWith(previouslyConnected.id);
  });

  it("does not autoconnect a persisted manually disconnected target after restart", async () => {
    let persistedTarget: RemoteRuntimeTarget = {
      ...target("previously-connected", 1_700_000_000),
      manuallyDisconnectedAt: 1_700_000_100,
    };
    const registry = {
      list: vi.fn(() => [persistedTarget]),
      get: vi.fn((id: string) =>
        id === persistedTarget.id ? persistedTarget : null,
      ),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => {
        persistedTarget = { ...persistedTarget, ...patch };
        return persistedTarget;
      }),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) =>
        connectResult(target),
      ),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    service.startAutoconnect();
    await Promise.resolve();
    service.stopAutoconnect();

    expect(pool.connect).not.toHaveBeenCalled();
    await expect(
      service.callAction(persistedTarget.id, "project-1", {
        domain: "file",
        action: "read",
      }),
    ).rejects.toThrow(/manually disconnected/i);

    await expect(
      service.connect(persistedTarget.id, { explicit: true }),
    ).resolves.toMatchObject({ target: { manuallyDisconnectedAt: null } });
    expect(registry.update).toHaveBeenCalledWith(persistedTarget.id, {
      autoConnect: true,
      manuallyDisconnectedAt: null,
    });
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it("keeps the persisted manual disconnect marker when explicit reconnect fails", async () => {
    let persistedTarget: RemoteRuntimeTarget = {
      ...target("previously-connected", 1_700_000_000),
      manuallyDisconnectedAt: 1_700_000_100,
    };
    const registry = {
      list: vi.fn(() => [persistedTarget]),
      get: vi.fn((id: string) =>
        id === persistedTarget.id ? persistedTarget : null,
      ),
      update: vi.fn((_id: string, patch: Partial<RemoteRuntimeTarget>) => {
        persistedTarget = { ...persistedTarget, ...patch };
        return persistedTarget;
      }),
    } as unknown as RemoteTargetRegistry;
    const pool = {
      connect: vi.fn(async () => {
        throw new Error("Remote ADE service connection failed.");
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());

    await expect(
      service.connect(persistedTarget.id, { explicit: true }),
    ).rejects.toThrow(/connection failed/i);

    expect(persistedTarget.manuallyDisconnectedAt).toBe(1_700_000_100);
    expect(registry.update).not.toHaveBeenCalledWith(persistedTarget.id, {
      autoConnect: true,
      manuallyDisconnectedAt: null,
    });
    service.startAutoconnect();
    await Promise.resolve();
    service.stopAutoconnect();
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it("allows overlapping connect callers to share a successful pending connection", async () => {
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [previouslyConnected]),
      get: vi.fn((id: string) =>
        id === previouslyConnected.id ? previouslyConnected : null,
      ),
    } as unknown as RemoteTargetRegistry;
    let resolveConnect!: (result: RemoteRuntimeConnectResult) => void;
    const connectPromise = new Promise<RemoteRuntimeConnectResult>((resolve) => {
      resolveConnect = resolve;
    });
    const pool = {
      connect: vi.fn(() => connectPromise),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    const implicitConnect = service.connect(previouslyConnected.id);
    const explicitConnect = service.connect(previouslyConnected.id, {
      explicit: true,
    });
    await Promise.resolve();
    resolveConnect(connectResult(previouslyConnected));

    await expect(
      Promise.all([implicitConnect, explicitConnect]),
    ).resolves.toHaveLength(2);
    expect(service.snapshot().connections[0]).toMatchObject({
      state: "connected",
      lastError: null,
    });
    expect(service.snapshot().connectedCount).toBe(1);
  });

  it.each([
    ["a failed connection", "Remote ADE service connection failed."],
    [
      "a normalized SSH handshake failure",
      "SSH server at studio.local:22 closed the connection before ADE could finish the SSH handshake.",
    ],
  ])("waits out the backoff after %s, then retries for good", async (_label, message) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const previouslyConnected = target("previously-connected", 1_700_000_000);
      const registry = {
        list: vi.fn(() => [previouslyConnected]),
        get: vi.fn((id: string) =>
          id === previouslyConnected.id ? previouslyConnected : null,
        ),
      } as unknown as RemoteTargetRegistry;
      let failConnect = true;
      const pool = {
        connect: vi.fn(async (target: RemoteRuntimeTarget) => {
          if (failConnect) throw new Error(message);
          return connectResult(target);
        }),
        disconnect: vi.fn(),
        callActionForTarget: vi.fn(),
        onHostStorageWait: vi.fn(() => () => {}),
        onHostUpdatingChange: vi.fn(() => () => {}),
        onEntryConnected: vi.fn(() => () => {}),
        onDialFailed: vi.fn(() => () => {}),
        onEntryEvicted: vi.fn(() => () => {}),
        ...poolConnectStateStubs(),
      } as unknown as RemoteConnectionPool;

      const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        await expect(service.connect(previouslyConnected.id)).rejects.toThrow(message);
        expect(pool.connect).toHaveBeenCalledTimes(attempt);
        // Inside the wait an implicit attempt is refused without dialing, and
        // the status keeps the real failure.
        await expect(service.connect(previouslyConnected.id)).rejects.toThrow(
          /failed recently/i,
        );
        expect(pool.connect).toHaveBeenCalledTimes(attempt);
        expect(service.snapshot().connections[0]?.lastError).toBe(message);
        vi.setSystemTime(Date.now() + automaticReconnectBackoffMs(attempt));
      }

      // Explicit Connect never waits.
      await expect(service.connect(previouslyConnected.id)).rejects.toThrow(message);
      await expect(
        service.connect(previouslyConnected.id, { explicit: true }),
      ).rejects.toThrow(message);
      expect(pool.connect).toHaveBeenCalledTimes(12);
      failConnect = false;
      await expect(
        service.connect(previouslyConnected.id, { explicit: true }),
      ).resolves.toMatchObject({ target: previouslyConnected });
      expect(service.snapshot().connections[0]?.lastError).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rests a sleeping cloud computer quietly, sends it no read, and wakes it for a write", async () => {
    const computer = target("cloud-computer", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [computer]),
      get: vi.fn((id: string) => (id === computer.id ? computer : null)),
    } as unknown as RemoteTargetRegistry;
    let frozen = false;
    // Up per the provider, but ADE there does not answer yet: one dial fails.
    let starting = false;
    const notUpYet = () => new PairedRuntimeTransportUnavailableError("Can't reach cloud-computer — it may be asleep or ADE may be stopped there.");
    // The next write goes out but its answer is lost; the wake after it
    // answers `retryWake`, and the computer then never comes back (`down`).
    let loseNextReply: WokeForUse | null = null;
    let retryWake: WokeForUse | null = null;
    let down = false;
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) => {
        if (down) throw notUpYet();
        if (starting) {
          starting = false;
          throw notUpYet();
        }
        return connectResult(target);
      }),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(async (_target: RemoteRuntimeTarget, _projectId: string, request: { domain: string; action: string }) => {
        if (frozen) throw new Error("Remote ADE service timed out waiting for method ade/actions/call (25000ms).");
        if (starting) throw notUpYet();
        if (loseNextReply !== null) {
          retryWake = loseNextReply;
          loseNextReply = null;
          down = true;
          throw new RemoteActionOutcomeUnknownError(false);
        }
        return { domain: request.domain, action: request.action, result: { ok: true }, statusHints: {} };
      }),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let asleep = false;
    const asleepForUse = vi.fn(() => Promise.resolve(asleep));
    let wokenElsewhere = false;
    const wakeForUse = vi.fn(async (): Promise<WokeForUse> => {
      if (retryWake !== null) {
        const woke = retryWake;
        retryWake = null;
        return woke;
      }
      if (wokenElsewhere) return false;
      frozen = false;
      return true;
    });
    const service = new RemoteConnectionService(registry, pool, { asleepForUse, wakeForUse }, pairedStoreStub());
    const read = () => service.callAction(computer.id, "project-1", { domain: "lane", action: "list" });
    // Opening one of its projects is a person reading: that connect never asks for a wake.
    await service.connect(computer.id, { explicit: true, wake: false });
    expect(wakeForUse).not.toHaveBeenCalled();
    await read();

    // Awake and slow: one timed-out read leaves the connection as it was.
    frozen = true;
    await expect(read()).rejects.toThrow(/timed out/i);
    await vi.waitFor(() => expect(asleepForUse).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(service.snapshot().connections[0]?.state).toBe("connected");

    // Asleep: not an error, the link closes, and the next read never leaves this app.
    asleep = true;
    await expect(read()).rejects.toThrow(/timed out/i);
    await vi.waitFor(() => expect(service.snapshot().connections[0]?.state).toBe("idle"));
    expect(service.snapshot().connections[0]?.lastError).toBeNull();
    expect(pool.disconnect).toHaveBeenCalledWith(computer.id);
    const sent = vi.mocked(pool.callActionForTarget).mock.calls.length;
    await expect(read()).rejects.toThrow(/asleep/i);
    // Nor do the writes a composer, tab close, settle, or Settings sends on its own while a person types or looks.
    for (const [domain, action] of [
      ["chat", "warmupModel"],
      ["chat", "prewarmDraft"],
      ["chat", "updateSession"],
      ["file", "stopWatching"],
      ["session", "settleSession"],
      ["attention", "reportPresence"],
      ["ai", "acpProviderDiagnostics"],
    ] as const) {
      await expect(service.callAction(computer.id, "project-1", { domain, action })).rejects.toThrow(/asleep/i);
    }
    expect(vi.mocked(pool.callActionForTarget).mock.calls.length).toBe(sent);
    expect(wakeForUse).not.toHaveBeenCalled();

    // A person's write (from a window, `wakeCause: "user"`) wakes it and goes through.
    await service.callAction(computer.id, "project-1", { domain: "lane", action: "create" }, { wakeCause: "user" });
    expect(wakeForUse).toHaveBeenCalledTimes(1);
    expect(wakeForUse).toHaveBeenLastCalledWith(computer, { action: "lane.create", notConnected: true, reason: "user_command" });
    expect(service.snapshot().connections[0]?.state).toBe("connected");
    await read();

    // Pricing v3: a person's message from this window (a new chat's first one
    // too) wakes it with that message as its ad proof; a send with no window
    // origin (an agent's, a CLI's) wakes it with none, and its start is logged
    // as a machine call, not a person's act.
    const sleepAgain = async () => {
      frozen = true;
      await expect(read()).rejects.toThrow(/timed out/i);
      await vi.waitFor(() => expect(service.snapshot().connections[0]?.state).toBe("idle"));
    };
    const message = { text: "hi", clientSendId: "send-1" };
    await sleepAgain();
    await service.callAction(computer.id, "project-1", {
      domain: "chat",
      action: "createSessionAndSend",
      args: { create: { sessionId: "chat-1" }, message, inputOrigin: { clientId: "window-1" } },
    });
    expect(wakeForUse).toHaveBeenLastCalledWith(computer, { action: "chat.createSessionAndSend", adProof: { chatId: "chat-1", messageId: "send-1" }, notConnected: true, reason: "user_message" });
    await sleepAgain();
    await service.callAction(computer.id, "project-1", { domain: "chat", action: "sendMessage", args: { sessionId: "chat-1", ...message, inputOrigin: { clientId: "window-1" } } });
    expect(wakeForUse).toHaveBeenLastCalledWith(computer, { action: "chat.sendMessage", adProof: { chatId: "chat-1", messageId: "send-1" }, notConnected: true, reason: "user_message" });
    await sleepAgain();
    await service.callAction(computer.id, "project-1", { domain: "chat", action: "sendMessage", args: { sessionId: "chat-1", ...message } });
    expect(wakeForUse).toHaveBeenLastCalledWith(computer, { action: "chat.sendMessage", cause: "machine_call", notConnected: true, reason: "user_message" });
    expect(wakeForUse).toHaveBeenCalledTimes(4);

    // Asleep again, then woken by another device: the write still goes through.
    frozen = true;
    await expect(read()).rejects.toThrow(/timed out/i);
    await vi.waitFor(() => expect(service.snapshot().connections[0]?.state).toBe("idle"));
    frozen = false;
    asleep = false;
    wokenElsewhere = true;
    await service.callAction(computer.id, "project-1", { domain: "lane", action: "create" });
    expect(service.snapshot().connections[0]?.state).toBe("connected");

    // Asleep again, then woken elsewhere and still starting: the write waits
    // for its link, as after its own wake, instead of failing on the first dial.
    asleep = true;
    frozen = true;
    await expect(read()).rejects.toThrow(/timed out/i);
    await vi.waitFor(() => expect(service.snapshot().connections[0]?.state).toBe("idle"));
    frozen = false;
    asleep = false;
    starting = true;
    vi.useFakeTimers();
    try {
      const create = service.callAction(computer.id, "project-1", { domain: "lane", action: "create" });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(create).resolves.toMatchObject({ action: "create" });
    } finally {
      vi.useRealTimers();
    }
    expect(service.snapshot().connections[0]?.state).toBe("connected");

    // A write goes out and its answer is lost, so it may have run. The wake
    // after it works, but the reconnect runs out of time (a Linux computer's
    // wait, then a Mac's): the answer stays "outcome unknown", never "nothing
    // was run", and the write is not sent a second time.
    vi.useFakeTimers();
    try {
      for (const woke of [true, { mac: true }] as const) {
        loseNextReply = woke;
        const sent = vi.mocked(pool.callActionForTarget).mock.calls.length;
        const write = service.callAction(computer.id, "project-1", { domain: "lane", action: "create" }, { wakeCause: "user" });
        const settled = expect(write).rejects.toMatchObject({ code: "REMOTE_ACTION_OUTCOME_UNKNOWN", reconnected: false });
        await vi.advanceTimersByTimeAsync(7 * 60_000);
        await settled;
        expect(retryWake).toBeNull();
        expect(vi.mocked(pool.callActionForTarget).mock.calls.length).toBe(sent + 1);
        // Back up, and past the reconnect backoff that failure set.
        down = false;
        await vi.advanceTimersByTimeAsync(2 * 60_000);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["waits until the server refuses the sleep and the link comes back, then goes out once", "refused"],
    ["waits until the computer sleeps and the wake for use starts it, then goes out once", "slept"],
    ["fails at once when the machine is not a cloud computer", "not_cloud"],
  ] as const)("a person's write to a computer that stops answering as a cloud computer in its idle sleep's freeze does: %s", async (_name, ending) => {
    // The freeze pauses the brain's relay link while the provider still reads the computer running.
    const computer = target("cloud-computer", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [computer]),
      get: vi.fn((id: string) => (id === computer.id ? computer : null)),
    } as unknown as RemoteTargetRegistry;
    let frozen = false;
    let woken = false;
    const unreachable = () => new PairedRuntimeTransportUnavailableError("Can't reach cloud-computer — it may be asleep or ADE may be stopped there.");
    const delivered: string[] = [];
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) => {
        if (frozen) throw unreachable();
        return connectResult(target);
      }),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(async (_target: RemoteRuntimeTarget, _projectId: string, request: { domain: string; action: string }) => {
        if (frozen) throw unreachable();
        delivered.push(`${request.domain}.${request.action}`);
        return { domain: request.domain, action: request.action, result: { ok: true }, statusHints: {} };
      }),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const wakeForUse = vi.fn(async () => {
      if (!woken) return false;
      woken = false;
      frozen = false;
      return true;
    });
    const service = new RemoteConnectionService(registry, pool, {
      asleepForUse: () => Promise.resolve(ending === "not_cloud" ? null : false),
      wakeForUse,
    }, pairedStoreStub());
    await service.connect(computer.id, { explicit: true, wake: false });
    frozen = true;
    vi.useFakeTimers();
    try {
      const write = service.callAction(computer.id, "project-1", { domain: "lane", action: "create" });
      const settled = write.then(() => "sent", (error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (ending === "not_cloud") {
        await vi.advanceTimersByTimeAsync(0);
        await expect(settled).resolves.toMatch(/Can't reach/);
        expect(delivered).toEqual([]);
        return;
      }
      // Half a minute frozen: the write waits, nothing is sent and nothing fails.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(delivered).toEqual([]);
      if (ending === "refused") frozen = false;
      else woken = true;
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(settled).resolves.toBe("sent");
      expect(delivered).toEqual(["lane.create"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rests a cloud computer whose link drops before its status says asleep, and stops the redials", async () => {
    const computer = target("cloud-computer", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [computer]),
      get: vi.fn((id: string) => (id === computer.id ? computer : null)),
    } as unknown as RemoteTargetRegistry;
    let evicted: ((targetId: string, error: Error) => void) | null = null;
    let reachable = true;
    const closed = () => new Error("Remote ADE service connection closed.");
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) => {
        if (!reachable) throw closed();
        return connectResult(target);
      }),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn((listener: (targetId: string, error: Error) => void) => {
        evicted = listener;
        return () => {};
      }),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let asleep = false;
    const asleepForUse = vi.fn(() => Promise.resolve(asleep));
    const service = new RemoteConnectionService(registry, pool, { asleepForUse }, pairedStoreStub());
    await service.connect(computer.id, { explicit: true });
    vi.useFakeTimers();
    try {
      // The link closes while the provider still says "running": held briefly
      // (CLOUD_RECONNECT_HOLD_MS = 6s) so transient desktop wake/network blips
      // don't tear down UI, then surfaces the error with redials once expired.
      reachable = false;
      evicted!(computer.id, closed());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(asleepForUse).toHaveBeenCalled();
      expect(service.snapshot().connections[0]?.state).toBe("connected");
      await vi.advanceTimersByTimeAsync(4_500);
      expect(service.snapshot().connections[0]?.state).toBe("error");

      // The status catches up: the error goes, and nothing dials the computer again.
      asleep = true;
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(service.snapshot().connections[0]?.state).toBe("idle");
      expect(service.snapshot().connections[0]?.lastError).toBeNull();
      const dials = vi.mocked(pool.connect).mock.calls.length;
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(vi.mocked(pool.connect).mock.calls.length).toBe(dials);
      expect(service.snapshot().connections[0]?.state).toBe("idle");
    } finally {
      vi.useRealTimers();
      service.stopHostReturnWatches();
    }
  });

  it("keeps a person's Connect when an older redial and an older read fail after the click", async () => {
    const computer = target("cloud-computer", 1_700_000_000);
    const registry = {
      list: () => [computer],
      get: (id: string) => (id === computer.id ? computer : null),
    } as unknown as RemoteTargetRegistry;
    let evicted!: (targetId: string, error: Error) => void;
    const closed = () => new Error("Remote ADE service connection closed.");
    const dials: Array<{ answer: () => void; fail: () => void }> = [];
    const failReads: Array<() => void> = [];
    const pool = {
      connect: vi.fn((target: RemoteRuntimeTarget) => new Promise((resolve, reject) => {
        dials.push({ answer: () => resolve(connectResult(target)), fail: () => reject(closed()) });
      })),
      disconnect: vi.fn(),
      callActionForTarget: vi.fn(() => new Promise((_resolve, reject) => { failReads.push(() => reject(closed())); })),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn((listener: typeof evicted) => {
        evicted = listener;
        return () => {};
      }),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    let asleep = false;
    const service = new RemoteConnectionService(registry, pool, { asleepForUse: () => Promise.resolve(asleep) }, pairedStoreStub());
    const state = () => service.snapshot().connections[0]?.state;
    vi.useFakeTimers();
    try {
      const first = service.connect(computer.id, { explicit: true });
      await vi.advanceTimersByTimeAsync(0);
      dials[0]!.answer();
      await first;

      // The link drops; the app's own redial and a read hang past the hold.
      evicted(computer.id, closed());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(dials).toHaveLength(2);
      expect(state()).toBe("error");
      const read = () => service.callAction(computer.id, "project-1", { domain: "lane", action: "list" }).catch(() => "failed");
      const reads = [read(), read()];
      await vi.advanceTimersByTimeAsync(0);

      const clicked = service.connect(computer.id, { explicit: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(dials).toHaveLength(3);
      expect(state()).toBe("connecting");

      // The account still says asleep: the wake the click started is seconds old.
      asleep = true;
      vi.mocked(pool.disconnect).mockClear();
      failReads[0]!();
      await reads[0];
      await vi.advanceTimersByTimeAsync(0);
      expect(state()).toBe("connecting");
      dials[1]!.fail();
      await vi.advanceTimersByTimeAsync(0);
      expect(state()).toBe("connecting");
      expect(pool.disconnect).not.toHaveBeenCalled();

      dials[2]!.answer();
      await clicked;
      asleep = false;
      failReads[1]!();
      await reads[1];
      await vi.advanceTimersByTimeAsync(0);
      expect(state()).toBe("connected");
    } finally {
      vi.useRealTimers();
      service.stopHostReturnWatches();
    }
  });

  it("drops a stale asleepForUse reply when the machine connects while the check is in flight", async () => {
    const computer = target("cloud-startup-race", 1_700_000_000);
    const registry = {
      list: () => [computer],
      get: (id: string) => (id === computer.id ? computer : null),
      markConnected: vi.fn(),
    } as unknown as RemoteTargetRegistry;
    let entryConnected!: (targetId: string, result: RemoteRuntimeConnectResult) => void;
    let link = "old";
    const pool = {
      connect: vi.fn(async (target: RemoteRuntimeTarget) => connectResult(target)),
      disconnect: vi.fn(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn((listener: typeof entryConnected) => {
        entryConnected = listener;
        return () => {};
      }),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      ...poolConnectStateStubs(),
      pingOpenLink: async () => { throw pingTimeout(); },
      shareLinkCheck: (_id: string, start: () => Promise<unknown>) => ({ check: start(), started: true, current: () => link === "old" }),
    } as unknown as RemoteConnectionPool;
    let resolveAsleep!: (value: boolean | null) => void;
    const asleepForUse = vi.fn(() => new Promise<boolean | null>((resolve) => { resolveAsleep = resolve; }));
    const service = new RemoteConnectionService(registry, pool, { asleepForUse }, pairedStoreStub());
    try {
      service.startAutoconnect();
      expect(asleepForUse).toHaveBeenCalledTimes(1);
      // Person wakes / connects explicitly before startup check resolves.
      await service.connect(computer.id, { explicit: true });
      expect(service.snapshot().connections[0]?.state).toBe("connected");
      // Stale startup check resolves `true`: must NOT close or mark resting.
      resolveAsleep(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(service.snapshot().connections[0]?.state).toBe("connected");
      expect(pool.disconnect).not.toHaveBeenCalled();

      // A check of a silent link asks again; meanwhile a waiting read opens a new link by itself.
      service.probeSavedConnections();
      await vi.waitFor(() => expect(asleepForUse).toHaveBeenCalledTimes(2));
      link = "new";
      entryConnected(computer.id, connectResult(computer));
      resolveAsleep(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(service.snapshot().connections[0]?.state).toBe("connected");
      expect(pool.disconnect).not.toHaveBeenCalled();
    } finally {
      service.stopAutoconnect();
      service.stopHostReturnWatches();
    }
  });

  // The maintenance ping decides when a link that went silent (the other
  // machine asleep, a Wi-Fi switch) is down: only when two pings in a row get
  // nothing back and nothing else arrived meanwhile. One slow round trip, or a
  // busy link whose ping waits behind other bytes, keeps the connection.
  const pingTimeout = () => new Error("Remote ADE service timed out waiting for method ping (5000ms).");
  // `joined`: a call waiting on the link already has its check out and found
  // the link down. The maintenance sends no ping of its own and leaves the
  // drop to that check (it closes the connection; the eviction listener takes it).
  it.each([
    { name: "a ping that times out, then one that answers", replies: ["timeout", "pong"], traffic: false, down: false, joined: false },
    { name: "two timed-out pings on a link still receiving other bytes", replies: ["timeout", "timeout"], traffic: true, down: false, joined: false },
    { name: "two timed-out pings on a silent link", replies: ["timeout", "timeout"], traffic: false, down: true, joined: false },
    { name: "a waiting call's check already out on a silent link", replies: [], traffic: false, down: false, joined: true },
    { name: "a silent link that a click on Connect found open", replies: ["timeout", "timeout"], traffic: false, down: true, joined: false, during: "click" },
    { name: "a silent link that a redial replaced", replies: ["timeout", "timeout"], traffic: false, down: false, joined: false, during: "redial" },
  ])("maintenance ping: $name", async ({ replies, traffic, down, joined, during }) => {
    const previouslyConnected = target("previously-connected", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [previouslyConnected]),
      get: vi.fn((id: string) =>
        id === previouslyConnected.id ? previouslyConnected : null,
      ),
    } as unknown as RemoteTargetRegistry;
    let calls = 0;
    let link = "old";
    const pool = {
      ...poolConnectStateStubs(),
      connect: vi.fn(async (target: RemoteRuntimeTarget) =>
        connectResult(target),
      ),
      disconnect: vi.fn(),
      pingOpenLink: vi.fn(async () => {
        const reply = replies[calls] ?? "timeout";
        calls += 1;
        // The pool gives a click the link that is open; it dials only without one.
        if (calls === 2 && during === "click") await service.connect(previouslyConnected.id, { explicit: true });
        if (calls === 2 && during === "redial") link = "new";
        if (reply === "timeout") throw pingTimeout();
        return { pong: true };
      }),
      // A busy link: something arrived after the first ping went out.
      lastInboundAt: vi.fn(() => (traffic && calls > 0 ? Date.now() : null)),
      // The pool's one check per link: the maintenance's own runs, or one already out.
      shareLinkCheck: vi.fn((_targetId: string, start: () => Promise<unknown>) => (joined
        ? { check: Promise.resolve({ alive: false, error: new RemoteLinkSilentError(14_000), pings: 2 }), started: false }
        : { check: start(), started: true, current: () => link === "old" })),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
    } as unknown as RemoteConnectionPool;

    const service = new RemoteConnectionService(registry, pool, {
      pingTimeoutMs: 5_000,
    }, pairedStoreStub());
    await service.connect(previouslyConnected.id, { explicit: true });

    service.probeSavedConnections();
    if (joined) {
      await vi.waitFor(() => expect(pool.shareLinkCheck).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      expect(pool.pingOpenLink).not.toHaveBeenCalled();
      expect(pool.disconnect).not.toHaveBeenCalled();
      service.stopHostReturnWatches();
      return;
    }
    await vi.waitFor(() => {
      expect(pool.pingOpenLink).toHaveBeenCalledWith(
        previouslyConnected.id,
        expect.any(Object),
        { timeoutMs: 5_000 },
      );
    });
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(traffic ? 1 : 2));
    await new Promise((resolve) => setImmediate(resolve));

    if (down) {
      expect(pool.disconnect).toHaveBeenCalledWith(previouslyConnected.id);
      // Windows keep it for the reconnect hold while it redials.
      expect(typeof service.snapshot().connections[0]?.reconnectingSinceMs).toBe("number");
    } else {
      expect(pool.disconnect).not.toHaveBeenCalled();
      expect(service.snapshot().connections[0]?.state).toBe("connected");
      expect(service.snapshot().connections[0]?.lastError).toBeNull();
    }
    service.stopHostReturnWatches();
  });
});

describe("uploadChatAttachment", () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) =>
      new Promise<void>((resolve) => server.close(() => resolve())),
    ));
    await Promise.all(tempDirs.splice(0).map((dir) =>
      fs.promises.rm(dir, { recursive: true, force: true }),
    ));
  });

  /**
   * The two gates `run_ade_action` applies to a chat action, in its order and
   * with its wording (adeRpcServer.ts). Deliberately NOT a stub of
   * `callAction`: the defect this covers was that the real registry had no
   * `createAttachmentUpload` and the real allowlist had no entry for it, so a
   * mocked action call would have proved nothing.
   */
  function dispatchRunAdeAction(
    runtime: unknown,
    request: { domain: string; action: string; args?: Record<string, unknown> },
  ): Promise<{ domain: string; action: string; result: unknown; statusHints: Record<string, unknown> }> {
    const services = getAdeActionDomainServices(runtime as never) as Record<
      string,
      Record<string, unknown> | null
    >;
    const service = services[request.domain];
    const callable = service?.[request.action];
    if (typeof callable !== "function") {
      throw new Error(`Action '${request.domain}.${request.action}' is not callable.`);
    }
    if (!isAllowedAdeAction(request.domain as never, request.action)) {
      throw new Error(
        `Action '${request.domain}.${request.action}' is not exposed through ADE actions.`,
      );
    }
    return Promise.resolve(callable(request.args ?? {})).then((result) => ({
      domain: request.domain,
      action: request.action,
      result,
      statusHints: {},
    }));
  }

  /** A real upload route plus a service whose ticket leg runs the real registry. */
  async function startPasteUploadHost(options: { failHttp?: boolean; maxBytes?: number } = {}): Promise<{
    projectRoot: string;
    service: RemoteConnectionService;
    remote: RemoteRuntimeTarget;
    callActionForTarget: ReturnType<typeof vi.fn>;
    httpRequests: { count: number };
  }> {
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-upload-paste-project-"));
    tempDirs.push(projectRoot);
    const uploads = createAttachmentUploadRegistry({ maxBytes: options.maxBytes });
    const httpRequests = { count: 0 };
    const server = http.createServer((request, response) => {
      httpRequests.count += 1;
      if (options.failHttp) {
        request.resume();
        response.writeHead(502);
        response.end();
        return;
      }
      if (uploads.handleRequest(request, response)) return;
      response.writeHead(426);
      response.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const runtime = {
      projectRoot,
      agentChatService: {},
      syncService: {
        issueAttachmentUploadTicket: (args: { projectRoot: string; filename: string; deviceId?: string | null }) =>
          uploads.issue(args),
      },
    };
    const remote = target("paired-host", Date.now());
    const callActionForTarget = vi.fn(
      async (
        _target: RemoteRuntimeTarget,
        _projectId: string,
        request: { domain: string; action: string; args?: Record<string, unknown> },
      ) => {
        if (_target.id !== remote.id || _projectId !== "project-1") throw new Error("Wrong attachment owner");
        return dispatchRunAdeAction(runtime, request);
      },
    );
    const service = new RemoteConnectionService({
      list: vi.fn(() => [remote]),
      get: vi.fn((id: string) => (id === remote.id ? remote : null)),
      update: vi.fn(),
    } as unknown as RemoteTargetRegistry, {
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      getAttachmentUploadRoute: vi.fn(async () => ({
        url: `http://127.0.0.1:${port}/ade-attachments/upload`,
        maxBytes: options.maxBytes ?? MAX_CHAT_ATTACHMENT_BYTES,
      })),
      callActionForTarget,
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool, {}, pairedStoreStub());
    return { projectRoot, service, remote, callActionForTarget, httpRequests };
  }

  it.each([
    { filename: "clipboard.png", fromBytes: true, failHttp: false, size: 3, limit: MAX_CHAT_ATTACHMENT_BYTES, succeeds: true },
    { filename: "shot.png", fromBytes: false, failHttp: true, size: 3, limit: MAX_CHAT_ATTACHMENT_BYTES, succeeds: true },
    { filename: "pasted-1793742301439.txt", fromBytes: true, failHttp: true, size: 3, limit: MAX_CHAT_ATTACHMENT_BYTES, succeeds: true },
    { filename: "shot.png", fromBytes: false, failHttp: true, size: 3, limit: 3, succeeds: true },
    { filename: "shot.png", fromBytes: false, failHttp: true, size: 3, limit: 2, succeeds: false },
    { filename: "shot.png", fromBytes: false, failHttp: true, size: 10 * 1024 * 1024 + 1, limit: MAX_CHAT_ATTACHMENT_BYTES, succeeds: false },
  ])("stores original attachment bytes with at most one HTTP attempt: $filename / $fromBytes / $limit / $size", async ({ filename, fromBytes, failHttp, size, limit, succeeds }) => {
    // A terminal or composer paste holds bytes in memory. They go to a temp
    // file and through the same two-leg upload a picked file takes, so a paste
    // to a paired machine never rides one runtime command.
    const { projectRoot, service, remote, httpRequests } = await startPasteUploadHost({ failHttp, maxBytes: limit });
    const content = Buffer.alloc(size, 7);
    const sourcePath = path.join(projectRoot, filename);
    await fs.promises.writeFile(sourcePath, content);
    const owner = { targetId: remote.id, projectId: "project-1", filename };
    const pending = fromBytes
      ? service.uploadChatAttachmentBytes({ ...owner, data: content.toString("base64"), maxBytes: limit })
      : service.uploadChatAttachment({ ...owner, sourcePath });
    if (!succeeds) {
      await expect(pending).rejects.toThrow(size > limit ? /larger than the machine accepts/ : /HTTP 502/);
      await expect(fs.promises.readdir(projectAttachmentsDir(projectRoot))).rejects.toThrow();
      expect(httpRequests.count).toBe(size > limit ? 0 : 1);
      return;
    }
    const staged = await pending;

    expect(path.dirname(staged.path)).toBe(projectAttachmentsDir(projectRoot));
    expect(path.extname(staged.path)).toBe(path.extname(filename));
    await expect(fs.promises.readFile(staged.path)).resolves.toEqual(content);
    await expect(fs.promises.readdir(projectAttachmentsDir(projectRoot))).resolves.toHaveLength(1);
    expect(httpRequests.count).toBe(1);
  });

  it("refuses pasted bytes over the machine's advertised limit before minting a ticket", async () => {
    // The host knows its own route limit, so the smaller of it and the product
    // cap wins, and the refusal names the real limit.
    const { projectRoot, service, remote, callActionForTarget } = await startPasteUploadHost();
    const data = Buffer.alloc(2048, 1).toString("base64");

    await expect(service.uploadChatAttachmentBytes({
      targetId: remote.id,
      projectId: "project-1",
      data,
      filename: "clipboard-image.png",
      maxBytes: 1024,
    })).rejects.toThrow('File "clipboard-image.png" is too large (2.0 KB). Maximum allowed size is 1.0 KB.');
    expect(callActionForTarget).not.toHaveBeenCalled();
    await expect(fs.promises.readdir(projectAttachmentsDir(projectRoot))).rejects.toThrow();
  });

  it("retries idempotent chat.createThreadComment after waking a just-slept cloud computer instead of failing outcome unknown", async () => {
    const computer = target("cloud-comment-wake", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [computer]),
      get: vi.fn((id: string) => (id === computer.id ? computer : null)),
    } as unknown as RemoteTargetRegistry;
    let attempts = 0;
    const pool = {
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => ({
        ...connectResult(entry),
        capabilities: { ...connectResult(entry).capabilities, threadCommentClientDedupe: true },
      })),
      disconnect: vi.fn(async () => undefined),
      callActionForTarget: vi.fn(async (
        _entry: RemoteRuntimeTarget,
        _projectId: string,
        request: { domain: string; action: string; args?: Record<string, unknown> },
      ) => {
        attempts += 1;
        if (attempts === 1) throw new RemoteActionOutcomeUnknownError(false);
        return { domain: request.domain, action: request.action, result: { id: "comment-1" } };
      }),
      ...poolConnectStateStubs(),
    } as unknown as RemoteConnectionPool;
    const wakeForUse = vi.fn(async () => true as const);
    const service = new RemoteConnectionService(registry, pool, { wakeForUse }, pairedStoreStub());
    await service.connect(computer.id);
    wakeForUse.mockClear();

    const answer = await service.callAction(
      computer.id,
      "project-1",
      {
        domain: "chat",
        action: "createThreadComment",
        args: { sessionId: "chat-1", clientId: "client-comment-1", body: "Please fix" },
      },
      { wakeCause: "user" },
    );

    expect(wakeForUse).toHaveBeenCalled();
    expect(attempts).toBe(2);
    expect(answer).toMatchObject({ action: "createThreadComment", result: { id: "comment-1" } });
  });

  it("suppresses snapshot broadcasts on trivial route.latencyMs jitter while keeping on-demand snapshot fresh", async () => {
    vi.useFakeTimers();
    try {
      const machine = target("jitter-target", 1_700_000_000);
      const registry = {
        list: vi.fn(() => [machine]),
        get: vi.fn((id: string) => (id === machine.id ? machine : null)),
      } as unknown as RemoteTargetRegistry;
      const pingRtts = [18, 22, 60];
      let onEntryConnectedCb: ((targetId: string, result: RemoteRuntimeConnectResult) => void) | null = null;
      const pool = {
        ...poolConnectStateStubs(),
        onHostStorageWait: vi.fn(() => () => {}),
        onHostUpdatingChange: vi.fn(() => () => {}),
        onEntryConnected: vi.fn((cb: (targetId: string, result: RemoteRuntimeConnectResult) => void) => {
          onEntryConnectedCb = cb;
          return () => {};
        }),
        onDialFailed: vi.fn(() => () => {}),
        onEntryEvicted: vi.fn(() => () => {}),
        connect: vi.fn(async (entry: RemoteRuntimeTarget) => {
          const result = {
            ...connectResult(entry),
            route: { kind: "lan" as const, endpoint: "ws://jitter.local:8787/", latencyMs: 12 },
          };
          onEntryConnectedCb?.(entry.id, result);
          return result;
        }),
        disconnect: vi.fn(async () => undefined),
        dispose: vi.fn(),
        pingOpenLink: vi.fn(async () => {
          const rtt = pingRtts.shift() ?? 10;
          vi.advanceTimersByTime(rtt);
          return { ok: true };
        }),
        lastInboundAt: vi.fn(() => null),
        shareLinkCheck: vi.fn((_id: string, start: () => Promise<unknown>) => ({ check: start(), started: true, current: () => true })),
      } as unknown as RemoteConnectionPool;
      const service = new RemoteConnectionService(registry, pool, { explicitConnectOnly: false }, pairedStoreStub());
      await service.connect(machine.id, { explicit: true });

      const snapshots: number[] = [];
      service.onSnapshotChanged((snap) => {
        snapshots.push(snap.connections[0]?.route?.latencyMs ?? -1);
      });

      // Trivial +-10 ms jitter must not broadcast, while updating statusById silently.
      service.probeSavedConnections();
      await vi.waitFor(() => expect(service.snapshot().connections[0]?.route?.latencyMs).toBe(18));
      service.probeSavedConnections();
      await vi.waitFor(() => expect(service.snapshot().connections[0]?.route?.latencyMs).toBe(22));
      expect(snapshots).toEqual([]);

      // Meaningful jump (> max(25 ms, 25%)) from last broadcast (12 ms -> 60 ms) DOES broadcast.
      service.probeSavedConnections();
      await vi.waitFor(() => expect(snapshots).toEqual([60]));
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("probes multiple saved connections concurrently instead of serially", async () => {
    const t1 = target("par-1", 1_700_000_000);
    const t2 = target("par-2", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [t1, t2]),
      get: vi.fn((id: string) => (id === t1.id ? t1 : id === t2.id ? t2 : null)),
    } as unknown as RemoteTargetRegistry;
    const resolvers: Array<() => void> = [];
    const startedPings: string[] = [];
    const pool = {
      ...poolConnectStateStubs(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(async () => undefined),
      dispose: vi.fn(),
      pingOpenLink: vi.fn(async (targetId: string) => {
        startedPings.push(targetId);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        return { ok: true };
      }),
      lastInboundAt: vi.fn(() => null),
      shareLinkCheck: vi.fn((_id: string, start: () => Promise<unknown>) => ({ check: start(), started: true, current: () => true })),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(registry, pool, { explicitConnectOnly: false }, pairedStoreStub());
    await service.connect(t1.id, { explicit: true });
    await service.connect(t2.id, { explicit: true });

    service.probeSavedConnections();
    // Both pings must be in flight concurrently before either resolves.
    await vi.waitFor(() => expect(startedPings).toEqual([t1.id, t2.id]));
    for (const resolve of resolvers) resolve();
    service.dispose();
  });

  it("disconnects immediately to idle when a host pushes goingAway(sleep) without slow-link penalty or redial", async () => {
    const t = target("sleep-host", 1_700_000_000);
    const registry = {
      list: vi.fn(() => [t]),
      get: vi.fn((id: string) => (id === t.id ? t : null)),
    } as unknown as RemoteTargetRegistry;
    type GoingAwayHandler = (targetId: string, goingAway: { reason: "sleep" | "quit" | "drain" | "cloud_rest"; startedAt: number } | null) => void;
    const goingAwayHandlers: GoingAwayHandler[] = [];
    const pool = {
      ...poolConnectStateStubs(),
      onHostStorageWait: vi.fn(() => () => {}),
      onHostUpdatingChange: vi.fn(() => () => {}),
      onHostGoingAwayChange: vi.fn((cb: GoingAwayHandler) => {
        goingAwayHandlers.push(cb);
        return () => {};
      }),
      onEntryConnected: vi.fn(() => () => {}),
      onDialFailed: vi.fn(() => () => {}),
      onEntryEvicted: vi.fn(() => () => {}),
      connect: vi.fn(async (entry: RemoteRuntimeTarget) => connectResult(entry)),
      disconnect: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RemoteConnectionPool;
    const service = new RemoteConnectionService(registry, pool, {}, pairedStoreStub());
    await service.connect(t.id, { explicit: true });
    expect(service.snapshot().connections[0]?.state).toBe("connected");

    for (const handler of goingAwayHandlers) {
      handler(t.id, { reason: "sleep", startedAt: Date.now() });
    }
    const status = service.snapshot().connections[0];
    expect(pool.disconnect).toHaveBeenCalledWith(t.id);
    expect(status?.state).toBe("idle");
    expect(status?.recovery ?? null).toBeNull();
    expect(status?.hostGoingAway?.reason).toBe("sleep");
    expect(status?.slowLink?.active ?? false).toBe(false);
    service.dispose();
  });
});

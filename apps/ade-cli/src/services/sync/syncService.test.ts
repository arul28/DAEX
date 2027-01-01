import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeDb } from "../../../../desktop/src/main/services/state/kvDb";
import { openFreshKvDb as openKvDb } from "../../../../desktop/src/test/freshKvDb";
import {
  createSyncService,
  shouldReclaimStaleViewerDraftAfterTransportFailure,
  type SyncService,
} from "./syncService";
import {
  buildDegradedProjectlessSyncSnapshot,
  buildProjectlessSyncSnapshot,
  type ProjectlessSyncSnapshotArgs,
} from "./projectlessSyncSnapshot";
import { createSyncAccountDirectoryHealth } from "../../../../desktop/src/shared/types";
import type { AttachmentUploadTicket } from "./attachmentUploadService";
import { createSharedSyncListener } from "./sharedSyncListener";
import { withScopeSnapshot } from "../projects/scopeSnapshot";
import { removeTestTree } from "../../test/filesystem";

vi.mock("../../../../desktop/src/main/services/state/crsqliteExtension", async (importOriginal) => {
  const original = await importOriginal<
    typeof import("../../../../desktop/src/main/services/state/crsqliteExtension")
  >();
  return process.platform === "win32"
    ? { ...original, resolveCrsqliteExtensionPath: () => null }
    : original;
});

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function makeTempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function getUnusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

function createService(
  db: AdeDb,
  projectRoot: string,
  overrides: Partial<Parameters<typeof createSyncService>[0]> = {},
): SyncService {
  return createSyncService({
    db,
    logger: createLogger() as any,
    projectRoot,
    hostStartupEnabled: false,
    localDeviceIdPath: path.join(projectRoot, ".ade", "secrets", "sync-device-id"),
    phonePairingStateDir: path.join(projectRoot, ".ade", "secrets", "sync"),
    fileService: {} as any,
    laneService: {
      list: vi.fn(async () => []),
    } as any,
    prService: {} as any,
    sessionService: {
      list: vi.fn(() => []),
      get: vi.fn(() => null),
      readTranscriptTail: vi.fn(async () => ""),
    } as any,
    ptyService: {
      readTranscriptTail: vi.fn(async () => ""),
      enrichSessions: vi.fn((rows: unknown[]) => rows),
    } as any,
    computerUseArtifactBrokerService: {
      listArtifacts: vi.fn(() => []),
    } as any,
    agentChatService: {
      listSessions: vi.fn(async () => []),
      subscribeToEvents: vi.fn(() => () => {}),
    } as any,
    ...overrides,
  });
}

describe("createSyncService", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    for (const root of cleanupRoots.splice(0)) {
      await removeTestTree(root);
    }
  });

  const failedDial = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
  const testDraft = {
    host: "192.0.2.20",
    port: 45872,
    token: "token",
    authKind: "bootstrap" as const,
    pairedDeviceId: null,
    lastRemoteDbVersion: 0,
  };
  const rolePolicyLocalDevice = (hostname = "MacBook-Pro-567.local") => ({
    deviceId: "this-device",
    ipAddresses: [],
    tailscaleIp: null,
    metadata: { hostname },
  } as any);

  it("reclaims a same-hostname ghost brain after its failed viewer dial", () => {
    const now = Date.now();
    const localDevice = rolePolicyLocalDevice();
    expect(shouldReclaimStaleViewerDraftAfterTransportFailure({
      hostStartupEnabled: true,
      crdtSyncAvailable: true,
      cluster: { brainDeviceId: "ghost-brain" },
      localDevice,
      brain: {
        lastSeenAt: new Date(now - 2 * 60 * 60_000).toISOString(),
        updatedAt: new Date(now).toISOString(),
        metadata: { hostname: "MacBook-Pro-567.local" },
      },
      draft: testDraft,
      error: failedDial,
      now,
    })).toBe(true);
  });

  it("does not reclaim a same-hostname brain seen five minutes ago", () => {
    const now = Date.now();
    expect(shouldReclaimStaleViewerDraftAfterTransportFailure({
      hostStartupEnabled: true,
      crdtSyncAvailable: true,
      cluster: { brainDeviceId: "recent-collision" },
      localDevice: rolePolicyLocalDevice(),
      brain: {
        lastSeenAt: new Date(now - 5 * 60_000).toISOString(),
        updatedAt: new Date(now).toISOString(),
        metadata: { hostname: "MacBook-Pro-567.local" },
      },
      draft: testDraft,
      error: failedDial,
      now,
    })).toBe(false);
  });

  it("does not reclaim a recently seen remote brain after its failed dial", () => {
    const now = Date.now();
    expect(shouldReclaimStaleViewerDraftAfterTransportFailure({
      hostStartupEnabled: true,
      crdtSyncAvailable: true,
      cluster: { brainDeviceId: "recent-remote" },
      localDevice: rolePolicyLocalDevice(),
      brain: {
        lastSeenAt: new Date(now - 2 * 60_000).toISOString(),
        updatedAt: new Date(now).toISOString(),
        metadata: { hostname: "different-machine.local" },
      },
      draft: testDraft,
      error: failedDial,
      now,
    })).toBe(false);
  });

  describe("a project's legacy sync draft and the shared pairing directory", () => {
    // One machine-wide pairing directory, shared by every project in a test.
    const makeMachineDir = () => {
      const machineDir = makeTempRoot("ade-sync-machine-");
      cleanupRoots.push(machineDir);
      fs.writeFileSync(path.join(machineDir, "sync-bootstrap-token"), "token\n");
      return machineDir;
    };
    const openProject = async (machineDir: string) => {
      const projectRoot = makeTempRoot("ade-sync-project-");
      cleanupRoots.push(projectRoot);
      const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
      const service = createService(db, projectRoot, { phonePairingStateDir: machineDir });
      return { db, service, registry: service.getDeviceRegistryService() };
    };

    it("does not let an untagged draft in the shared file redirect another project", async () => {
      const machineDir = makeMachineDir();
      fs.writeFileSync(path.join(machineDir, "sync-peer-draft.json"), JSON.stringify({
        host: "192.168.1.89", port: 45872, authKind: "bootstrap", pairedDeviceId: null, lastRemoteDbVersion: 0,
      }));
      const following = await openProject(machineDir);
      const unjoined = await openProject(machineDir);
      try {
        following.registry.upsertPeerMetadata({
          deviceId: "brain-b", deviceName: "brain-b", platform: "macOS", deviceType: "desktop", siteId: "brain-b-site", dbVersion: 1,
        } as any, { lastSeenAt: new Date(Date.now() - 2 * 60_000).toISOString(), lastHost: "192.0.2.30", lastPort: 45872 });
        following.registry.setClusterState({ brainDeviceId: "brain-b", brainEpoch: 1 });
        // The draft names neither project's machine, so this computer hosts both.
        expect(following.service.getHostBlocker()).toBeNull();
        expect(unjoined.service.getHostBlocker()).toBeNull();
      } finally {
        await following.service.dispose();
        following.db.close();
        await unjoined.service.dispose();
        unjoined.db.close();
      }
    });

    it("dials another project's paired connection as paired, and leaves that project's saved connection as it is", async () => {
      const machineDir = makeMachineDir();
      const draftPath = path.join(machineDir, "sync-peer-draft.json");
      const saved = JSON.stringify({
        host: "192.0.2.30", port: 45872, authKind: "paired", pairedDeviceId: "this-mac", lastRemoteDbVersion: 7, projectSiteId: "the-other-project",
      });
      fs.writeFileSync(draftPath, saved);
      const project = await openProject(machineDir);
      // This file runs without crsqlite on Windows. The Windows app ships it, and dials like the others.
      (project.db.sync as { isAvailable?: () => boolean }).isAvailable = () => true;
      try {
        project.registry.upsertPeerMetadata({
          deviceId: "brain-b", deviceName: "brain-b", platform: "macOS", deviceType: "desktop", siteId: "brain-b-site", dbVersion: 1,
        } as any, { lastSeenAt: new Date().toISOString(), lastHost: "192.0.2.30", lastPort: 45872 });
        project.registry.setClusterState({ brainDeviceId: "brain-b", brainEpoch: 1 });
        const role = project.service.initialize().catch(() => undefined);
        await vi.waitFor(async () => {
          expect((await project.service.getStatus()).client.savedDraft).toMatchObject({ host: "192.0.2.30", authKind: "paired", pairedDeviceId: "this-mac" });
        });
        expect(fs.readFileSync(draftPath, "utf8")).toBe(saved);
        await project.service.dispose();
        await role;
        expect(fs.readFileSync(draftPath, "utf8")).toBe(saved);
      } finally {
        await project.service.dispose();
        project.db.close();
      }
    });

    it("refuses disconnectFromBrain on the brain and keeps its devices and cluster record", async () => {
      const project = await openProject(makeMachineDir());
      try {
        const { registry } = project;
        registry.setClusterState({ brainDeviceId: registry.getLocalDeviceId(), brainEpoch: 1 });
        registry.upsertPeerMetadata({
          deviceId: "phone-1", deviceName: "Phone", platform: "iOS", deviceType: "phone", siteId: "phone-1-site", dbVersion: 1,
        } as any, { lastSeenAt: new Date().toISOString() });
        await expect(project.service.disconnectFromBrain()).rejects.toThrow("This project is the sync brain");
        expect(registry.getClusterState()?.brainDeviceId).toBe(registry.getLocalDeviceId());
        expect(registry.listDevices().map((device) => device.deviceId)).toContain("phone-1");
      } finally {
        await project.service.dispose();
        project.db.close();
      }
    });
  });

  it("replies to a slow status read while keeping the project open until chat enumeration finishes", async () => {
    const projectRoot = makeTempRoot("ade-sync-readiness-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    let finish!: (sessions: never[]) => void;
    const sessions = new Promise<never[]>((resolve) => { finish = resolve; });
    const service = createService(db, projectRoot, {
      agentChatService: { listSessions: () => sessions, subscribeToEvents: () => () => {} } as never,
    });
    try {
      vi.useFakeTimers();
      let scope!: AbortSignal;
      const reply = withScopeSnapshot((until, holdUntil) => {
        scope = until;
        return service.getStatus({ includeTransferReadiness: false, awaitTransferReadiness: true }, holdUntil);
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await reply).transferReadiness.ready).toBe(false);
      expect(scope.aborted).toBe(false);
      finish([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(scope.aborted).toBe(true);
      expect((await service.getStatus({ includeTransferReadiness: false })).transferReadiness.ready).toBe(true);
    } finally {
      vi.useRealTimers();
      await service.dispose();
      db.close();
    }
  });

  it("keeps fresh device rows unchanged on host refresh but repairs a stale listener port", async () => {
    const projectRoot = makeTempRoot("ade-sync-refresh-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    db.sync.isAvailable = () => true;
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    vi.stubEnv("ADE_SYNC_HOST_LOCK_PATH", path.join(projectRoot, "sync-host.lock"));
    const service = createService(db, projectRoot, { sharedSyncListener: listener, hostDiscoveryEnabled: false });
    const registry = service.getDeviceRegistryService();
    const readDevice = () => registry.getDevice(registry.getLocalDeviceId());
    try {
      const port = await listener.ensureListening([0]);
      await service.initialize();
      const disabled = readDevice();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 1_000);
      await service.reevaluateHostRole();
      expect(readDevice()).toEqual(disabled);

      await service.setHostStartupEnabled(true);
      expect(service.getHostService()?.getPort()).toBe(port);
      const running = readDevice();
      expect(running?.lastPort).toBe(port);
      vi.setSystemTime(Date.now() + 1_000);
      await service.reevaluateHostRole();
      expect(readDevice()).toEqual(running);
      registry.touchLocalDevice({ lastPort: port === 9999 ? 9998 : 9999 });
      await service.reevaluateHostRole();
      expect(readDevice()?.lastPort).toBe(port);
    } finally {
      vi.useRealTimers();
      await service.dispose();
      await listener.close();
      vi.unstubAllEnvs();
      db.close();
    }
  });

  it("takes an attachment upload for a project this machine does not host", async () => {
    const projectRoot = makeTempRoot("ade-sync-service-asleep-upload-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const service = createService(db, projectRoot, { hostStartupEnabled: false, sharedSyncListener: listener });
    try {
      const port = await listener.ensureListening([await getUnusedPort()]);
      expect(service.getHostService()).toBeNull();
      const input = { projectRoot, filename: "page.webarchive" };
      const tickets = [
        // A paired desktop, through the action registry.
        service.issueAttachmentUploadTicket(input),
        // A sync client, through the command channel.
        await service.executeRemoteCommand({
          commandId: "upload-1",
          action: "chat.createAttachmentUpload",
          args: input,
        }) as AttachmentUploadTicket,
      ];
      for (const ticket of tickets) {
        const response = await fetch(`http://127.0.0.1:${port}${ticket!.path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${ticket!.ticket}` },
          body: "saved page",
        });
        expect(response.status).toBe(200);
        const { path: stored } = await response.json() as { path: string };
        expect(path.relative(projectRoot, stored).startsWith("..")).toBe(false);
        expect(fs.readFileSync(stored, "utf8")).toBe("saved page");
      }
    } finally {
      await service.dispose();
      await listener.close();
      db.close();
    }
  });

  it("leaves a dead brain's cluster record alone when this runtime may not host", async () => {
    const projectRoot = makeTempRoot("ade-sync-service-no-draft-failover-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    const service = createService(db, projectRoot, { hostStartupEnabled: false });
    const registry = service.getDeviceRegistryService();
    registry.upsertPeerMetadata({
      deviceId: "dead-brain",
      deviceName: "Dead brain",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "dead-site",
      dbVersion: 1,
    } as any, { lastSeenAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    registry.setClusterState({ brainDeviceId: "dead-brain", brainEpoch: 3 });
    try {
      await service.reevaluateHostRole();
      // A non-host runtime must not take over a dead brain's record: it could
      // never serve sync, and it would block the host-capable runtime's failover.
      expect(registry.getClusterState()?.brainDeviceId).toBe("dead-brain");
      expect(registry.getClusterState()?.brainEpoch).toBe(3);
    } finally {
      await service.dispose();
      db.close();
    }
  });

  const seedDeadBrainRecord = (registry: ReturnType<SyncService["getDeviceRegistryService"]>) => {
    registry.upsertPeerMetadata({
      deviceId: "dead-brain",
      deviceName: "Dead brain",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "dead-site",
      dbVersion: 1,
    } as any, { lastSeenAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    registry.setClusterState({ brainDeviceId: "dead-brain", brainEpoch: 3 });
  };

  it("refuses an explicit host transfer from a runtime that may not host, leaving the record alone", async () => {
    const projectRoot = makeTempRoot("ade-sync-service-non-host-transfer-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    const service = createService(db, projectRoot, { hostStartupEnabled: false });
    const registry = service.getDeviceRegistryService();
    seedDeadBrainRecord(registry);
    try {
      await expect(service.transferBrainToLocal()).rejects.toThrow();
      expect(registry.getClusterState()?.brainDeviceId).toBe("dead-brain");
      expect(registry.getClusterState()?.brainEpoch).toBe(3);
    } finally {
      await service.dispose();
      db.close();
    }
  });

  it("keeps the local device registry when connectToBrain fails before handshake", async () => {
    const projectRoot = makeTempRoot("ade-sync-service-connect-fail-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    (db.sync as { isAvailable?: () => boolean }).isAvailable = () => true;
    const service = createService(db, projectRoot);
    const registry = service.getDeviceRegistryService();
    registry.upsertPeerMetadata({
      deviceId: "peer-old",
      deviceName: "Previous host",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "peer-site",
      dbVersion: 12,
    });

    expect(registry.getDevice("peer-old")?.name).toBe("Previous host");

    try {
      await expect(service.connectToBrain({
        host: "127.0.0.1",
        port: await getUnusedPort(),
        token: "bad-token",
      })).rejects.toThrow();

      expect(registry.getDevice("peer-old")?.name).toBe("Previous host");
    } finally {
      await service.dispose();
      db.close();
    }
  });

  it("revokes paired phone secrets even when the sync host is stopped", async () => {
    const projectRoot = makeTempRoot("ade-sync-service-forget-device-");
    cleanupRoots.push(projectRoot);
    const db = await openKvDb(path.join(projectRoot, ".ade", "kv.sqlite"), createLogger() as any);
    const service = createService(db, projectRoot);
    const pairedDevicesPath = path.join(projectRoot, ".ade", "secrets", "sync", "sync-paired-devices.json");
    fs.mkdirSync(path.dirname(pairedDevicesPath), { recursive: true });
    fs.writeFileSync(
      pairedDevicesPath,
      `${JSON.stringify({
        "phone-1": {
          secretHash: "not-a-real-hash",
          createdAt: "2026-05-10T00:00:00.000Z",
          lastUsedAt: null,
          peerName: "Arul iPhone",
          peerPlatform: "iOS",
          peerDeviceType: "phone",
        },
      }, null, 2)}\n`,
    );

    try {
      await service.forgetDevice("phone-1");

      const records = JSON.parse(fs.readFileSync(pairedDevicesPath, "utf8")) as Record<string, unknown>;
      expect(records["phone-1"]).toBeUndefined();
    } finally {
      await service.dispose();
      db.close();
    }
  });
});

describe("buildProjectlessSyncSnapshot", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    for (const root of cleanupRoots.splice(0)) {
      await removeTestTree(root);
    }
  });

  function makeSecretsDir(): string {
    const root = makeTempRoot("ade-projectless-snapshot-");
    cleanupRoots.push(root);
    const secretsDir = path.join(root, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, "sync-device-id"), "device-machine\n");
    fs.writeFileSync(path.join(secretsDir, "sync-site-id"), "site-machine\n");
    return secretsDir;
  }

  function args(
    secretsDir: string,
    overrides: Partial<ProjectlessSyncSnapshotArgs> = {},
  ): ProjectlessSyncSnapshotArgs {
    return {
      secretsDir,
      listener: {
        getPort: () => 8791,
        getLoopbackValidationStatus: () => ({
          port: 8791,
          loopbackAdeValidated: true,
          lastFailureAt: null,
          reason: null,
          lastSuccessAt: "2026-07-16T00:00:00.000Z",
        }),
      },
      holdsSyncHostLease: true,
      relay: { accountSignedIn: false, wssUrl: null, status: null },
      accountDirectory: createSyncAccountDirectoryHealth("published", null),
      ...overrides,
    };
  }

  it("stays pessimistic when the lease is not held or the listener is unbound", () => {
    const secretsDir = makeSecretsDir();

    const noLease = buildProjectlessSyncSnapshot(args(secretsDir, { holdsSyncHostLease: false }));
    const noListener = buildProjectlessSyncSnapshot(args(secretsDir, { listener: null }));
    const degraded = buildDegradedProjectlessSyncSnapshot({ secretsDir });

    for (const snapshot of [noLease, noListener, degraded]) {
      expect(snapshot.routeHealth.listener.listenerBound).toBe(false);
      expect(snapshot.routeHealth.listener.port).toBeNull();
      expect(snapshot.pairingConnectInfo).toBeNull();
      expect(snapshot.routeHealth.relay.enabled).toBe(false);
      expect(snapshot.routeHealth.listener.reason).toBe("No active sync project scope.");
    }
  });
});

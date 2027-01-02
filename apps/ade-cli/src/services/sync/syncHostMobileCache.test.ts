import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { afterAll, describe, expect, it, vi } from "vitest";
import type {
  CrsqlChangeRow,
  SyncChangesetBatchPayload,
  SyncFileRequest,
  SyncFileResponsePayload,
  SyncHelloOkPayload,
  SyncInvalidationBatchPayload,
  SyncPeerMetadata,
  SyncProjectHostChangedPayload,
} from "../../../../desktop/src/shared/types";
import {
  CRSQL_EXPORT_VERSION_GROUP_TOO_LARGE_CODE,
  SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
  SYNC_CHUNKED_ENVELOPES_CAPABILITY,
  SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
  SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
  SYNC_MOBILE_CACHE_V1_CAPABILITY,
  SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY,
} from "../../../../desktop/src/shared/types";
import { codedError } from "../../../../desktop/src/shared/codedError";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import { createBrainRoutedCommandHandler } from "./brainRoutedCommands";
import { createBrainProjectActionsSyncHandler } from "./brainProjectActionsSyncHandler";
import { resetBrainMachineSyncStoresForTests, resolveBrainMachineSyncStores } from "./brainMachineSyncStores";
import { createSyncArtifactReads, runSyncFileServiceRequest } from "./syncFileRequests";
import {
  adoptedSyncHostCursorForPeer,
  buildSyncHostHelloOkPayload,
  createSyncHostService,
  initialSyncHostCursorForPeer,
} from "./syncHostService";
import { createSharedSyncListener } from "./sharedSyncListener";
import { encodeSyncEnvelope, parseSyncEnvelope, wsDataToText, type ParsedSyncEnvelope } from "./syncProtocol";

const ORIGINAL_ADE_SYNC_BIND_HOST = vi.hoisted(() => process.env.ADE_SYNC_BIND_HOST);
vi.hoisted(() => {
  process.env.ADE_SYNC_BIND_HOST = "127.0.0.1";
});

afterAll(() => {
  if (ORIGINAL_ADE_SYNC_BIND_HOST === undefined) {
    delete process.env.ADE_SYNC_BIND_HOST;
  } else {
    process.env.ADE_SYNC_BIND_HOST = ORIGINAL_ADE_SYNC_BIND_HOST;
  }
});

type MockDbState = {
  siteId: string;
  dbVersion: number;
  changes: CrsqlChangeRow[];
  oversizedAtVersion?: number | null;
};

function makeTableChange(table: string, dbVersion: number, seq: number, siteId = "site-host-origin"): CrsqlChangeRow {
  return {
    table,
    pk: `key-${seq}`,
    cid: "value",
    val: `value-${seq}`,
    col_version: dbVersion,
    db_version: dbVersion,
    site_id: siteId,
    cl: 1,
    seq,
  };
}

function createTempProjectRoot(): { projectRoot: string; cleanup: () => void } {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mobile-cache-"));
  return {
    projectRoot,
    cleanup: () => fs.rmSync(projectRoot, { recursive: true, force: true }),
  };
}

function createLogger() {
  const listeners = new Set<(event: string) => void>();
  const debug = vi.fn((event: string) => {
    for (const listener of listeners) listener(event);
  });
  return {
    debug,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    waitForDebug(eventName: string, timeoutMs = 4_000): Promise<void> {
      if (debug.mock.calls.some(([event]) => event === eventName)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const onEvent = (event: string) => {
          if (event !== eventName) return;
          clearTimeout(timer);
          listeners.delete(onEvent);
          resolve();
        };
        const timer = setTimeout(() => {
          listeners.delete(onEvent);
          reject(new Error(`Timed out waiting for debug log ${eventName}`));
        }, timeoutMs);
        listeners.add(onEvent);
      });
    },
  };
}

type TrackedPeer = {
  ws: WebSocket;
  envelopes: ParsedSyncEnvelope[];
  closeEvents: Array<{ code: number; reason: string }>;
  waitForEnvelope: (
    predicate: (envelope: ParsedSyncEnvelope, index: number) => boolean,
    label: string,
    startIndex?: number,
    timeoutMs?: number,
  ) => Promise<ParsedSyncEnvelope>;
  waitForClose: (timeoutMs?: number) => Promise<void>;
};

async function connectPeer(
  port: number,
  token: string,
  deviceId: string,
  peerOverrides: Partial<SyncPeerMetadata> = {},
): Promise<TrackedPeer> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const envelopes: ParsedSyncEnvelope[] = [];
  const closeEvents: Array<{ code: number; reason: string }> = [];
  const envelopeWaiters = new Set<() => void>();
  const closeWaiters = new Set<() => void>();

  ws.on("message", (data) => {
    envelopes.push(parseSyncEnvelope(wsDataToText(data)));
    for (const notify of envelopeWaiters) notify();
  });
  ws.on("close", (code, reason) => {
    closeEvents.push({ code, reason: reason.toString("utf8") });
    for (const notify of closeWaiters) notify();
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const waitForEnvelope: TrackedPeer["waitForEnvelope"] = (
    predicate,
    label,
    startIndex = 0,
    timeoutMs = 4_000,
  ) => {
    const findMatch = () => {
      for (let i = startIndex; i < envelopes.length; i += 1) {
        if (predicate(envelopes[i], i)) return envelopes[i];
      }
      return undefined;
    };
    const existing = findMatch();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const check = () => {
        const match = findMatch();
        if (!match) return;
        clearTimeout(timer);
        envelopeWaiters.delete(check);
        resolve(match);
      };
      const timer = setTimeout(() => {
        envelopeWaiters.delete(check);
        reject(new Error(`Timed out waiting for ${label}`));
      }, timeoutMs);
      envelopeWaiters.add(check);
    });
  };

  const waitForClose: TrackedPeer["waitForClose"] = (timeoutMs = 4_000) => {
    if (closeEvents.length > 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (closeEvents.length === 0) return;
        clearTimeout(timer);
        closeWaiters.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        closeWaiters.delete(check);
        reject(new Error(`Timed out waiting for close of ${deviceId}`));
      }, timeoutMs);
      closeWaiters.add(check);
    });
  };

  ws.send(encodeSyncEnvelope({
    type: "hello",
    payload: {
      peer: {
        deviceId,
        deviceName: deviceId,
        platform: "iOS",
        deviceType: "phone",
        siteId: `${deviceId}-site`,
        dbVersion: 0,
        ...peerOverrides,
      },
      auth: { kind: "bootstrap", token },
    },
  }));
  await waitForEnvelope((e) => e.type === "hello_ok", `hello_ok for ${deviceId}`);
  return { ws, envelopes, closeEvents, waitForEnvelope, waitForClose };
}

function createHostArgs(opts: {
  projectRoot: string;
  projectId: string;
  bootstrapTokenPath: string;
  sharedListener: ReturnType<typeof createSharedSyncListener>;
  dbState: MockDbState;
  logger: ReturnType<typeof createLogger>;
  applyChanges: ReturnType<typeof vi.fn>;
  watermarkRuns: Array<{ projectId: string; sql: string; params: unknown[] }>;
  watermarkGets: Array<{ projectId: string; sql: string; params: unknown[] }>;
  bumpDbOnUpsertPeer?: boolean;
  completeProjectConnection?: (request: { projectId?: string | null }) => Promise<void>;
}) {
  return {
    projectRoot: opts.projectRoot,
    projectId: opts.projectId,
    bootstrapTokenPath: opts.bootstrapTokenPath,
    sharedListener: opts.sharedListener,
    port: 0,
    discoveryEnabled: false,
    runtimeKind: "headless" as const,
    runtimeVersion: "2.0.0",
    heartbeatIntervalMs: 60_000,
    pollIntervalMs: 25,
    brainStatusIntervalMs: 60_000,
    logger: opts.logger,
    db: {
      run: (sql: string, params: unknown[] = []) => {
        opts.watermarkRuns.push({ projectId: opts.projectId, sql, params });
      },
      get: (sql: string, params: unknown[] = []) => {
        opts.watermarkGets.push({ projectId: opts.projectId, sql, params });
        return null;
      },
      sync: {
        getSiteId: () => opts.dbState.siteId,
        getDbVersion: () => opts.dbState.dbVersion,
        exportChangesSince: (
          fromDbVersion: number,
          options?: {
            excludeTables?: readonly string[];
            rejectOversizedVersionGroup?: boolean;
          },
        ) => {
          const excluded = options?.excludeTables ? new Set(options.excludeTables) : null;
          if (
            options?.rejectOversizedVersionGroup
            && opts.dbState.oversizedAtVersion != null
            && fromDbVersion < opts.dbState.oversizedAtVersion
          ) {
            throw codedError(
              `CRR version group ${opts.dbState.oversizedAtVersion} exceeds export limit.`,
              CRSQL_EXPORT_VERSION_GROUP_TOO_LARGE_CODE,
            );
          }
          return opts.dbState.changes
            .filter((change) => Number(change.db_version) > fromDbVersion)
            .filter((change) => !excluded?.has(change.table));
        },
        applyChanges: opts.applyChanges,
        discardUnpublishedChangesForTables: () => {},
      },
    },
    pinStore: {
      getPin: () => null,
      hasPin: () => false,
      verifyPin: () => false,
      setPin: vi.fn(),
      clearPin: vi.fn(),
    },
    deviceRegistryService: {
      ensureLocalDevice: () => ({
        deviceId: "host-device-1",
        siteId: "host-site-1",
        name: "DAEX Build Host",
        platform: "macOS",
        deviceType: "desktop",
        createdAt: "2026-05-10T12:00:00.000Z",
        updatedAt: "2026-05-10T12:00:00.000Z",
        lastSeenAt: "2026-05-10T12:00:00.000Z",
        lastHost: "127.0.0.1",
        lastPort: 8787,
        tailscaleIp: null,
        ipAddresses: ["127.0.0.1"],
        metadata: {},
      }),
      // Optionally mirror a real DB where recording peer presence writes `devices` and bumps db_version.
      upsertPeerMetadata: vi.fn((peer: SyncPeerMetadata) => {
        if (opts.bumpDbOnUpsertPeer) {
          opts.dbState.dbVersion += 1;
          opts.dbState.changes.push(
            makeTableChange("devices", opts.dbState.dbVersion, opts.dbState.changes.length),
          );
        }
        return { deviceId: peer.deviceId };
      }),
    },
    fileService: {},
    laneService: { list: vi.fn().mockResolvedValue([]), create: vi.fn(), archive: vi.fn() },
    prService: {
      listAll: vi.fn().mockResolvedValue([]),
      getDetail: vi.fn(),
      getStatus: vi.fn(),
      getChecks: vi.fn(),
      getReviews: vi.fn(),
      getComments: vi.fn(),
      getFiles: vi.fn(),
      createFromLane: vi.fn(),
      land: vi.fn(),
      closePr: vi.fn(),
      requestReviewers: vi.fn(),
    },
    sessionService: { list: () => [], get: () => null, readTranscriptTail: async () => "" },
    ptyService: {
      create: vi.fn(),
      readTranscriptTail: vi.fn(async () => ""),
      hasLivePty: () => true,
      enrichSessions: (rows: unknown[]) => rows,
    },
    computerUseArtifactBrokerService: { listArtifacts: () => [] },
    projectCatalogProvider: {
      listProjects: async () => ({ projects: [] }),
      prepareProjectConnection: async () => ({ ok: true, connection: null }),
      completeProjectConnection: opts.completeProjectConnection,
    },
  };
}

describe("sync host mobileCacheV1 protocol", () => {
  it("negotiates mobileCacheV1 for non-roster phones and lets it win over legacy changesetAck + changesetAckWindowV1", () => {
    const phone = {
      deviceId: "iphone-1",
      deviceName: "Arul's iPhone",
      platform: "iOS",
      deviceType: "phone",
      siteId: "phone-site-1",
      dbVersion: 0,
      capabilities: [SYNC_MOBILE_CACHE_V1_CAPABILITY],
    } satisfies SyncPeerMetadata;
    const base = {
      brain: { ...phone, deviceId: "mac-1", deviceName: "Mac", platform: "macOS" as const, deviceType: "desktop" as const },
      serverDbVersion: 0,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 400,
      projectCatalog: { projects: [] },
      projectCatalogEnabled: false,
      projectActionsEnabled: false,
      crossProjectChatEnabled: false,
      remoteCommandSupportedActions: [],
      remoteCommandDescriptors: [],
      localCommandDescriptors: [],
    };

    const negotiated = buildSyncHostHelloOkPayload({ ...base, peer: phone }).features;
    expect(negotiated.mobileCacheV1).toEqual({ enabled: true });
    expect(negotiated).not.toHaveProperty("invalidationOnlyV1");
    expect(negotiated).not.toHaveProperty("compactInvalidationV1");

    // Legacy changesetAck + changesetAckWindowV1 declared for older hosts: mobileCacheV1 wins.
    const comboNegotiated = buildSyncHostHelloOkPayload({
      ...base,
      peer: {
        ...phone,
        capabilities: [
          SYNC_MOBILE_CACHE_V1_CAPABILITY,
          "changesetAck",
          SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
          SYNC_CHUNKED_ENVELOPES_CAPABILITY,
        ],
      },
    }).features;
    expect(comboNegotiated.mobileCacheV1).toEqual({ enabled: true });
    expect(comboNegotiated).not.toHaveProperty("invalidationOnlyV1");
    expect(comboNegotiated).not.toHaveProperty("compactInvalidationV1");

    // Legacy phones without mobileCacheV1 never negotiate it.
    expect(buildSyncHostHelloOkPayload({
      ...base,
      peer: { ...phone, capabilities: ["changesetAck", SYNC_CHANGESET_ACK_WINDOW_CAPABILITY] },
    }).features).not.toHaveProperty("mobileCacheV1");

    // Roster sockets and non-phone peers never negotiate mobileCacheV1.
    expect(buildSyncHostHelloOkPayload({
      ...base,
      peer: { ...phone, syncRole: "roster" },
    }).features).not.toHaveProperty("mobileCacheV1");
    for (const deviceType of ["desktop", "browser", "vps", "unknown"] as const) {
      expect(buildSyncHostHelloOkPayload({
        ...base,
        peer: { ...phone, deviceType },
      }).features).not.toHaveProperty("mobileCacheV1");
    }
  });

  it("starts mobileCacheV1 at current version even with legacy changesetAck capabilities, preserves same-DB handoff cursor, and keeps legacy phones on replica rules", () => {
    const mobileCachePhone = {
      deviceType: "phone" as const,
      dbVersion: 0,
      dbVersionBySite: { "site-host": 4, "site-new": 2 },
      capabilities: [
        SYNC_MOBILE_CACHE_V1_CAPABILITY,
        "changesetAck",
        SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
      ],
    };
    const onResolved = vi.fn();

    expect(initialSyncHostCursorForPeer({
      peer: mobileCachePhone,
      serverDbSiteId: "site-host",
      serverDbVersion: 17,
      hostWatermark: 3,
      onCursorResolved: onResolved,
    })).toBe(17);
    expect(onResolved).not.toHaveBeenCalled();

    expect(adoptedSyncHostCursorForPeer({
      peer: mobileCachePhone,
      serverDbSiteId: "site-host",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 6,
      hostWatermark: 3,
    })).toBe(6);
    expect(adoptedSyncHostCursorForPeer({
      peer: mobileCachePhone,
      serverDbSiteId: "site-new",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 6,
      hostWatermark: 3,
    })).toBe(9);
    expect(adoptedSyncHostCursorForPeer({
      peer: mobileCachePhone,
      serverDbSiteId: "site-host",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 12,
    })).toBe(9);

    // Legacy phones without mobileCacheV1 stay on full replica cursor resolution.
    expect(adoptedSyncHostCursorForPeer({
      peer: {
        ...mobileCachePhone,
        capabilities: ["changesetAck", SYNC_CHANGESET_ACK_WINDOW_CAPABILITY],
      },
      serverDbSiteId: "site-new",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 6,
      hostWatermark: 3,
    })).toBe(2);
  });

  it("streams compact invalidations with mobile filtering, oversized fullRefresh, no replay, no watermark, and no inbound changes alongside legacy peers", async () => {
    const root = createTempProjectRoot();
    const tokenPath = path.join(root.projectRoot, "bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const dbState: MockDbState = {
      siteId: "site-live-a",
      dbVersion: 5,
      changes: [
        makeTableChange("lanes", 2, 0),
        makeTableChange("pull_requests", 5, 1),
      ],
      oversizedAtVersion: null,
    };
    const watermarkRuns: Array<{ projectId: string; sql: string; params: unknown[] }> = [];
    const watermarkGets: Array<{ projectId: string; sql: string; params: unknown[] }> = [];
    const applyChanges = vi.fn(() => ({ appliedCount: 1 }));
    const logger = createLogger();
    let host: ReturnType<typeof createSyncHostService> | null = null;
    let cachePhone: TrackedPeer | null = null;
    let legacyPhone: TrackedPeer | null = null;
    let browser: TrackedPeer | null = null;

    try {
      const port = await listener.ensureListening([0]);
      host = createSyncHostService(createHostArgs({
        projectRoot: root.projectRoot,
        projectId: "project-a",
        bootstrapTokenPath: tokenPath,
        sharedListener: listener,
        dbState,
        logger,
        applyChanges,
        watermarkRuns,
        watermarkGets,
        bumpDbOnUpsertPeer: true,
      }) as unknown as Parameters<typeof createSyncHostService>[0]);
      await host.waitUntilListening();
      const token = host.getBootstrapToken();

      // Phone keeps legacy changesetAck + changesetAckWindowV1 + chunkedEnvelopes
      // alongside mobileCacheV1 for older-host compatibility; mobileCacheV1 must win
      // and suppress ack/window/reseed/replica semantics completely.
      cachePhone = await connectPeer(port, token, "iphone-cache-1", {
        capabilities: [
          SYNC_MOBILE_CACHE_V1_CAPABILITY,
          "changesetAck",
          SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
          SYNC_CHUNKED_ENVELOPES_CAPABILITY,
        ],
      });
      const cacheHelloOk = cachePhone.envelopes.find((e) => e.type === "hello_ok")?.payload as SyncHelloOkPayload;
      expect(cacheHelloOk.features.mobileCacheV1).toEqual({ enabled: true });
      expect(cacheHelloOk.features).not.toHaveProperty("invalidationOnlyV1");
      expect(cacheHelloOk.features).not.toHaveProperty("compactInvalidationV1");
      // Starts past its own upsertPeerMetadata `devices` write (5 -> 6).
      expect(cacheHelloOk.serverDbVersion).toBe(6);

      legacyPhone = await connectPeer(port, token, "iphone-legacy-1", {
        capabilities: ["changesetAck"],
      });
      expect((legacyPhone.envelopes.find((e) => e.type === "hello_ok")?.payload as SyncHelloOkPayload).features)
        .not.toHaveProperty("mobileCacheV1");

      browser = await connectPeer(port, token, "browser-peer-1", {
        platform: "macOS",
        deviceType: "browser",
        capabilities: [SYNC_INVALIDATION_ONLY_V1_CAPABILITY, SYNC_COMPACT_INVALIDATION_V1_CAPABILITY],
      });
      const browserFeatures = (browser.envelopes.find((e) => e.type === "hello_ok")?.payload as SyncHelloOkPayload).features;
      expect(browserFeatures.invalidationOnlyV1).toEqual({ enabled: true });
      expect(browserFeatures.compactInvalidationV1).toEqual({ enabled: true });
      expect(browserFeatures).not.toHaveProperty("mobileCacheV1");

      // Legacy phone still receives historical replay and records its watermark.
      const legacyReplay = await legacyPhone.waitForEnvelope(
        (e) => e.type === "changeset_batch",
        "legacy replay batch",
      );
      expect((legacyReplay.payload as SyncChangesetBatchPayload).changes.length).toBeGreaterThan(0);
      expect(cachePhone.envelopes.some((e) => e.type === "changeset_batch")).toBe(false);
      expect(watermarkGets.some((entry) => entry.params.includes("iphone-cache-1"))).toBe(false);
      expect(watermarkRuns.some((entry) => entry.params.includes("iphone-cache-1"))).toBe(false);
      expect(watermarkRuns.some((entry) => entry.params.includes("iphone-legacy-1"))).toBe(true);

      // Later peers' presence writes must not wake this phone. Its next
      // visible hint still starts at the last cursor it actually received.
      // Mobile-excluded table (`operations`) must not wake mobileCacheV1 phone,
      // while browser (non-mobile) receives it.
      dbState.dbVersion += 1;
      const opsVersion = dbState.dbVersion;
      dbState.changes.push(makeTableChange("operations", opsVersion, dbState.changes.length));
      await browser.waitForEnvelope(
        (e) => e.type === "invalidation_batch"
          && (e.payload as SyncInvalidationBatchPayload).toDbVersion >= opsVersion,
        "browser invalidation for operations",
      );
      expect(cachePhone.envelopes.filter((e) =>
        e.type === "invalidation_batch" || e.type === "changeset_batch"
      )).toEqual([]);

      // Visible live writes produce ONE compact invalidation_batch with sorted tables.
      dbState.dbVersion += 1;
      const liveVersion = dbState.dbVersion;
      dbState.changes.push(
        makeTableChange("pull_requests", liveVersion, dbState.changes.length),
        makeTableChange("lanes", liveVersion, dbState.changes.length + 1),
      );
      const liveInvalidation = await cachePhone.waitForEnvelope(
        (e) => e.type === "invalidation_batch"
          && (e.payload as SyncInvalidationBatchPayload).toDbVersion === liveVersion,
        "mobileCacheV1 live invalidation",
      );
      expect(liveInvalidation.payload as SyncInvalidationBatchPayload).toEqual({
        fromDbVersion: cacheHelloOk.serverDbVersion,
        toDbVersion: liveVersion,
        tables: ["lanes", "pull_requests"],
        fullRefresh: false,
      });

      // Stray changeset_ack from a mobileCacheV1 phone is a no-op (never stalls or writes watermarks).
      cachePhone.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        payload: {
          batchId: "stale-ack",
          fromDbVersion: 0,
          toDbVersion: liveVersion,
          appliedDbVersion: liveVersion,
          appliedCount: 2,
          ok: true,
        },
      }));

      // Oversized version group degrades to one fullRefresh invalidation_batch.
      dbState.dbVersion += 1;
      const oversizedVersion = dbState.dbVersion;
      dbState.oversizedAtVersion = oversizedVersion;
      const fullRefresh = await cachePhone.waitForEnvelope(
        (e) => e.type === "invalidation_batch"
          && (e.payload as SyncInvalidationBatchPayload).toDbVersion === oversizedVersion,
        "mobileCacheV1 fullRefresh invalidation",
      );
      expect(fullRefresh.payload as SyncInvalidationBatchPayload).toEqual({
        fromDbVersion: liveVersion,
        toDbVersion: oversizedVersion,
        tables: [],
        fullRefresh: true,
      });
      dbState.oversizedAtVersion = null;

      // Inbound changeset_batch from mobileCacheV1 phone is dropped unapplied and unacked.
      cachePhone.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId: "cache-inbound",
        payload: {
          batchId: "cache-inbound",
          fromDbVersion: 0,
          toDbVersion: 1,
          changes: [makeTableChange("kv", 1, 99, "iphone-cache-1-site")],
        },
      }));
      await logger.waitForDebug("sync_host.invalidation_peer_changeset_ignored");
      expect(applyChanges).not.toHaveBeenCalled();
      expect(cachePhone.envelopes.some((e) => e.type === "changeset_ack")).toBe(false);

      // Legacy phone inbound changeset_batch is still applied and acked.
      legacyPhone.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId: "legacy-inbound",
        payload: {
          batchId: "legacy-inbound",
          fromDbVersion: 0,
          toDbVersion: 1,
          changes: [makeTableChange("kv", 1, 100, "iphone-legacy-1-site")],
        },
      }));
      const legacyAck = await legacyPhone.waitForEnvelope(
        (e) => e.type === "changeset_ack" && e.requestId === "legacy-inbound",
        "legacy inbound changeset_ack",
      );
      expect(legacyAck.payload).toMatchObject({ ok: true, appliedCount: 1 });
      expect(applyChanges).toHaveBeenCalledTimes(1);

      // Closing mobileCacheV1 socket must not write any watermark.
      cachePhone.ws.close();
      await cachePhone.waitForClose();
      expect(cachePhone.envelopes.some((e) => e.type === "changeset_batch")).toBe(false);
      expect(watermarkGets.some((entry) => entry.params.includes("iphone-cache-1"))).toBe(false);
      expect(watermarkRuns.some((entry) => entry.params.includes("iphone-cache-1"))).toBe(false);
    } finally {
      cachePhone?.ws.close();
      legacyPhone?.ws.close();
      browser?.ws.close();
      await host?.dispose();
      await listener.close();
      root.cleanup();
    }
  });

  it("resets mobileCacheV1 phones on project switch without replay, stored cursor, or inbound changes and preserves same-DB handoff cursor", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "handoff-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const dbA: MockDbState = {
      siteId: "site-switch-a",
      dbVersion: 3,
      changes: [makeTableChange("lanes", 3, 0)],
    };
    const dbB: MockDbState = {
      siteId: "site-switch-b",
      dbVersion: 50,
      changes: [makeTableChange("lanes", 44, 0), makeTableChange("pull_requests", 50, 1)],
    };
    const watermarkRuns: Array<{ projectId: string; sql: string; params: unknown[] }> = [];
    const watermarkGets: Array<{ projectId: string; sql: string; params: unknown[] }> = [];
    const applyChangesA = vi.fn(() => ({ appliedCount: 1 }));
    const applyChangesB = vi.fn(() => ({ appliedCount: 1 }));
    const loggerA = createLogger();
    const loggerB = createLogger();
    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    let hostB2: ReturnType<typeof createSyncHostService> | null = null;
    let cachePhone: TrackedPeer | null = null;
    let legacyPhone: TrackedPeer | null = null;

    const startHostB = async () => {
      await hostA!.dispose();
      hostA = null;
      hostB = createSyncHostService(createHostArgs({
        projectRoot: rootB.projectRoot,
        projectId: "project-b",
        bootstrapTokenPath: tokenPath,
        sharedListener: listener,
        dbState: dbB,
        logger: loggerB,
        applyChanges: applyChangesB,
        watermarkRuns,
        watermarkGets,
      }) as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostB.waitUntilListening();
    };

    try {
      const port = await listener.ensureListening([0]);
      hostA = createSyncHostService(createHostArgs({
        projectRoot: rootA.projectRoot,
        projectId: "project-a",
        bootstrapTokenPath: tokenPath,
        sharedListener: listener,
        dbState: dbA,
        logger: loggerA,
        applyChanges: applyChangesA,
        watermarkRuns,
        watermarkGets,
        completeProjectConnection: async (request) => {
          if (request.projectId === "project-b") await startHostB();
        },
      }) as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostA.waitUntilListening();
      const token = hostA.getBootstrapToken();

      cachePhone = await connectPeer(port, token, "iphone-switch-cache", {
        capabilities: [
          SYNC_MOBILE_CACHE_V1_CAPABILITY,
          "changesetAck",
          SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
          SYNC_CHUNKED_ENVELOPES_CAPABILITY,
          SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY,
        ],
      });
      legacyPhone = await connectPeer(port, token, "iphone-switch-legacy", {
        capabilities: ["changesetAck", SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY],
      });

      const cacheCountBeforeSwitch = cachePhone.envelopes.length;
      cachePhone.ws.send(encodeSyncEnvelope({
        type: "project_switch_request",
        requestId: "switch-b",
        payload: { projectId: "project-b", dbVersionBySite: { "site-switch-b": 10 } },
      }));

      const projectChanged = await cachePhone.waitForEnvelope(
        (e) => e.type === "project_host_changed"
          && (e.payload as SyncProjectHostChangedPayload).projectId === "project-b",
        "project_host_changed for mobileCacheV1",
        cacheCountBeforeSwitch,
      );
      expect(projectChanged.payload).toMatchObject({
        projectId: "project-b",
        rootPath: rootB.projectRoot,
        serverDbSiteId: "site-switch-b",
        serverDbVersion: 50,
        features: { mobileCacheV1: { enabled: true }, projectSwitchInPlaceV1: true },
      });

      // Legacy phone still receives Project B's historical changeset replay.
      await legacyPhone.waitForEnvelope(
        (e) => e.type === "changeset_batch"
          && (e.payload as SyncChangesetBatchPayload).serverDbSiteId === "site-switch-b",
        "legacy phone Project B replay",
      );
      // mobileCacheV1 phone receives NO replay or historical invalidation for Project B's v1..50.
      expect(cachePhone.envelopes.slice(cacheCountBeforeSwitch).filter((e) =>
        e.type === "changeset_batch" || e.type === "invalidation_batch"
      )).toEqual([]);

      // Inbound changeset_batch after project switch is still dropped unapplied.
      cachePhone.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId: "cache-inbound-b",
        payload: {
          batchId: "cache-inbound-b",
          fromDbVersion: 0,
          toDbVersion: 1,
          changes: [makeTableChange("kv", 1, 101, "iphone-switch-cache-site")],
        },
      }));
      await loggerB.waitForDebug("sync_host.invalidation_peer_changeset_ignored");
      expect(applyChangesB).not.toHaveBeenCalled();

      // Same-DB handoff of Project B while a write lands during park preserves v50 -> v51 invalidation.
      const countBeforeSameDbHandoff = cachePhone.envelopes.length;
      await hostB!.dispose();
      hostB = null;
      dbB.dbVersion = 51;
      dbB.changes.push(makeTableChange("terminal_sessions", 51, dbB.changes.length));
      hostB2 = createSyncHostService(createHostArgs({
        projectRoot: rootB.projectRoot,
        projectId: "project-b",
        bootstrapTokenPath: tokenPath,
        sharedListener: listener,
        dbState: dbB,
        logger: loggerB,
        applyChanges: applyChangesB,
        watermarkRuns,
        watermarkGets,
      }) as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostB2.waitUntilListening();

      const postHandoffInvalidation = await cachePhone.waitForEnvelope(
        (e) => e.type === "invalidation_batch",
        "same-DB post-handoff mobileCacheV1 invalidation",
        countBeforeSameDbHandoff,
      );
      expect(postHandoffInvalidation.payload as SyncInvalidationBatchPayload).toEqual({
        fromDbVersion: 50,
        toDbVersion: 51,
        tables: ["terminal_sessions"],
        fullRefresh: false,
      });

      cachePhone.ws.close();
      await cachePhone.waitForClose();
      expect(cachePhone.envelopes.some((e) => e.type === "changeset_batch")).toBe(false);
      expect(watermarkGets.some((entry) => entry.params.includes("iphone-switch-cache"))).toBe(false);
      expect(watermarkRuns.some((entry) => entry.params.includes("iphone-switch-cache"))).toBe(false);
    } finally {
      cachePhone?.ws.close();
      legacyPhone?.ws.close();
      await hostA?.dispose();
      await (hostB as ReturnType<typeof createSyncHostService> | null)?.dispose();
      await hostB2?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("routes readArtifact and readArtifactRange for an unbooted registered project across mobileCacheV1 and roster links without booting for ordinary connections or arbitrary files", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "sync-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const loggerA = createLogger();
    const dbA: MockDbState = { siteId: "site-a", dbVersion: 3, changes: [] };

    const artifactsDirB = path.join(rootB.projectRoot, ".daex", "artifacts");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.mkdirSync(path.join(artifactsDirB, "computer-use"), { recursive: true });
    fs.writeFileSync(path.join(artifactsDirB, "computer-use", "shot.png"), pngBytes);
    fs.writeFileSync(path.join(rootB.projectRoot, "secret.txt"), "top-secret");

    const artifactsB = createSyncArtifactReads({
      projectRoot: rootB.projectRoot,
      artifactsDir: artifactsDirB,
      findArtifactUri: (artifactId) =>
        artifactId === "proof-b-1" ? "ade-artifact://project/.daex/artifacts/computer-use/shot.png" : null,
    });
    let finishSlowRead!: () => void;
    const stalled = new Promise<void>((resolve) => { finishSlowRead = resolve; });
    const executeFileRequest = vi.fn(async (projectId: string, payload: SyncFileRequest, context: { isMobile: boolean }) => {
      if (projectId !== "project-b") {
        throw Object.assign(new Error(`Unknown projectId: ${projectId}`), { code: "project_not_open" });
      }
      if (payload.action === "readArtifact" && payload.args?.artifactId === "slow") await stalled;
      return await runSyncFileServiceRequest(
        { listWorkspaces: () => [] } as never,
        payload,
        { ...context, artifacts: artifactsB },
      );
    });

    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let mobileCachePhone: TrackedPeer | null = null;
    let rosterPhone: TrackedPeer | null = null;

    const sendFileRequest = async (
      peer: TrackedPeer,
      requestId: string,
      projectId: string,
      payload: SyncFileRequest,
    ): Promise<SyncFileResponsePayload> => {
      const startIndex = peer.envelopes.length;
      peer.ws.send(encodeSyncEnvelope({
        type: "file_request",
        requestId,
        projectId,
        payload,
      }));
      const reply = await peer.waitForEnvelope(
        (e) => e.type === "file_response" && e.requestId === requestId,
        `file_response ${requestId}`,
        startIndex,
      );
      return reply.payload as SyncFileResponsePayload;
    };

    try {
      const port = await listener.ensureListening([0]);
      hostA = createSyncHostService({
        ...createHostArgs({
          projectRoot: rootA.projectRoot,
          projectId: "project-a",
          bootstrapTokenPath: tokenPath,
          sharedListener: listener,
          dbState: dbA,
          logger: loggerA,
          applyChanges: vi.fn(),
          watermarkRuns: [],
          watermarkGets: [],
        }),
        messageTimeoutMs: 500,
        projectScopes: { getIfBooted: () => null },
        remoteCommandExecutor: {
          execute: vi.fn(),
          executeFileRequest,
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostA.waitUntilListening();
      const token = hostA.getBootstrapToken();

      mobileCachePhone = await connectPeer(port, token, "iphone-proof-cache", {
        capabilities: [SYNC_MOBILE_CACHE_V1_CAPABILITY, SYNC_CHUNKED_ENVELOPES_CAPABILITY],
      });
      rosterPhone = await connectPeer(port, token, "iphone-proof-roster", {
        syncRole: "roster",
        capabilities: [SYNC_CHUNKED_ENVELOPES_CAPABILITY],
      });

      // Ordinary connection never boots unbooted registered projects.
      expect(executeFileRequest).not.toHaveBeenCalled();

      // Arbitrary file requests to an unbooted project are rejected without booting.
      const readFileDenied = await sendFileRequest(mobileCachePhone, "req-readfile-unbooted", "project-b", {
        action: "readFile",
        args: { workspaceId: "lane-1", path: "secret.txt" },
      });
      expect(readFileDenied).toMatchObject({
        ok: false,
        action: "readFile",
        error: { code: "project_mismatch" },
      });
      expect(executeFileRequest).not.toHaveBeenCalled();

      // Unregistered project artifact reads fail with project_not_open and never fall back to project-a.
      const unknownReply = await sendFileRequest(mobileCachePhone, "req-unknown-artifact", "project-unknown", {
        action: "readArtifact",
        args: { artifactId: "proof-b-1" },
      });
      expect(unknownReply).toMatchObject({
        ok: false,
        action: "readArtifact",
        error: { code: "project_not_open" },
      });

      // Expire the preview without losing the connection or delivering a late second reply.
      const expired = await sendFileRequest(mobileCachePhone, "req-slow", "project-b", {
        action: "readArtifact",
        args: { artifactId: "slow" },
      });
      expect(expired).toMatchObject({ ok: false, error: { code: "file_request_timeout" } });
      finishSlowRead();

      const wholeReply = await sendFileRequest(mobileCachePhone, "req-artifact-whole", "project-b", {
        action: "readArtifact",
        args: { artifactId: "proof-b-1" },
      });
      expect(mobileCachePhone.envelopes.filter((e) => e.requestId === "req-slow")).toHaveLength(1);
      expect(wholeReply).toMatchObject({
        ok: true,
        action: "readArtifact",
        result: {
          mimeType: "image/png",
          isBinary: true,
          content: pngBytes.toString("base64"),
        },
      });
      expect(executeFileRequest).toHaveBeenLastCalledWith(
        "project-b",
        { action: "readArtifact", args: { artifactId: "proof-b-1" } },
        { isMobile: true },
      );

      const rangeReply = await sendFileRequest(rosterPhone, "req-artifact-range", "project-b", {
        action: "readArtifactRange",
        args: { artifactId: "proof-b-1", offset: 2, length: 4 },
      });
      expect(rangeReply).toMatchObject({
        ok: true,
        action: "readArtifactRange",
        result: {
          totalSize: pngBytes.length,
          rangeStart: 2,
          rangeEnd: 6,
          content: pngBytes.subarray(2, 6).toString("base64"),
          eof: false,
        },
      });

      // Artifact jail remains enforced on routed reads.
      const escapeReply = await sendFileRequest(rosterPhone, "req-artifact-escape", "project-b", {
        action: "readArtifact",
        args: { uri: ".daex/artifacts/../secret.txt" },
      });
      expect(escapeReply).toMatchObject({
        ok: false,
        action: "readArtifact",
        error: { code: "file_request_failed", message: expect.stringMatching(/must resolve within \.daex\/artifacts/) },
      });
    } finally {
      mobileCachePhone?.ws.close();
      rosterPhone?.ws.close();
      await hostA?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("types a repeated CLI message once across a brain restart, and keeps only a final answer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-replay-"));
    const ledgerPath = path.join(dir, "ledger.json");
    const execute = vi.fn();
    // Each call is a new brain process that reads the ledger the last one left.
    const sendAfterRestart = async (commandId: string) => {
      const results: unknown[] = [];
      const ingress = createBrainRoutedCommandHandler({
        router: {
          resolveProjectId: () => "project-1", listDescriptors: async () => [],
          getDescriptor: async (_id, action) =>
            ({ action, scope: "project", policy: { viewerAllowed: true, queueable: true } }) as never,
          execute,
        },
        send: (_ws, type, payload) => { if (type === "command_result") results.push(payload); return true; },
        onRosterDirty: () => {}, ledgerPath,
      });
      await ingress.handle(
        { ws: {} as never, metadata: { deviceId: "phone" } as never, pairingRecord: { peerDeviceType: "phone" } as never }, commandId,
        { commandId, projectId: "project-1", action: "chat.typeIntoCli", args: { sessionId: "s", text: "private text" } },
        null, () => true,
      );
      return results[0];
    };
    try {
      for (const answer of [{ outcome: "delivered", typedAtOnce: true }, { outcome: "held" }]) {
        execute.mockReset().mockResolvedValue({ ok: true, ...answer });
        const first = await sendAfterRestart(answer.outcome);
        expect(first).toEqual({ commandId: answer.outcome, ok: true, result: { ok: true, ...answer } });
        expect(await sendAfterRestart(answer.outcome)).toEqual(first);
        expect(execute).toHaveBeenCalledTimes(1);
      }
      // Nothing was typed: the repeat must reach the CLI, not a kept answer.
      execute.mockReset().mockResolvedValueOnce({ outcome: "ended" })
        .mockRejectedValueOnce(new Error("not ready")).mockResolvedValueOnce({ outcome: "delivered" });
      expect(await sendAfterRestart("retry")).toMatchObject({ ok: true, result: { outcome: "ended" } });
      expect(await sendAfterRestart("retry")).toMatchObject({ ok: false });
      expect(await sendAfterRestart("retry")).toMatchObject({ ok: true, result: { outcome: "delivered" } });
      expect(fs.readFileSync(ledgerPath, "utf8")).not.toContain("private text");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses lane-share guests and enforces pairing-derived isMobile on brain routed artifact file requests", async () => {
    const resolveProjectId = vi.fn(({ projectId }: { projectId?: string | null }) =>
      projectId === "project-1" ? "project-1" : null);
    const executeArtifactFileRequest = vi.fn(async () => ({}));
    const sent: Array<{ type: string; payload: unknown }> = [];
    const ingress = createBrainRoutedCommandHandler({
      router: {
        resolveProjectId,
        listDescriptors: async () => [],
        getDescriptor: async () => null,
        execute: vi.fn(),
        executeArtifactFileRequest,
      },
      send: (_ws, type, payload) => {
        sent.push({ type, payload });
        return true;
      },
      onRosterDirty: () => {},
    });

    // Lane-share guest is refused before resolveProjectId runs (no escalation or project probing).
    await ingress.handleFileRequest(
      {
        ws: {} as never,
        authKind: "paired",
        metadata: { deviceId: "guest-1", platform: "iOS", deviceType: "phone" } as never,
        pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" } as never,
        laneShareGuest: { userId: "guest-user" },
      },
      "req-guest",
      { action: "readArtifact", args: { artifactId: "proof-1" } },
      "project-1",
      () => true,
    );
    expect(sent.at(-1)).toMatchObject({
      type: "file_response",
      payload: { ok: false, action: "readArtifact", error: { code: "forbidden_command" } },
    });
    expect(resolveProjectId).not.toHaveBeenCalled();
    expect(executeArtifactFileRequest).not.toHaveBeenCalled();

    // In both directions the claimed platform disagrees with the pairing.
    const phone = { platform: "iOS", deviceType: "phone" };
    const desktop = { platform: "macOS", deviceType: "desktop" };
    for (const { paired, claimed, request } of [
      { paired: phone, claimed: desktop, request: { action: "readArtifact", args: { artifactId: "proof-1" } } },
      { paired: desktop, claimed: phone, request: { action: "readArtifactRange", args: { artifactId: "proof-1", offset: 0, length: 4 } } },
    ] as const) {
      await ingress.handleFileRequest({
        ws: {} as never,
        authKind: "paired",
        metadata: { deviceId: paired.deviceType, ...claimed } as never,
        pairingRecord: { peerPlatform: paired.platform, peerDeviceType: paired.deviceType } as never,
      }, paired.deviceType, request, "project-1", () => true);
      expect(executeArtifactFileRequest).toHaveBeenLastCalledWith("project-1", request, { isMobile: paired === phone });
    }
  });

  it("serves readArtifact and readArtifactRange via projectless brainProjectActionsSyncHandler with exact project scoping and no arbitrary file routing", async () => {
    const tempHome = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const secretsDir = path.join(tempHome.projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    resetBrainMachineSyncStoresForTests();
    const { pinStore, pairingStore } = resolveBrainMachineSyncStores(secretsDir);
    pinStore.setPin("428193");

    const artifactsDirB = path.join(rootB.projectRoot, ".daex", "artifacts");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef]);
    fs.mkdirSync(path.join(artifactsDirB, "computer-use"), { recursive: true });
    fs.writeFileSync(path.join(artifactsDirB, "computer-use", "shot.png"), pngBytes);
    fs.writeFileSync(path.join(rootB.projectRoot, "secret.txt"), "top-secret");

    const artifactsB = createSyncArtifactReads({
      projectRoot: rootB.projectRoot,
      artifactsDir: artifactsDirB,
      findArtifactUri: (artifactId) =>
        artifactId === "proof-b-2" ? "ade-artifact://project/.daex/artifacts/computer-use/shot.png" : null,
    });
    const requestedProjects: string[] = [];
    const executeArtifactFileRequest = vi.fn(async (
      projectId: string,
      payload: Extract<SyncFileRequest, { action: "readArtifact" | "readArtifactRange" }>,
      context: { isMobile: boolean },
    ) => {
      requestedProjects.push(projectId);
      return await runSyncFileServiceRequest(
        { listWorkspaces: () => [] } as never,
        payload,
        { ...context, artifacts: artifactsB },
      );
    });

    const handler = createBrainProjectActionsSyncHandler({
      logger: createLogger() as never,
      projectCatalogProvider: {
        listProjects: vi.fn(async () => ({ projects: [] })),
        prepareProjectConnection: vi.fn(),
      },
      bootstrapCredentialStore: new EncryptedFileCredentialStore({
        secretsDir,
        keyMaterial: { read: () => null },
      }),
      secretsDir,
      localDeviceIdPath: path.join(secretsDir, "sync-device-id"),
      localSiteIdPath: path.join(secretsDir, "sync-site-id"),
      projectCommandRouter: {
        resolveProjectId: ({ projectId }) => (projectId === "project-b" ? "project-b" : null),
        listDescriptors: async () => [{
          action: "computerUse.listArtifacts",
          scope: "project",
          policy: { viewerAllowed: true, readOnly: true },
        }],
        getDescriptor: async () => null,
        execute: vi.fn(),
        executeArtifactFileRequest,
      },
    });

    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "direct",
    }));

    const clients: TrackedPeer[] = [];
    const connectPairedPhone = async (port: number, peer: SyncPeerMetadata): Promise<TrackedPeer> => {
      const secret = pairingStore.pairPeer(peer, "428193").secret;
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const envelopes: ParsedSyncEnvelope[] = [];
      const closeEvents: Array<{ code: number; reason: string }> = [];
      const waiters = new Set<() => void>();
      ws.on("message", (data) => {
        envelopes.push(parseSyncEnvelope(wsDataToText(data)));
        for (const notify of waiters) notify();
      });
      ws.on("close", (code, reason) => {
        closeEvents.push({ code, reason: reason.toString("utf8") });
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const waitForEnvelope: TrackedPeer["waitForEnvelope"] = (predicate, label, startIndex = 0, timeoutMs = 4_000) => {
        const find = () => {
          for (let i = startIndex; i < envelopes.length; i += 1) {
            if (predicate(envelopes[i], i)) return envelopes[i];
          }
          return undefined;
        };
        const found = find();
        if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
          const check = () => {
            const match = find();
            if (!match) return;
            clearTimeout(timer);
            waiters.delete(check);
            resolve(match);
          };
          const timer = setTimeout(() => {
            waiters.delete(check);
            reject(new Error(`Timed out waiting for ${label}`));
          }, timeoutMs);
          waiters.add(check);
        });
      };
      const tracked: TrackedPeer = { ws, envelopes, closeEvents, waitForEnvelope, waitForClose: async () => {} };
      clients.push(tracked);
      ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: `hello-${peer.deviceId}`,
        payload: { peer, auth: { kind: "paired", deviceId: peer.deviceId, secret } },
      }));
      await waitForEnvelope((e) => e.type === "hello_ok", `hello_ok ${peer.deviceId}`);
      return tracked;
    };

    const sendFileRequest = async (
      peer: TrackedPeer,
      requestId: string,
      projectId: string | undefined,
      payload: SyncFileRequest,
    ): Promise<SyncFileResponsePayload> => {
      const startIndex = peer.envelopes.length;
      peer.ws.send(encodeSyncEnvelope({
        type: "file_request",
        requestId,
        ...(projectId !== undefined ? { projectId } : {}),
        payload,
      }));
      const reply = await peer.waitForEnvelope(
        (e) => e.type === "file_response" && e.requestId === requestId,
        `file_response ${requestId}`,
        startIndex,
      );
      return reply.payload as SyncFileResponsePayload;
    };

    try {
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;

      const mobileCachePhone = await connectPairedPhone(port, {
        deviceId: "iphone-projectless-cache",
        deviceName: "iPhone Cache",
        platform: "iOS",
        deviceType: "phone",
        siteId: "iphone-projectless-cache-site",
        dbVersion: 0,
        capabilities: [SYNC_MOBILE_CACHE_V1_CAPABILITY, SYNC_CHUNKED_ENVELOPES_CAPABILITY],
      });
      const rosterPhone = await connectPairedPhone(port, {
        deviceId: "iphone-projectless-roster",
        deviceName: "iPhone Roster",
        platform: "iOS",
        deviceType: "phone",
        siteId: "iphone-projectless-roster-site",
        dbVersion: 0,
        syncRole: "roster",
        capabilities: [SYNC_CHUNKED_ENVELOPES_CAPABILITY],
      });

      // Both clients check the advertised list action before requesting preview bytes.
      for (const client of [mobileCachePhone, rosterPhone]) {
        const hello = client.envelopes.find((entry) => entry.type === "hello_ok")?.payload as SyncHelloOkPayload;
        expect(hello.features.commandRouting.supportedActions).toContain("computerUse.listArtifacts");
      }
      expect(requestedProjects).toEqual([]);

      // No silent default host when projectId is omitted.
      const missingProject = await sendFileRequest(mobileCachePhone, "req-missing-project", undefined, {
        action: "readArtifact",
        args: { artifactId: "proof-b-2" },
      });
      expect(missingProject).toMatchObject({
        ok: false,
        action: "readArtifact",
        error: { code: "missing_project" },
      });

      // Unknown projectId is rejected without booting.
      const unknownProject = await sendFileRequest(rosterPhone, "req-unknown-project", "project-nope", {
        action: "readArtifact",
        args: { artifactId: "proof-b-2" },
      });
      expect(unknownProject).toMatchObject({
        ok: false,
        action: "readArtifact",
        error: { code: "project_not_open" },
      });

      // Arbitrary file requests are never routed even with a valid registered projectId.
      const arbitraryRead = await sendFileRequest(mobileCachePhone, "req-arbitrary-read", "project-b", {
        action: "readFile",
        args: { workspaceId: "lane-1", path: "secret.txt" },
      });
      expect(arbitraryRead).toMatchObject({
        ok: false,
        action: "readFile",
        error: { code: "project_not_open" },
      });
      expect(requestedProjects).toEqual([]);
      expect(executeArtifactFileRequest).not.toHaveBeenCalled();

      // Legitimate proof reads succeed on both mobileCacheV1 and roster links.
      const whole = await sendFileRequest(mobileCachePhone, "req-projectless-whole", "project-b", {
        action: "readArtifact",
        args: { artifactId: "proof-b-2" },
      });
      expect(whole).toMatchObject({
        ok: true,
        action: "readArtifact",
        result: {
          mimeType: "image/png",
          isBinary: true,
          content: pngBytes.toString("base64"),
        },
      });
      expect(executeArtifactFileRequest).toHaveBeenLastCalledWith(
        "project-b",
        { action: "readArtifact", args: { artifactId: "proof-b-2" } },
        { isMobile: true },
      );

      const slice = await sendFileRequest(rosterPhone, "req-projectless-range", "project-b", {
        action: "readArtifactRange",
        args: { artifactId: "proof-b-2", offset: 4, length: 4 },
      });
      expect(slice).toMatchObject({
        ok: true,
        action: "readArtifactRange",
        result: {
          totalSize: pngBytes.length,
          rangeStart: 4,
          rangeEnd: 8,
          content: pngBytes.subarray(4, 8).toString("base64"),
          eof: true,
        },
      });
      expect(requestedProjects).toEqual(["project-b", "project-b"]);

      // Artifact jail blocks path traversal.
      const escape = await sendFileRequest(rosterPhone, "req-projectless-escape", "project-b", {
        action: "readArtifact",
        args: { uri: ".daex/artifacts/../secret.txt" },
      });
      expect(escape).toMatchObject({
        ok: false,
        action: "readArtifact",
        error: { code: "file_request_failed", message: expect.stringMatching(/must resolve within \.daex\/artifacts/) },
      });
    } finally {
      for (const client of clients) client.ws.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tempHome.cleanup();
      rootB.cleanup();
    }
  });

  it("serves conditional lanes.list with ifNoneMatch/notModified while preserving legacy bare arrays", async () => {
    const { createSyncRemoteCommandService } = await import("./syncRemoteCommandService");
    let presenceStamp = "presence-v1";
    const sampleLanes = [
      { id: "lane-main", name: "main", branchRef: "main", laneType: "primary", archived: false },
      { id: "lane-feat", name: "feat-web-sync", branchRef: "feat/web-sync", laneType: "worktree", archived: false },
    ];
    const logger = { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const service = createSyncRemoteCommandService({
      laneService: { list: vi.fn(async () => sampleLanes) },
      prService: {},
      ptyService: {},
      sessionService: { list: vi.fn(() => []), get: vi.fn(() => null), updateMeta: vi.fn() },
      fileService: {},
      getLanePresenceStamp: () => presenceStamp,
      logger,
    } as any);

    const call = (args: Record<string, unknown>) => service.execute({
      commandId: `cmd-${Math.random().toString(36).slice(2)}`,
      action: "lanes.list",
      projectId: "project-1",
      args,
    });

    const legacy = await call({ includeArchived: false });
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(2);

    const first = await call({ includeArchived: false, conditional: true }) as {
      lanes: unknown[];
      signature: string;
      notModified: boolean;
    };
    expect(first.notModified).toBe(false);
    expect(first.lanes).toHaveLength(2);
    expect(first.signature.length).toBeGreaterThan(10);

    const unchanged = await call({
      includeArchived: false,
      conditional: true,
      ifNoneMatch: first.signature,
    }) as { lanes: unknown[]; signature: string; notModified: boolean };
    expect(unchanged).toEqual({ lanes: [], signature: first.signature, notModified: true });

    presenceStamp = "presence-v2";
    const afterPresence = await call({
      includeArchived: false,
      conditional: true,
      ifNoneMatch: first.signature,
    }) as { lanes: unknown[]; signature: string; notModified: boolean };
    expect(afterPresence.notModified).toBe(false);
    expect(afterPresence.signature).not.toBe(first.signature);
    expect(afterPresence.lanes).toHaveLength(2);
  });
});

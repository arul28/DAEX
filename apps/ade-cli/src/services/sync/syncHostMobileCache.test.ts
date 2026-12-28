import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterAll, describe, expect, it, vi } from "vitest";
import type {
  CrsqlChangeRow,
  SyncChangesetBatchPayload,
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

      // Wait for cachePhone to absorb `devices` writes from legacyPhone and browser connecting.
      const versionAfterConnects = dbState.dbVersion;
      await cachePhone.waitForEnvelope(
        (e) => e.type === "invalidation_batch"
          && (e.payload as SyncInvalidationBatchPayload).toDbVersion >= versionAfterConnects,
        "cachePhone caught up past peer connects",
      );
      const countBeforeLiveWrites = cachePhone.envelopes.length;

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
      expect(cachePhone.envelopes.slice(countBeforeLiveWrites).filter((e) =>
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
        countBeforeLiveWrites,
      );
      expect(liveInvalidation.payload as SyncInvalidationBatchPayload).toEqual({
        fromDbVersion: versionAfterConnects,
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
});

import { createProjectCopyService } from "../../../../desktop/src/main/services/projects/projectCopyService";
import fs from "node:fs";
import { DesktopPairedMachineStore } from "../../../../desktop/src/main/services/remoteRuntime/syncPairedMachineStore";
import { openPairedSyncConnection } from "../../../../desktop/src/main/services/remoteRuntime/syncRuntimeTransport";
import { createSign, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentChatEventEnvelope, AgentChatEventHistorySnapshot, CrsqlChangeRow, PersonalChatScopeContract, SyncChangesetAckPayload, SyncChangesetBatchPayload, SyncCommandPayload, SyncHelloOkPayload, SyncInvalidationBatchPayload, SyncMobileProjectSummary, SyncPeerMetadata, SyncProjectHostChangedPayload, SyncRemoteCommandDescriptor } from "../../../../desktop/src/shared/types";
import { SYNC_CHANGESET_ACK_WINDOW_CAPABILITY, SYNC_COMPACT_INVALIDATION_V1_CAPABILITY, SYNC_INVALIDATION_ONLY_V1_CAPABILITY, SYNC_MOBILE_CHAT_SLIM_CAPABILITY, SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY, SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY } from "../../../../desktop/src/shared/types";
import { PROVIDER_ACCOUNT_REMOTE_COMMANDS } from "../../../../desktop/src/shared/types/sync";
import { PAIRED_RUNTIME_PROBE_CLOSE_REASON } from "../../../../desktop/src/shared/types/pairedRuntime";
import { MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS } from "../../../../desktop/src/shared/syncMobileCompatibility";
import { CONNECTION_ATTEMPT_RESERVATION_TTL_MS, SYNC_HOST_CHAT_ACTIVE_BACKGROUND_BACKPRESSURE_BYTES, SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES, SYNC_HOST_CHAT_TRANSCRIPT_MAX_RECORD_BYTES, SYNC_HOST_PRIORITY_MAX_CHANGESET_DEFER_MS, buildSyncHostHelloOkPayload, createSyncHostService, createTerminalInputDedupeLedger, adoptedSyncHostCursorForPeer, isRuntimeOnlySyncPeer, isRuntimeHostPairingRecord, resolveSyncHostInboundProjectScope, selectChangesetBatchChunk } from "./syncHostService";
import { createMachineDesktopHost } from "../machineDesktop/machineDesktopHost";
import { getProcessMachineDesktopHost, setProcessMachineDesktopHost } from "../machineDesktop/machineDesktopProcessHost";
import { createBrainProjectActionsSyncHandler } from "./brainProjectActionsSyncHandler";
import { createSyncRosterFanout, createSyncRosterPeerState, type SyncRosterPeerState } from "./syncRosterFanout";
import { createSyncArtifactReads, runSyncFileServiceRequest } from "./syncFileRequests";
import {
  generateMachinePairingPin,
  resetBrainMachineSyncStoresForTests,
  resolveBrainMachineSyncStores,
} from "./brainMachineSyncStores";
import { createSharedSyncListener, SYNC_RELAY_BRIDGE_PROOF_HEADER } from "./sharedSyncListener";
import type { SyncLoopbackProbeResult } from "./syncLoopbackProbe";
import { createSyncPairingStore, type SyncPairingRecord } from "./syncPairingStore";
import type { SyncHostSingletonConflict } from "./syncHostSingleton";
import { createSyncPinStore } from "./syncPinStore";
import { createLaneShareGrantService } from "./laneShareGrantService";
import { createLaneShareAgentRate, createLaneShareHostService } from "./laneShareHostService";
import { LANE_SHARE_MAX_GUEST_DRAFTS } from "./laneShareGuestPolicy";
import { createLaneShareRightsStore, ensureLaneShareRightsSchema } from "../../../../desktop/src/main/services/lanes/laneShareRightsStore";
import { openKvDb } from "../../../../desktop/src/main/services/state/kvDb";
import { laneSharePresetRights, type LaneShareRights } from "../../../../desktop/src/shared/laneShareRights";
import { PAIR_FAILURE_THRESHOLD } from "./syncPairFailureTracker";
import { setMachineUpdateRemoteCommands } from "./machineUpdateRemoteCommands";
import { buildSyncDpopChallenge, sha256Hex, syncDpopKeyThumbprint } from "./syncDpop";
import {
  buildRelayReauthorizationChallenge,
  sha256RelayToken,
} from "./relayAuthorization";
import { DEFAULT_SYNC_MAX_FRAME_BYTES, encodeSyncEnvelope, parseSyncEnvelope, SYNC_RUNTIME_ONLY_CAPABILITY, wsDataToText, type ParsedSyncEnvelope } from "./syncProtocol";
import { configureSyncHostRecovery, resetSyncHostRecoveryForTests } from "./syncHostRecovery";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import { verifyClerkAccountAttestation } from "../account/accountAttestationVerifier";
import {
  buildAdoptChallengeSignatureInput,
  buildAdoptHelloAad,
  buildAdoptHelloOkAad,
  deriveAdoptSessionKey,
  generateX25519EphemeralKeyPair,
  seal,
  unseal,
  verifyEd25519,
} from "../../../../desktop/src/shared/sync/adoptChannelCrypto";
import { createMachineIdentitySigningStore } from "./machineIdentitySigningStore";
import { SYNC_HOST_RECOVER_ACTION } from "../../../../desktop/src/shared/types/syncHostRecovery";

// The sync host now binds to all interfaces (0.0.0.0) by default so phones on
// the LAN can reach it. These tests assert the LOOPBACK-only posture (no LAN
// Bonjour advertisement), which is now an opt-in mode selected via
// ADE_SYNC_BIND_HOST=127.0.0.1. SYNC_HOST_BIND_HOST is captured at module-load,
// so this must be set (via vi.hoisted) before syncHostService.ts is imported.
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

const publishMock = vi.hoisted(() => vi.fn());
const bonjourDestroyMock = vi.hoisted(() => vi.fn());
const bonjourConstructorMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
/**
 * `execFile` stand-in for the Tailscale CLI. Without an implementation every
 * call goes to the real `execFile`, promisified the real way.
 */
const execFileMock = vi.hoisted(() =>
  vi.fn<[string, readonly string[]], Promise<{ stdout: string; stderr: string }>>()
);

vi.mock("bonjour-service", () => ({
  Bonjour: bonjourConstructorMock,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const actualAsync = promisify(actual.execFile);
  const execFile = Object.assign(
    (...callArgs: unknown[]) => (actual.execFile as (...a: unknown[]) => unknown)(...callArgs),
    {
      [promisify.custom]: (file: string, fileArgs: readonly string[], options?: unknown) =>
        execFileMock.getMockImplementation()
          ? execFileMock(file, fileArgs)
          : actualAsync(file, fileArgs as string[], options as never),
    },
  );
  return {
    ...actual,
    execFile,
    spawn: spawnMock,
  };
});

function resetSyncHostMocks() {
  publishMock.mockReset();
  spawnMock.mockReset();
  bonjourDestroyMock.mockReset();
  bonjourConstructorMock.mockReset();
  spawnMock.mockImplementation(() => ({ kill: vi.fn(), once: vi.fn(), unref: vi.fn() }));
}

describe("resolveSyncHostInboundProjectScope", () => {
  it("keeps runtime-scoped envelopes projectless", () => {
    expect(resolveSyncHostInboundProjectScope("hello", "project-1", "project-1")).toEqual({
      ok: true,
      projectId: null,
      usedSingleProjectFallback: false,
    });
    expect(resolveSyncHostInboundProjectScope("project_catalog_request", null, "project-1")).toEqual({
      ok: true,
      projectId: null,
      usedSingleProjectFallback: false,
    });
  });

  it("rejects project-scoped envelopes for a different active project", () => {
    expect(resolveSyncHostInboundProjectScope("changeset_ack", "project-2", "project-1")).toMatchObject({
      ok: false,
      code: "project_mismatch",
      expectedProjectId: "project-1",
      receivedProjectId: "project-2",
    });
  });

  it("rejects project-scoped envelopes when no project is open", () => {
    expect(resolveSyncHostInboundProjectScope("terminal_subscribe", "project-1", null)).toMatchObject({
      ok: false,
      code: "project_not_open",
      expectedProjectId: null,
      receivedProjectId: "project-1",
    });
  });
});

describe("buildSyncHostHelloOkPayload", () => {
  it("acknowledges invalidation-only sync only to peers that requested it", () => {
    const peer = {
      deviceId: "browser-1",
      deviceName: "ADE Browser",
      platform: "macOS",
      deviceType: "browser",
      siteId: "browser-site-1",
      dbVersion: 0,
      capabilities: [SYNC_INVALIDATION_ONLY_V1_CAPABILITY],
    } satisfies SyncPeerMetadata;
    const base = {
      brain: peer,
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

    expect(buildSyncHostHelloOkPayload({ ...base, peer }).features.invalidationOnlyV1).toEqual({ enabled: true });
    expect(buildSyncHostHelloOkPayload({ ...base, peer }).features).not.toHaveProperty("chunkedEnvelopes");
    expect(buildSyncHostHelloOkPayload({
      ...base,
      peer,
      chunkedEnvelopes: true,
    }).features.chunkedEnvelopes).toEqual({
      enabled: true,
      maxFrameBytes: DEFAULT_SYNC_MAX_FRAME_BYTES,
    });
    expect(buildSyncHostHelloOkPayload({ ...base, peer }).features).not.toHaveProperty("compactInvalidationV1");
    expect(buildSyncHostHelloOkPayload({
      ...base,
      peer: {
        ...peer,
        capabilities: [
          SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
          SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
        ],
      },
    }).features.compactInvalidationV1).toEqual({ enabled: true });
    const phoneFeatures = buildSyncHostHelloOkPayload({
      ...base,
      peer: {
        ...peer,
        deviceType: "phone",
        capabilities: [
          SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
          SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
        ],
      },
    }).features;
    expect(phoneFeatures).not.toHaveProperty("invalidationOnlyV1");
    expect(phoneFeatures).not.toHaveProperty("compactInvalidationV1");
  });

  it("advertises the runtime RPC channel + port-forward only when the peer is an authorized desktop host", () => {
    const desktop = {
      deviceId: "mac-studio-1",
      deviceName: "Mac Studio",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "desktop-site-1",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const base = {
      brain: desktop,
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

    const enabled = buildSyncHostHelloOkPayload({
      ...base,
      peer: desktop,
      runtimeChannelEnabled: true,
    });
    expect(enabled.features.rpcChannel).toBe(true);
    expect(enabled.features.portForward).toBe(true);

    const disabled = buildSyncHostHelloOkPayload({
      ...base,
      peer: desktop,
      runtimeChannelEnabled: false,
    });
    expect(disabled.features.rpcChannel).toBe(false);
    expect(disabled.features.portForward).toBe(false);
  });

  it("derives runtime-channel authorization from the pairing record, not spoofed hello metadata", () => {
    const spoofedDesktopHello = {
      deviceId: "paired-mobile-1",
      deviceName: "Spoofed desktop",
      platform: "macOS",
      deviceType: "desktop",
      siteId: "paired-mobile-site-1",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const record = (runtimeHostGranted: boolean): SyncPairingRecord => ({
      secretHash: "hash",
      createdAt: "2026-07-10T00:00:00.000Z",
      lastUsedAt: null,
      peerName: "Paired peer",
      peerPlatform: "macOS",
      peerDeviceType: "desktop",
      runtimeHostGranted,
    });
    const base = {
      peer: spoofedDesktopHello,
      brain: spoofedDesktopHello,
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

    const ungranted = buildSyncHostHelloOkPayload({
      ...base,
      runtimeChannelEnabled: isRuntimeHostPairingRecord(record(false)),
    });
    expect(ungranted.features.rpcChannel).toBe(false);
    expect(ungranted.features.portForward).toBe(false);

    const genuineDesktop = buildSyncHostHelloOkPayload({
      ...base,
      runtimeChannelEnabled: isRuntimeHostPairingRecord(record(true)),
    });
    expect(genuineDesktop.features.rpcChannel).toBe(true);
    expect(genuineDesktop.features.portForward).toBe(true);
  });
});

describe("runtime-only paired host changesets", () => {
  const metadata = {
    deviceId: "desktop-runtime-1",
    deviceName: "Desktop runtime",
    platform: "macOS",
    deviceType: "desktop",
    siteId: "desktop-runtime-site-1",
    dbVersion: 0,
    capabilities: [SYNC_RUNTIME_ONLY_CAPABILITY],
  } satisfies SyncPeerMetadata;
  const pairingRecord = (runtimeHostGranted: boolean): SyncPairingRecord => ({
    secretHash: "hash",
    createdAt: "2026-07-10T00:00:00.000Z",
    lastUsedAt: null,
    peerName: "Paired peer",
    peerPlatform: "macOS",
    peerDeviceType: "desktop",
    runtimeHostGranted,
  });

  it("suppresses CRDT only for an authenticated runtime-host grant", () => {
    expect(isRuntimeOnlySyncPeer({
      authKind: "paired",
      pairingRecord: pairingRecord(true),
      metadata,
    })).toBe(true);

    expect(isRuntimeOnlySyncPeer({
      authKind: "paired",
      pairingRecord: pairingRecord(false),
      metadata,
    })).toBe(false);
    expect(isRuntimeOnlySyncPeer({
      authKind: "bootstrap",
      pairingRecord: pairingRecord(true),
      metadata,
    })).toBe(false);
    expect(isRuntimeOnlySyncPeer({
      authKind: "paired",
      pairingRecord: pairingRecord(true),
      metadata: { ...metadata, capabilities: [] },
    })).toBe(false);
  });
});

function makeChange(dbVersion: number, seq: number, value = `value-${seq}`): CrsqlChangeRow {
  return {
    table: "kv",
    pk: `key-${seq}`,
    cid: "value",
    val: value,
    col_version: dbVersion,
    db_version: dbVersion,
    site_id: "site-host",
    cl: 1,
    seq,
  };
}

describe("selectChangesetBatchChunk", () => {
  it("keeps a single db_version together when the row limit would split it", () => {
    const changes = [
      ...Array.from({ length: 400 }, (_, seq) => makeChange(7, seq)),
      makeChange(8, 400),
    ];

    const chunk = selectChangesetBatchChunk({
      changes,
      fromDbVersion: 0,
      toDbVersion: 8,
      maxRows: 250,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });

    expect(chunk?.changes).toHaveLength(400);
    expect(chunk?.changes.every((change) => change.db_version === 7)).toBe(true);
    expect(chunk?.toDbVersion).toBe(7);
  });

  it("includes one oversized row so sync can keep making progress", () => {
    const oversizedChange = makeChange(4, 0, "x".repeat(1024));
    const nextChange = makeChange(5, 1, "next-version");

    const chunk = selectChangesetBatchChunk({
      changes: [oversizedChange, nextChange],
      fromDbVersion: 0,
      toDbVersion: 5,
      maxRows: 250,
      maxBytes: 16,
    });

    expect(chunk?.changes).toEqual([oversizedChange]);
    expect(chunk?.toDbVersion).toBe(4);
  });
});

describe("brain project actions fallback handler", () => {
  it("answers a sealed account challenge on a brain with no project: signed when well formed, readable when not", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    const credentials = new EncryptedFileCredentialStore({ secretsDir, keyMaterial: { read: () => null } });
    credentials.setSync("test.bootstrap", "bootstrap-token");
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
      projectCatalogProvider: { listProjects: vi.fn(async () => ({ projects: [] })), prepareProjectConnection: vi.fn() },
      bootstrapCredentialStore: credentials,
      bootstrapTokenKey: "test.bootstrap",
      secretsDir,
      localDeviceIdPath: path.join(secretsDir, "device-id"),
      localSiteIdPath: path.join(secretsDir, "site-id"),
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "direct",
    }));
    let client: WebSocket | null = null;
    let fresh: WebSocket | null = null;
    try {
      await once(server, "listening");
      client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      // The first frame a desktop or phone sends when it adopts a machine over
      // sealed credentials. A fresh cloud box has no project yet, and it must
      // still answer, or no other machine on the account can reach it.
      const nonce = Buffer.alloc(32, 7);
      const ephemeral = generateX25519EphemeralKeyPair();
      client.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "adopt-challenge",
        payload: {
          v: 1,
          nonce: nonce.toString("base64"),
          clientEphemeralPublicKey: ephemeral.publicKeyRaw.toString("base64"),
        },
      }));
      const answer = await waitForEnvelope(envelopes, "account_challenge_ok", "adopt-challenge");
      const challenge = answer.payload as {
        hostDeviceId: string;
        ts: number;
        hostEphemeralPublicKey: string;
        signature: string;
        aead?: string;
      };
      const signing = createMachineIdentitySigningStore({
        filePath: path.join(secretsDir, "machine-identity-signing.json"),
      }).getOrCreate();
      expect(verifyEd25519(
        Buffer.from(signing.publicKeyRawBase64, "base64"),
        buildAdoptChallengeSignatureInput({
          hostDeviceId: challenge.hostDeviceId,
          nonce: nonce.toString("base64"),
          clientEphemeralPublicKey: ephemeral.publicKeyRaw.toString("base64"),
          hostEphemeralPublicKey: challenge.hostEphemeralPublicKey,
          ts: challenge.ts,
          ...(challenge.aead ? { aead: challenge.aead } : {}),
        }),
        Buffer.from(challenge.signature, "base64"),
      )).toBe(true);

      // A malformed one gets a readable refusal, never the generic invalid_hello.
      // On a fresh connection: this one already holds a challenge, and would
      // refuse a second before ever reading it.
      fresh = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const freshEnvelopes = trackClientEnvelopes(fresh).envelopes;
      await new Promise<void>((resolve, reject) => {
        fresh!.once("open", resolve);
        fresh!.once("error", reject);
      });
      fresh.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "bad-challenge",
        payload: { v: 1, nonce: "bm9uY2U=", clientEphemeralPublicKey: "a2V5" },
      }));
      const refusal = await waitForEnvelope(freshEnvelopes, "account_challenge_error", "bad-challenge");
      const message = (refusal.payload as { message?: string }).message?.trim() ?? "";
      expect(message).toBeTruthy();
      expect(message).not.toMatch(/already active/i);
      expect(freshEnvelopes.some((entry) => entry.type === "hello_error")).toBe(false);
    } finally {
      fresh?.close();
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it("closes a fallback Relay peer when its account proof expires", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    const pairing = createSpoofedDesktopPairing(secretsDir);
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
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
      accountAuthService: {
        getStatus: () => ({
          signedIn: true,
          userId: "account-a",
          email: null,
          name: null,
          expiresAt: null,
        }),
        getAccessToken: async () => "host-account-token",
      },
      getAccountAttestationConfig: () => ({
        issuer: "https://issuer.example",
        jwksUrl: "https://issuer.example/jwks",
        oauthClientId: "client-id",
      }),
      verifyAccountAttestation: async () => ({
        userId: "account-a",
        expiresAtMs: Date.now() + 100,
      }) as never,
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "relay-bridge",
    }));
    let client: WebSocket | null = null;
    try {
      await once(server, "listening");
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        client!.once("close", (code, reason) => resolve({
          code,
          reason: reason.toString("utf8"),
        }));
      });
      sendSpoofedPairedHello(
        client,
        pairing.helloPeer,
        pairing.secret,
        "client-account-token",
      );
      const hello = await waitForEnvelope(envelopes, "hello_ok", "spoofed-hello");
      // A desktop must not be offered the HTTP upload route through the relay.
      expect(hello.payload).toMatchObject({ connectionTransport: "relay" });
      await expect(closed).resolves.toEqual({
        code: 4003,
        reason: "DAEX Relay account proof expired",
      });
    } finally {
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it("refuses rpc/fwd when a PIN-authorized brain pairing request merely claims desktop", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    const pairing = createSpoofedDesktopPairing(secretsDir);
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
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
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => {
      handler({
        ws,
        remoteAddress: request.socket.remoteAddress ?? null,
        remotePort: request.socket.remotePort ?? null,
        transportOrigin: "direct",
      });
    });
    let client: WebSocket | null = null;
    try {
      await once(server, "listening");
      const address = server.address();
      expect(typeof address).toBe("object");
      const port = typeof address === "object" && address ? address.port : 0;
      expect(port).toBeGreaterThan(0);
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      sendSpoofedPairedHello(client, pairing.helloPeer, pairing.secret);
      await expectSpoofedRuntimeChannelRefused(client, envelopes);
    } finally {
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it("rate-limits failed PIN pairing attempts before a project host owns the listener", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    const pinPath = path.join(secretsDir, "sync-pin.json");
    createSyncPinStore({ filePath: pinPath }).setPin("428193");

    const logger = createDiscoveryLogger();
    const bootstrapTokenPath = path.join(secretsDir, "sync-bootstrap-token");
    const handler = createBrainProjectActionsSyncHandler({
      logger,
      projectCatalogProvider: {
        listProjects: vi.fn(async () => ({ projects: [] })),
        prepareProjectConnection: vi.fn(async () => ({
          ok: false,
          message: "No hosted project is ready.",
        })),
      },
      bootstrapCredentialStore: new EncryptedFileCredentialStore({
        secretsDir,
        keyMaterial: { read: () => null },
      }),
      secretsDir,
      localDeviceIdPath: path.join(secretsDir, "sync-device-id"),
      localSiteIdPath: path.join(secretsDir, "sync-site-id"),
    });
    expect(fs.existsSync(bootstrapTokenPath)).toBe(false);
    expect(fs.existsSync(path.join(secretsDir, "credentials.json.enc"))).toBe(true);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => {
      handler({
        ws,
        remoteAddress: request.socket.remoteAddress ?? null,
        remotePort: request.socket.remotePort ?? null,
        transportOrigin: "direct",
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", () => resolve());
        server.once("error", reject);
      });
      const address = server.address();
      expect(typeof address).toBe("object");
      const port = typeof address === "object" && address ? address.port : 0;
      expect(port).toBeGreaterThan(0);

      const sendPairingRequest = async (requestId: string, code: string, deviceId: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        const envelopes: ParsedSyncEnvelope[] = [];
        ws.on("message", (raw) => {
          envelopes.push(parseSyncEnvelope(wsDataToText(raw)));
        });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        const closed = new Promise<{ code: number; reason: string }>((resolve) => {
          ws.once("close", (closeCode, reason) => {
            resolve({ code: closeCode, reason: reason.toString("utf8") });
          });
        });
        ws.send(encodeSyncEnvelope({
          type: "pairing_request",
          requestId,
          payload: {
            code,
            peer: {
              deviceId,
              deviceName: "Fallback iPhone",
              platform: "iOS",
              deviceType: "phone",
              siteId: `${deviceId}-site`,
              dbVersion: 0,
            },
          },
        }));
        const response = await waitForValue(
          () => envelopes.find((envelope) => envelope.type === "pairing_result"),
          `pairing_result ${requestId}`,
        );
        return {
          payload: response.payload as {
            ok: boolean;
            error?: { code?: string; message?: string };
          },
          closed: await closed,
        };
      };

      for (let attempt = 0; attempt < PAIR_FAILURE_THRESHOLD; attempt += 1) {
        const failed = await sendPairingRequest(`bad-pin-${attempt}`, "000000", `ios-bad-${attempt}`);
        expect(failed.payload.ok).toBe(false);
        expect(failed.payload.error?.code).toBe("invalid_pin");
        expect(failed.closed.code).toBe(4003);
      }

      const limited = await sendPairingRequest("bad-pin-cooldown", "000000", "ios-rate-limited");
      expect(limited.payload.ok).toBe(false);
      expect(limited.payload.error?.code).toBe("pairing_failed");
      expect(limited.payload.error?.message).toMatch(/Too many failed PIN attempts/i);
      expect(limited.closed.code).toBe(4004);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });
});

function createDiscoveryLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createTempProjectRoot(): { projectRoot: string; cleanup: () => void } {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-sync-discovery-"));
  return {
    projectRoot,
    cleanup: () => fs.rmSync(projectRoot, { recursive: true, force: true }),
  };
}

function createSpoofedDesktopPairing(secretsDir: string) {
  fs.mkdirSync(secretsDir, { recursive: true });
  const pinPath = path.join(secretsDir, "sync-pin.json");
  const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
  const pinStore = createSyncPinStore({ filePath: pinPath });
  pinStore.setPin("428193");
  const recordedPeer = {
    deviceId: "spoofed-mobile-1",
    deviceName: "Self-claimed desktop",
    platform: "macOS",
    deviceType: "desktop",
    siteId: "spoofed-mobile-site-1",
    dbVersion: 0,
  } satisfies SyncPeerMetadata;
  const { secret } = createSyncPairingStore({
    filePath: pairingSecretsPath,
    pinStore,
  }).pairPeer(recordedPeer, "428193");
  return {
    pairingSecretsPath,
    pinPath,
    pinStore,
    secret,
    helloPeer: {
      ...recordedPeer,
      deviceName: "Self-claimed desktop",
    } satisfies SyncPeerMetadata,
  };
}

function sendSpoofedPairedHello(
  client: WebSocket,
  peer: SyncPeerMetadata,
  secret: string,
  relayAccountToken?: string,
): void {
  client.send(encodeSyncEnvelope({
    type: "hello",
    requestId: "spoofed-hello",
    payload: {
      peer,
      auth: {
        kind: "paired",
        deviceId: peer.deviceId,
        secret,
        relayAccountToken,
      },
    },
  }));
}

async function expectSpoofedRuntimeChannelRefused(
  client: WebSocket,
  envelopes: ParsedSyncEnvelope[],
): Promise<void> {
  const hello = await waitForEnvelope(envelopes, "hello_ok", "spoofed-hello");
  expect(hello.payload).toMatchObject({
    features: { rpcChannel: false, portForward: false },
  });
  client.send(encodeSyncEnvelope({
    type: "rpc_open",
    payload: { channelId: "spoofed-rpc" },
  }));
  client.send(encodeSyncEnvelope({
    type: "fwd_open",
    payload: { forwardId: "spoofed-forward", host: "127.0.0.1", port: 4173 },
  }));
  const rpcClose = await waitForValue(
    () => envelopes.find((envelope) =>
      envelope.type === "rpc_close"
      && (envelope.payload as { channelId?: unknown }).channelId === "spoofed-rpc"),
    "spoofed rpc_close",
  );
  const forwardClose = await waitForValue(
    () => envelopes.find((envelope) =>
      envelope.type === "fwd_close"
      && (envelope.payload as { forwardId?: unknown }).forwardId === "spoofed-forward"),
    "spoofed fwd_close",
  );
  expect(rpcClose.payload).toMatchObject({
    reason: "Runtime channel is only available to desktop clients.",
  });
  expect(forwardClose.payload).toMatchObject({
    reason: "Runtime channel is only available to desktop clients.",
  });
}

function createDiscoveryProject(overrides: Partial<SyncMobileProjectSummary>): SyncMobileProjectSummary {
  return {
    id: "project-1",
    displayName: "Project",
    rootPath: "/srv/project",
    defaultBaseRef: "main",
    lastOpenedAt: "2026-05-10T12:00:00.000Z",
    laneCount: 0,
    isAvailable: true,
    isCached: true,
    isOpen: false,
    ...overrides,
  };
}

function createHostArgs(projectRoot: string, projects: SyncMobileProjectSummary[]) {
  return {
    db: {
      sync: {
        getSiteId: () => "site-host-1",
        getDbVersion: () => 7,
        discardUnpublishedChangesForTables: () => {},
      },
    },
    logger: createDiscoveryLogger(),
    projectRoot,
    port: 0,
    discoveryEnabled: true,
    runtimeKind: "headless" as const,
    runtimeVersion: "2.0.0",
    heartbeatIntervalMs: 60_000,
    pollIntervalMs: 60_000,
    brainStatusIntervalMs: 60_000,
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
        name: "ADE Build Host",
        platform: "linux",
        deviceType: "vps",
        createdAt: "2026-05-10T12:00:00.000Z",
        updatedAt: "2026-05-10T12:00:00.000Z",
        lastSeenAt: "2026-05-10T12:00:00.000Z",
        lastHost: "build-host.local",
        lastPort: 8787,
        tailscaleIp: "100.64.0.10",
        ipAddresses: ["192.168.1.50"],
        metadata: { tailscaleDnsName: "ade-build.tailnet.ts.net." },
      }),
    },
    fileService: {},
    laneService: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      archive: vi.fn(),
    },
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
    sessionService: {
      list: () => [],
      get: () => null,
      readTranscriptTail: async () => "",
    },
    ptyService: {
      create: vi.fn(),
      readTranscriptTail: vi.fn(async () => ""),
      hasLivePty: () => true,
      enrichSessions: (rows: unknown[]) => rows,
    },
    computerUseArtifactBrokerService: {
      listArtifacts: () => [],
    },
    projectCatalogProvider: {
      listProjects: vi.fn(async () => ({ projects })),
      prepareProjectConnection: vi.fn(),
    },
  };
}

describe("sync host account authentication", () => {
  const issuer = "https://sync-host-clerk.test";
  const oauthClientId = "sync-host-client";
  const ownerUserId = "user_sync_owner";
  let jwksServer: Server;
  let jwksUrl = "";
  let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

  beforeAll(async () => {
    const keyPair = await generateKeyPair("RS256", { extractable: true });
    signingKey = keyPair.privateKey;
    const publicJwk = await exportJWK(keyPair.publicKey);
    const jwks = { keys: [{ ...publicJwk, alg: "RS256", kid: "sync-host-test-key", use: "sig" }] };
    jwksServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(jwks));
    });
    await new Promise<void>((resolve, reject) => {
      jwksServer.once("error", reject);
      jwksServer.listen(0, "127.0.0.1", resolve);
    });
    jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/jwks`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      jwksServer.close((error) => error ? reject(error) : resolve());
    });
  });

  async function mintAccountToken(
    sub = ownerUserId,
    expiresInSeconds = 600,
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: "sync-host-test-key" })
      .setIssuer(issuer)
      .setSubject(sub)
      .setAudience(oauthClientId)
      .setIssuedAt(now)
      .setExpirationTime(now + expiresInSeconds)
      .sign(signingKey);
  }

  function makeDpopKeyPair() {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const publicKeyX963 = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]).toString("base64");
    return { privateKey, publicKeyX963 };
  }

  function signAccountDpop(args: {
    privateKey: ReturnType<typeof makeDpopKeyPair>["privateKey"];
    publicKeyX963: string;
    deviceId: string;
    accountToken: string;
    advertisedPublicKeyX963?: string;
    signedDeviceId?: string;
  }) {
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = `account-${args.deviceId}-${Math.random()}`;
    const challenge = buildSyncDpopChallenge({
      deviceId: args.signedDeviceId ?? args.deviceId,
      secretSha256Hex: sha256Hex(args.accountToken),
      timestamp,
      nonce,
    });
    return {
      publicKey: args.advertisedPublicKeyX963 ?? args.publicKeyX963,
      timestamp,
      nonce,
      signature: createSign("sha256")
        .update(challenge, "utf8")
        .sign(args.privateKey)
        .toString("base64"),
    };
  }

  function signPairedDpop(args: {
    privateKey: ReturnType<typeof makeDpopKeyPair>["privateKey"];
    publicKeyX963: string;
    deviceId: string;
    secret: string;
    timestamp?: number;
  }) {
    const timestamp = args.timestamp ?? Math.floor(Date.now() / 1000);
    const nonce = `paired-${args.deviceId}-${Math.random()}`;
    const challenge = buildSyncDpopChallenge({
      deviceId: args.deviceId,
      secretSha256Hex: sha256Hex(args.secret),
      timestamp,
      nonce,
    });
    return {
      publicKey: args.publicKeyX963,
      timestamp,
      nonce,
      signature: createSign("sha256")
        .update(challenge, "utf8")
        .sign(args.privateKey)
        .toString("base64"),
    };
  }

  function signRelayReauthorization(args: {
    privateKey: ReturnType<typeof makeDpopKeyPair>["privateKey"];
    deviceId: string;
    relayAccountToken: string;
    challenge: string;
    nonce?: string;
  }) {
    const timestamp = Math.floor(Date.now() / 1_000);
    const nonce = args.nonce ?? `relay-${args.deviceId}-${Math.random()}`;
    const canonical = buildRelayReauthorizationChallenge({
      deviceId: args.deviceId,
      relayAccountTokenSha256: sha256RelayToken(args.relayAccountToken),
      challenge: args.challenge,
      timestamp,
      nonce,
    });
    return {
      timestamp,
      nonce,
      signature: createSign("sha256")
        .update(canonical, "utf8")
        .sign(args.privateKey)
        .toString("base64"),
    };
  }

  function accountDependencies(signedIn = true) {
    return {
      accountAuthService: {
        getStatus: () => ({
          signedIn,
          userId: signedIn ? ownerUserId : null,
          email: null,
          name: null,
          expiresAt: null,
        }),
        getAccessToken: async () => {
          if (!signedIn) throw new Error("Signed out");
          return "host-account-lease";
        },
      },
      getAccountAttestationConfig: () => ({
        issuer,
        jwksUrl,
        oauthClientId,
      }),
    };
  }

  async function openAccountClient(port: number, relayBridgeProof?: string | null) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, relayBridgeProof
      ? { headers: { [SYNC_RELAY_BRIDGE_PROOF_HEADER]: relayBridgeProof } }
      : undefined);
    const tracked = trackClientEnvelopes(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return { ws, ...tracked };
  }

  function sendAccountHello(args: {
    ws: WebSocket;
    peer: SyncPeerMetadata;
    accountToken: string;
    dpop?: ReturnType<typeof signAccountDpop> | null;
    runtimeHostGrant?: string | null;
  }): void {
    args.ws.send(encodeSyncEnvelope({
      type: "hello",
      payload: {
        peer: args.peer,
        auth: {
          kind: "account",
          deviceId: args.peer.deviceId,
          accountToken: args.accountToken,
          dpop: args.dpop ?? null,
          runtimeHostGrant: args.runtimeHostGrant ?? null,
        },
      },
    }));
  }

  function sendPairedHello(args: {
    ws: WebSocket;
    peer: SyncPeerMetadata;
    secret: string;
    dpop: ReturnType<typeof signPairedDpop>;
    relayAccountToken?: string | null;
  }): void {
    args.ws.send(encodeSyncEnvelope({
      type: "hello",
      payload: {
        peer: args.peer,
        auth: {
          kind: "paired",
          deviceId: args.peer.deviceId,
          secret: args.secret,
          dpop: args.dpop,
          relayAccountToken: args.relayAccountToken ?? null,
        },
      },
    }));
  }

  it("requires paired relay authorization after sealed adoption on the same socket", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const machineIdentitySigningStore = createMachineIdentitySigningStore({ filePath: path.join(secretsDir, "identity.json") });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      deviceRegistryService: { ...base.deviceRegistryService, upsertPeerMetadata: vi.fn() },
      ...accountDependencies(),
      pinStore,
      pairingStore,
      pairingSecretsPath,
      machineIdentitySigningStore,
      sharedListener: listener,
      discoveryEnabled: false,
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const sockets: WebSocket[] = [];
    try {
      const port = await host.waitUntilListening();
      const createWebSocket = () => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
          headers: { [SYNC_RELAY_BRIDGE_PROOF_HEADER]: listener.getRelayBridgeProof() },
        });
        // The relay's own frames; this socket goes straight to the host.
        socket.once("open", () => {
          for (const t of ["accepted", "ready"]) socket.emit("message", Buffer.from(JSON.stringify({ t, v: 2 })), false);
        });
        sockets.push(socket);
        return socket;
      };
      const store = new DesktopPairedMachineStore({ filePath: path.join(secretsDir, "desktop.json") });
      const endpoint = "wss://relay.example/connect/machine-studio";
      const token = await mintAccountToken();
      const pair = () => store.pairWithAccountMachine({
        machineKey: "machine-studio",
        deviceId: "host-device-1",
        name: "Studio",
        platform: "macOS",
        deviceType: "desktop",
        pubkey: `ed25519:${machineIdentitySigningStore.getOrCreate().publicKeyRawBase64}`,
        online: true,
        lastSeenAt: Date.now(),
        reachableEndpoints: [{ kind: "relay", url: endpoint }],
      }, token, "Desktop", { createWebSocket, relayBaseUrls: ["https://relay.example"], accountOwnerUserId: ownerUserId });
      const connection = await openPairedSyncConnection({
        credentials: await pair(), endpoint, createWebSocket, relayAccountToken: token,
      });
      expect(connection.hello.brain.deviceId).toBe("host-device-1");
      expect(sockets).toHaveLength(1);
      connection.close();
      await expect(openPairedSyncConnection({
        credentials: await pair(), endpoint, createWebSocket, relayAccountToken: await mintAccountToken("other-user"),
      })).rejects.toMatchObject({ code: "PAIRED_RUNTIME_RELAY_AUTH_REQUIRED" });
      expect(sockets).toHaveLength(2);
    } finally {
      for (const socket of sockets) socket.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("authenticates a signed sealed account hello over direct transport and seals hello_ok", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const machineIdentitySigningStore = createMachineIdentitySigningStore({
      filePath: path.join(secretsDir, "machine-identity-signing.json"),
    });
    const baseArgs = createHostArgs(projectRoot, []);
    let adoptNow = Date.now();
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingStore,
      pairingSecretsPath,
      machineIdentitySigningStore,
      adoptNow: () => adoptNow,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    const issueChallenge = async (
      client: Awaited<ReturnType<typeof openAccountClient>>,
      requestId: string,
      supportedAeads?: string[],
    ) => {
      const nonce = Buffer.alloc(32, requestId.length);
      const ephemeral = generateX25519EphemeralKeyPair();
      client.ws.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId,
        payload: {
          v: 1,
          nonce: nonce.toString("base64"),
          clientEphemeralPublicKey: ephemeral.publicKeyRaw.toString("base64"),
          ...(supportedAeads ? { supportedAeads } : {}),
        },
      }));
      const envelope = await waitForValue(
        () => client.envelopes.find((entry) =>
          entry.type === "account_challenge_ok" && entry.requestId === requestId
        ),
        `${requestId} challenge`,
      );
      const payload = envelope.payload as {
        v: number;
        hostDeviceId: string;
        ts: number;
        hostEphemeralPublicKey: string;
        signature: string;
        aead?: string;
      };
      const canonical = buildAdoptChallengeSignatureInput({
        hostDeviceId: payload.hostDeviceId,
        nonce: nonce.toString("base64"),
        clientEphemeralPublicKey: ephemeral.publicKeyRaw.toString("base64"),
        hostEphemeralPublicKey: payload.hostEphemeralPublicKey,
        ts: payload.ts,
        ...(payload.aead ? { aead: payload.aead } : {}),
      });
      expect(verifyEd25519(
        Buffer.from(
          machineIdentitySigningStore.getOrCreate().publicKeyRawBase64,
          "base64",
        ),
        canonical,
        Buffer.from(payload.signature, "base64"),
      )).toBe(true);
      return {
        payload,
        sessionKey: deriveAdoptSessionKey({
          privateKey: ephemeral.privateKey,
          peerPublicKeyRaw: Buffer.from(payload.hostEphemeralPublicKey, "base64"),
          nonce,
        }),
      };
    };

    try {
      const port = await host.waitUntilListening();
      const client = await openAccountClient(port);
      clients.push(client);
      const challenge = await issueChallenge(client, "sealed-direct");
      expect(challenge.payload).toMatchObject({
        v: 1,
        hostDeviceId: "host-device-1",
        ts: adoptNow,
      });
      expect(challenge.payload).not.toHaveProperty("aead");
      const duplicateEphemeral = generateX25519EphemeralKeyPair();
      client.ws.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "duplicate-challenge",
        payload: {
          v: 1,
          nonce: Buffer.alloc(32, 9).toString("base64"),
          clientEphemeralPublicKey:
            duplicateEphemeral.publicKeyRaw.toString("base64"),
        },
      }));
      const duplicateChallenge = await waitForValue(
        () => client.envelopes.find((entry) =>
          entry.type === "account_challenge_error"
          && entry.requestId === "duplicate-challenge"
        ),
        "duplicate challenge rejection",
      );
      expect(duplicateChallenge.payload).toMatchObject({
        message: expect.stringMatching(/already active/i),
      });

      const accountToken = await mintAccountToken();
      const dpopKey = makeDpopKeyPair();
      const peer = {
        deviceId: "sealed-direct-device",
        deviceName: "Sealed direct device",
        platform: "macOS",
        deviceType: "desktop",
        siteId: "sealed-direct-site",
        dbVersion: 0,
        appVersion: "1.8.0",
      } satisfies SyncPeerMetadata;
      const accountAuth = {
        deviceId: peer.deviceId,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      };
      client.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "sealed-hello",
        payload: {
          peer,
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: peer.deviceId,
            sealed: seal(
              challenge.sessionKey,
              buildAdoptHelloAad(challenge.payload.hostDeviceId, peer.deviceId),
              Buffer.from(JSON.stringify(accountAuth)),
            ),
          },
        },
      }));
      const sealedHelloOk = await waitForValue(
        () => client.envelopes.find((entry) =>
          entry.type === "hello_ok" && entry.requestId === "sealed-hello"
        ),
        "sealed direct hello_ok",
      );
      expect(sealedHelloOk.payload).toMatchObject({
        v: 1,
        sealed: expect.any(String),
      });
      const openedHelloOk = JSON.parse(unseal(
        challenge.sessionKey,
        buildAdoptHelloOkAad(challenge.payload.hostDeviceId, peer.deviceId),
        (sealedHelloOk.payload as { sealed: string }).sealed,
      ).toString("utf8")) as {
        brain: { deviceId: string };
        connectionTransport: string;
        accountPairing: { deviceId: string; secret: string };
      };
      expect(openedHelloOk).toMatchObject({
        brain: { deviceId: "host-device-1" },
        connectionTransport: "direct",
        accountPairing: {
          deviceId: peer.deviceId,
          secret: expect.any(String),
        },
      });
      expect(pairingStore.authenticate(
        peer.deviceId,
        openedHelloOk.accountPairing.secret,
      )).toBe(true);
      expect(baseArgs.logger.warn).toHaveBeenCalledWith(
        "sync_host.legacy_adoption_aead_unbound",
        {
          deviceId: peer.deviceId,
          clientVersion: "1.8.0",
          aead: "chacha20-poly1305",
          transportOrigin: "direct",
        },
      );
      expect(baseArgs.logger.warn.mock.calls.some(
        ([message]) => message === "sync_host.account_auth_requires_relay",
      )).toBe(false);

      const aesClient = await openAccountClient(port);
      clients.push(aesClient);
      const aesChallenge = await issueChallenge(
        aesClient,
        "aes-challenge",
        ["aes-256-gcm"],
      );
      expect(aesChallenge.payload.aead).toBe("aes-256-gcm");
      const aesPeer = {
        ...peer,
        deviceId: "sealed-aes-device",
        siteId: "sealed-aes-site",
      };
      const aesAccountAuth = {
        deviceId: aesPeer.deviceId,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: aesPeer.deviceId,
          accountToken,
        }),
      };
      aesClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "sealed-aes-hello",
        payload: {
          peer: aesPeer,
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: aesPeer.deviceId,
            sealed: seal(
              aesChallenge.sessionKey,
              buildAdoptHelloAad(
                aesChallenge.payload.hostDeviceId,
                aesPeer.deviceId,
              ),
              Buffer.from(JSON.stringify(aesAccountAuth)),
              undefined,
              "aes-256-gcm",
            ),
          },
        },
      }));
      const aesSealedHelloOk = await waitForValue(
        () => aesClient.envelopes.find((entry) =>
          entry.type === "hello_ok" && entry.requestId === "sealed-aes-hello"
        ),
        "AES sealed direct hello_ok",
      );
      const aesOpenedHelloOk = JSON.parse(unseal(
        aesChallenge.sessionKey,
        buildAdoptHelloOkAad(
          aesChallenge.payload.hostDeviceId,
          aesPeer.deviceId,
        ),
        (aesSealedHelloOk.payload as { sealed: string }).sealed,
        "aes-256-gcm",
      ).toString("utf8")) as {
        brain: { deviceId: string };
        accountPairing: { deviceId: string; secret: string };
      };
      expect(aesOpenedHelloOk).toMatchObject({
        brain: { deviceId: "host-device-1" },
        accountPairing: {
          deviceId: aesPeer.deviceId,
          secret: expect.any(String),
        },
      });
      expect(pairingStore.authenticate(
        aesPeer.deviceId,
        aesOpenedHelloOk.accountPairing.secret,
      )).toBe(true);
      expect(baseArgs.logger.warn.mock.calls.filter(
        ([message]) => message === "sync_host.legacy_adoption_aead_unbound",
      )).toHaveLength(1);

      // A paired device that presents, inside the sealed payload, the secret
      // it holds keeps it: nothing is minted, so no lost reply can strand it.
      const keptSecret = openedHelloOk.accountPairing.secret;
      const keptClient = await openAccountClient(port);
      clients.push(keptClient);
      const keptChallenge = await issueChallenge(keptClient, "sealed-kept");
      keptClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "sealed-kept-hello",
        payload: {
          peer,
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: peer.deviceId,
            sealed: seal(
              keptChallenge.sessionKey,
              buildAdoptHelloAad(keptChallenge.payload.hostDeviceId, peer.deviceId),
              Buffer.from(JSON.stringify({
                ...accountAuth,
                dpop: signAccountDpop({
                  privateKey: dpopKey.privateKey,
                  publicKeyX963: dpopKey.publicKeyX963,
                  deviceId: peer.deviceId,
                  accountToken,
                }),
                pairedSecret: keptSecret,
              })),
            ),
          },
        },
      }));
      const keptHelloOk = await waitForValue(
        () => keptClient.envelopes.find((entry) =>
          entry.type === "hello_ok" && entry.requestId === "sealed-kept-hello"
        ),
        "sealed kept-secret hello_ok",
      );
      const keptOpened = JSON.parse(unseal(
        keptChallenge.sessionKey,
        buildAdoptHelloOkAad(keptChallenge.payload.hostDeviceId, peer.deviceId),
        (keptHelloOk.payload as { sealed: string }).sealed,
      ).toString("utf8")) as { brain: { deviceId: string }; accountPairing?: unknown };
      expect(keptOpened.brain.deviceId).toBe("host-device-1");
      expect(keptOpened).not.toHaveProperty("accountPairing");
      expect(pairingStore.verifySecret(peer.deviceId, keptSecret)).toBe("committed");
      expect(pairingStore.hasPendingRotation(peer.deviceId)).toBe(false);

      const plainClient = await openAccountClient(port);
      clients.push(plainClient);
      const plainPeer = {
        ...peer,
        deviceId: "plain-direct-device",
        siteId: "plain-direct-site",
      };
      sendAccountHello({
        ws: plainClient.ws,
        peer: plainPeer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: plainPeer.deviceId,
          accountToken,
        }),
      });
      await waitForValue(
        () => plainClient.envelopes.find((entry) => entry.type === "hello_error"),
        "plain direct account rejection",
      );
      expect(baseArgs.logger.warn.mock.calls.some(
        ([message]) => message === "sync_host.account_auth_requires_relay",
      )).toBe(true);

      const noChallengeClient = await openAccountClient(port);
      clients.push(noChallengeClient);
      noChallengeClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "missing-challenge",
        payload: {
          peer: { ...peer, deviceId: "missing-challenge-device" },
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: "missing-challenge-device",
            sealed: Buffer.alloc(28).toString("base64"),
          },
        },
      }));
      const missingChallenge = await waitForValue(
        () => noChallengeClient.envelopes.find((entry) =>
          entry.type === "hello_error" && entry.requestId === "missing-challenge"
        ),
        "missing challenge rejection",
      );
      expect(missingChallenge.payload).toMatchObject({
        code: "invalid_hello",
        message: expect.stringMatching(/challenge is required/i),
      });

      const expiredClient = await openAccountClient(port);
      clients.push(expiredClient);
      await issueChallenge(expiredClient, "expired-challenge");
      adoptNow += 60_001;
      expiredClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "expired-hello",
        payload: {
          peer: { ...peer, deviceId: "expired-challenge-device" },
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: "expired-challenge-device",
            sealed: Buffer.alloc(28).toString("base64"),
          },
        },
      }));
      const expired = await waitForValue(
        () => expiredClient.envelopes.find((entry) =>
          entry.type === "hello_error" && entry.requestId === "expired-hello"
        ),
        "expired challenge rejection",
      );
      expect(expired.payload).toMatchObject({
        code: "invalid_hello",
        message: expect.stringMatching(/expired/i),
      });

      const corruptClient = await openAccountClient(port);
      clients.push(corruptClient);
      await issueChallenge(corruptClient, "corrupt-sealed-challenge");
      corruptClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "corrupt-sealed-hello",
        payload: {
          peer: { ...peer, deviceId: "corrupt-sealed-device" },
          auth: {
            kind: "account_sealed",
            v: 1,
            deviceId: "corrupt-sealed-device",
            sealed: Buffer.alloc(28).toString("base64"),
          },
        },
      }));
      const corruptSealed = await waitForValue(
        () => corruptClient.envelopes.find((entry) =>
          entry.type === "hello_error" && entry.requestId === "corrupt-sealed-hello"
        ),
        "corrupt sealed hello rejection",
      );
      expect(corruptSealed.payload).toMatchObject({
        code: "invalid_hello",
        message: expect.stringMatching(/could not be opened/i),
      });
      expect(baseArgs.logger.warn).toHaveBeenCalledWith(
        "sync_host.account_sealed_open_failed",
        expect.objectContaining({
          aead: "chacha20-poly1305",
          transportOrigin: "direct",
        }),
      );

      const incompatibleClient = await openAccountClient(port);
      clients.push(incompatibleClient);
      const incompatibleEphemeral = generateX25519EphemeralKeyPair();
      incompatibleClient.ws.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "incompatible-aead",
        payload: {
          v: 1,
          nonce: Buffer.alloc(32, 11).toString("base64"),
          clientEphemeralPublicKey:
            incompatibleEphemeral.publicKeyRaw.toString("base64"),
          supportedAeads: ["future-aead"],
        },
      }));
      const incompatible = await waitForValue(
        () => incompatibleClient.envelopes.find((entry) =>
          entry.type === "account_challenge_error"
          && entry.requestId === "incompatible-aead"
        ),
        "incompatible AEAD rejection",
      );
      expect(incompatible.payload).toEqual({
        message:
          "No compatible account adoption cipher is available. Update DAEX on both devices.",
      });
      expect(incompatibleClient.envelopes.some(
        (entry) => entry.type === "account_challenge_ok",
      )).toBe(false);
      incompatibleClient.ws.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "incompatible-aead-repeat",
        payload: {
          v: 1,
          nonce: Buffer.alloc(32, 12).toString("base64"),
          clientEphemeralPublicKey:
            incompatibleEphemeral.publicKeyRaw.toString("base64"),
          supportedAeads: ["future-aead"],
        },
      }));
      await waitForValue(
        () => incompatibleClient.envelopes.find((entry) =>
          entry.type === "account_challenge_error"
          && entry.requestId === "incompatible-aead-repeat"
        ),
        "repeated incompatible AEAD rejection",
      );
      expect(baseArgs.logger.warn.mock.calls.filter(
        ([event]) => event === "sync_host.account_challenge_cipher_incompatible",
      )).toHaveLength(1);

      // Well-formed challenges only trigger a public signature and are the
      // normal adoption operation, so they must NEVER trip the abuse throttle —
      // otherwise a few normal relay adoptions (all sharing the loopback origin)
      // would lock every adopter out. Issue several in a row; all are admitted.
      for (let index = 0; index < 8; index += 1) {
        const okClient = await openAccountClient(port);
        clients.push(okClient);
        await issueChallenge(okClient, `well-formed-${index}`);
      }

      // Only MALFORMED challenges (genuine abuse signals) count toward the
      // limiter. Five trip the cooldown; the sixth is throttled — and once
      // tripped, even a subsequent well-formed challenge is refused.
      const sendMalformedChallenge = (
        client: Awaited<ReturnType<typeof openAccountClient>>,
        requestId: string,
      ): void => {
        client.ws.send(encodeSyncEnvelope({
          type: "account_challenge",
          requestId,
          payload: { v: 1, nonce: "not-32-bytes", clientEphemeralPublicKey: "bad" },
        }));
      };
      for (let index = 0; index < PAIR_FAILURE_THRESHOLD; index += 1) {
        const badClient = await openAccountClient(port);
        clients.push(badClient);
        sendMalformedChallenge(badClient, `malformed-${index}`);
        await waitForValue(
          () => badClient.envelopes.find((entry) =>
            entry.type === "account_challenge_error"
            && entry.requestId === `malformed-${index}`
          ),
          `malformed-${index} rejection`,
        );
      }
      const throttledClient = await openAccountClient(port);
      clients.push(throttledClient);
      const throttledEphemeral = generateX25519EphemeralKeyPair();
      throttledClient.ws.send(encodeSyncEnvelope({
        type: "account_challenge",
        requestId: "rate-throttled",
        payload: {
          v: 1,
          nonce: Buffer.alloc(32, 10).toString("base64"),
          clientEphemeralPublicKey:
            throttledEphemeral.publicKeyRaw.toString("base64"),
        },
      }));
      const throttled = await waitForValue(
        () => throttledClient.envelopes.find((entry) =>
          entry.type === "account_challenge_error"
          && entry.requestId === "rate-throttled"
        ),
        "challenge issuance throttle",
      );
      expect(throttled.payload).toMatchObject({
        message: expect.stringMatching(/too many failed authentication attempts/i),
      });
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("commits exactly one concurrent account hello winner for the same connection attempt", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    let verifierCalls = 0;
    let releaseVerifier!: () => void;
    const verifierGate = new Promise<void>((resolve) => { releaseVerifier = resolve; });
    const pairCommit = vi.spyOn(pairingStore, "pairPeerViaAccount");
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      verifyAccountAttestation: vi.fn(async () => {
        verifierCalls += 1;
        if (verifierCalls === 2) releaseVerifier();
        await verifierGate;
        return attestation;
      }),
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const keys = makeDpopKeyPair();
      const attempt = { id: "parallel-account-race", startedAtMs: Date.now() };
      const peer = {
        deviceId: "parallel-account-device",
        deviceName: "Parallel account device",
        platform: "iOS",
        deviceType: "phone",
        siteId: "parallel-account-site",
        dbVersion: 0,
        connectionAttempt: attempt,
      } satisfies SyncPeerMetadata;
      for (let index = 0; index < 2; index += 1) {
        const client = await openAccountClient(port, listener.getRelayBridgeProof());
        clients.push(client);
        sendAccountHello({
          ws: client.ws,
          peer: { ...peer, siteId: `${peer.siteId}-${index}` },
          accountToken,
          dpop: signAccountDpop({
            privateKey: keys.privateKey,
            publicKeyX963: keys.publicKeyX963,
            deviceId: peer.deviceId,
            accountToken,
          }),
        });
      }

      await waitForValue(
        () => clients.flatMap((client) => client.envelopes)
          .filter((envelope) => envelope.type === "hello_ok" || envelope.type === "hello_error").length === 2
          ? true
          : null,
        "concurrent account race results",
      );
      const helloOks = clients.flatMap((client) => client.envelopes)
        .filter((envelope) => envelope.type === "hello_ok");
      const helloErrors = clients.flatMap((client) => client.envelopes)
        .filter((envelope) => envelope.type === "hello_error");
      expect(helloOks).toHaveLength(1);
      expect(helloErrors).toHaveLength(1);
      expect(helloErrors[0]?.payload).toMatchObject({ code: "connection_attempt_superseded" });
      expect(pairCommit).toHaveBeenCalledTimes(1);
      const winnerSecret = (helloOks[0]?.payload as { accountPairing?: { secret?: string } }).accountPairing?.secret;
      expect(winnerSecret).toEqual(expect.any(String));
      expect(pairingStore.authenticate(peer.deviceId, winnerSecret!)).toBe(true);
    } finally {
      pairCommit.mockRestore();
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("invalidates a timed-out account hello before its deferred verifier can mutate pairing state", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    let releaseVerifier!: () => void;
    const verifierGate = new Promise<void>((resolve) => { releaseVerifier = resolve; });
    const verify = vi.fn(async () => {
      await verifierGate;
      return attestation;
    });
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      messageTimeoutMs: 100,
      verifyAccountAttestation: verify,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let client: Awaited<ReturnType<typeof openAccountClient>> | null = null;
    try {
      const peer = {
        deviceId: "timed-out-account-device",
        deviceName: "Timed out account device",
        platform: "iOS",
        deviceType: "phone",
        siteId: "timed-out-account-site",
        dbVersion: 0,
        connectionAttempt: { id: "timed-out-attempt", startedAtMs: Date.now() },
      } satisfies SyncPeerMetadata;
      const keys = makeDpopKeyPair();
      client = await openAccountClient(await host.waitUntilListening(), listener.getRelayBridgeProof());
      sendAccountHello({
        ws: client.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: keys.privateKey,
          publicKeyX963: keys.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseVerifier();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(pairingStore.getPairingRecord(peer.deviceId)).toBeNull();
      expect(client.envelopes.some((envelope) => envelope.type === "hello_ok")).toBe(false);
    } finally {
      releaseVerifier();
      client?.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("keeps direct desktop PIN capability separate from Relay and phone pairing", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    pinStore.setPin("428193");
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const bootstrapTokenPath = path.join(secretsDir, "sync-bootstrap-token");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const logger = createDiscoveryLogger();
    const host = createSyncHostService({
      ...baseArgs,
      logger,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      bootstrapTokenPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    const pair = async (args: {
      deviceId: string;
      relay: boolean;
      relayAccountToken?: string | null;
      deviceType?: "desktop" | "phone";
    }) => {
      const client = await openAccountClient(
        await host.waitUntilListening(),
        args.relay ? listener.getRelayBridgeProof() : null,
      );
      clients.push(client);
      client.ws.send(encodeSyncEnvelope({
        type: "pairing_request",
        requestId: `pair-${args.deviceId}`,
        payload: {
          code: "428193",
          peer: {
            deviceId: args.deviceId,
            deviceName: args.deviceId,
            platform: args.deviceType === "phone" ? "iOS" : "macOS",
            deviceType: args.deviceType ?? "desktop",
            siteId: `${args.deviceId}-site`,
            dbVersion: 0,
          },
          relayAccountToken: args.relayAccountToken ?? null,
        },
      }));
      return await waitForValue(
        () => client.envelopes.find((envelope) => envelope.type === "pairing_result"),
        `pairing result ${args.deviceId}`,
      );
    };

    try {
      const missing = await pair({ deviceId: "relay-missing-account", relay: true });
      expect(missing.payload).toMatchObject({
        ok: false,
        error: { code: "relay_account_required" },
      });
      expect(pairingStore.getPairingRecord("relay-missing-account")).toBeNull();

      const wrongUser = await pair({
        deviceId: "relay-other-account",
        relay: true,
        relayAccountToken: await mintAccountToken("user_someone_else"),
      });
      expect(wrongUser.payload).toMatchObject({
        ok: false,
        error: { code: "relay_account_required" },
      });
      expect(pairingStore.getPairingRecord("relay-other-account")).toBeNull();

      const direct = await pair({ deviceId: "direct-no-account", relay: false });
      expect(direct.payload).toMatchObject({ ok: true });
      expect(pairingStore.getPairingRecord("direct-no-account")).toMatchObject({
        peerDeviceType: "desktop",
        runtimeHostGranted: true,
      });

      const directPhone = await pair({
        deviceId: "direct-phone",
        relay: false,
        deviceType: "phone",
      });
      expect(directPhone.payload).toMatchObject({ ok: true });
      expect(pairingStore.getPairingRecord("direct-phone")).toMatchObject({
        peerDeviceType: "phone",
        runtimeHostGranted: false,
      });

      const sameAccount = await pair({
        deviceId: "relay-same-account",
        relay: true,
        relayAccountToken: await mintAccountToken(),
      });
      expect(sameAccount.payload).toMatchObject({ ok: true });
      expect(pairingStore.getPairingRecord("relay-same-account")).toMatchObject({
        peerDeviceType: "desktop",
        runtimeHostGranted: false,
      });

      const bootstrapClient = await openAccountClient(
        await host.waitUntilListening(),
        listener.getRelayBridgeProof(),
      );
      clients.push(bootstrapClient);
      bootstrapClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "legacy-bootstrap-over-relay",
        payload: {
          peer: {
            deviceId: "legacy-relay-peer",
            deviceName: "Legacy Relay peer",
            platform: "iOS",
            // Anyone who reaches the port can send this; the log must stay bounded.
            deviceType: "x".repeat(200_000),
            siteId: "legacy-relay-site",
            dbVersion: 0,
          },
          auth: {
            kind: "bootstrap",
            token: fs.readFileSync(bootstrapTokenPath, "utf8").trim(),
          },
        },
      }));
      const bootstrapRejected = await waitForValue(
        () => bootstrapClient.envelopes.find((envelope) => envelope.type === "hello_error"),
        "legacy Relay bootstrap rejection",
      );
      expect(bootstrapRejected.payload).toMatchObject({
        code: "relay_account_required",
        message: "Sign in with the same DAEX account on both machines.",
      });
      const rejection = vi.mocked(logger.warn).mock.calls.find(([event]) => event === "sync_host.hello_rejected")?.[1];
      expect(rejection).toMatchObject({ code: "relay_account_required", authKind: "bootstrap" });
      expect(String(rejection?.deviceType).length).toBeLessThanOrEqual(32);
      expect(JSON.stringify(rejection)).not.toContain("legacy-relay-peer");
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("adopts through an authenticated relay handoff and returns credentials for ordinary paired DPoP", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const runtimeHostGrant = pairingStore.issueRuntimeHostGrant();
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    let host: ReturnType<typeof createSyncHostService> | null = null;
    let client: Awaited<ReturnType<typeof openAccountClient>> | null = null;
    let pairedClient: Awaited<ReturnType<typeof openAccountClient>> | null = null;
    try {
      const port = await listener.ensureListening([0]);
      client = await openAccountClient(port, listener.getRelayBridgeProof());
      const peer = {
        deviceId: "account-desktop-runtime",
        deviceName: "Account desktop runtime",
        platform: "macOS",
        deviceType: "desktop",
        siteId: "account-desktop-runtime-site",
        dbVersion: 0,
        capabilities: [SYNC_RUNTIME_ONLY_CAPABILITY],
      } satisfies SyncPeerMetadata;
      const accountToken = await mintAccountToken();
      const dpopKey = makeDpopKeyPair();
      sendAccountHello({
        ws: client.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
        runtimeHostGrant,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.envelopes).toEqual([]);

      host = createSyncHostService({
        ...baseArgs,
        ...accountDependencies(),
        pinStore,
        pairingSecretsPath,
        sharedListener: listener,
        discoveryEnabled: false,
        deviceRegistryService: {
          ...baseArgs.deviceRegistryService,
          upsertPeerMetadata: vi.fn(),
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      expect(await host.waitUntilListening()).toBe(port);

      const hello = await waitForValue(
        () => client?.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "account hello_ok",
      );
      expect(hello.payload).toMatchObject({
        features: { rpcChannel: true, portForward: true },
        accountPairing: {
          deviceId: peer.deviceId,
          secret: expect.stringMatching(/^[0-9a-f]{48}$/),
        },
      });
      const returnedSecret = (hello.payload as { accountPairing: { secret: string } }).accountPairing.secret;
      expect(pairingStore.authenticate(peer.deviceId, returnedSecret)).toBe(true);
      expect(pinStore.hasPin()).toBe(false);
      expect(pairingStore.getPairingRecord(peer.deviceId)).toMatchObject({
        dpopPublicKey: dpopKey.publicKeyX963,
        runtimeHostGranted: true,
        peerDeviceType: "desktop",
        lastUsedAt: expect.any(String),
      });
      expect(isRuntimeOnlySyncPeer({
        authKind: "account",
        pairingRecord: pairingStore.getPairingRecord(peer.deviceId),
        metadata: peer,
      })).toBe(true);

      const pairedConnection = await openAccountClient(port);
      pairedClient = pairedConnection;
      sendPairedHello({
        ws: pairedConnection.ws,
        peer,
        secret: returnedSecret,
        dpop: signPairedDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret: returnedSecret,
        }),
      });
      await waitForValue(
        () => pairedConnection.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "paired hello after account adoption",
      );
    } finally {
      pairedClient?.ws.close();
      client?.ws.close();
      await host?.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("rejects missing, forged, and stale relay proofs for first-time account adoption", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const staleListener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const staleProof = staleListener.getRelayBridgeProof();
    await staleListener.close();
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const accountToken = await mintAccountToken();
      const rejectedProofs = [
        ["missing", null],
        ["forged-static", "c".repeat(43)],
        ["stale-process", staleProof],
      ] as const;
      for (const [label, proof] of rejectedProofs) {
        const peer = {
          deviceId: `account-${label}-relay-proof`,
          deviceName: `Account ${label} relay proof`,
          platform: "iOS",
          deviceType: "phone",
          siteId: `account-${label}-relay-proof-site`,
          dbVersion: 0,
        } satisfies SyncPeerMetadata;
        const dpopKey = makeDpopKeyPair();
        const client = await openAccountClient(port, proof);
        clients.push(client);
        sendAccountHello({
          ws: client.ws,
          peer,
          accountToken,
          dpop: signAccountDpop({
            privateKey: dpopKey.privateKey,
            publicKeyX963: dpopKey.publicKeyX963,
            deviceId: peer.deviceId,
            accountToken,
          }),
        });
        await waitForValue(
          () => client.envelopes.find((envelope) => envelope.type === "hello_error"),
          `${label} relay proof rejection`,
        );
        expect(pairingStore.getPairingRecord(peer.deviceId)).toBeNull();
      }
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it.each([
    { name: "sign-out", nextUserId: null, nextLease: null },
    { name: "account switch", nextUserId: "user_sync_other", nextLease: "host-lease-b" },
  ])("does not resurrect account trust when $name wins deferred attestation", async ({
    nextUserId,
    nextLease,
  }) => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    let currentUserId: string | null = ownerUserId;
    let currentLease: string | null = "host-lease-a";
    let finishVerification: ((value: typeof attestation) => void) | null = null;
    let markVerificationStarted: (() => void) | null = null;
    const verificationStarted = new Promise<void>((resolve) => {
      markVerificationStarted = resolve;
    });
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      accountAuthService: {
        getStatus: () => ({
          signedIn: currentUserId != null,
          userId: currentUserId,
          email: null,
          name: null,
          expiresAt: null,
        }),
        getAccessToken: async () => {
          if (!currentLease) throw new Error("Signed out");
          return currentLease;
        },
      },
      getAccountAttestationConfig: () => ({ issuer, jwksUrl, oauthClientId }),
      verifyAccountAttestation: async () => {
        markVerificationStarted?.();
        return await new Promise((resolve) => {
          finishVerification = resolve;
        });
      },
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const client = await openAccountClient(
      await host.waitUntilListening(),
      listener.getRelayBridgeProof(),
    );
    const peer = {
      deviceId: `deferred-account-${nextUserId ?? "signed-out"}`,
      deviceName: "Deferred account client",
      platform: "iOS",
      deviceType: "phone",
      siteId: "deferred-account-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const key = makeDpopKeyPair();
    try {
      sendAccountHello({
        ws: client.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: key.privateKey,
          publicKeyX963: key.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      await verificationStarted;
      currentUserId = nextUserId;
      currentLease = nextLease;
      finishVerification!(attestation);

      await waitForValue(
        () => client.envelopes.find((envelope) => envelope.type === "hello_error"),
        "deferred account hello rejection",
      );
      expect(pairingStore.getPairingRecord(peer.deviceId)).toBeNull();
    } finally {
      client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("closes an authenticated Relay peer when its account proof expires", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const client = await openAccountClient(
      await host.waitUntilListening(),
      listener.getRelayBridgeProof(),
    );
    const peer = {
      deviceId: "expiring-relay-account-peer",
      deviceName: "Expiring Relay peer",
      platform: "iOS",
      deviceType: "phone",
      siteId: "expiring-relay-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const accountToken = await mintAccountToken(ownerUserId, 2);
    const key = makeDpopKeyPair();
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      client.ws.once("close", (code, reason) => resolve({
        code,
        reason: reason.toString("utf8"),
      }));
    });
    try {
      sendAccountHello({
        ws: client.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: key.privateKey,
          publicKeyX963: key.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      await waitForValue(
        () => client.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "expiring Relay account hello_ok",
      );
      await expect(Promise.race([
        closed,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("Relay proof expiry did not close the peer")), 4_000);
        }),
      ])).resolves.toEqual({
        code: 4003,
        reason: "DAEX Relay account proof expired",
      });
    } finally {
      client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  }, 8_000);

  it("reissues an account-owned credential after a dropped hello and accepts the replacement directly", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const peer = {
      deviceId: "existing-account-device",
      deviceName: "Existing account device",
      platform: "iOS",
      deviceType: "phone",
      siteId: "existing-account-device-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const legitimateKey = makeDpopKeyPair();
    const attackerKey = makeDpopKeyPair();
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    const pairing = pairingStore.pairPeerViaAccount(peer, attestation, {
      dpopPublicKey: legitimateKey.publicKeyX963,
    });
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      projectCatalogProvider: {
        ...baseArgs.projectCatalogProvider,
        copyCommand: createProjectCopyService({ registry: {
          path: path.join(secretsDir, "projects.json"), list: () => [], add: vi.fn(),
        }, user: () => ownerUserId, clone: vi.fn() }).command,
      },
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const directAccountClient = await openAccountClient(port);
      clients.push(directAccountClient);
      sendAccountHello({
        ws: directAccountClient.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: legitimateKey.privateKey,
          publicKeyX963: legitimateKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      const directAccountRejected = await waitForValue(
        () => directAccountClient.envelopes.find((envelope) => envelope.type === "hello_error"),
        "direct stored-key account rejection",
      );
      expect(directAccountRejected.payload).toMatchObject({
        code: "auth_failed",
        message: expect.stringMatching(/Connect through DAEX Relay, or pair this device with a PIN/),
      });
      expect(pairingStore.getPairingRecord(peer.deviceId)?.dpopPublicKey).toBe(legitimateKey.publicKeyX963);

      const relayAttackerClient = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayAttackerClient);
      sendAccountHello({
        ws: relayAttackerClient.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: attackerKey.privateKey,
          publicKeyX963: attackerKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      const relayAttackerRejected = await waitForValue(
        () => relayAttackerClient.envelopes.find((envelope) => envelope.type === "hello_error"),
        "relay stored-key account hijack rejection",
      );
      expect(relayAttackerRejected.payload).toMatchObject({
        code: "auth_failed",
        message: expect.stringMatching(/could not prove it holds the security key.*Pair it again/i),
      });
      expect(pairingStore.getPairingRecord(peer.deviceId)?.dpopPublicKey).toBe(legitimateKey.publicKeyX963);

      const relayAccountClient = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayAccountClient);
      sendAccountHello({
        ws: relayAccountClient.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: legitimateKey.privateKey,
          publicKeyX963: legitimateKey.publicKeyX963,
          advertisedPublicKeyX963: attackerKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      const accountHello = await waitForValue(
        () => relayAccountClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "relay stored-key account hello_ok",
      );
      expect(pairingStore.getPairingRecord(peer.deviceId)?.dpopPublicKey).toBe(legitimateKey.publicKeyX963);
      // An account phone may plan a copy unrelated to the open project.
      const planOn = async (client: typeof relayAccountClient) => {
        const action = "projects.planCopy";
        client.ws.send(encodeSyncEnvelope({
          type: "command", requestId: action,
          payload: { commandId: action, action, args: {
            source: { explicitCloneUrl: "https://github.com/example/copied.git" }, parentOverride: projectRoot,
          } },
        }));
        await expect(waitForEnvelope(client.envelopes, "command_result", action)).resolves.toMatchObject({
          payload: { ok: true, result: { placement: "clone", displayPath: path.join(fs.realpathSync(projectRoot), "copied") } },
        });
      };
      await planOn(relayAccountClient);
      const replacement = (accountHello.payload as {
        accountPairing?: { deviceId: string; secret: string };
      }).accountPairing;
      expect(replacement).toMatchObject({
        deviceId: peer.deviceId,
        secret: expect.stringMatching(/^[0-9a-f]{48}$/),
      });
      expect(replacement?.secret).not.toBe(pairing.secret);
      // Until the device proves it saved the replacement, the secret it held
      // still works: a hello_ok lost on the way must not strand it.
      expect(pairingStore.verifySecret(peer.deviceId, pairing.secret)).toBe("committed");
      expect(pairingStore.authenticate(peer.deviceId, replacement!.secret)).toBe(true);
      expect(pairingStore.authenticate(peer.deviceId, pairing.secret)).toBe(false);
      const activeSecret = replacement!.secret;

      const directPairedClient = await openAccountClient(port);
      clients.push(directPairedClient);
      directPairedClient.ws.send(encodeSyncEnvelope({
        type: "hello",
        payload: {
          peer,
          auth: {
            kind: "paired",
            deviceId: peer.deviceId,
            secret: activeSecret,
            dpop: signPairedDpop({
              privateKey: legitimateKey.privateKey,
              publicKeyX963: legitimateKey.publicKeyX963,
              deviceId: peer.deviceId,
              secret: activeSecret,
            }),
          },
        },
      }));
      await waitForValue(
        () => directPairedClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "direct account-minted paired hello_ok after relay re-auth",
      );

      await planOn(directPairedClient);

      const relayWithoutAccount = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayWithoutAccount);
      sendPairedHello({
        ws: relayWithoutAccount.ws,
        peer,
        secret: activeSecret,
        dpop: signPairedDpop({
          privateKey: legitimateKey.privateKey,
          publicKeyX963: legitimateKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret: activeSecret,
        }),
      });
      const missingRelayProof = await waitForValue(
        () => relayWithoutAccount.envelopes.find((envelope) => envelope.type === "hello_error"),
        "paired relay missing account proof",
      );
      expect(missingRelayProof.payload).toMatchObject({
        code: "relay_account_required",
        message: "Sign in with the same DAEX account on both machines.",
      });

      const relayWrongAccount = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayWrongAccount);
      sendPairedHello({
        ws: relayWrongAccount.ws,
        peer,
        secret: activeSecret,
        relayAccountToken: await mintAccountToken("different-user"),
        dpop: signPairedDpop({
          privateKey: legitimateKey.privateKey,
          publicKeyX963: legitimateKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret: activeSecret,
        }),
      });
      const wrongRelayProof = await waitForValue(
        () => relayWrongAccount.envelopes.find((envelope) => envelope.type === "hello_error"),
        "paired relay wrong account proof",
      );
      expect(wrongRelayProof.payload).toMatchObject({
        code: "relay_account_required",
        message: "Sign in with the same DAEX account on both machines.",
      });

      const relayPairedClient = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayPairedClient);
      sendPairedHello({
        ws: relayPairedClient.ws,
        peer,
        secret: activeSecret,
        relayAccountToken: accountToken,
        dpop: signPairedDpop({
          privateKey: legitimateKey.privateKey,
          publicKeyX963: legitimateKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret: activeSecret,
        }),
      });
      await waitForValue(
        () => relayPairedClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "paired relay same-account hello_ok",
      );
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("processes Relay reauthorization while an ordinary peer handler is blocked", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const keys = makeDpopKeyPair();
    const peer = {
      deviceId: "relay-fast-control-peer",
      deviceName: "Relay fast control peer",
      platform: "unknown",
      deviceType: "browser",
      siteId: "relay-fast-control-site",
      dbVersion: 0,
      capabilities: [SYNC_RELAY_REAUTHORIZE_V1_CAPABILITY],
    } satisfies SyncPeerMetadata;
    const initialToken = await mintAccountToken(ownerUserId, 300);
    const freshToken = await mintAccountToken(ownerUserId, 900);
    const initialAttestation = await verifyClerkAccountAttestation({
      token: initialToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    const pairing = pairingStore.pairPeerViaAccount(peer, initialAttestation, {
      dpopPublicKey: keys.publicKeyX963,
    });
    let blockCatalog = false;
    let markCatalogStarted!: () => void;
    let releaseCatalog!: () => void;
    const catalogStarted = new Promise<void>((resolve) => { markCatalogStarted = resolve; });
    const catalogReleased = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    const project = createDiscoveryProject({ iconDataUrl: "data:image/png;base64,AA==" });
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      projectCatalogProvider: {
        listProjects: vi.fn(async (options?: { includeIcons?: boolean }) => {
          if (blockCatalog) {
            markCatalogStarted();
            await catalogReleased;
          }
          return { projects: [options?.includeIcons === false ? { ...project, iconDataUrl: null } : project] };
        }),
        prepareProjectConnection: vi.fn(),
      },
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let client: Awaited<ReturnType<typeof openAccountClient>> | null = null;
    try {
      client = await openAccountClient(await host.waitUntilListening(), listener.getRelayBridgeProof());
      sendPairedHello({
        ws: client.ws,
        peer,
        secret: pairing.secret,
        relayAccountToken: initialToken,
        dpop: signPairedDpop({
          privateKey: keys.privateKey,
          publicKeyX963: keys.publicKeyX963,
          deviceId: peer.deviceId,
          secret: pairing.secret,
        }),
      });
      const hello = await waitForValue(
        () => client?.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "refreshable Relay hello_ok",
      );
      expect(hello.payload).toMatchObject({ projects: [project] });
      const lease = (hello.payload as {
        relayAuthorization?: { challenge: string };
      }).relayAuthorization;
      expect(lease?.challenge).toEqual(expect.any(String));

      blockCatalog = true;
      client.ws.send(encodeSyncEnvelope({
        type: "project_catalog_request",
        requestId: "slow-catalog",
        payload: {},
      }));
      await catalogStarted;
      client.ws.send(encodeSyncEnvelope({
        type: "relay_reauthorize",
        requestId: "reauth-while-slow",
        payload: {
          deviceId: peer.deviceId,
          relayAccountToken: freshToken,
          proof: signRelayReauthorization({
            privateKey: keys.privateKey,
            deviceId: peer.deviceId,
            relayAccountToken: freshToken,
            challenge: lease!.challenge,
          }),
        },
      }));

      await expect(waitForEnvelope(
        client.envelopes,
        "relay_reauthorize_result",
        "reauth-while-slow",
      )).resolves.toMatchObject({ payload: { ok: true } });
      expect(client.envelopes.some((envelope) => envelope.requestId === "slow-catalog")).toBe(false);
      releaseCatalog();
      await expect(waitForEnvelope(client.envelopes, "project_catalog", "slow-catalog"))
        .resolves.toMatchObject({ payload: { projects: [project] } });
    } finally {
      releaseCatalog();
      client?.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  // A phone that paired by QR/PIN and later lost its stored secret (an iOS
  // security migration wipes saved profiles but keeps the Secure Enclave DPoP
  // key) can only come back through account sign-in. The host used to answer
  // that hello with hello_ok and NO `accountPairing`, so the client failed with
  // "The Mac did not return saved connection details" and the only remedy was
  // physically walking to the Mac.
  describe("legacy manual pairing adoption", () => {
    const legacyPeer = {
      deviceId: "legacy-manual-phone",
      deviceName: "iPhone",
      platform: "iOS",
      deviceType: "phone",
      siteId: "legacy-manual-phone-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;

    function createLegacyHarness(options?: { pin?: string }) {
      const { projectRoot, cleanup } = createTempProjectRoot();
      const secretsDir = path.join(projectRoot, ".ade", "secrets");
      const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
      pinStore.setPin(options?.pin ?? "428193");
      const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
      const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
      const baseArgs = createHostArgs(projectRoot, []);
      const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
      const host = createSyncHostService({
        ...baseArgs,
        ...accountDependencies(),
        pinStore,
        pairingSecretsPath,
        sharedListener: listener,
        discoveryEnabled: false,
        deviceRegistryService: {
          ...baseArgs.deviceRegistryService,
          upsertPeerMetadata: vi.fn(),
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
      return {
        baseArgs,
        pairingStore,
        pairingSecretsPath,
        host,
        listener,
        clients,
        cleanup: async () => {
          for (const client of clients) client.ws.close();
          await host.dispose();
          await listener.close();
          cleanup();
        },
      };
    }

    /** Strips the field entirely, which is the true on-disk legacy shape. */
    function dropAccountOwnerField(pairingSecretsPath: string, deviceId: string): void {
      const records = JSON.parse(fs.readFileSync(pairingSecretsPath, "utf8")) as Record<
        string,
        Record<string, unknown>
      >;
      delete records[deviceId]?.accountOwnerUserId;
      fs.writeFileSync(pairingSecretsPath, `${JSON.stringify(records, null, 2)}\n`);
    }

    // The deferral is the one remaining path that answers hello_ok WITHOUT
    // `accountPairing`, so it is also the only end-to-end exercise of the iOS
    // stored-secret fallback. Adoption writes through, which would drop a PIN
    // re-pair the device has not acknowledged yet and leave its
    // `pairing_commit` with nothing to promote.
    it("defers adoption while a PIN re-pair is still staged", async () => {
      const harness = createLegacyHarness();
      const deviceKey = makeDpopKeyPair();
      harness.pairingStore.pairPeer(legacyPeer, "428193", {
        dpopPublicKey: deviceKey.publicKeyX963,
      });
      dropAccountOwnerField(harness.pairingSecretsPath, legacyPeer.deviceId);
      // A second PIN pair stages a rotation the device has not proven it got.
      const staged = harness.pairingStore.pairPeer(legacyPeer, "428193", {
        dpopPublicKey: deviceKey.publicKeyX963,
      });
      expect(harness.pairingStore.hasPendingRotation(legacyPeer.deviceId)).toBe(true);
      try {
        const port = await harness.host.waitUntilListening();
        const accountToken = await mintAccountToken();
        const relayClient = await openAccountClient(port, harness.listener.getRelayBridgeProof());
        harness.clients.push(relayClient);
        sendAccountHello({
          ws: relayClient.ws,
          peer: legacyPeer,
          accountToken,
          dpop: signAccountDpop({
            privateKey: deviceKey.privateKey,
            publicKeyX963: deviceKey.publicKeyX963,
            deviceId: legacyPeer.deviceId,
            accountToken,
          }),
        });
        const helloOk = await waitForValue(
          () => relayClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
          "deferred adoption hello_ok",
        );
        // Authenticated, but deliberately no new credential.
        expect((helloOk.payload as { accountPairing?: unknown }).accountPairing).toBeUndefined();
        // The staged re-pair is untouched and still promotable.
        expect(harness.pairingStore.hasPendingRotation(legacyPeer.deviceId)).toBe(true);
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, staged.secret)).toBe("pending");
        expect(harness.baseArgs.logger.info).toHaveBeenCalledWith(
          "sync_host.account_adoption_deferred_pending_rotation",
          { deviceId: legacyPeer.deviceId },
        );
      } finally {
        await harness.cleanup();
      }
    });

    it("adopts a keyed legacy pairing on an account hello and returns a usable secret", async () => {
      const harness = createLegacyHarness();
      const deviceKey = makeDpopKeyPair();
      const legacyPairing = harness.pairingStore.pairPeer(legacyPeer, "428193", {
        dpopPublicKey: deviceKey.publicKeyX963,
      });
      dropAccountOwnerField(harness.pairingSecretsPath, legacyPeer.deviceId);
      const legacyRecord = harness.pairingStore.getPairingRecord(legacyPeer.deviceId);
      expect(legacyRecord?.accountOwnerUserId ?? null).toBeNull();
      expect(legacyRecord?.dpopPublicKey).toBe(deviceKey.publicKeyX963);
      try {
        const port = await harness.host.waitUntilListening();
        const accountToken = await mintAccountToken();
        const relayClient = await openAccountClient(port, harness.listener.getRelayBridgeProof());
        harness.clients.push(relayClient);
        sendAccountHello({
          ws: relayClient.ws,
          peer: legacyPeer,
          accountToken,
          dpop: signAccountDpop({
            privateKey: deviceKey.privateKey,
            publicKeyX963: deviceKey.publicKeyX963,
            deviceId: legacyPeer.deviceId,
            accountToken,
          }),
        });
        const helloOk = await waitForValue(
          () => relayClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
          "legacy adoption hello_ok",
        );
        const adopted = (helloOk.payload as {
          accountPairing?: { deviceId: string; secret: string };
        }).accountPairing;
        expect(adopted).toMatchObject({
          deviceId: legacyPeer.deviceId,
          secret: expect.stringMatching(/^[0-9a-f]{48}$/),
        });
        expect(adopted?.secret).not.toBe(legacyPairing.secret);

        const upgraded = harness.pairingStore.getPairingRecord(legacyPeer.deviceId);
        expect(upgraded?.accountOwnerUserId).toBe(ownerUserId);
        // The pinned key is the identity proof; adoption must never swap it for
        // the key the hello advertised inline.
        expect(upgraded?.dpopPublicKey).toBe(deviceKey.publicKeyX963);
        // `getPairingRecord` returns a committed view that strips
        // `pendingRotation` unconditionally, so asserting its absence there
        // proves nothing. `hasPendingRotation` reads the raw record.
        // Only the new secret waits for the device to prove it; the account's
        // ownership above already applies.
        expect(harness.pairingStore.hasPendingRotation(legacyPeer.deviceId)).toBe(true);
        // Adoption must not hand the account power to delete a hand-made
        // pairing when this Mac signs out.
        expect(upgraded?.localTrustOrigin).toBe(true);
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, adopted!.secret)).toBe("pending");
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, legacyPairing.secret)).toBe("committed");
        expect(harness.baseArgs.logger.info).toHaveBeenCalledWith(
          "sync_host.account_legacy_pairing_upgraded",
          { deviceId: legacyPeer.deviceId },
        );

        // The whole point: the phone reconnects on its own with what hello_ok
        // handed it, without anyone touching the Mac.
        const pairedClient = await openAccountClient(port);
        harness.clients.push(pairedClient);
        sendPairedHello({
          ws: pairedClient.ws,
          peer: legacyPeer,
          secret: adopted!.secret,
          dpop: signPairedDpop({
            privateKey: deviceKey.privateKey,
            publicKeyX963: deviceKey.publicKeyX963,
            deviceId: legacyPeer.deviceId,
            secret: adopted!.secret,
          }),
        });
        await waitForValue(
          () => pairedClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
          "adopted paired hello_ok",
        );
        // That hello proved the new secret, which retires the manual one.
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, adopted!.secret)).toBe("committed");
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, legacyPairing.secret)).toBeNull();
      } finally {
        await harness.cleanup();
      }
    });

    it("still refuses a legacy pairing that has no device key on record", async () => {
      const harness = createLegacyHarness();
      const deviceKey = makeDpopKeyPair();
      const legacyPairing = harness.pairingStore.pairPeer(legacyPeer, "428193");
      dropAccountOwnerField(harness.pairingSecretsPath, legacyPeer.deviceId);
      expect(harness.pairingStore.getPairingRecord(legacyPeer.deviceId)?.dpopPublicKey ?? null)
        .toBeNull();
      try {
        const port = await harness.host.waitUntilListening();
        const accountToken = await mintAccountToken();
        const relayClient = await openAccountClient(port, harness.listener.getRelayBridgeProof());
        harness.clients.push(relayClient);
        sendAccountHello({
          ws: relayClient.ws,
          peer: legacyPeer,
          accountToken,
          dpop: signAccountDpop({
            privateKey: deviceKey.privateKey,
            publicKeyX963: deviceKey.publicKeyX963,
            deviceId: legacyPeer.deviceId,
            accountToken,
          }),
        });
        const rejected = await waitForValue(
          () => relayClient.envelopes.find((envelope) => envelope.type === "hello_error"),
          "keyless legacy adoption rejection",
        );
        expect(rejected.payload).toMatchObject({
          code: "auth_failed",
          message: expect.stringMatching(/predates device-key security/i),
        });
        const untouched = harness.pairingStore.getPairingRecord(legacyPeer.deviceId);
        expect(untouched?.accountOwnerUserId ?? null).toBeNull();
        expect(untouched?.dpopPublicKey ?? null).toBeNull();
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, legacyPairing.secret))
          .toBe("committed");
        expect(harness.baseArgs.logger.info).not.toHaveBeenCalledWith(
          "sync_host.account_legacy_pairing_upgraded",
          expect.anything(),
        );
      } finally {
        await harness.cleanup();
      }
    });

    it("still refuses a pairing already owned by a different ADE account", async () => {
      const harness = createLegacyHarness();
      const deviceKey = makeDpopKeyPair();
      const otherUserId = "user_someone_else";
      const otherAttestation = await verifyClerkAccountAttestation({
        token: await mintAccountToken(otherUserId),
        expectedUserId: otherUserId,
        config: { issuer, jwksUrl, oauthClientId },
      });
      const otherOwnerPairing = harness.pairingStore.pairPeerViaAccount(legacyPeer, otherAttestation, {
        dpopPublicKey: deviceKey.publicKeyX963,
      });
      try {
        const port = await harness.host.waitUntilListening();
        const accountToken = await mintAccountToken();
        const relayClient = await openAccountClient(port, harness.listener.getRelayBridgeProof());
        harness.clients.push(relayClient);
        sendAccountHello({
          ws: relayClient.ws,
          peer: legacyPeer,
          accountToken,
          dpop: signAccountDpop({
            privateKey: deviceKey.privateKey,
            publicKeyX963: deviceKey.publicKeyX963,
            deviceId: legacyPeer.deviceId,
            accountToken,
          }),
        });
        const rejected = await waitForValue(
          () => relayClient.envelopes.find((envelope) => envelope.type === "hello_error"),
          "cross-account adoption rejection",
        );
        expect(rejected.payload).toMatchObject({
          code: "auth_failed",
          message: expect.stringMatching(/already paired to this machine under a different DAEX account/i),
        });
        expect(harness.pairingStore.getPairingRecord(legacyPeer.deviceId)?.accountOwnerUserId)
          .toBe(otherUserId);
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, otherOwnerPairing.secret))
          .toBe("committed");
      } finally {
        await harness.cleanup();
      }
    });

    it.each([
      { label: "a missing proof", useProof: false, message: /did not present its security key/i },
      { label: "a wrong-key proof", useProof: true, message: /could not prove it holds the security key/i },
    ])("still refuses to adopt a legacy pairing on $label", async ({ useProof, message }) => {
      const harness = createLegacyHarness();
      const deviceKey = makeDpopKeyPair();
      const attackerKey = makeDpopKeyPair();
      const legacyPairing = harness.pairingStore.pairPeer(legacyPeer, "428193", {
        dpopPublicKey: deviceKey.publicKeyX963,
      });
      dropAccountOwnerField(harness.pairingSecretsPath, legacyPeer.deviceId);
      try {
        const port = await harness.host.waitUntilListening();
        const accountToken = await mintAccountToken();
        const relayClient = await openAccountClient(port, harness.listener.getRelayBridgeProof());
        harness.clients.push(relayClient);
        sendAccountHello({
          ws: relayClient.ws,
          peer: legacyPeer,
          accountToken,
          dpop: useProof
            ? signAccountDpop({
                privateKey: attackerKey.privateKey,
                publicKeyX963: attackerKey.publicKeyX963,
                deviceId: legacyPeer.deviceId,
                accountToken,
              })
            : null,
        });
        const rejected = await waitForValue(
          () => relayClient.envelopes.find((envelope) => envelope.type === "hello_error"),
          "DPoP-failed legacy adoption rejection",
        );
        expect(rejected.payload).toMatchObject({
          code: "auth_failed",
          message: expect.stringMatching(message),
        });
        const untouched = harness.pairingStore.getPairingRecord(legacyPeer.deviceId);
        expect(untouched?.accountOwnerUserId ?? null).toBeNull();
        expect(untouched?.dpopPublicKey).toBe(deviceKey.publicKeyX963);
        expect(harness.pairingStore.verifySecret(legacyPeer.deviceId, legacyPairing.secret))
          .toBe("committed");
      } finally {
        await harness.cleanup();
      }
    });
  });

  it("revokes account-owned trust and closes Relay plus account peers when the host lease expires", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    const accountKey = makeDpopKeyPair();
    const manualKey = makeDpopKeyPair();
    const accountPeer = {
      deviceId: "lease-account-peer",
      deviceName: "Lease account peer",
      platform: "iOS",
      deviceType: "phone",
      siteId: "lease-account-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const manualPeer = {
      ...accountPeer,
      deviceId: "lease-manual-relay-peer",
      deviceName: "Lease manual Relay peer",
      siteId: "lease-manual-site",
    } satisfies SyncPeerMetadata;
    const accountPairing = pairingStore.pairPeerViaAccount(accountPeer, attestation, {
      dpopPublicKey: accountKey.publicKeyX963,
    });
    const manualPairing = pairingStore.pairPeerViaLocalTrust(manualPeer, {
      dpopPublicKey: manualKey.publicKeyX963,
    });
    let leaseValid = true;
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      accountAuthService: {
        getStatus: () => ({
          signedIn: leaseValid,
          userId: leaseValid ? ownerUserId : null,
          email: null,
          name: null,
          expiresAt: null,
        }),
        getAccessToken: async () => {
          if (!leaseValid) throw new Error("refresh failed");
          return "valid-host-lease";
        },
      },
      getAccountAttestationConfig: () => ({ issuer, jwksUrl, oauthClientId }),
      accountLeasePollMs: 250,
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const accountClient = await openAccountClient(port);
      clients.push(accountClient);
      sendPairedHello({
        ws: accountClient.ws,
        peer: accountPeer,
        secret: accountPairing.secret,
        dpop: signPairedDpop({
          privateKey: accountKey.privateKey,
          publicKeyX963: accountKey.publicKeyX963,
          deviceId: accountPeer.deviceId,
          secret: accountPairing.secret,
        }),
      });
      await waitForValue(
        () => accountClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "account-owned direct hello_ok",
      );

      const relayClient = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(relayClient);
      sendPairedHello({
        ws: relayClient.ws,
        peer: manualPeer,
        secret: manualPairing.secret,
        relayAccountToken: accountToken,
        dpop: signPairedDpop({
          privateKey: manualKey.privateKey,
          publicKeyX963: manualKey.publicKeyX963,
          deviceId: manualPeer.deviceId,
          secret: manualPairing.secret,
        }),
      });
      await waitForValue(
        () => relayClient.envelopes.find((envelope) => envelope.type === "hello_ok"),
        "manual Relay hello_ok",
      );
      const accountClosed = new Promise<number>((resolve) => accountClient.ws.once("close", resolve));
      const relayClosed = new Promise<number>((resolve) => relayClient.ws.once("close", resolve));

      leaseValid = false;
      await expect(accountClosed).resolves.toBe(4003);
      await expect(relayClosed).resolves.toBe(4003);
      expect(pairingStore.getPairingRecord(accountPeer.deviceId)).toBeNull();
      expect(pairingStore.getPairingRecord(manualPeer.deviceId)?.accountOwnerUserId).toBeNull();
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("rejects missing and device-mismatched DPoP proofs without minting pairing records", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const accountToken = await mintAccountToken();
      const missingPeer = {
        deviceId: "account-missing-dpop",
        deviceName: "Missing DPoP",
        platform: "iOS",
        deviceType: "phone",
        siteId: "account-missing-dpop-site",
        dbVersion: 0,
      } satisfies SyncPeerMetadata;
      const missing = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(missing);
      sendAccountHello({ ws: missing.ws, peer: missingPeer, accountToken, dpop: null });
      const missingDpopRejected = await waitForValue(
        () => missing.envelopes.find((envelope) => envelope.type === "hello_error"),
        "missing DPoP hello_error",
      );
      expect(missingDpopRejected.payload).toMatchObject({
        code: "auth_failed",
        message: expect.stringMatching(/did not present its security key.*pair it again/i),
      });

      const invalidPeer = {
        ...missingPeer,
        deviceId: "account-invalid-dpop",
        deviceName: "Invalid DPoP",
        siteId: "account-invalid-dpop-site",
      };
      const invalid = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(invalid);
      const dpopKey = makeDpopKeyPair();
      sendAccountHello({
        ws: invalid.ws,
        peer: invalidPeer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: invalidPeer.deviceId,
          accountToken,
          signedDeviceId: "different-account-device",
        }),
      });
      const invalidDpopRejected = await waitForValue(
        () => invalid.envelopes.find((envelope) => envelope.type === "hello_error"),
        "invalid DPoP hello_error",
      );
      expect(invalidDpopRejected.payload).toMatchObject({
        code: "auth_failed",
        message: expect.stringMatching(/could not prove it holds the security key.*Pair it again/i),
      });

      expect(pairingStore.getPairingRecord(missingPeer.deviceId)).toBeNull();
      expect(pairingStore.getPairingRecord(invalidPeer.deviceId)).toBeNull();
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  /**
   * The keychain-clobber incident on the project-scoped host. Retaining the
   * last known owner only helps a process that already saw one — a host that
   * STARTS with a locked keychain has nothing retained, so reading "unreadable"
   * as a sign-out ran `applyAccountLease(null)` and deleted every account-owned
   * pairing on the machine before the user could unlock anything.
   */
  it.each(["expired", "unreadable"] as const)(
    "keeps account-owned pairings when it starts with a %s credential store",
    async (sessionState) => {
      const { projectRoot, cleanup } = createTempProjectRoot();
      const secretsDir = path.join(projectRoot, ".ade", "secrets");
      const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
      const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
      const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
      const peer = {
        deviceId: "cold-boot-account-peer",
        deviceName: "Account-owned iPhone",
        platform: "iOS",
        deviceType: "phone",
        siteId: "cold-boot-account-site",
        dbVersion: 0,
      } satisfies SyncPeerMetadata;
      const attestation = await verifyClerkAccountAttestation({
        token: await mintAccountToken(),
        expectedUserId: ownerUserId,
        config: { issuer, jwksUrl, oauthClientId },
      });
      pairingStore.pairPeerViaAccount(peer, attestation);
      const baseArgs = createHostArgs(projectRoot, []);
      // Deterministic synchronization: the lease refresh is what this test is
      // about, so wait for the host to actually READ the account status rather
      // than for a sleep long enough to hide a regression.
      const getStatus = vi.fn(() => ({
        signedIn: false,
        userId: null,
        email: null,
        name: null,
        expiresAt: null,
        sessionState,
      }));
      const host = createSyncHostService({
        ...baseArgs,
        ...accountDependencies(),
        accountAuthService: {
          getStatus,
          getAccessToken: async () => {
            throw new Error("Credential store is unreadable");
          },
        },
        pinStore,
        pairingStore,
        pairingSecretsPath,
        discoveryEnabled: false,
        deviceRegistryService: {
          ...baseArgs.deviceRegistryService,
          upsertPeerMetadata: vi.fn(),
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      try {
        await host.waitUntilListening();
        const deadline = Date.now() + 5_000;
        while (getStatus.mock.calls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(getStatus.mock.calls.length).toBeGreaterThan(0);
        expect(pairingStore.getPairingRecord(peer.deviceId)).not.toBeNull();
      } finally {
        await host.dispose();
        cleanup();
      }
    },
  );

  it("rejects account auth while signed out and leaves PIN pairing available", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    pinStore.setPin("428193");
    const baseArgs = createHostArgs(projectRoot, []);
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(false),
      pinStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const peer = {
        deviceId: "signed-out-account-peer",
        deviceName: "Signed-out account peer",
        platform: "iOS",
        deviceType: "phone",
        siteId: "signed-out-account-site",
        dbVersion: 0,
      } satisfies SyncPeerMetadata;
      const accountToken = await mintAccountToken();
      const dpopKey = makeDpopKeyPair();
      const accountClient = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(accountClient);
      sendAccountHello({
        ws: accountClient.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      const signedOutRejected = await waitForValue(
        () => accountClient.envelopes.find((envelope) => envelope.type === "hello_error"),
        "signed-out account hello_error",
      );
      expect(signedOutRejected.payload).toMatchObject({
        code: "account_not_signed_in",
        message: expect.stringMatching(/computer you're connecting to.*not signed in.*Sign in on that computer/i),
      });

      const pinClient = await openAccountClient(port);
      clients.push(pinClient);
      pinClient.ws.send(encodeSyncEnvelope({
        type: "pairing_request",
        requestId: "pin-fallback",
        payload: { code: "428193", peer },
      }));
      const pairingResult = await waitForValue(
        () => pinClient.envelopes.find((envelope) =>
          envelope.type === "pairing_result" && envelope.requestId === "pin-fallback"),
        "PIN fallback pairing_result",
      );
      expect(pairingResult.payload).toMatchObject({
        ok: true,
        deviceId: peer.deviceId,
        secret: expect.stringMatching(/^[0-9a-f]{48}$/),
      });
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("keeps project-host pairing-write failures out of account verification errors", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const pairPeerViaAccount = vi.spyOn(pairingStore, "pairPeerViaAccount")
      .mockImplementation(() => {
        throw new Error("pairing store write failed");
      });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const baseArgs = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingStore,
      pairingSecretsPath,
      sharedListener: listener,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];
    try {
      const port = await host.waitUntilListening();
      const peer = {
        deviceId: "project-host-pairing-write-failure",
        deviceName: "Project host test peer",
        platform: "iOS",
        deviceType: "phone",
        siteId: "project-host-pairing-write-failure-site",
        dbVersion: 0,
      } satisfies SyncPeerMetadata;
      const accountToken = await mintAccountToken();
      const dpopKey = makeDpopKeyPair();
      const client = await openAccountClient(port, listener.getRelayBridgeProof());
      clients.push(client);
      sendAccountHello({
        ws: client.ws,
        peer,
        accountToken,
        dpop: signAccountDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          accountToken,
        }),
      });
      const rejection = await waitForValue(
        () => client.envelopes.find((envelope) => envelope.type === "hello_error"),
        "project-host pairing-write hello_error",
      );
      expect(rejection.payload).toMatchObject({
        code: "auth_failed",
        message: expect.stringMatching(/could not save the new pairing/i),
      });
      expect((rejection.payload as { message: string }).message)
        .not.toMatch(/could not verify/i);
      expect(pairPeerViaAccount).toHaveBeenCalledTimes(1);
    } finally {
      pairPeerViaAccount.mockRestore();
      for (const client of clients) client.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  // A re-pair used to overwrite the device's working secret the instant the
  // host answered, two round trips before the device could persist the reply.
  // Dropping the socket in that gap — the ordinary outcome on a flaky network —
  // left the host holding credentials the phone never saw, and the only way
  // back was walking to the Mac for another PIN. Retrying was what broke you.
  it("survives a re-pair that drops before the device ever uses the new secret", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    pinStore.setPin("428193");
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const baseArgs = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...baseArgs,
      ...accountDependencies(),
      pinStore,
      pairingStore,
      pairingSecretsPath,
      discoveryEnabled: false,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const peer = {
      deviceId: "flaky-repair-phone",
      deviceName: "Flaky iPhone",
      platform: "iOS",
      deviceType: "phone",
      siteId: "flaky-repair-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const dpopKey = makeDpopKeyPair();
    const clients: Array<Awaited<ReturnType<typeof openAccountClient>>> = [];

    const requestPairing = async (requestId: string, pairingCommitVersion?: 1) => {
      const port = await host.waitUntilListening();
      const client = await openAccountClient(port);
      clients.push(client);
      client.ws.send(encodeSyncEnvelope({
        type: "pairing_request",
        requestId,
        payload: {
          code: "428193",
          peer,
          dpopPublicKey: dpopKey.publicKeyX963,
          ...(pairingCommitVersion ? { pairingCommitVersion } : {}),
        },
      }));
      const result = await waitForValue(
        () => client.envelopes.find((envelope) =>
          envelope.type === "pairing_result" && envelope.requestId === requestId),
        `pairing_result ${requestId}`,
      );
      return {
        client,
        payload: result.payload as { secret: string; rotation?: unknown },
      };
    };

    const helloWith = async (secret: string) => {
      const port = await host.waitUntilListening();
      const client = await openAccountClient(port);
      clients.push(client);
      sendPairedHello({
        ws: client.ws,
        peer,
        secret,
        dpop: signPairedDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret,
        }),
      });
      const envelope = await waitForValue(
        () => client.envelopes.find((candidate) =>
          candidate.type === "hello_ok" || candidate.type === "hello_error"),
        `hello outcome for ${secret.slice(0, 6)}`,
      );
      return envelope.type;
    };

    try {
      const first = await requestPairing("pair-initial");
      // Nothing to protect on a first pair, so nothing is staged.
      expect(first.payload.rotation).toBeUndefined();
      expect(await helloWith(first.payload.secret)).toBe("hello_ok");

      const rotated = await requestPairing("pair-retry", 1);
      expect(rotated.payload.secret).not.toBe(first.payload.secret);
      // The drop: the device never gets to send its hello.
      rotated.client.ws.close();

      // Both ends still agree on the secret the device is actually holding.
      expect(await helloWith(first.payload.secret)).toBe("hello_ok");
      expect(rotated.payload.rotation).toMatchObject({ pendingCommit: true });

      const committed = await requestPairing("pair-commit", 1);
      // A commit-capable client uses the same socket for its staged hello. Even
      // after hello_ok, the old secret remains live until the client explicitly
      // proves it received that response.
      sendPairedHello({
        ws: committed.client.ws,
        peer,
        secret: committed.payload.secret,
        dpop: signPairedDpop({
          privateKey: dpopKey.privateKey,
          publicKeyX963: dpopKey.publicKeyX963,
          deviceId: peer.deviceId,
          secret: committed.payload.secret,
        }),
      });
      await waitForValue(
        () => committed.client.envelopes.find((candidate) => candidate.type === "hello_ok"),
        "staged hello_ok",
      );
      expect(pairingStore.verifySecret(peer.deviceId, first.payload.secret)).toBe("committed");
      expect(pairingStore.verifySecret(peer.deviceId, committed.payload.secret)).toBe("pending");

      committed.client.ws.send(encodeSyncEnvelope({
        type: "pairing_commit",
        requestId: "pairing-commit",
        payload: { deviceId: peer.deviceId },
      }));
      await expect(waitForValue(
        () => committed.client.envelopes.find((candidate) =>
          candidate.type === "pairing_commit_result"
          && candidate.requestId === "pairing-commit"),
        "pairing_commit_result",
      )).resolves.toMatchObject({ payload: { ok: true } });

      // The explicit acknowledgement retires the previous credential.
      expect(await helloWith(first.payload.secret)).toBe("hello_error");
      expect(await helloWith(committed.payload.secret)).toBe("hello_ok");
    } finally {
      for (const client of clients) client.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  /**
   * Regression: a machine installed with the one-liner, signed in, brain
   * running, and NO project ever opened.
   *
   * Projectless connections never touch the project sync host — cli.ts attaches
   * `createBrainProjectActionsSyncHandler` as the shared listener's FALLBACK
   * handler, and that handler used to carry its own narrower hello parser plus a
   * blanket refusal of account auth. The ADE web client authenticates with an
   * `account` hello and nothing else, so it was answered with a flat "Invalid
   * hello payload." on exactly the machine ADE promises you can reach from
   * anywhere. Both handlers now share `syncHelloProtocol`, and this path
   * authenticates accounts the same way the project host does.
   */
  describe("lane share guests", () => {
    const guestUserId = "user_lane_guest";
    const sharedLane = "lane-shared";
    const privateLane = "lane-private";
    const laneBySession: Record<string, string> = {
      "session-shared": sharedLane,
      "session-private": privateLane,
      "session-shell": sharedLane,
      "session-cli": sharedLane,
      "session-child": sharedLane,
    };
    const toolTypeBySession: Record<string, string> = { "session-shell": "shell", "session-cli": "claude" };
    /** A subagent chat of the shared chat: the host's row names its parent. */
    const parentBySession: Record<string, string> = { "session-child": "session-shared" };
    // The share started an hour ago; the lane's sessions half an hour ago.
    const sharedAgo = 3_600_000;
    const grantId = (digit: string) => `ls_${digit.repeat(32)}`;
    const grant = (overrides: Record<string, unknown> = {}) => ({
      id: grantId("a"),
      receiverUserId: guestUserId,
      laneId: sharedLane,
      repoKey: "repo:github.com/acme/widgets",
      state: "active",
      endsAt: null,
      preset: "comment",
      risk: "low",
      version: 2,
      receiverName: "Guest Person",
      createdAt: Date.now() - sharedAgo,
      acceptedAt: Date.now() - sharedAgo,
      ...overrides,
    });
    /** The author the host stamps on the guest's messages (`laneShareGuestAuthor`). */
    const guestAuthor = { kind: "guest", userId: guestUserId, name: "Guest Person" };

    /**
     * The account directory at the network boundary: `POST /lane-shares/host`
     * (the list) and `POST /lane-shares/host/redeem` (a ticket, used once,
     * answered with what the mint recorded and the current list).
     */
    function fakeDirectory(initial: { status: number; body: unknown }) {
      let answer = initial;
      let hang: Promise<never> | null = null;
      const tickets = new Map<string, { grantId: string; receiverUserId: string; laneId: string; dpopThumbprint: string; repoKey?: string; used: boolean }>();
      let minted = 0;
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (hang) return hang;
        const url = String(input);
        const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
        if (url === "http://127.0.0.1:9/lane-shares/host") return respond(answer.status, answer.body);
        expect(url).toBe("http://127.0.0.1:9/lane-shares/host/redeem");
        if (answer.status !== 200) return respond(answer.status, answer.body);
        const ticket = tickets.get(String((JSON.parse(String(init?.body)) as { ticket?: unknown }).ticket));
        if (!ticket || ticket.used) return respond(404, { error: { code: "not_found" } });
        ticket.used = true;
        const { used: _used, ...redeemed } = ticket;
        return respond(200, { ...(answer.body as object), redeemed });
      });
      return {
        fetchImpl,
        answer: (next: { status: number; body: unknown }) => {
          answer = next;
        },
        /** Every read from now on waits forever: a directory that hangs. */
        hang: () => {
          hang = new Promise<never>(() => {});
        },
        /** What `POST /lane-shares/:id/connect` does for the guest: a ticket bound to its key. */
        mint: (dpopThumbprint: string, overrides: Partial<{ grantId: string; receiverUserId: string; laneId: string; repoKey: string }> = {}) => {
          minted += 1;
          const ticket = `${String(minted).padStart(4, "0")}${"t".repeat(39)}`;
          tickets.set(ticket, { grantId: grantId("a"), receiverUserId: guestUserId, laneId: sharedLane, dpopThumbprint, used: false, ...overrides });
          return ticket;
        },
      };
    }
    const grantsBody = (grants: unknown[], closed: unknown[] = []) => ({
      status: 200,
      body: { serverTime: Date.now(), grants, closed },
    });

    /**
     * `rights`: the grant's row in the host's own table (default Watch; null: no row).
     * `chat`: what the host's chat service reports for the shared chat.
     */
    async function startGuestHost(directory: ReturnType<typeof fakeDirectory>, options: {
      rights?: LaneShareRights | null;
      chat?: {
        modelId?: string;
        permissionMode?: string;
        status?: string;
        pending?: Array<{ itemId: string; kind: string; providerMetadata?: Record<string, unknown> }>;
        /** Native mode fields (`claudePermissionMode`, `codexSandbox`, ...) the summary carries. */
        [field: string]: unknown;
      };
      /** The move service port, when a test reads what the host asks of it. */
      laneShareMoves?: Record<string, unknown>;
      /** The host's operating system. Default darwin, so a row means the same on every test machine. */
      platform?: NodeJS.Platform;
      /** This machine's other open projects, for the routed terminal and file paths. */
      projectScopes?: { getIfBooted: (projectId: string) => Promise<unknown> | null };
      /** Runs a file read in another open project (the routed file path). */
      executeFileRequest?: (...callArgs: unknown[]) => unknown;
      /** One action's budget (`getBudgetMs`); null or absent: the host's message timeout. */
      budgetMsFor?: (action: string) => number | null;
    } = {}) {
      const { projectRoot, cleanup } = createTempProjectRoot();
      const baseArgs = createHostArgs(projectRoot, []);
      const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
      const require_ = createRequire(import.meta.url);
      const { DatabaseSync } = require_("node:sqlite") as { DatabaseSync: new (p: string) => DatabaseSyncType };
      const sqlite = new DatabaseSync(":memory:");
      const storeDb = {
        run: (sql: string, params: unknown[] = []) => {
          sqlite.prepare(sql).run(...(params as never[]));
        },
        get: (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...(params as never[])) ?? null,
        all: (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...(params as never[])),
      } as never;
      ensureLaneShareRightsSchema(storeDb);
      sqlite.exec("create table lanes (id text primary key, archived_at text)");
      for (const lane of [sharedLane, privateLane]) sqlite.prepare("insert into lanes (id, archived_at) values (?, null)").run(lane);
      const store = createLaneShareRightsStore({ db: storeDb, now: () => Date.now() });
      const rights = options.rights === undefined ? laneSharePresetRights("watch") : options.rights;
      if (rights) store.put({ grantId: grantId("a"), laneId: sharedLane, rights });
      const execute = vi.fn(async (payload: { action: string; args: Record<string, unknown> }, _context?: unknown) => {
        if (payload.action === "work.listSessions") {
          return [
            { id: "session-shared", laneId: sharedLane },
            { id: "session-private", laneId: privateLane },
          ];
        }
        if (payload.action === "chat.listSubagents") return [{ taskId: "task-1", agentId: "agent-1" }];
        if (payload.action === "chat.send" && payload.args.text === "fail") throw new Error("send failed");
        // A send into a running turn becomes a queued steer; into an idle chat it starts a turn.
        if (payload.action === "chat.send") return chatState.status === "active" ? { ok: true, queued: true, steerId: "steer-1" } : { ok: true };
        if (payload.action === "chat.createDraft") return { id: "draft-1" };
        if (payload.action === "chat.createThreadComment") return { id: "comment-1" };
        if (payload.action === "chat.listDrafts") return [];
        if (payload.action === "chat.getTranscript") {
          return {
            entries: [
              { role: "user", text: "before", timestamp: new Date(Date.now() - 2 * sharedAgo).toISOString() },
              { role: "user", text: "after", timestamp: new Date(Date.now() - 60_000).toISOString() },
            ],
            hasMore: true,
          };
        }
        return { ran: payload.action, args: payload.args };
      });
      const actions = [
        "work.listSessions",
        "chat.listSessions",
        "chat.getSummary",
        "chat.getSubagentTranscript",
        "chat.listSubagents",
        "chat.getTranscript",
        "chat.send",
        "chat.steer",
        "chat.interrupt",
        "chat.cancelSteer",
        "chat.respondToInput",
        "chat.approve",
        "chat.dismissPendingInput",
        "chat.updateSession",
        "chat.createThreadComment",
        "chat.createDraft",
        "chat.updateDraft",
        "chat.listDrafts",
        "work.sendToSession",
        "work.startCliSession",
        "chat.create",
        "git.getChanges",
        "git.getFile",
        "git.listCommitFiles",
        "git.getCommitMessage",
        "chat.getImageDataUrl",
        "chat.getTurnFileDiff",
        "work.deleteSession",
      ];
      const chatState = {
        provider: "claude",
        modelId: "claude-sonnet",
        permissionMode: "default",
        status: "idle",
        pending: [] as Array<{ itemId: string; kind: string; providerMetadata?: Record<string, unknown> }>,
        ...options.chat,
      };
      const chatListeners = new Set<(event: unknown) => void>();
      // The host's check of a queued guest message, as the chat service runs it when the message starts.
      let queuedGuestSteerGate: ((input: { sessionId: string; steerId: string; author: typeof guestAuthor; session: Record<string, unknown> }) => boolean) | null = null;
      const agentChatService = {
        installQueuedGuestSteerGate: (gate: typeof queuedGuestSteerGate) => {
          queuedGuestSteerGate = gate;
          return () => {
            if (queuedGuestSteerGate === gate) queuedGuestSteerGate = null;
          };
        },
        subscribeToEvents: (listener: (event: unknown) => void) => {
          chatListeners.add(listener);
          return () => chatListeners.delete(listener);
        },
        getSessionSummary: vi.fn(async (sessionId: string) => {
          const { pending: _pending, ...fields } = chatState;
          return { sessionId, laneId: sharedLane, ...fields };
        }),
        getAvailableModels: vi.fn(async () => [{ id: "claude-sonnet" }, { id: "claude-opus" }]),
        listPendingInputs: vi.fn(() => ({ requests: chatState.pending.map((entry) => ({ ...entry, requestId: entry.itemId })) })),
        cancelSteer: vi.fn(async () => {}),
        getChatEventHistory: vi.fn(async () => ({ events: [], truncated: false })),
      };
      const laneShareEvents = vi.fn();
      const upsertPeerMetadata = vi.fn();
      // Every call that would act on the host for a dropped envelope.
      const effects = vi.fn();
      const ptyWrite = vi.fn();
      // The owner verifier: nothing a guest sends may ever reach it.
      const ownerVerifier = vi.fn(verifyClerkAccountAttestation);
      const port = await listener.ensureListening([0]);
      const laneShareGrants = createLaneShareGrantService({
        getAccessToken: async () => "host-account-token",
        getDirectoryBaseUrl: () => "http://127.0.0.1:9",
        getMachineKey: () => "machine-guest-test",
        fetchImpl: directory.fetchImpl as unknown as typeof fetch,
      });
      const host = createSyncHostService({
        ...baseArgs,
        ...accountDependencies(),
        verifyAccountAttestation: ownerVerifier,
        projectId: "project-1",
        sharedListener: listener,
        discoveryEnabled: false,
        laneShareGrants,
        laneShareRights: store,
        getLaneShareRepoKey: () => "repo:github.com/acme/widgets",
        laneShareMoves: options.laneShareMoves ?? null,
        platform: options.platform ?? "darwin",
        ...(options.projectScopes ? { projectScopes: options.projectScopes as never } : {}),
        ...(options.executeFileRequest ? { remoteCommandExecutor: { executeFileRequest: options.executeFileRequest } as never } : {}),
        onLaneShareEvent: laneShareEvents,
        agentChatService,
        // Each lane's worktree, where ADE puts one: `<project>/.ade/worktrees/<lane>`.
        laneService: { ...baseArgs.laneService, getLaneBaseAndBranch: (laneId: string) => ({ worktreePath: path.join(projectRoot, ".ade", "worktrees", laneId) }) },
        sessionService: {
          list: () => [],
          get: (id: string) => (laneBySession[id]
            ? {
              id,
              laneId: laneBySession[id],
              toolType: toolTypeBySession[id] ?? "claude-chat",
              startedAt: new Date(Date.now() - sharedAgo / 2).toISOString(),
              ...(parentBySession[id] ? { orchestrationParentSessionId: parentBySession[id] } : {}),
            }
            : null),
          readTranscriptTail: async () => "",
        },
        ptyService: {
          ...baseArgs.ptyService,
          write: ptyWrite,
          writeBySessionId: (...callArgs: unknown[]) => effects("pty.write", ...callArgs),
          resizeBySessionId: (...callArgs: unknown[]) => effects("pty.resize", ...callArgs),
          readTranscriptSnapshot: vi.fn(async () => ({ data: "", startOffset: 0, endOffset: 0 })),
        },
        fileService: new Proxy({}, {
          get: (_target, method) => (...callArgs: unknown[]) => effects(`files.${String(method)}`, ...callArgs),
        }),
        projectCatalogProvider: {
          listProjects: async () => {
            effects("projects.list");
            return { projects: [] };
          },
        },
        deviceRegistryService: { ...baseArgs.deviceRegistryService, upsertPeerMetadata },
        remoteCommandService: {
          getDescriptor: (action: string) => (actions.includes(action)
            ? { action, scope: "project", policy: { viewerAllowed: true } }
            : null),
          getSupportedActions: () => actions,
          getDescriptors: () => actions.map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } })),
          getBudgetMs: (action: string) => options.budgetMsFor?.(action) ?? null,
          execute,
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await host.waitUntilListening();
      return {
        host,
        port,
        projectRoot,
        proof: listener.getRelayBridgeProof(),
        execute,
        effects,
        ptyWrite,
        ownerVerifier,
        upsertPeerMetadata,
        store,
        sqlite,
        agentChatService,
        chatState,
        /** The chat service starts a queued guest message: whether the host lets it run (no host check: no). */
        startQueuedGuestSteer: (steerId: string) =>
          queuedGuestSteerGate?.({ sessionId: "session-shared", steerId, author: guestAuthor, session: chatState }) ?? false,
        /** One chat event, as the chat service emits it. */
        emitChatEvent: (sessionId: string, event: Record<string, unknown>) => {
          for (const listener of chatListeners) listener({ sessionId, timestamp: new Date().toISOString(), event });
        },
        laneShareEvents,
        close: async (clients: Array<{ ws: WebSocket } | null>) => {
          for (const client of clients) client?.ws.close();
          await host.dispose();
          await listener.close();
          cleanup();
        },
      };
    }

    type GuestKey = ReturnType<typeof makeDpopKeyPair>;
    const guestThumbprint = (key: GuestKey) => syncDpopKeyThumbprint(key.publicKeyX963)!;

    /**
     * A guest hello: the ticket and a DPoP proof over it, nothing else. By
     * default the directory mints the ticket for the guest's own key.
     */
    async function connectGuest(port: number, proof: string | null, directory: ReturnType<typeof fakeDirectory>, options: {
      key?: GuestKey;
      /** The key that signs the hello, when it is not the key the ticket was minted for. */
      signingKey?: GuestKey;
      ticket?: string;
      mint?: Partial<{ grantId: string; receiverUserId: string; laneId: string; repoKey: string }>;
      extraAuth?: Record<string, unknown>;
      dpop?: boolean;
    } = {}) {
      const client = await openAccountClient(port, proof);
      const key = options.key ?? makeDpopKeyPair();
      const ticket = options.ticket ?? directory.mint(guestThumbprint(key), options.mint);
      const signer = options.signingKey ?? key;
      const peer = {
        deviceId: "guest-laptop",
        deviceName: "Owner's iPhone",
        platform: "macOS",
        deviceType: "desktop",
        siteId: "guest-laptop-site",
        dbVersion: 0,
        syncRole: "replica",
      } as unknown as SyncPeerMetadata;
      client.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "guest-hello",
        payload: {
          peer,
          auth: {
            kind: "guest",
            deviceId: peer.deviceId,
            ticket,
            ...(options.dpop === false ? {} : {
              dpop: signAccountDpop({
                privateKey: signer.privateKey,
                publicKeyX963: signer.publicKeyX963,
                deviceId: peer.deviceId,
                // The proof signs the ticket.
                accountToken: ticket,
              }),
            }),
            ...options.extraAuth,
          },
        },
      }));
      const first = await waitForValue(
        () => client.envelopes.find((entry) => entry.type === "hello_ok" || entry.type === "hello_error"),
        "guest hello answer",
      );
      return { client, first, ticket, key };
    }

    /** Sends a command and waits for its result; also the barrier after an unanswered envelope. */
    async function runCommand(
      client: { ws: WebSocket; envelopes: ParsedSyncEnvelope[] },
      requestId: string,
      action: string,
      args: Record<string, unknown>,
    ) {
      client.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId,
        projectId: "project-1",
        payload: { commandId: requestId, action, args },
      }));
      return (await waitForValue(
        () => client.envelopes.find((entry) => entry.type === "command_result" && entry.requestId === requestId),
        `${action} result`,
      )).payload as { ok: boolean; result?: unknown; error?: { code: string } };
    }

    it("accepts a redeemed ticket with nothing beyond the shared lane, and never sees an account token", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        // The ticket's lane is in the project this host serves.
        guest = await connectGuest(env.port, env.proof, directory, { mint: { repoKey: "repo:github.com/acme/widgets" } });
        expect(guest.first.type).toBe("hello_ok");
        const hello = guest.first.payload as Record<string, unknown> & { features: Record<string, unknown> };
        expect(hello.laneShareGuest).toEqual({ userId: guestUserId, grants: [{ grantId: grantId("a"), laneId: sharedLane }] });
        expect(hello).not.toHaveProperty("accountPairing");
        expect(hello).not.toHaveProperty("cloudRelayWssUrl");
        // No Relay lease to refresh: a guest never sends an account token.
        expect(hello.relayAuthorization ?? null).toBeNull();
        expect(hello.projects).toEqual([]);
        expect(hello.features.rpcChannel ?? false).toBe(false);
        expect(hello.features).toMatchObject({ projectCatalog: { enabled: false }, roster: { enabled: false } });
        expect(hello.actions ?? hello.remoteCommandActions ?? []).not.toContainEqual(expect.objectContaining({ action: "chat.send" }));
        expect(env.upsertPeerMetadata).not.toHaveBeenCalled();
        // The only directory call is the host's redeem, with the host's token and the ticket alone.
        expect(directory.fetchImpl).toHaveBeenCalledTimes(1);
        const init = directory.fetchImpl.mock.calls[0]![1]!;
        expect(JSON.parse(String(init.body))).toEqual({ ticket: guest.ticket, machineKey: "machine-guest-test" });
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer host-account-token");
        // The owner's machine list marks it a guest, under a name the host made.
        expect(env.host.getPeerStates()).toContainEqual(expect.objectContaining({ laneShareGuest: true, deviceName: "Guest lane_g" }));
        // A Relay refresh is answered "no lease" without reading what it carries.
        guest.client.ws.send(encodeSyncEnvelope({
          type: "relay_reauthorize",
          requestId: "reauth",
          payload: { relayAccountToken: await mintAccountToken(guestUserId), challenge: "x", dpop: {} },
        }));
        expect((await waitForValue(
          () => guest!.client.envelopes.find((entry) => entry.type === "relay_reauthorize_result"),
          "relay reauthorize answer",
        )).payload).toMatchObject({ ok: false, error: { code: "invalid_request" } });
        // A read in the granted lane runs; the barrier proves nothing else came first.
        expect(await runCommand(guest.client, "list", "work.listSessions", { laneId: sharedLane })).toMatchObject({
          ok: true,
          result: [{ id: "session-shared", laneId: sharedLane }],
        });
        expect(guest.client.envelopes.some((entry) =>
          entry.type === "changeset_batch" || entry.type === "brain_status" || entry.type === "project_catalog"
        )).toBe(false);
        expect(env.ownerVerifier).not.toHaveBeenCalled();
      } finally {
        await env.close([guest?.client ?? null]);
      }
    });

    it("admits one of two hellos that share a ticket, and refuses the reuse", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      const key = makeDpopKeyPair();
      const ticket = directory.mint(guestThumbprint(key));
      let guests: Array<Awaited<ReturnType<typeof connectGuest>>> = [];
      try {
        // Each hello signs the ticket with a fresh nonce, so only the ticket is shared.
        guests = await Promise.all([1, 2].map(() => connectGuest(env.port, env.proof, directory, { key, ticket })));
        expect(guests.map((entry) => entry.first.type).sort()).toEqual(["hello_error", "hello_ok"]);
        expect(guests.find((entry) => entry.first.type === "hello_error")!.first.payload).toMatchObject({ code: "lane_share_refused" });
        // A ticket this host already sent never reaches the directory again.
        expect(directory.fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        await env.close(guests.map((entry) => entry.client));
      }
    });

    it("refuses a guest hello that does not come through ADE Relay", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        guest = await connectGuest(env.port, null, directory);
        expect(guest.first).toMatchObject({ type: "hello_error", payload: { code: "lane_share_refused" } });
        expect(directory.fetchImpl).not.toHaveBeenCalled();
      } finally {
        await env.close([guest?.client ?? null]);
      }
    });

    it("ignores a role, grants, a lane or a user id the client claims", async () => {
      const directory = fakeDirectory(grantsBody([grant(), grant({ id: grantId("b"), laneId: privateLane })]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        guest = await connectGuest(env.port, env.proof, directory, {
          extraAuth: {
            role: "owner",
            guest: false,
            userId: ownerUserId,
            grants: [{ grantId: grantId("b"), laneId: privateLane }],
            laneId: privateLane,
          },
        });
        expect(guest.first.type).toBe("hello_ok");
        // Only the grant the ticket names, though the account holds another on this host.
        expect((guest.first.payload as { laneShareGuest: unknown }).laneShareGuest).toEqual({
          userId: guestUserId,
          grants: [{ grantId: grantId("a"), laneId: sharedLane }],
        });
        expect(await runCommand(guest.client, "claimed", "work.listSessions", { laneId: privateLane })).toMatchObject({
          ok: false,
          error: { code: "forbidden_command" },
        });
        // A refresh keeps it to that grant too.
        await env.host.refreshLaneShareGrants();
        expect(await runCommand(guest.client, "after-refresh", "work.listSessions", { laneId: privateLane })).toMatchObject({
          ok: false,
          error: { code: "forbidden_command" },
        });
        expect(env.execute).not.toHaveBeenCalled();
      } finally {
        await env.close([guest?.client ?? null]);
      }
    });

    it("refuses a read of another lane's session even when the client names the shared lane", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        guest = await connectGuest(env.port, env.proof, directory);
        expect(await runCommand(guest.client, "private", "chat.getSummary", {
          sessionId: "session-private",
          laneId: sharedLane,
        })).toMatchObject({ ok: false, error: { code: "forbidden_command" } });
        expect(await runCommand(guest.client, "missing", "chat.getSummary", { sessionId: "session-gone" })).toMatchObject({
          ok: false,
          error: { code: "forbidden_command" },
        });
        expect(env.execute).not.toHaveBeenCalled();
        // The same read in the shared lane runs, without the client's lane id.
        expect(await runCommand(guest.client, "shared", "chat.getSummary", {
          sessionId: "session-shared",
          laneId: privateLane,
        })).toMatchObject({ ok: true });
        expect(env.execute).toHaveBeenCalledWith(
          expect.objectContaining({ action: "chat.getSummary", args: { sessionId: "session-shared" } }),
          expect.anything(),
        );
      } finally {
        await env.close([guest?.client ?? null]);
      }
    });

    it("streams the shared lane's terminal and nothing of another lane", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        guest = await connectGuest(env.port, env.proof, directory);
        for (const sessionId of ["session-private", "session-shared"]) {
          guest.client.ws.send(encodeSyncEnvelope({
            type: "terminal_subscribe",
            requestId: `sub-${sessionId}`,
            projectId: "project-1",
            payload: { sessionId, maxBytes: 1_000 },
          }));
        }
        await runCommand(guest.client, "after-subscribe", "chat.getSummary", { sessionId: "session-shared" });
        env.host.handlePtyData({ sessionId: "session-private", ptyId: "pty-private", data: "secret", offset: null });
        env.host.handlePtyData({ sessionId: "session-shared", ptyId: "pty-shared", data: "visible", offset: null });
        await waitForValue(
          () => guest!.client.envelopes.find((entry) =>
            entry.type === "terminal_data" && (entry.payload as { sessionId: string }).sessionId === "session-shared"),
          "shared terminal data",
        );
        const sessionsSeen = guest.client.envelopes
          .map((entry) => (entry.payload as { sessionId?: string } | null)?.sessionId)
          .filter(Boolean);
        expect(sessionsSeen).not.toContain("session-private");

        // The session moves to another lane on the host while the guest is
        // subscribed: once the host reads its lane again, nothing more goes out.
        laneBySession["session-shared"] = privateLane;
        const start = Date.now();
        vi.spyOn(Date, "now").mockImplementation(() => start + 31_000);
        env.host.handlePtyData({ sessionId: "session-shared", ptyId: "pty-shared", data: "moved", offset: null });
        expect(await runCommand(guest.client, "after-move", "chat.getSummary", { sessionId: "session-shared" })).toMatchObject({
          ok: false,
        });
        expect(guest.client.envelopes.some((entry) =>
          entry.type === "terminal_data" && (entry.payload as { data?: string }).data === "moved")).toBe(false);
      } finally {
        laneBySession["session-shared"] = sharedLane;
        vi.restoreAllMocks();
        await env.close([guest?.client ?? null]);
      }
    });

    it("closes a guest at once when its grant is revoked, when the list goes stale, and when the machine leaves the account", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      const guests: Array<Awaited<ReturnType<typeof connectGuest>>> = [];
      const realNow = Date.now;
      try {
        const revoked = await connectGuest(env.port, env.proof, directory);
        guests.push(revoked);
        expect(revoked.first.type).toBe("hello_ok");
        directory.answer(grantsBody([], [{ id: grantId("a"), state: "revoked" }]));
        await env.host.refreshLaneShareGrants();
        await waitForValue(() => revoked.client.closeEvents[0], "revoked guest close");
        expect(revoked.client.closeEvents[0]).toMatchObject({ code: 4003, reason: "Lane share ended" });
        // A closed grant's rights go with it.
        expect(env.store.get(grantId("a"))).toBeNull();

        // A list older than the bound closes the guest on the tick itself,
        // while the directory read still hangs.
        env.store.put({ grantId: grantId("a"), laneId: sharedLane, rights: laneSharePresetRights("watch") });
        directory.answer(grantsBody([grant()]));
        const stale = await connectGuest(env.port, env.proof, directory);
        guests.push(stale);
        expect(stale.first.type).toBe("hello_ok");
        directory.hang();
        const start = realNow();
        vi.spyOn(Date, "now").mockImplementation(() => start + 60_000);
        void env.host.refreshLaneShareGrants();
        await runCommand(stale.client, "still-open", "chat.getSummary", { sessionId: "session-shared" });
        expect(stale.client.ws.readyState).toBe(WebSocket.OPEN);
        vi.spyOn(Date, "now").mockImplementation(() => start + 91_000);
        void env.host.refreshLaneShareGrants();
        await waitForValue(() => stale.client.closeEvents[0], "stale guest close");
        expect(stale.client.closeEvents[0]?.code).toBe(4003);
      } finally {
        vi.restoreAllMocks();
        await env.close(guests.map((entry) => entry.client));
      }
    });

    it("drops every guest at once when the directory stops listing this machine", async () => {
      const directory = fakeDirectory(grantsBody([grant()]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      try {
        guest = await connectGuest(env.port, env.proof, directory);
        expect(guest.first.type).toBe("hello_ok");
        directory.answer({ status: 404, body: { error: "unknown_machine" } });
        await env.host.refreshLaneShareGrants();
        await waitForValue(() => guest!.client.closeEvents[0], "unknown machine close");
        expect(guest.client.closeEvents[0]?.code).toBe(4003);
      } finally {
        await env.close([guest?.client ?? null]);
      }
    });

    it("stops serving a grant whose end passed, on the host clock, before any refresh", async () => {
      const endsAt = Date.now() + 60_000;
      const directory = fakeDirectory(grantsBody([grant({ endsAt })]));
      const env = await startGuestHost(directory);
      let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
      const realNow = Date.now;
      try {
        guest = await connectGuest(env.port, env.proof, directory);
        expect(await runCommand(guest.client, "before-end", "chat.getSummary", { sessionId: "session-shared" })).toMatchObject({ ok: true });
        const start = realNow();
        vi.spyOn(Date, "now").mockImplementation(() => start + 61_000);
        expect(await runCommand(guest.client, "after-end", "chat.getSummary", { sessionId: "session-shared" })).toMatchObject({
          ok: false,
          error: { code: "forbidden_command" },
        });
        expect(directory.fetchImpl).toHaveBeenCalledTimes(1);
      } finally {
        vi.restoreAllMocks();
        await env.close([guest?.client ?? null]);
      }
    });

    describe("rights", () => {
      it("counts each message before its turn, refuses message N+1, and gives back a failed send", async () => {
        const rights = laneSharePresetRights("collaborate");
        rights.limits.messagesTotal = 2;
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          const send = (id: string, text: string) => runCommand(guest!.client, id, "chat.send", { sessionId: "session-shared", text });
          expect((await send("fails", "fail")).ok).toBe(false);
          expect((await send("one", "first")).ok).toBe(true);
          expect((await send("two", "second")).ok).toBe(true);
          expect(await send("three", "third")).toMatchObject({ ok: false, error: { code: "lane_share_total_limit" } });
          expect(env.execute.mock.calls.filter(([payload]) => payload.action === "chat.send")).toHaveLength(3);
          expect(await runCommand(guest.client, "state", "laneShare.getGuestState", {})).toMatchObject({
            ok: true,
            result: { grantId: grantId("a"), laneId: sharedLane, state: "active", limits: { messagesTotal: 2, messagesLeftTotal: 0 } },
          });
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("refuses a guest whose rights were stored for another lane, and drops those rights", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights: null });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          env.store.put({ grantId: grantId("a"), laneId: privateLane, rights: laneSharePresetRights("collaborate") });
          guest = await connectGuest(env.port, env.proof, directory);
          expect(guest.first).toMatchObject({ type: "hello_error", payload: { code: "lane_share_paused" } });
          expect(env.store.get(grantId("a"))).toBeNull();
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("ends a share at the end date in its rights: at hello, and for a guest already connected", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const ended = laneSharePresetRights("collaborate");
        ended.limits.endsAt = Date.now() - 1_000;
        const env = await startGuestHost(directory, { rights: ended });
        const guests: Array<Awaited<ReturnType<typeof connectGuest>>> = [];
        try {
          const refused = await connectGuest(env.port, env.proof, directory);
          guests.push(refused);
          expect(refused.first).toMatchObject({ type: "hello_error", payload: { code: "lane_share_refused" } });
          const open = laneSharePresetRights("collaborate");
          open.tools.file = true;
          open.limits.endsAt = Date.now() + 60_000;
          env.store.updateRights(grantId("a"), open);
          const connected = await connectGuest(env.port, env.proof, directory);
          guests.push(connected);
          expect(connected.first).toMatchObject({ type: "hello_ok" });
          open.limits.endsAt = Date.now() - 1;
          env.store.updateRights(grantId("a"), open);
          env.host.applyLaneShareRights(grantId("a"));
          // A file read: not a command, so only the lane check stops it.
          connected.client.ws.send(encodeSyncEnvelope({
            type: "file_request",
            requestId: "late-file",
            projectId: "project-1",
            payload: { action: "readFile", args: { workspaceId: sharedLane, path: "README.md" } },
          }));
          expect(await runCommand(connected.client, "late", "chat.getSummary", { sessionId: "session-shared" })).toMatchObject({
            ok: false,
            error: { code: "lane_share_ended" },
          });
          expect(env.execute).not.toHaveBeenCalled();
          expect(env.effects.mock.calls.filter(([name]) => String(name).startsWith("files."))).toEqual([]);
        } finally {
          await env.close(guests.map((entry) => entry.client));
        }
      });

      it("never lets a lane-share guest escalate to readArtifact or readArtifactRange on hosted or unbooted other projects", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const rights = laneSharePresetRights("collaborate");
        rights.tools.file = true;
        const executeFileRequest = vi.fn(async () => ({ ok: true }));
        const env = await startGuestHost(directory, {
          rights,
          projectScopes: { getIfBooted: () => null },
          executeFileRequest,
        });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          expect(guest.first.type).toBe("hello_ok");
          guest.client.ws.send(encodeSyncEnvelope({
            type: "file_request",
            requestId: "guest-hosted-artifact",
            projectId: "project-1",
            payload: { action: "readArtifact", args: { artifactId: "proof-1" } },
          }));
          guest.client.ws.send(encodeSyncEnvelope({
            type: "file_request",
            requestId: "guest-other-artifact",
            projectId: "project-unbooted",
            payload: { action: "readArtifactRange", args: { artifactId: "proof-2", offset: 0, length: 4 } },
          }));
          // Barrier command proves both file_request envelopes were processed and dropped without escalation.
          expect(await runCommand(guest.client, "guest-barrier", "chat.getSummary", { sessionId: "session-shared" })).toMatchObject({
            ok: true,
          });
          expect(guest.client.envelopes.some((entry) => entry.type === "file_response")).toBe(false);
          expect(executeFileRequest).not.toHaveBeenCalled();
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("counts the draft cap in one step: two drafts at once at the last free place make one", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights: laneSharePresetRights("suggest") });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          for (let index = 0; index < LANE_SHARE_MAX_GUEST_DRAFTS - 1; index += 1) {
            env.store.addItem(grantId("a"), "draft", `old-${index}`, null);
          }
          // Each draft gets its own id, as the draft service gives it: one shared id would hide a second draft.
          const harness = env.execute.getMockImplementation()!;
          let made = 0;
          env.execute.mockImplementation((async (payload: { action: string }, ...rest: unknown[]) => (
            payload.action === "chat.createDraft" ? { id: `draft-new-${++made}` } : (harness as (...args: unknown[]) => unknown)(payload, ...rest)
          )) as never);
          guest = await connectGuest(env.port, env.proof, directory);
          const results = await Promise.all([
            runCommand(guest.client, "draft-a", "chat.createDraft", { originSessionId: "session-shared", text: "one" }),
            runCommand(guest.client, "draft-b", "chat.createDraft", { originSessionId: "session-shared", text: "two" }),
          ]);
          expect(results.map((result) => result.ok).sort()).toEqual([false, true]);
          expect(env.store.countItems(grantId("a"), "draft")).toBe(LANE_SHARE_MAX_GUEST_DRAFTS);
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("hides the host's model names from a guest in chat events and in reads, except the models it may use", async () => {
        const rights = laneSharePresetRights("watch");
        rights.privacy.hideModels = true;
        rights.run.models = ["claude-sonnet"];
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          guest.client.ws.send(encodeSyncEnvelope({ type: "chat_subscribe", requestId: "sub", projectId: "project-1", payload: { sessionId: "session-shared" } }));
          await waitForValue(() => guest!.client.envelopes.find((entry) => entry.type === "chat_subscribe"), "guest chat subscribe");
          env.emitChatEvent("session-shared", { type: "done", status: "completed", model: "claude-opus", modelId: "claude-opus" });
          env.emitChatEvent("session-shared", { type: "model_handoff", fromProvider: "claude", toProvider: "claude", fromModelId: "claude-sonnet", toModelId: "claude-opus" });
          env.emitChatEvent("session-shared", { type: "subagent_started", taskId: "t1", description: "look", model: "claude-haiku" });
          const events = await waitForValue(() => {
            const sent = guest!.client.envelopes.filter((entry) => entry.type === "chat_event");
            return sent.length >= 3 ? sent.map((entry) => (entry.payload as { event: Record<string, unknown> }).event) : undefined;
          }, "guest chat events");
          expect(events).toEqual([
            expect.objectContaining({ type: "done", model: null, modelId: null }),
            expect.objectContaining({ type: "model_handoff", fromModelId: "claude-sonnet", toModelId: null }),
            expect.objectContaining({ type: "subagent_started", model: null }),
          ]);
          env.execute.mockImplementationOnce((async () => ({
            sessionId: "session-shared",
            modelId: "claude-opus",
            presetId: "preset-fast",
            modelHandoffHistory: [{ fromModelId: "claude-sonnet", toModelId: "claude-opus" }],
            title: "claude-opus stays in free text",
          })) as never);
          // A summary reaches a guest only through its allow-list: the model is
          // hidden, and preset and handoff history are not sent at all.
          const summary = await runCommand(guest.client, "summary", "chat.getSummary", { sessionId: "session-shared" });
          expect(summary).toMatchObject({ ok: true, result: { modelId: null, title: "claude-opus stays in free text" } });
          expect(summary.result).not.toHaveProperty("presetId");
          expect(summary.result).not.toHaveProperty("modelHandoffHistory");
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("hides the host computer from a guest with hideMachines: in the hello, in chat events and in reads", async () => {
        const rights = laneSharePresetRights("watch");
        rights.privacy.hideMachines = true;
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          const brain = (guest.first.payload as { brain: Record<string, unknown> }).brain;
          expect(brain).toMatchObject({ deviceName: "Shared computer", platform: "unknown", deviceType: "unknown" });
          expect(String(brain.deviceId)).toMatch(/^shared:/);
          guest.client.ws.send(encodeSyncEnvelope({ type: "chat_subscribe", requestId: "sub", projectId: "project-1", payload: { sessionId: "session-shared" } }));
          await waitForValue(() => guest!.client.envelopes.find((entry) => entry.type === "chat_subscribe"), "guest chat subscribe");
          env.emitChatEvent("session-shared", {
            type: "system_notice",
            message: "Moved from the Studio Mac",
            detail: { sourceMachineName: "Studio Mac", sourceMachineKey: "machine-studio", deviceId: "device-studio" },
          });
          const event = await waitForValue(
            () => (guest!.client.envelopes.find((entry) => entry.type === "chat_event")?.payload as { event: Record<string, unknown> } | undefined)?.event,
            "guest chat event",
          );
          expect(event).toMatchObject({
            message: "Moved from the Studio Mac",
            detail: { sourceMachineName: null, sourceMachineKey: null, deviceId: null },
          });
          env.execute.mockImplementationOnce((async () => ({
            sessionId: "session-shared",
            crossMachineHandoff: { targetMachineName: "Studio Mac", targetMachineKey: "machine-studio" },
            transcriptPath: "/Users/owner/.ade/transcripts/session-shared.jsonl",
            providerResumeSessionId: "provider-session-1",
          })) as never);
          // Fields outside the guest allow-list (machine handoff, disk paths, provider ids) are not sent.
          const summary = await runCommand(guest.client, "summary", "chat.getSummary", { sessionId: "session-shared" });
          expect(summary).toMatchObject({ ok: true, result: { sessionId: "session-shared" } });
          expect(summary.result).not.toHaveProperty("crossMachineHandoff");
          expect(summary.result).not.toHaveProperty("transcriptPath");
          expect(summary.result).not.toHaveProperty("providerResumeSessionId");
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      /** The owner's actions on this host, with the directory's owner endpoints at the network boundary. */
      function ownerService(env: Awaited<ReturnType<typeof startGuestHost>>, answers: { revoke?: number; patch?: number; given?: unknown[] } = {}) {
        const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
          if (url.endsWith("/revoke")) return respond(answers.revoke ?? 200, answers.revoke && answers.revoke >= 300 ? { error: { code: "down", message: "Directory down" } } : { ok: true });
          if (init?.method === "PATCH") return respond(answers.patch ?? 200, answers.patch && answers.patch >= 300 ? { error: { code: "down", message: "Directory down" } } : { ok: true });
          if (url.endsWith("/lane-shares/given")) return respond(200, { grants: answers.given ?? [] });
          throw new Error(`unexpected directory call ${url}`);
        });
        return createLaneShareHostService({
          access: { getAccessToken: async () => "host-account-token", getDirectoryBaseUrl: () => "http://127.0.0.1:9", fetchImpl: fetchImpl as unknown as typeof fetch },
          getMachineKey: () => "machine-guest-test",
          store: env.store,
          getHost: () => env.host,
          getRepoKey: () => "repo:github.com/acme/widgets",
          getProjectLabel: () => "widgets",
          getLaneLabel: () => "shared",
          agentRate: createLaneShareAgentRate(),
          readDefaultRights: () => undefined,
        });
      }

      it("a rights reduction reaches the guest's next action at once, even when the directory write fails", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights: laneSharePresetRights("collaborate") });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          expect((await runCommand(guest.client, "before", "chat.send", { sessionId: "session-shared", text: "hi" })).ok).toBe(true);
          // Its own turn runs; its next message queues behind it.
          env.emitChatEvent("session-shared", { type: "user_message", text: "hi", turnId: "turn-g", metadata: { author: guestAuthor } });
          env.emitChatEvent("session-shared", { type: "status", turnStatus: "started", turnId: "turn-g" });
          env.chatState.status = "active";
          expect((await runCommand(guest.client, "queued", "chat.send", { sessionId: "session-shared", text: "next" })).ok).toBe(true);
          const result = await ownerService(env, { patch: 503 }).updateRights({ grantId: grantId("a"), rights: laneSharePresetRights("watch") }, "person");
          expect(result).toMatchObject({ appliedConnections: 1, directorySynced: false });
          // Rights that no longer send or steer take the queued message away.
          await waitForValue(() => (env.agentChatService.cancelSteer.mock.calls.length > 0 ? true : undefined), "queued message removed");
          expect(env.agentChatService.cancelSteer).toHaveBeenCalledWith({ sessionId: "session-shared", steerId: "steer-1", requireQueued: true });
          env.chatState.status = "idle";
          expect(await runCommand(guest.client, "after", "chat.send", { sessionId: "session-shared", text: "hi" })).toMatchObject({
            ok: false,
            error: { code: "lane_share_right_missing" },
          });
        } finally {
          await env.close([guest?.client ?? null]);
        }
      });

      it("gives a guest nothing for a grant with no rights here, until the owner sets them", async () => {
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights: null });
        const guests: Array<Awaited<ReturnType<typeof connectGuest>>> = [];
        try {
          const refused = await connectGuest(env.port, env.proof, directory);
          guests.push(refused);
          expect(refused.first).toMatchObject({ type: "hello_error", payload: { code: "lane_share_paused" } });
          const owner = ownerService(env, {
            given: [{ id: grantId("a"), machineKey: "machine-guest-test", laneId: sharedLane, state: "active", receiverEmail: "guest@example.com" }],
          });
          expect((await owner.list()).shares).toEqual([expect.objectContaining({ grantId: grantId("a"), rights: null, needsRights: true })]);
          await owner.updateRights({ grantId: grantId("a"), rights: laneSharePresetRights("watch") }, "person");
          const admitted = await connectGuest(env.port, env.proof, directory);
          guests.push(admitted);
          expect(admitted.first.type).toBe("hello_ok");
        } finally {
          await env.close(guests.map((entry) => entry.client));
        }
      });

      it("hardens work.startCliSession initialInput and model checks, and hides host OS on cliTyping when hideMachines is on", async () => {
        const rights = laneSharePresetRights("collaborate");
        rights.run.startCliSessions = true;
        rights.run.typeInCliSessions = true;
        rights.run.models = ["claude-sonnet", "nonexistent-model"];
        rights.privacy.hideMachines = true;
        const directory = fakeDirectory(grantsBody([grant()]));
        const env = await startGuestHost(directory, { rights, platform: "darwin" });
        let guest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          guest = await connectGuest(env.port, env.proof, directory);
          // Control chars (Ctrl-C, ESC) and multi-line initialInput are refused.
          for (const [index, badInput] of ["hello\x03world", "hello\x1b[31m", "line1\nline2"].entries()) {
            const refused = await runCommand(guest.client, `bad-${index}`, "work.startCliSession", {
              laneId: sharedLane,
              provider: "claude",
              modelId: "claude-sonnet",
              permissionMode: "default",
              initialInput: badInput,
            });
            expect(refused).toMatchObject({ ok: false, error: { code: "lane_share_invalid_line" } });
          }
          // Model not actually available on host is refused.
          const badModel = await runCommand(guest.client, "bad-model", "work.startCliSession", {
            laneId: sharedLane,
            provider: "claude",
            modelId: "nonexistent-model",
            permissionMode: "default",
          });
          expect(badModel).toMatchObject({ ok: false, error: { code: "lane_share_model_unavailable" } });
        } finally {
          await env.close([guest?.client ?? null]);
        }

        // On Windows with hideMachines: true, cliTyping.reason must not reveal "windows_host".
        const winEnv = await startGuestHost(directory, { rights, platform: "win32" });
        let winGuest: Awaited<ReturnType<typeof connectGuest>> | null = null;
        try {
          winGuest = await connectGuest(winEnv.port, winEnv.proof, directory);
          const state = await runCommand(winGuest.client, "win-state", "laneShare.getGuestState", {});
          expect(state).toMatchObject({
            ok: true,
            result: { machine: null, cliTyping: { available: false, reason: "unavailable" } },
          });
        } finally {
          await winEnv.close([winGuest?.client ?? null]);
        }
      });
    });
  });

  it("projectless brain: accepts a signed-in web client account hello and adopts a pairing", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    // The machine stores are cached per secretsDir for the life of the process,
    // so drop the cache before the handler resolves them against this fixture's
    // fresh temp directory.
    resetBrainMachineSyncStoresForTests();
    const deviceKey = makeDpopKeyPair();
    const accountToken = await mintAccountToken();
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
      // No projects registered: the whole point of the fixture.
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
      accountAuthService: {
        getStatus: () => ({
          signedIn: true,
          userId: ownerUserId,
          email: null,
          name: null,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
        getAccessToken: async () => "host-account-lease",
      },
      getAccountAttestationConfig: () => ({ issuer, jwksUrl, oauthClientId }),
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      // Account credentials are relay-only on both handlers.
      transportOrigin: "relay-bridge",
    }));
    let client: WebSocket | null = null;
    try {
      await once(server, "listening");
      const opened = await openAccountClient((server.address() as AddressInfo).port);
      client = opened.ws;
      opened.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "account-hello",
        payload: {
          peer: {
            deviceId: "web-projectless-device",
            deviceName: "ADE Web",
            platform: "unknown",
            deviceType: "browser",
            siteId: "web-projectless-site",
            dbVersion: 0,
            // The capability list and the connection attempt are exactly what
            // the old private parser silently dropped or choked on.
            capabilities: [
              "sync.relay.reauthorize.v1",
              "sync.invalidationOnly.v1",
              "sync.compactInvalidation.v1",
            ],
            connectionAttempt: { id: "attempt-1", startedAtMs: Date.now() },
          },
          auth: {
            kind: "account",
            deviceId: "web-projectless-device",
            accountToken,
            dpop: signAccountDpop({
              privateKey: deviceKey.privateKey,
              publicKeyX963: deviceKey.publicKeyX963,
              deviceId: "web-projectless-device",
              accountToken,
            }),
          },
        },
      }));
      const hello = await waitForEnvelope(opened.envelopes, "hello_ok", "account-hello");
      // A real secret comes back, so the browser can reconnect as a paired
      // device instead of re-proving its account on every socket.
      expect(hello.payload).toMatchObject({
        accountPairing: { deviceId: "web-projectless-device" },
      });
      expect(
        (hello.payload as { accountPairing?: { secret?: string } }).accountPairing?.secret,
      ).toBeTruthy();
    } finally {
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  /**
   * Regression: the same fresh machine, reached by a phone over the LAN.
   * `ade sync pin generate` and the desktop's pairing card write the machine
   * PIN through `resolveBrainMachineSyncStores`; the ingress handler has to
   * verify against that SAME instance, because `createSyncPinStore` caches its
   * record and a second instance would never see the write.
   */
  async function withProjectlessPhone(
    run: (phone: WebSocket, replies: ParsedSyncEnvelope[]) => Promise<void>,
    brain: Partial<Parameters<typeof createBrainProjectActionsSyncHandler>[0]> = {},
  ) {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    resetBrainMachineSyncStoresForTests();
    const stores = resolveBrainMachineSyncStores(secretsDir);
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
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
      ...brain,
    });
    // Stands in for `ade sync pin generate` / the desktop pairing card, which
    // both reach this store through the brain's RPC surface.
    const pin = generateMachinePairingPin();
    stores.pinStore.setPin(pin);
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "direct",
    }));
    let client: WebSocket | null = null;
    try {
      await once(server, "listening");
      client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      const phonePeer = {
        deviceId: "ios-projectless-device",
        deviceName: "Projectless iPhone",
        platform: "iOS" as const,
        deviceType: "phone" as const,
        siteId: "ios-projectless-site",
        dbVersion: 0,
      };
      client.send(encodeSyncEnvelope({
        type: "pairing_request",
        requestId: "projectless-pair",
        payload: { code: pin, peer: phonePeer },
      }));
      const paired = await waitForEnvelope(envelopes, "pairing_result", "projectless-pair");
      expect(paired.payload).toMatchObject({ ok: true, deviceId: phonePeer.deviceId });
      const secret = (paired.payload as { secret: string }).secret;

      // A fresh lab VM can start hours ahead. Reject the stale proof without
      // telling iOS to discard the PIN pairing, then retry with the same key.
      const key = makeDpopKeyPair();
      const sign = (secret: string, timestamp?: number) => signPairedDpop({
        privateKey: key.privateKey, publicKeyX963: key.publicKeyX963,
        deviceId: phonePeer.deviceId, secret, timestamp,
      });
      const skewed = await openAccountClient((server.address() as AddressInfo).port);
      try {
        sendPairedHello({
          ws: skewed.ws, peer: phonePeer, secret,
          dpop: sign(secret, Math.floor(Date.now() / 1000) - 8 * 3600),
        });
        const rejected = await waitForValue(
          () => skewed.envelopes.find((envelope) => envelope.type === "hello_error"),
          "projectless clock rejection",
        );
        expect(rejected.payload).toMatchObject({ code: "clock_skew" });
      } finally {
        skewed.ws.close();
      }

      client.close();
      client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const second = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      client.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "projectless-hello",
        payload: {
          peer: phonePeer,
          auth: { kind: "paired", deviceId: phonePeer.deviceId, secret, dpop: sign(secret) },
        },
      }));
      // An empty roster is legitimate here — transport, auth and pairing are
      // what a projectless machine owes its phone.
      await expect(waitForEnvelope(second.envelopes, "hello_ok", "projectless-hello"))
        .resolves.toBeTruthy();
      // Repeat the PIN flow on a new socket, as iOS does when reconnecting
      // after the initial setup failed. It waits for an explicit commit reply.
      client.close();
      const retry = await openAccountClient((server.address() as AddressInfo).port);
      client = retry.ws;
      client.send(encodeSyncEnvelope({
        type: "pairing_request",
        requestId: "pair-again",
        payload: { code: pin, peer: phonePeer, dpopPublicKey: key.publicKeyX963, pairingCommitVersion: 1 },
      }));
      const rotation = await waitForEnvelope(retry.envelopes, "pairing_result", "pair-again");
      expect(rotation.payload).toMatchObject({ ok: true, rotation: { pendingCommit: true } });
      const replacement = (rotation.payload as { secret: string }).secret;
      sendPairedHello({ ws: client, peer: phonePeer, secret: replacement, dpop: sign(replacement) });
      await waitForValue(() => retry.envelopes.find(e => e.type === "hello_ok"), "re-pair hello");
      const verify = (value: string) => stores.pairingStore.verifySecret(phonePeer.deviceId, value);
      expect(verify(secret)).toBe("committed");
      expect(verify(replacement)).toBe("pending");
      const commit = async (requestId: string, deviceId: string) => {
        retry.ws.send(encodeSyncEnvelope({ type: "pairing_commit", requestId, payload: { deviceId } }));
        return (await waitForEnvelope(retry.envelopes, "pairing_commit_result", requestId)).payload;
      };
      expect(await commit("other", "unrelated-device")).toMatchObject({ ok: false });
      expect(verify(replacement)).toBe("pending");
      expect(await commit("confirm", phonePeer.deviceId)).toMatchObject({ ok: true });
      expect(verify(replacement)).toBe("committed");
      expect(verify(secret)).not.toBe("committed");
      expect(await commit("repeat", phonePeer.deviceId)).toMatchObject({ ok: false });
      await run(client, retry.envelopes);
    } finally {
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  }

  it("projectless brain: pairs a phone using the shared store and answers heartbeats during private desktop setup", async () => {
    const prior = getProcessMachineDesktopHost();
    const desktop = createMachineDesktopHost({
      logger: createDiscoveryLogger(),
      createSeat: () => { throw new Error("unexpected display"); },
      createStream: () => { throw new Error("unexpected capture"); },
    });
    let finish!: () => void;
    const installing = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(desktop, "setup").mockImplementation(async () => {
      await installing;
      return { installed: true };
    });
    setProcessMachineDesktopHost(desktop);
    try {
      await withProjectlessPhone(async (phone, replies) => {
        phone.send(encodeSyncEnvelope({
          type: "command", requestId: "install",
          payload: { commandId: "install", action: "machineDesktop.setup", args: { allowPrompt: true } },
        }));
        expect((await waitForEnvelope(replies, "command_ack", "install")).payload).toMatchObject({ accepted: true });
        phone.send(encodeSyncEnvelope({
          type: "heartbeat", requestId: "alive", payload: { kind: "ping", sentAt: new Date().toISOString(), dbVersion: 0 },
        }));
        expect((await waitForEnvelope(replies, "heartbeat", "alive")).payload).toMatchObject({ kind: "pong" });
        finish();
        expect((await waitForEnvelope(replies, "command_result", "install")).payload)
          .toMatchObject({ ok: true, result: { installed: true } });
      });
    } finally {
      finish();
      setProcessMachineDesktopHost(prior);
      await desktop.dispose();
    }
  });

  // A personal chat is in no project, so the phone has none to name when its size change ends: every try was refused.
  it("projectless brain: takes the answer to a size request of a personal chat, and no other cloud command", async () => {
    const answers: unknown[] = [];
    const personalChatScope = {
      capabilities: () => ({ version: 1, actions: [] }),
      answerCloudTierRequest: async (answer: unknown) => {
        answers.push(answer);
        return { answered: true, toldAgent: true };
      },
    } as unknown as PersonalChatScopeContract;
    await withProjectlessPhone(async (phone, replies) => {
      const send = async (id: string, args: Record<string, unknown>) => {
        phone.send(encodeSyncEnvelope({ type: "command", requestId: id, payload: { commandId: id, action: "cloud.write", args } }));
        return (await waitForEnvelope(replies, "command_result", id)).payload;
      };
      const end = { chatSessionId: "personal-1", requestId: "req-1", answer: "now", outcome: "online" };
      expect(await send("end", { action: "tier_request_answer", args: end })).toMatchObject({ ok: true, result: { toldAgent: true } });
      expect(await send("sleep", { action: "sleep", args: { machine: "box-1" } })).toMatchObject({ ok: false });
      expect(answers).toEqual([end]);
    }, { personalChatScope });
  });

  /**
   * Regression (2026-08-06): an expired or unreadable account session read as a
   * deliberate sign-out.
   *
   * `readExplicitAccountStatus` blanked `userId` for both, so the ingress
   * called `applyExplicitAccountUserId(null)` -> `revokeAccountOwnedExcept(null)`
   * and DELETED every account-owned pairing on the machine. That is the same
   * token accident that used to take every remote route down, except this time
   * it destroys credentials: the fix is a walk back to the Mac. Ownership now
   * survives the accident; only a genuine sign-out, or a different user signing
   * in, revokes.
   */
  describe("projectless brain: account ownership across session states", () => {
    type BrainAccountStatus = {
      signedIn: boolean;
      userId: string | null;
      email: null;
      name: null;
      expiresAt: string | null;
      sessionState?: "active" | "signed_out" | "expired" | "unreadable";
    };

    const signedInStatus = (userId: string): BrainAccountStatus => ({
      signedIn: true,
      userId,
      email: null,
      name: null,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      sessionState: "active",
    });

    async function createOwnershipHarness(initialStatus?: BrainAccountStatus) {
      const { projectRoot, cleanup } = createTempProjectRoot();
      const secretsDir = path.join(projectRoot, "secrets");
      fs.mkdirSync(secretsDir, { recursive: true });
      // The SAME stores the handler resolves, so assertions read the instance
      // the ingress path mutates rather than a second view of the same files.
      resetBrainMachineSyncStoresForTests();
      const { pinStore, pairingStore } = resolveBrainMachineSyncStores(secretsDir);
      pinStore.setPin("428193");
      const peer = {
        deviceId: "brain-account-owned-device",
        deviceName: "Account-owned iPhone",
        platform: "iOS",
        deviceType: "phone",
        siteId: "brain-account-owned-site",
        dbVersion: 0,
      } satisfies SyncPeerMetadata;
      const attestation = await verifyClerkAccountAttestation({
        token: await mintAccountToken(),
        expectedUserId: ownerUserId,
        config: { issuer, jwksUrl, oauthClientId },
      });
      // No device key on purpose: this fixture exercises the account-ownership
      // gate, not DPoP.
      const { secret } = pairingStore.pairPeerViaAccount(peer, attestation);
      let status: BrainAccountStatus = initialStatus ?? signedInStatus(ownerUserId);
      const handler = createBrainProjectActionsSyncHandler({
        logger: createDiscoveryLogger(),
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
        accountAuthService: {
          getStatus: () => status,
          getAccessToken: async () => (status.signedIn ? "host-account-lease" : ""),
        },
        getAccountAttestationConfig: () => ({ issuer, jwksUrl, oauthClientId }),
      });
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      server.on("connection", (ws, request) => handler({
        ws,
        remoteAddress: request.socket.remoteAddress ?? null,
        remotePort: request.socket.remotePort ?? null,
        transportOrigin: "direct",
      }));
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const openClients: WebSocket[] = [];
      const pairedHello = async (
        requestId: string,
        overrides: { deviceId?: string; secret?: string } = {},
      ): Promise<ParsedSyncEnvelope> => {
        const client = new WebSocket(`ws://127.0.0.1:${port}`);
        openClients.push(client);
        const { envelopes } = trackClientEnvelopes(client);
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        client.send(encodeSyncEnvelope({
          type: "hello",
          requestId,
          payload: {
            // A real client's peer identity and paired auth identity are the
            // same device. Overriding only the auth id would send a MALFORMED
            // hello (identity disagreement), which is a different rejection
            // than "this machine has never seen you".
            peer: overrides.deviceId ? { ...peer, deviceId: overrides.deviceId } : peer,
            auth: {
              kind: "paired",
              deviceId: overrides.deviceId ?? peer.deviceId,
              secret: overrides.secret ?? secret,
            },
          },
        }));
        const reply = await waitForValue(
          () => envelopes.find((envelope) =>
            (envelope.type === "hello_ok" || envelope.type === "hello_error")
            && envelope.requestId === requestId),
          `hello reply ${requestId}`,
        );
        client.close();
        return reply;
      };
      return {
        peer,
        pairingStore,
        pairedHello,
        setStatus: (next: BrainAccountStatus) => { status = next; },
        cleanup: async () => {
          for (const client of openClients) client.close();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          cleanup();
        },
      };
    }

    it.each(["expired", "unreadable"] as const)(
      "keeps account-owned pairings usable while the session is %s",
      async (sessionState) => {
        const harness = await createOwnershipHarness();
        try {
          // Seeds the last known owner, exactly as a working machine would.
          expect((await harness.pairedHello("owned-hello-1")).type).toBe("hello_ok");

          harness.setStatus({
            signedIn: false,
            userId: null,
            email: null,
            name: null,
            expiresAt: null,
            sessionState,
          });

          expect((await harness.pairedHello("owned-hello-2")).type).toBe("hello_ok");
          expect(harness.pairingStore.getPairingRecord(harness.peer.deviceId)).not.toBeNull();
        } finally {
          await harness.cleanup();
        }
      },
    );

    /**
     * The keychain-clobber incident, from the top. Retaining the last known
     * owner only helps a process that already saw one — a brain that BOOTS with
     * a locked keychain has nothing retained, so reading "unreadable" as a
     * sign-out deleted every account-owned pairing on the machine before the
     * user could unlock anything. No information is not a sign-out.
     */
    it.each(["expired", "unreadable"] as const)(
      "keeps account-owned pairings when it boots with a %s credential store",
      async (sessionState) => {
        const harness = await createOwnershipHarness({
          signedIn: false,
          userId: null,
          email: null,
          name: null,
          expiresAt: null,
          sessionState,
        });
        try {
          // No prior hello: this process has never seen the owner.
          expect((await harness.pairedHello("cold-boot-hello")).type).toBe("hello_ok");
          expect(harness.pairingStore.getPairingRecord(harness.peer.deviceId)).not.toBeNull();
        } finally {
          await harness.cleanup();
        }
      },
    );

    it("revokes account-owned pairings when the machine actually signs out", async () => {
      const harness = await createOwnershipHarness();
      try {
        expect((await harness.pairedHello("signed-out-hello-1")).type).toBe("hello_ok");

        harness.setStatus({
          signedIn: false,
          userId: null,
          email: null,
          name: null,
          expiresAt: null,
          sessionState: "signed_out",
        });

        expect((await harness.pairedHello("signed-out-hello-2")).type).toBe("hello_error");
        expect(harness.pairingStore.getPairingRecord(harness.peer.deviceId)).toBeNull();
      } finally {
        await harness.cleanup();
      }
    });

    it("revokes account-owned pairings when a different user signs in", async () => {
      const harness = await createOwnershipHarness();
      try {
        expect((await harness.pairedHello("switch-hello-1")).type).toBe("hello_ok");

        harness.setStatus(signedInStatus("user_someone_else"));

        expect((await harness.pairedHello("switch-hello-2")).type).toBe("hello_error");
        expect(harness.pairingStore.getPairingRecord(harness.peer.deviceId)).toBeNull();
      } finally {
        await harness.cleanup();
      }
    });

    /**
     * The brain answered every paired rejection with a bare
     * "Sync authentication failed." under `auth_failed`. Clients classify from
     * the code, so an unknown device and a stale secret both have to arrive as
     * `repair_required` — identical on the wire, so the handshake stays out of
     * the business of confirming which device ids this machine knows.
     */
    it("rejects an unusable paired secret with repair_required, not a bare auth_failed", async () => {
      const harness = await createOwnershipHarness();
      try {
        const stale = await harness.pairedHello("stale-secret-hello", { secret: "not-the-secret" });
        expect(stale.type).toBe("hello_error");
        expect(stale.payload).toMatchObject({ code: "repair_required" });
        // A device id this machine has never paired — NOT harness.peer's, which
        // would only re-test the stale-secret path above.
        const unknown = await harness.pairedHello("unknown-device-hello", {
          deviceId: "device-this-machine-never-paired",
          secret: "still-not-the-secret",
        });
        expect(unknown.payload).toMatchObject({
          code: "repair_required",
          message: (stale.payload as { message: string }).message,
        });
        const unknownAgain = await harness.pairedHello("unknown-device-hello-2", {
          deviceId: "device-this-machine-never-paired",
          secret: "still-not-the-secret",
        });
        expect(unknownAgain.payload).toMatchObject({
          code: "repair_required",
          message: (stale.payload as { message: string }).message,
        });
      } finally {
        await harness.cleanup();
      }
    });
  });

  /**
   * `auth_failed` reads as "pair it again" on every client. A machine that
   * simply cannot verify accounts yet has nothing wrong with its pairing, so it
   * says so with its own code and the client shows the update headline.
   */
  it("projectless brain: answers an account hello with host_update_required when it cannot verify accounts", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    // The machine stores are cached per secretsDir for the life of the process,
    // so drop the cache before the handler resolves them against this fixture's
    // fresh temp directory.
    resetBrainMachineSyncStoresForTests();
    const deviceKey = makeDpopKeyPair();
    const accountToken = await mintAccountToken();
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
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
      accountAuthService: {
        getStatus: () => ({
          signedIn: true,
          userId: ownerUserId,
          email: null,
          name: null,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
        getAccessToken: async () => "host-account-lease",
      },
      // The whole fixture: this build has no attestation configuration.
      getAccountAttestationConfig: () => null,
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "relay-bridge",
    }));
    let client: WebSocket | null = null;
    try {
      await once(server, "listening");
      const opened = await openAccountClient((server.address() as AddressInfo).port);
      client = opened.ws;
      opened.ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "unverifiable-account-hello",
        payload: {
          peer: {
            deviceId: "web-unverifiable-device",
            deviceName: "ADE Web",
            platform: "unknown",
            deviceType: "browser",
            siteId: "web-unverifiable-site",
            dbVersion: 0,
          },
          auth: {
            kind: "account",
            deviceId: "web-unverifiable-device",
            accountToken,
            dpop: signAccountDpop({
              privateKey: deviceKey.privateKey,
              publicKeyX963: deviceKey.publicKeyX963,
              deviceId: "web-unverifiable-device",
              accountToken,
            }),
          },
        },
      }));
      const rejection = await waitForEnvelope(
        opened.envelopes,
        "hello_error",
        "unverifiable-account-hello",
      );
      expect(rejection.payload).toMatchObject({ code: "host_update_required" });
    } finally {
      client?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it("keeps host recovery details and process control behind the server pairing grant", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    resetBrainMachineSyncStoresForTests();
    const { pinStore, pairingStore } = resolveBrainMachineSyncStores(secretsDir);
    pinStore.setPin("428193");
    const accountToken = await mintAccountToken();
    const attestation = await verifyClerkAccountAttestation({
      token: accountToken,
      expectedUserId: ownerUserId,
      config: { issuer, jwksUrl, oauthClientId },
    });
    const authorizedPeer = {
      deviceId: "authorized-recovery-phone",
      deviceName: "Authorized iPhone",
      platform: "iOS" as const,
      deviceType: "phone" as const,
      siteId: "authorized-recovery-phone-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const unauthorizedPeer = {
      deviceId: "pin-only-phone",
      deviceName: "PIN-only iPhone",
      platform: "iOS" as const,
      deviceType: "phone" as const,
      siteId: "pin-only-phone-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const authorizedSecret = pairingStore.pairPeerViaAccount(authorizedPeer, attestation).secret;
    const unauthorizedSecret = pairingStore.pairPeer(unauthorizedPeer, "428193").secret;
    let conflict: SyncHostSingletonConflict | null = {
      reason: "lock",
      owner: {
        id: "development-owner",
        pid: 19621,
        port: 8787,
        appName: "ADE",
        packageChannel: null,
        adeHome: "/tmp/ade-home",
        serviceName: null,
        socketPath: "/tmp/ade-remote-sim/sock/ade.sock",
        projectRoot: "/tmp/worktrees/improving-browser",
        commandLine: "node apps/ade-cli/dist/cli.cjs serve --socket /tmp/ade-remote-sim/sock/ade.sock",
        processStartedAt: "2026-09-08T19:00:00.000Z",
        quitCommand: "kill 19621",
        createdAt: "2026-09-08T19:00:00.000Z",
        updatedAt: "2026-09-08T19:00:00.000Z",
      },
    };
    let holdsLease = false;
    const terminated: number[] = [];
    const recoveryAnalytics: Array<{ outcome: string; surface: string }> = [];
    configureSyncHostRecovery({
      detectConflict: () => conflict,
      holdsLease: () => holdsLease,
      pidAlive: () => true,
      processMatchesOwner: () => true,
      terminatePid: async (pid) => {
        terminated.push(pid);
        conflict = null;
        holdsLease = true;
      },
      prove: async () => holdsLease,
      sleep: async () => {},
      now: () => 0,
      waitMs: 0,
      selfPid: 1,
    });
    const logger = createDiscoveryLogger();
    const handler = createBrainProjectActionsSyncHandler({
      logger,
      captureRecoveryAnalytics: (entry) => recoveryAnalytics.push(entry),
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
      accountAuthService: {
        getStatus: () => ({
          signedIn: true,
          userId: ownerUserId,
          email: null,
          name: null,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
        getAccessToken: async () => "host-account-lease",
      },
      getAccountAttestationConfig: () => ({ issuer, jwksUrl, oauthClientId }),
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "direct",
    }));
    const clients: WebSocket[] = [];
    try {
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const connectPaired = async (peer: SyncPeerMetadata, secret: string, requestId: string) => {
        const client = await openAccountClient(port);
        clients.push(client.ws);
        client.ws.send(encodeSyncEnvelope({
          type: "hello",
          requestId,
          payload: {
            peer,
            auth: { kind: "paired", deviceId: peer.deviceId, secret },
          },
        }));
        await waitForEnvelope(client.envelopes, "hello_ok", requestId);
        return client;
      };
      const unprivileged = await connectPaired(unauthorizedPeer, unauthorizedSecret, "unprivileged-hello");
      const unprivilegedHello = unprivileged.envelopes.find(
        (entry) => entry.type === "hello_ok" && entry.requestId === "unprivileged-hello",
      );
      expect(unprivilegedHello?.payload).toMatchObject({
        projectHost: {
          state: "conflict",
          recoveryEligible: false,
          conflict: {
            ownerKind: "unknown",
            ownerLabel: "Another DAEX runtime",
            projectLabel: null,
            technicalDetail: expect.not.stringContaining("19621"),
          },
        },
      });
      expect((unprivilegedHello?.payload as {
        features?: { commandRouting?: { supportedActions?: string[] } };
      }).features?.commandRouting?.supportedActions).not.toContain(SYNC_HOST_RECOVER_ACTION);

      unprivileged.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "unprivileged-recover",
        payload: {
          commandId: "unprivileged-recover",
          action: "sync.recoverHost",
          args: {},
        } satisfies SyncCommandPayload,
      }));
      await expect(waitForEnvelope(unprivileged.envelopes, "command_ack", "unprivileged-recover"))
        .resolves.toMatchObject({ payload: { accepted: false, status: "rejected" } });
      await expect(waitForEnvelope(unprivileged.envelopes, "command_result", "unprivileged-recover"))
        .resolves.toMatchObject({
          payload: { ok: false, error: { code: "forbidden_command" } },
        });
      expect(terminated).toEqual([]);

      const authorized = await connectPaired(authorizedPeer, authorizedSecret, "authorized-hello");
      const authorizedHello = authorized.envelopes.find(
        (entry) => entry.type === "hello_ok" && entry.requestId === "authorized-hello",
      );
      expect(authorizedHello?.payload).toMatchObject({
        projectHost: {
          state: "conflict",
          recoveryEligible: true,
          conflict: {
            ownerKind: "development",
            projectLabel: "improving-browser lane",
            technicalDetail: expect.stringContaining("pid: 19621"),
          },
        },
      });
      expect((authorizedHello?.payload as {
        features?: { commandRouting?: { supportedActions?: string[] } };
      }).features?.commandRouting?.supportedActions).toContain(SYNC_HOST_RECOVER_ACTION);

      authorized.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "authorized-recover",
        payload: {
          commandId: "authorized-recover",
          action: "sync.recoverHost",
          args: {},
        } satisfies SyncCommandPayload,
      }));
      await expect(waitForEnvelope(authorized.envelopes, "command_result", "authorized-recover"))
        .resolves.toMatchObject({ payload: { ok: true, result: { status: "succeeded" } } });
      expect(terminated).toEqual([19621]);
      expect(logger.info).toHaveBeenCalledWith(
        "sync_brain.sync_host_recovery_finished",
        expect.objectContaining({ ok: true, status: "succeeded", operationId: expect.any(String) }),
      );
      // One bounded capture per completed repair, with the surface taken from
      // the pairing record rather than anything the client claimed, and no
      // pid, socket, owner label, or device id anywhere in it.
      expect(recoveryAnalytics).toEqual([{ outcome: "success", surface: "mobile" }]);
    } finally {
      resetSyncHostRecoveryForTests();
      for (const client of clients) client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });

  it("refuses read-only viewer peers on owner-only personalChats commands and grants userClient only to interactive controllers", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    resetBrainMachineSyncStoresForTests();
    const { pinStore, pairingStore } = resolveBrainMachineSyncStores(secretsDir);
    pinStore.setPin("428193");

    const viewerPeer = {
      deviceId: "viewer-mac-personal",
      deviceName: "Viewer Mac",
      platform: "macOS" as const,
      deviceType: "desktop" as const,
      siteId: "viewer-mac-personal-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const controllerPeer = {
      deviceId: "controller-iphone-personal",
      deviceName: "Controller iPhone",
      platform: "iOS" as const,
      deviceType: "phone" as const,
      siteId: "controller-iphone-personal-site",
      dbVersion: 0,
    } satisfies SyncPeerMetadata;
    const viewerSecret = pairingStore.pairPeer(viewerPeer, "428193").secret;
    const controllerSecret = pairingStore.pairPeer(controllerPeer, "428193").secret;

    const personalCall = vi.fn(async (_action: unknown, _args: unknown, _options?: unknown) => ({
      action: "respondToInput" as const,
      result: { ok: true },
    }));
    const handler = createBrainProjectActionsSyncHandler({
      logger: createDiscoveryLogger(),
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
      personalChatScope: {
        capabilities: vi.fn(() => ({
          version: 1 as const,
          actions: ["createScheduledWork" as const, "respondToInput" as const],
          pushEvents: true,
        })),
        call: personalCall, answerCloudTierRequest: vi.fn(),
        streamEvents: vi.fn(async () => ({ events: [], nextCursor: 0, hasMore: false })),
        transcriptPath: vi.fn(async () => null),
        isTurnActive: vi.fn(async () => false),
      },
    });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    server.on("connection", (ws, request) => handler({
      ws,
      remoteAddress: request.socket.remoteAddress ?? null,
      remotePort: request.socket.remotePort ?? null,
      transportOrigin: "direct",
    }));
    const clients: WebSocket[] = [];
    try {
      await once(server, "listening");
      const port = (server.address() as AddressInfo).port;
      const connectPaired = async (peer: SyncPeerMetadata, secret: string, requestId: string) => {
        const client = await openAccountClient(port);
        clients.push(client.ws);
        client.ws.send(encodeSyncEnvelope({
          type: "hello",
          requestId,
          payload: {
            peer,
            auth: { kind: "paired", deviceId: peer.deviceId, secret },
          },
        }));
        await waitForEnvelope(client.envelopes, "hello_ok", requestId);
        return client;
      };

      const viewer = await connectPaired(viewerPeer, viewerSecret, "viewer-hello");
      viewer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "viewer-scheduled",
        payload: {
          commandId: "viewer-scheduled",
          action: "personalChats.createScheduledWork",
          args: { sessionId: "p-1", prompt: "run" },
        } satisfies SyncCommandPayload,
      }));
      await expect(waitForEnvelope(viewer.envelopes, "command_result", "viewer-scheduled"))
        .resolves.toMatchObject({ payload: { ok: false, error: { code: "forbidden_command" } } });
      expect(personalCall).not.toHaveBeenCalled();

      viewer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "viewer-respond",
        payload: {
          commandId: "viewer-respond",
          action: "personalChats.respondToInput",
          args: { sessionId: "p-1", itemId: "item-1", answer: "1" },
        } satisfies SyncCommandPayload,
      }));
      await expect(waitForEnvelope(viewer.envelopes, "command_result", "viewer-respond"))
        .resolves.toMatchObject({ payload: { ok: true, result: { ok: true } } });
      expect(personalCall).toHaveBeenLastCalledWith(
        "respondToInput",
        { sessionId: "p-1", itemId: "item-1", answer: "1" },
        undefined,
      );

      const controller = await connectPaired(controllerPeer, controllerSecret, "controller-hello");
      controller.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "controller-respond",
        payload: {
          commandId: "controller-respond",
          action: "personalChats.respondToInput",
          args: { sessionId: "p-1", itemId: "item-1", answer: "1" },
        } satisfies SyncCommandPayload,
      }));
      await expect(waitForEnvelope(controller.envelopes, "command_result", "controller-respond"))
        .resolves.toMatchObject({ payload: { ok: true, result: { ok: true } } });
      expect(personalCall).toHaveBeenLastCalledWith(
        "respondToInput",
        { sessionId: "p-1", itemId: "item-1", answer: "1" },
        { userClient: true },
      );
    } finally {
      for (const client of clients) client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });
});

describe("paired runtime host authorization", () => {
  it("refuses rpc/fwd when a PIN-authorized project-host pairing request merely claims desktop", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const pairing = createSpoofedDesktopPairing(path.join(projectRoot, ".ade", "secrets"));
    const baseArgs = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...baseArgs,
      discoveryEnabled: false,
      pinStore: pairing.pinStore,
      pairingSecretsPath: pairing.pairingSecretsPath,
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let client: WebSocket | null = null;
    try {
      const port = await host.waitUntilListening();
      expect(port).toBeGreaterThan(0);
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      sendSpoofedPairedHello(client, pairing.helloPeer, pairing.secret);
      await expectSpoofedRuntimeChannelRefused(client, envelopes);
    } finally {
      client?.close();
      await host.dispose();
      cleanup();
    }
  });

  it.each([
    ["project", "project-1"],
    ["brain", null],
  ] as const)("does not send CRDT changesets to a genuine runtime-only %s host peer", async (_mode, projectId) => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const secretsDir = path.join(projectRoot, ".ade", "secrets");
    const pinStore = createSyncPinStore({ filePath: path.join(secretsDir, "sync-pin.json") });
    const pairingSecretsPath = path.join(secretsDir, "sync-paired-devices.json");
    pinStore.setPin("428193");
    const pairingStore = createSyncPairingStore({ filePath: pairingSecretsPath, pinStore });
    const runtimePeer = {
      deviceId: `runtime-only-${_mode}`,
      deviceName: `Runtime-only ${_mode}`,
      platform: "macOS",
      deviceType: "desktop",
      siteId: `runtime-only-${_mode}-site`,
      dbVersion: 0,
      capabilities: [SYNC_RUNTIME_ONLY_CAPABILITY],
    } satisfies SyncPeerMetadata;
    const runtimeHostGrant = pairingStore.issueRuntimeHostGrant();
    const { secret } = pairingStore.pairPeer(runtimePeer, "428193", { runtimeHostGrant });
    const baseArgs = createHostArgs(projectRoot, []);
    const exportChangesSince = vi.fn(() => [makeChange(1, 0)]);
    const host = createSyncHostService({
      ...baseArgs,
      projectId,
      discoveryEnabled: false,
      pollIntervalMs: 100,
      pinStore,
      pairingSecretsPath,
      db: {
        sync: {
          getSiteId: () => "runtime-host-site",
          getDbVersion: () => 1,
          exportChangesSince,
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...baseArgs.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let client: WebSocket | null = null;
    try {
      const port = await host.waitUntilListening();
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      client.send(encodeSyncEnvelope({
        type: "hello",
        payload: {
          peer: runtimePeer,
          auth: { kind: "paired", deviceId: runtimePeer.deviceId, secret },
        },
      }));

      const hello = await waitForValue(
        () => envelopes.find((envelope) => envelope.type === "hello_ok"),
        `${_mode} runtime-only hello_ok`,
      );
      expect(hello.payload).toMatchObject({
        features: { rpcChannel: true, portForward: true },
      });
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(envelopes.some((envelope) => envelope.type === "changeset_batch")).toBe(false);
      expect(exportChangesSince).not.toHaveBeenCalled();
    } finally {
      client?.close();
      await host.dispose();
      cleanup();
    }
  });
});

describe("createSyncHostService LAN discovery", () => {
  let originalPlatform: PropertyDescriptor | undefined;
  let originalElectronVersion: PropertyDescriptor | undefined;

  beforeEach(() => {
    publishMock.mockReset();
    spawnMock.mockReset();
    bonjourDestroyMock.mockReset();
    bonjourConstructorMock.mockReset();
    originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    originalElectronVersion = Object.getOwnPropertyDescriptor(process.versions, "electron");
    bonjourConstructorMock.mockImplementation(() => ({
      publish: publishMock,
      destroy: bonjourDestroyMock,
    }));
    spawnMock.mockImplementation(() => ({
      kill: vi.fn(),
      once: vi.fn(),
      unref: vi.fn(),
    }));
    publishMock.mockImplementation(() => ({
      on: vi.fn(),
      stop: vi.fn(),
    }));
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, "platform", originalPlatform);
    }
    if (originalElectronVersion) {
      Object.defineProperty(process.versions, "electron", originalElectronVersion);
    } else {
      Reflect.deleteProperty(process.versions, "electron");
    }
    vi.restoreAllMocks();
  });

  it("rejects a self-owned listener before discovery when loopback is not ADE", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createSyncHostService({
      ...createHostArgs(projectRoot, [createDiscoveryProject({ id: "project-1" })]),
      port: 0,
      loopbackProbe: async (port: number) => ({
        ok: false,
        port,
        statusCode: 404,
        statusMessage: "Not Found",
        markerValue: null,
        checkedAt: new Date().toISOString(),
        reason: "foreign loopback listener",
      }),
    } as unknown as Parameters<typeof createSyncHostService>[0]);

    try {
      await expect(host.waitUntilListening()).rejects.toThrow("foreign loopback listener");
      expect(host.getLoopbackValidationStatus()).toMatchObject({
        loopbackAdeValidated: false,
        reason: "foreign loopback listener",
      });
      expect(host.getTailnetDiscoveryStatus().updatedAt).toBeNull();
      expect(publishMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
      cleanup();
    }
  });

  it("re-validates the loopback listener before refreshLanDiscovery and skips (re)publish on a post-startup shadow", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    let probeOk = true;
    const loopbackProbe = vi.fn(async (
      port: number,
      expectedNonce: string,
    ): Promise<SyncLoopbackProbeResult> =>
      probeOk
        ? { ok: true, port, statusCode: 426, statusMessage: "Upgrade Required", markerValue: expectedNonce, checkedAt: new Date().toISOString(), reason: null }
        : { ok: false, port, statusCode: 404, statusMessage: "Not Found", markerValue: null, checkedAt: new Date().toISOString(), reason: "shadow appeared after startup" });
    const host = createSyncHostService({
      ...createHostArgs(projectRoot, [createDiscoveryProject({ id: "project-1" })]),
      port: 0,
      loopbackProbe,
    } as unknown as Parameters<typeof createSyncHostService>[0]);

    try {
      await host.waitUntilListening();
      expect(host.getLoopbackValidationStatus().loopbackAdeValidated).toBe(true);
      const probeCallsAfterStartup = loopbackProbe.mock.calls.length;
      const publishCallsAfterStartup = publishMock.mock.calls.length;
      const spawnCallsAfterStartup = spawnMock.mock.calls.length;
      const tailnetUpdatedAfterStartup = host.getTailnetDiscoveryStatus().updatedAt;

      // A foreign listener shadows the loopback route AFTER startup.
      probeOk = false;
      host.refreshLanDiscovery({ forceLan: true, forceTailnet: true });

      // The refresh forces a re-probe (bypassing the validated-port short-circuit)
      // and, seeing the shadow, marks the route unvalidated and skips publishing.
      await vi.waitFor(() =>
        expect(host.getLoopbackValidationStatus().loopbackAdeValidated).toBe(false));
      expect(loopbackProbe.mock.calls.length).toBeGreaterThan(probeCallsAfterStartup);
      expect(host.getLoopbackValidationStatus().reason).toMatch(/shadow appeared/);
      // No new bonjour/tailnet advertisement for the stale port.
      expect(publishMock.mock.calls.length).toBe(publishCallsAfterStartup);
      expect(spawnMock.mock.calls.length).toBe(spawnCallsAfterStartup);
      expect(host.getTailnetDiscoveryStatus().updatedAt).toBe(tailnetUpdatedAfterStartup);
    } finally {
      await host.dispose();
      cleanup();
    }
  });

  it("re-validates the loopback listener before setDiscoveryEnabled(true) and skips publish on a post-startup shadow", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    let probeOk = true;
    const loopbackProbe = vi.fn(async (
      port: number,
      expectedNonce: string,
    ): Promise<SyncLoopbackProbeResult> =>
      probeOk
        ? { ok: true, port, statusCode: 426, statusMessage: "Upgrade Required", markerValue: expectedNonce, checkedAt: new Date().toISOString(), reason: null }
        : { ok: false, port, statusCode: 404, statusMessage: "Not Found", markerValue: null, checkedAt: new Date().toISOString(), reason: "shadow appeared while disabled" });
    const host = createSyncHostService({
      ...createHostArgs(projectRoot, [createDiscoveryProject({ id: "project-1" })]),
      port: 0,
      loopbackProbe,
    } as unknown as Parameters<typeof createSyncHostService>[0]);

    try {
      await host.waitUntilListening();
      expect(host.getLoopbackValidationStatus().loopbackAdeValidated).toBe(true);
      // Turn discovery off, then let a shadow take over the loopback route.
      host.setDiscoveryEnabled(false);
      const probeCallsBeforeReenable = loopbackProbe.mock.calls.length;
      const publishCallsBeforeReenable = publishMock.mock.calls.length;
      const spawnCallsBeforeReenable = spawnMock.mock.calls.length;

      probeOk = false;
      host.setDiscoveryEnabled(true);

      // Re-enabling forces a fresh loopback check; the shadow blocks (re)publish.
      await vi.waitFor(() =>
        expect(host.getLoopbackValidationStatus().loopbackAdeValidated).toBe(false));
      expect(loopbackProbe.mock.calls.length).toBeGreaterThan(probeCallsBeforeReenable);
      expect(publishMock.mock.calls.length).toBe(publishCallsBeforeReenable);
      expect(spawnMock.mock.calls.length).toBe(spawnCallsBeforeReenable);
    } finally {
      await host.dispose();
      cleanup();
    }
  });

  it("retries LAN announcement with a default-export Bonjour constructor after an invalid export without module reset", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const defaultPublish = vi.fn(() => ({ on: vi.fn(), stop: vi.fn() }));
    const defaultCtor = vi.fn(function () {
      return { publish: defaultPublish, destroy: vi.fn() };
    });
    const bonjourModuleState: { Bonjour?: unknown; default?: unknown } = {};
    const previousBindHost = process.env.ADE_SYNC_BIND_HOST;
    let host: ReturnType<typeof createSyncHostService> | null = null;

    try {
      // Enable wildcard bind on the freshly loaded module so LAN Bonjour
      // announcement actually runs (top-level tests force 127.0.0.1 loopback).
      process.env.ADE_SYNC_BIND_HOST = "0.0.0.0";
      vi.resetModules();
      vi.doMock("bonjour-service", () => ({
        get Bonjour() { return bonjourModuleState.Bonjour; },
        get default() { return bonjourModuleState.default; },
      }));

      const { createSyncHostService: createFreshSyncHostService } = await import("./syncHostService");
      const hostArgs = createHostArgs(projectRoot, [
        createDiscoveryProject({ id: "project-2", displayName: "Shared, name" }),
        createDiscoveryProject({ id: "project-1", displayName: "Local" }),
      ]);
      host = createFreshSyncHostService({
        ...hostArgs,
        port: 0,
        loopbackProbe: async (port: number, expectedNonce: string): Promise<SyncLoopbackProbeResult> => ({
          ok: true,
          port,
          statusCode: 426,
          statusMessage: "Upgrade Required",
          markerValue: expectedNonce,
          checkedAt: new Date().toISOString(),
          reason: null,
        }),
      } as unknown as Parameters<typeof createSyncHostService>[0]);

      const port = await host.waitUntilListening();
      await vi.waitFor(() => {
        expect(hostArgs.logger.warn).toHaveBeenCalledWith(
          "sync_host.discovery_error",
          expect.objectContaining({
            error: expect.stringMatching(/did not export a Bonjour constructor/i),
          }),
        );
      });
      expect(defaultCtor).not.toHaveBeenCalled();
      expect(defaultPublish).not.toHaveBeenCalled();

      // Switch to default-only export and retry through the same syncHostService module (no reset).
      bonjourModuleState.default = defaultCtor;
      host.refreshLanDiscovery({ forceLan: true });

      await vi.waitFor(() => {
        expect(defaultPublish).toHaveBeenCalledWith(expect.objectContaining({
          type: "ade-sync",
          protocol: "tcp",
          port,
          txt: expect.objectContaining({ projects: "project-2,project-1", projectNames: "Shared name,Local", projectCount: "2" }),
        }));
      });
      expect(defaultCtor).toHaveBeenCalledTimes(1);
      expect(hostArgs.projectCatalogProvider.listProjects).toHaveBeenCalledWith({ includeIcons: false });
      await host.broadcastProjectCatalog();
      expect(hostArgs.projectCatalogProvider.listProjects).toHaveBeenLastCalledWith();
    } finally {
      if (host) {
        await host.dispose();
      }
      cleanup();
      if (previousBindHost === undefined) {
        delete process.env.ADE_SYNC_BIND_HOST;
      } else {
        process.env.ADE_SYNC_BIND_HOST = previousBindHost;
      }
      vi.doMock("bonjour-service", () => ({
        Bonjour: bonjourConstructorMock,
      }));
      vi.resetModules();
    }
  });

  it("closes inbound sockets that never authenticate", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createSyncHostService({
      ...createHostArgs(projectRoot, [createDiscoveryProject({ id: "project-1" })]),
      authTimeoutMs: 1_000,
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let client: WebSocket | null = null;

    try {
      const port = await host.waitUntilListening();
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });

      const closeEvent = await Promise.race([
        new Promise<{ code: number; reason: string }>((resolve) => {
          client!.once("close", (code, reason) => {
            resolve({ code, reason: reason.toString("utf8") });
          });
        }),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Timed out waiting for unauthenticated socket close.")), 3_000);
        }),
      ]);
      expect(closeEvent).toEqual({
        code: 4003,
        reason: "Authentication timed out",
      });
    } finally {
      try {
        client?.close();
      } catch {
        // ignore close failures
      }
      await host.dispose();
      cleanup();
    }
  });
});

async function waitForValue<T>(get: () => T | null | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = get();
    if (value != null) return value;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type HandoffDbOptions = {
  siteId: string;
  dbVersion: number;
  changes: CrsqlChangeRow[];
};

function createHandoffHostArgs(
  projectRoot: string,
  bootstrapTokenPath: string,
  db: HandoffDbOptions,
) {
  const base = createHostArgs(projectRoot, []);
  return {
    ...base,
    db: {
      sync: {
        getSiteId: () => db.siteId,
        getDbVersion: () => db.dbVersion,
        exportChangesSince: (fromDbVersion: number) =>
          db.changes.filter((change) => Number(change.db_version) > fromDbVersion),
        applyChanges: () => ({ appliedCount: 0 }),
        discardUnpublishedChangesForTables: () => {},
      },
    },
    deviceRegistryService: {
      ...base.deviceRegistryService,
      upsertPeerMetadata: vi.fn(),
    },
    bootstrapTokenPath,
  };
}

function trackClientEnvelopes(client: WebSocket): {
  envelopes: ParsedSyncEnvelope[];
  closeEvents: Array<{ code: number; reason: string }>;
} {
  const envelopes: ParsedSyncEnvelope[] = [];
  const closeEvents: Array<{ code: number; reason: string }> = [];
  client.on("message", (data) => {
    envelopes.push(parseSyncEnvelope(wsDataToText(data)));
  });
  client.on("close", (code, reason) => {
    closeEvents.push({ code, reason: reason.toString("utf8") });
  });
  return { envelopes, closeEvents };
}

function sendHello(client: WebSocket, token: string): void {
  client.send(encodeSyncEnvelope({
    type: "hello",
    payload: {
      peer: {
        deviceId: "ios-device-1",
        deviceName: "Test iPhone",
        platform: "iOS",
        deviceType: "phone",
        siteId: "ios-site-1",
        dbVersion: 0,
      },
      auth: { kind: "bootstrap", token },
    },
  }));
}

function waitForEnvelope(envelopes: ParsedSyncEnvelope[], type: string, requestId: string) {
  return waitForValue(
    () => envelopes.find((envelope) => envelope.type === type && envelope.requestId === requestId),
    `${type} response ${requestId}`,
  );
}

async function connectPeer(
  port: number,
  token: string,
  deviceId: string,
  peerOverrides: Partial<SyncPeerMetadata> = {},
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const tracked = trackClientEnvelopes(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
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
  await waitForValue(
    () => tracked.envelopes.find((envelope) => envelope.type === "hello_ok"),
    `hello_ok for ${deviceId}`,
  );
  return { ws, ...tracked };
}

async function openPeerHello(
  port: number,
  token: string,
  deviceId: string,
  peerOverrides: Partial<SyncPeerMetadata> = {},
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const tracked = trackClientEnvelopes(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.send(encodeSyncEnvelope({
    type: "hello",
    requestId: `hello-${deviceId}`,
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
  return { ws, ...tracked };
}

describe("connection-attempt arbitration", () => {
  beforeEach(resetSyncHostMocks);

  function createAttemptHost(projectRoot: string) {
    const base = createHostArgs(projectRoot, []);
    return createSyncHostService({
      ...base,
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
  }

  it("rejects a slow loser from the winning race without evicting the winner", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createAttemptHost(projectRoot);
    let winner: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let loser: Awaited<ReturnType<typeof openPeerHello>> | null = null;
    try {
      const port = await host.waitUntilListening();
      const attempt = { id: "race-one", startedAtMs: Date.now() };
      winner = await connectPeer(port, host.getBootstrapToken(), "race-device", {
        connectionAttempt: attempt,
      });
      loser = await openPeerHello(port, host.getBootstrapToken(), "race-device", {
        connectionAttempt: attempt,
      });

      await expect(waitForValue(
        () => loser?.envelopes.find((envelope) => envelope.type === "hello_error"),
        "same-attempt loser rejection",
      )).resolves.toMatchObject({
        payload: { code: "connection_attempt_superseded" },
      });
      await waitForValue(() => loser?.closeEvents[0], "same-attempt loser close");
      expect(winner.closeEvents).toEqual([]);
      expect(winner.ws.readyState).toBe(WebSocket.OPEN);
      expect(host.getPeerStates()).toHaveLength(1);
    } finally {
      try { winner?.ws.close(); } catch { /* ignore */ }
      try { loser?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("rejects an older race after a newer attempt has authenticated", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createAttemptHost(projectRoot);
    let winner: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let older: Awaited<ReturnType<typeof openPeerHello>> | null = null;
    try {
      const port = await host.waitUntilListening();
      const newestStartedAt = Date.now();
      winner = await connectPeer(port, host.getBootstrapToken(), "race-order-device", {
        connectionAttempt: { id: "new-race", startedAtMs: newestStartedAt },
      });
      older = await openPeerHello(port, host.getBootstrapToken(), "race-order-device", {
        connectionAttempt: { id: "old-race", startedAtMs: newestStartedAt - 1 },
      });
      await expect(waitForValue(
        () => older?.envelopes.find((envelope) => envelope.type === "hello_error"),
        "older attempt rejection",
      )).resolves.toMatchObject({ payload: { code: "connection_attempt_superseded" } });
      expect(winner.ws.readyState).toBe(WebSocket.OPEN);
      expect(winner.closeEvents).toEqual([]);
    } finally {
      try { winner?.ws.close(); } catch { /* ignore */ }
      try { older?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("lets a genuinely newer authenticated attempt supersede the prior winner", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createAttemptHost(projectRoot);
    let first: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let newer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      const startedAtMs = Date.now();
      first = await connectPeer(port, host.getBootstrapToken(), "newer-race-device", {
        connectionAttempt: { id: "old-live-race", startedAtMs },
      });
      newer = await connectPeer(port, host.getBootstrapToken(), "newer-race-device", {
        connectionAttempt: { id: "new-live-race", startedAtMs: startedAtMs + 1 },
      });
      await waitForValue(() => first?.closeEvents[0], "older live winner superseded");
      expect(newer.ws.readyState).toBe(WebSocket.OPEN);
      expect(host.getPeerStates()).toHaveLength(1);
    } finally {
      try { first?.ws.close(); } catch { /* ignore */ }
      try { newer?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("retains a disconnected winner watermark briefly, then permits lower-clock recovery", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createAttemptHost(projectRoot);
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    let winner: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let stale: Awaited<ReturnType<typeof openPeerHello>> | null = null;
    let recovered: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      winner = await connectPeer(port, host.getBootstrapToken(), "clock-recovery-device", {
        connectionAttempt: { id: "ahead-race", startedAtMs: now + 10_000 },
      });
      winner.ws.close();
      await waitForValue(() => host.getPeerStates().length === 0 ? true : null, "ahead winner close");
      stale = await openPeerHello(port, host.getBootstrapToken(), "clock-recovery-device", {
        connectionAttempt: { id: "lower-race", startedAtMs: now },
      });
      await expect(waitForValue(
        () => stale?.envelopes.find((entry) => entry.type === "hello_error"),
        "fresh stale watermark rejection",
      )).resolves.toMatchObject({ payload: { code: "connection_attempt_superseded" } });

      now += CONNECTION_ATTEMPT_RESERVATION_TTL_MS + 1;
      recovered = await connectPeer(port, host.getBootstrapToken(), "clock-recovery-device", {
        connectionAttempt: { id: "lower-race-retry", startedAtMs: now - 60_000 },
      });
      expect(recovered.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      nowSpy.mockRestore();
      try { winner?.ws.close(); } catch { /* ignore */ }
      try { stale?.ws.close(); } catch { /* ignore */ }
      try { recovered?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("answers a paired probe hello without replacing the device's open connection", async () => {
    // A connection test logs in as the same device as the open connection.
    // It must get its answer and be closed by the host, and the open
    // connection must stay; a real second connection still replaces it.
    const { projectRoot, cleanup } = createTempProjectRoot();
    const pairing = createSpoofedDesktopPairing(path.join(projectRoot, "secrets"));
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      pairingSecretsPath: pairing.pairingSecretsPath,
      deviceRegistryService: { ...base.deviceRegistryService, upsertPeerMetadata: vi.fn() },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const sockets: WebSocket[] = [];
    const openPaired = async (connectionPurpose?: "probe") => {
      const ws = new WebSocket(`ws://127.0.0.1:${await host.waitUntilListening()}`);
      sockets.push(ws);
      const tracked = trackClientEnvelopes(ws);
      const closes: Array<{ code: number; reason: string }> = [];
      ws.on("close", (code, reason) => closes.push({ code, reason: reason.toString() }));
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: "paired-hello",
        payload: {
          peer: { ...pairing.helloPeer, ...(connectionPurpose ? { connectionPurpose } : {}) },
          auth: { kind: "paired", deviceId: pairing.helloPeer.deviceId, secret: pairing.secret },
        },
      }));
      const reply = await waitForEnvelope(tracked.envelopes, "hello_ok", "paired-hello");
      return { ws, reply, closes };
    };
    try {
      const live = await openPaired();
      const probe = await openPaired("probe");
      expect(probe.reply.payload).toMatchObject({
        brain: { deviceId: "host-device-1" },
        features: { connectionProbe: true },
      });
      await waitForValue(() => probe.closes[0], "probe closed by the host");
      expect(probe.closes[0]).toEqual({ code: 1000, reason: PAIRED_RUNTIME_PROBE_CLOSE_REASON });
      expect(live.ws.readyState).toBe(WebSocket.OPEN);
      expect(live.closes).toEqual([]);
      expect(host.getPeerStates()).toHaveLength(1);

      await openPaired();
      await waitForValue(() => live.closes[0], "real second connection supersedes");
      expect(live.closes[0]?.code).toBe(4000);
    } finally {
      for (const ws of sockets) { try { ws.close(); } catch { /* ignore */ } }
      await host.dispose();
      cleanup();
    }
  });
});

describe("CTO-gated Linear sync commands", () => {
  beforeEach(resetSyncHostMocks);

  it("advertises them as optional capabilities and forbids the connection writes to a viewer", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const base = createHostArgs(projectRoot, []);
    // An `ade serve` brain that can update its machine registers `machine.*`.
    // An update stops every chat there: a viewer must never reach it.
    const machineUpdate = {
      updateImpact: vi.fn(async () => { throw new Error("viewer reached updateImpact"); }),
      updateAndRestart: vi.fn(async () => { throw new Error("viewer reached updateAndRestart"); }),
    };
    const uninstallMachineUpdate = setMachineUpdateRemoteCommands(machineUpdate);
    let host: ReturnType<typeof createSyncHostService>;
    try {
      host = createSyncHostService({
        ...base,
        projectId: "project-1",
        discoveryEnabled: false,
        deviceRegistryService: {
          ...base.deviceRegistryService,
          upsertPeerMetadata: vi.fn(),
        },
        // `workTools.*` is registered only when the aggregator exists. Production
        // always builds it (`bootstrap.ts`), so a fixture without it would make
        // the loop below assert an action the host legitimately never advertised.
        workToolsStateService: {
          getLaneState: vi.fn(async () => ({ laneId: "lane-1" })),
          readObservationPreview: vi.fn(async () => ({ ok: true })),
          setActiveTool: vi.fn(() => ({ ok: true })),
        },
        // Same rule for `cloudPhone.*`: every brain builds the `cloud_phone`
        // action domain (`bootstrap.ts`), so the fixture carries the one read
        // the loop below reaches.
        cloudPhoneActions: () => ({
          getStatus: vi.fn(async () => ({
            access: "off",
            minutes: null,
            phone: null,
            capabilities: [],
            supported: false,
            reason: null,
          })),
        }),
        // Same rule for `macDesktop.*`: a Mac runtime builds the service and its
        // stream fan-out (`bootstrap.ts` / `main.ts`), so the fixture carries
        // both. The handlers are never reached with valid args here; the loop
        // only checks that each optional action clears the authorization gate.
        macDesktopService: {
          getStatus: vi.fn(async () => ({ supported: false })),
          start: vi.fn(async () => ({ supported: true })),
          stop: vi.fn(async () => ({ stopped: false, releasedWindows: 0 })),
          getDisplay: vi.fn(async () => null),
          takeControl: vi.fn(async () => ({ holder: "user" })),
          returnControl: vi.fn(async () => null),
          renewLease: vi.fn(async () => null),
          click: vi.fn(async () => ({ ok: true })),
          move: vi.fn(async () => ({ ok: true })),
          startStreamForSubscription: vi.fn(async () => {
            throw new Error("no display in this fixture");
          }),
          releaseStreamSubscription: vi.fn(async () => {}),
          subscribe: vi.fn(() => () => {}),
        },
        // A runtime with an App Control service injects its live-view stream,
        // which is what registers the optional `appControl.*` actions.
        appControlSyncStream: {
          getStatus: vi.fn(async () => ({ laneId: null, activeSession: null, sessions: [] })),
          subscribe: vi.fn(async () => ({ ok: true })),
          unsubscribe: vi.fn(() => ({ ok: true })),
          input: vi.fn(async () => ({ ok: true })),
          releaseConnection: vi.fn(),
          dispose: vi.fn(),
        },
        // Live video of an app or a browser tab: every brain builds it.
        surfaceStreams: {
          ticket: vi.fn(async () => null),
          grant: vi.fn(async () => null),
        },
        // A runtime with automations wires its webhook source, which is what
        // registers the optional `automations.webhook*` actions.
        getWebhookAutomations: () => null,
        // Same for its rule source, which registers the optional
        // `automations.list` / `saveDraft` / `deleteRule` actions.
        getAutomationRules: () => null,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
    } catch (error) {
      uninstallMachineUpdate();
      throw error;
    }
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;

    try {
      peer = await connectPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "viewer-linear-controller",
      );
      const hello = peer.envelopes.find((envelope) => envelope.type === "hello_ok");
      const actions = (hello?.payload as {
        features?: { commandRouting?: { actions?: SyncRemoteCommandDescriptor[] } };
      })?.features?.commandRouting?.actions ?? [];

      // A change of a Linear or Jira connection, or of a Jira issue, is a
      // controller's. All stay advertised: clients hide what the policy refuses.
      const TRACKER_PERSON_WRITES = [
        "cto.setLinearToken", "cto.clearLinearToken", "jira.connect", "jira.disconnect",
        "jira.addComment", "jira.updateIssue", "jira.transitionIssue", "jira.createIssue",
      ];
      const viewerBlockedActions = new Set<string>([
        ...TRACKER_PERSON_WRITES,
        // Creating or destroying the lane's display is a host mutation, and
        // takeover posts real CGEvents there: a read-only viewer never gets to
        // make either. A record-backed browser/phone controller may, which is
        // what `controllerAllowed` is for.
        "macDesktop.start",
        "macDesktop.stop",
        // Setting up a Linux lane screen installs system packages.
        "macDesktop.setup",
        "macDesktop.takeControl",
        "macDesktop.returnControl",
        "macDesktop.renewLease",
        "macDesktop.input",
        // A tap or a key into the lane's app drives it.
        "appControl.input",
        // Switching its window, reloading or resizing it, and reading its logs.
        "appControl.switchWindow",
        "appControl.reload",
        "appControl.resizeWindow",
        "appControl.logs",
        // The right to drive an app or a tab over its video socket: watching
        // never grants it.
        "appControl.controlGrant",
        "workTools.browserControlGrant",
        // Closing a browser tab changes the desktop: the owner's phone only.
        "workTools.closeBrowserTab",
        // Take over / hand back pause and resume an agent: the owner's, never a viewer's.
        "workTools.takeOver",
        "workTools.handBack",
        // So does opening a lane's dev server in a desktop tab.
        "workTools.openBrowserTab",
        // Clicking and typing into a desktop's tab is driving it, not viewing.
        "workTools.sendBrowserTabInput",
        // An open screen keeps a cloud computer awake, which spends the owner's credits.
        "workTools.noteWatching",
        // Lane resolution can import a lane and pull mutates worktrees —
        // both are host state mutations refused to read-only viewers.
        "ai.cursorCloudResolveLane",
        "ai.cursorCloudPullIntoLane",
        "ai.openCloudAgent",
        "ai.stopCloudAgent",
        "ai.archiveCloudAgent",
        "ai.launchCloudAgent",
        // Resuming spends a provider turn, so it is a host mutation a
        // read-only viewer never gets to make.
        "chat.resumeUsageLimitNow",
        "chat.continueUsageLimitOnAlternate",
        // Switching accounts changes which login pays for the next turn.
        "chat.switchAccount",
        // A chain moves the chat to other models and accounts.
        "chat.getFallbackChain",
        "chat.setFallbackChain",
        // A chat's sign-in card runs the machine's own agent sign-in; its
        // status carries the link and device code.
        "ai.cliLoginStart",
        "ai.cliLoginStatus",
        "ai.cliLoginSubmitCode",
        "ai.cliLoginCancel",
        "ai.antigravitySignInStart",
        "ai.antigravitySignInStatus",
        "ai.antigravitySignInComplete",
        "ai.antigravitySignInCancel",
        // A download writes to the machine's tool cache.
        "ai.pinnedToolDownload",
        // Sharing a lane, changing a guest's rights, re-sending an invite and
        // stopping a share are the owner's: a controller, never a viewer.
        "laneShare.create",
        "laneShare.updateRights",
        "laneShare.revoke",
        "laneShare.resendInvite",
        "laneShare.createLink",
        "laneShare.revokeLink",
        "laneShare.approveRequest",
        "laneShare.denyRequest",
        "laneShare.setLaneSettings",
        "laneShare.moveReceivePrepare",
        "laneShare.moveReceiveBegin",
        "laneShare.moveReceiveChunk",
        "laneShare.moveReceiveLand",
        "laneShare.moveReceiveStatus",
        "laneShare.moveReceiveCancel",
        "laneShare.movePackStart",
        "laneShare.movePackStatus",
        "laneShare.movePackChunk",
        "laneShare.movePackRelease",
        // Making, waking, resizing or deleting a cloud machine spends or
        // deletes: the phone's controller only, never a read-only viewer.
        "cloud.write",
        "cloud.respondExternalApproval",
        // Moving a kept ADE Cloud lane here brings its branch and chats and forgets it on ADE Cloud.
        "cloud.restoreKeptLane",
        // An MCP App request runs a tool or reads a resource on the host, so a
        // read-only viewer never sends one.
        "chat.mcpAppRequest",
        // Cursor Cloud writes are controller-only: phone/browser controllers
        // may invoke them, but a desktop viewer must not.
        "ai.createCursorCloudRun",
        "ai.archiveCursorCloudAgent",
        "ai.unarchiveCursorCloudAgent",
        "ai.deleteCursorCloudAgent",
        "ai.cancelCursorCloudRun",
        "ai.cursorCloudFollowUp",
        "ai.cursorCloudResolveLane",
        "ai.cursorCloudPullIntoLane",
        "ai.cursorCloudStopRun",
        // Running a chat's code block runs a command on the host: a person on
        // a phone or browser controller may, a read-only viewer never.
        "work.runShellBlock",
        // Update & restart stops every chat on the machine.
        "machine.updateImpact",
        "machine.updateAndRestart",
        // Turning shared GitHub credentials on/off on this computer is controller-only.
        "github.setAccountCredentialOnComputer",
        // Saving, checking, removing or scoping the account's App Store Connect key.
        "appStoreConnect.connect",
        "appStoreConnect.verify",
        "appStoreConnect.disconnect",
        "appStoreConnect.setWhere",
        "appStoreConnect.setDefaultTeam",
        "appStoreConnect.removeTeam",
        "appStoreConnect.setProjectTeam",
      ]);
      const controllerAllowedActions = new Set<string>([
        ...TRACKER_PERSON_WRITES,
        "appStoreConnect.connect",
        "appStoreConnect.verify",
        "appStoreConnect.disconnect",
        "appStoreConnect.setWhere",
        "appStoreConnect.setDefaultTeam",
        "appStoreConnect.removeTeam",
        "appStoreConnect.setProjectTeam",
        "cloud.restoreKeptLane",
        "cloud.respondExternalApproval",
        "github.setAccountCredentialOnComputer",
        "laneShare.create",
        "laneShare.updateRights",
        "laneShare.revoke",
        "laneShare.resendInvite",
        "laneShare.createLink",
        "laneShare.revokeLink",
        "laneShare.approveRequest",
        "laneShare.denyRequest",
        "laneShare.setLaneSettings",
        "laneShare.moveReceivePrepare",
        "laneShare.moveReceiveBegin",
        "laneShare.moveReceiveChunk",
        "laneShare.moveReceiveLand",
        "laneShare.moveReceiveStatus",
        "laneShare.moveReceiveCancel",
        "laneShare.movePackStart",
        "laneShare.movePackStatus",
        "laneShare.movePackChunk",
        "laneShare.movePackRelease",
        "work.runShellBlock",
        "machine.updateImpact",
        "machine.updateAndRestart",
        "ai.createCursorCloudRun",
        "ai.archiveCursorCloudAgent",
        "ai.unarchiveCursorCloudAgent",
        "ai.deleteCursorCloudAgent",
        "ai.cancelCursorCloudRun",
        "ai.cursorCloudFollowUp",
        "ai.cursorCloudResolveLane",
        "ai.cursorCloudPullIntoLane",
        "ai.cursorCloudStopRun",
        "ai.openCloudAgent",
        "ai.stopCloudAgent",
        "ai.archiveCloudAgent",
        "ai.launchCloudAgent",
        "macDesktop.start",
        "macDesktop.stop",
        "macDesktop.takeControl",
        "macDesktop.returnControl",
        "macDesktop.renewLease",
        "macDesktop.input",
        // A tap or a key into the lane's app drives it.
        "appControl.input",
        // Switching its window, reloading or resizing it, and reading its logs.
        "appControl.switchWindow",
        "appControl.reload",
        "appControl.resizeWindow",
        "appControl.logs",
        // The right to drive an app or a tab over its video socket: watching
        // never grants it.
        "appControl.controlGrant",
        "workTools.browserControlGrant",
        "workTools.closeBrowserTab",
        // Take over / hand back pause and resume an agent: the owner's, never a viewer's.
        "workTools.takeOver",
        "workTools.handBack",
        "chat.mcpAppRequest",
        // The phone's Chat Info account row moves a chat to another account.
        "chat.switchAccount",
        // The Brain page's fallback chain editor.
        "chat.getFallbackChain",
        "chat.setFallbackChain",
        "cloud.write",
        // The phone's sign-in card.
        "ai.cliLoginStart",
        "ai.cliLoginStatus",
        "ai.cliLoginSubmitCode",
        "ai.cliLoginCancel",
        "ai.antigravitySignInStart",
        "ai.antigravitySignInStatus",
        "ai.antigravitySignInComplete",
        "ai.antigravitySignInCancel",
        // A download writes to the machine's tool cache.
        "ai.pinnedToolDownload",
      ]);

      // Provider-account changes, and a running sign-in's status, are for a
      // controller; the reads stay open to a viewer.
      for (const [method, access] of Object.entries(PROVIDER_ACCOUNT_REMOTE_COMMANDS)) {
        if (access !== "controller") continue;
        viewerBlockedActions.add(`providerAccounts.${method}`);
        controllerAllowedActions.add(`providerAccounts.${method}`);
      }
      // The account's sign-ins (Cloud 4): `status` is a read; every other
      // `providerLogins.*` is the person's own write, for a controller only.
      for (const action of MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS) {
        if (!action.startsWith("providerLogins.") || action === "providerLogins.status") continue;
        viewerBlockedActions.add(action);
        controllerAllowedActions.add(action);
      }
      // The ADE Cloud iPhone: `status` is a read; the view link, start, stop
      // and a screenshot are the person's own, for a controller only.
      for (const action of MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS) {
        if (!action.startsWith("cloudPhone.") || action === "cloudPhone.status") continue;
        viewerBlockedActions.add(action);
        controllerAllowedActions.add(action);
      }

      // Every command goes out before any result is awaited: one at a time,
      // each round trip paid a poll interval, seconds across the whole list.
      const sent: Array<{ requestId: string; viewerBlocked: boolean }> = [];
      for (const action of new Set([...MOBILE_SYNC_OPTIONAL_REMOTE_COMMAND_ACTIONS, ...TRACKER_PERSON_WRITES])) {
        // `apple.*` is registered only by a runtime that built a simulator
        // service — which this fixture does not, and a Windows brain never
        // will. `android.*` is the same: only a runtime with an emulator
        // service registers it. Their absence is exactly what feature
        // detection is for, so asserting them here would be asserting the fixture.
        if (action.startsWith("apple.") || action.startsWith("android.")) continue;
        // Even the account list and sign-in status expose private GitHub identities.
        const copilotAccount = action.startsWith("ai.copilotAccounts");
        const viewerBlocked = copilotAccount || viewerBlockedActions.has(action);
        const controllerAllowed = copilotAccount || controllerAllowedActions.has(action);
        // Optional actions answered by the runtime's own stores rather than a
        // project service are registered at runtime scope; the phone sees the
        // scope in the descriptor either way.
        const RUNTIME_SCOPED_OPTIONAL_ACTIONS = new Set([
          "chat.resolveSourceFavicons",
          "account.getMachineInventory",
          // the provider is the account's, so any brain answers the phone's page.
          "cloud.read",
          "cloud.write",
          "cloud.respondExternalApproval",
          // An agent's sign-in lands in the machine's home, never a project.
          "ai.cliLoginStart",
          "ai.cliLoginStatus",
          "ai.cliLoginSubmitCode",
          "ai.cliLoginCancel",
          "ai.antigravitySignInStart",
          "ai.antigravitySignInStatus",
          "ai.antigravitySignInComplete",
          "ai.antigravitySignInCancel",
          // ADE's pinned tool copy lives in the machine's cache, not a project.
          "ai.pinnedToolStatus",
          "ai.pinnedToolDownload",
        ]);
        // Provider accounts are machine-wide config homes, never a project's;
        // an update is the machine's.
        // The App Store Connect key is the account's too.
        const scope = copilotAccount || RUNTIME_SCOPED_OPTIONAL_ACTIONS.has(action) || action.startsWith("providerAccounts.") || action.startsWith("providerLogins.") || action.startsWith("machine.") || action.startsWith("appStoreConnect.")
          ? "runtime"
          : "project";
        // Policy shape varies (lifecycle mutations are additionally queueable);
        // what matters for feature detection is that the action is advertised
        // with an accurate viewerAllowed bit.
        expect(actions).toContainEqual(expect.objectContaining({
          action,
          scope,
          policy: expect.objectContaining({ viewerAllowed: !viewerBlocked }),
        }));
        if (controllerAllowed) {
          expect(actions).toContainEqual(expect.objectContaining({
            action,
            policy: expect.objectContaining({ controllerAllowed: true }),
          }));
        }

        const requestId = `viewer-${action}`;
        peer.ws.send(encodeSyncEnvelope({
          type: "command",
          requestId,
          projectId: "project-1",
          payload: {
            commandId: `command-${action}`,
            projectId: "project-1",
            action,
            args: action === "cto.completeLinearMobileOAuth"
              ? { sessionId: "session-1", code: "code-1", state: "state-1" }
              : action === "cto.setLinearToken"
                ? { token: "lin_api_viewer_must_not_write" }
                : {},
          },
        }));
        sent.push({ requestId, viewerBlocked });
      }

      for (const { requestId, viewerBlocked } of sent) {
        const result = await waitForEnvelope(peer.envelopes, "command_result", requestId);
        const errorCode = (result.payload as { error?: { code?: string } }).error?.code;
        if (viewerBlocked) {
          // Bootstrap hello metadata is caller-controlled and is not enough to
          // grant controller-only cloud writes. Only record-backed paired or
          // account-authenticated mobile/browser peers may invoke them.
          expect(errorCode).toBe("forbidden_command");
        } else {
          // Everything else clears the authorization gate at the same trust
          // level as lanes.create/delete. It may still fail downstream on a
          // service not wired into this host harness, which is fine here — the
          // handler success paths live in syncRemoteCommandService tests.
          expect(errorCode).not.toBe("forbidden_command");
        }
      }
      expect(machineUpdate.updateImpact).not.toHaveBeenCalled();
      expect(machineUpdate.updateAndRestart).not.toHaveBeenCalled();
    } finally {
      peer?.ws.close();
      await host.dispose();
      uninstallMachineUpdate();
      cleanup();
    }
    // A ceiling, not a sleep: ~180 real round trips plus a host start take
    // ~0.3 s here, but outran the 5 s default on a loaded runner.
  }, 30_000);
});

describe("Mac Desktop lease release on socket close", () => {
  it("tells the command service to return the closed connection's lease", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const base = createHostArgs(projectRoot, []);
    const releaseMacDesktopConnection = vi.fn();
    // The host only ever reads descriptors and executes through this service;
    // the release is the one new call, and it is what a closed tab depends on
    // to give control back before the lease TTL.
    const host = createSyncHostService({
      ...base,
      projectId: "project-1",
      discoveryEnabled: false,
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      remoteCommandService: {
        getDescriptor: () => null,
        getSupportedActions: () => [],
        getDescriptors: () => [],
        getBudgetMs: () => null,
        execute: vi.fn(),
        releaseMacDesktopConnection,
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      peer = await connectPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "close-holds-lease",
      );
      peer.ws.close();
      await waitForValue(
        () => (releaseMacDesktopConnection.mock.calls.length > 0 ? true : null),
        "macDesktop lease release on close",
      );
      expect(releaseMacDesktopConnection).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f-]{8,}$/i));
    } finally {
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });
});

describe("initial hydration priority", () => {
  it("clamps an adopted handoff cursor by the host's own delivery watermark", () => {
    const peer = {
      deviceType: "phone" as const,
      dbVersion: 0,
      dbVersionBySite: { "site-host": 60_210_853 },
      capabilities: ["changesetAck"],
    };
    const resolved: Array<{ claimed: number; resolved: number }> = [];

    // A listener handoff deposits the cursor the previous owner was using —
    // which it seeded from this same poisoned hello, so adoption must not
    // launder it back in.
    expect(adoptedSyncHostCursorForPeer({
      peer,
      serverDbSiteId: "site-host",
      serverDbVersion: 4_120,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 60_210_853,
      hostWatermark: 4_090,
      onCursorResolved: (info) => resolved.push({ claimed: info.claimed, resolved: info.resolved }),
    })).toBe(4_090);
    expect(resolved.at(-1)).toEqual({ claimed: 60_210_853, resolved: 4_090 });

    // A deposited cursor below the watermark is still the fresher,
    // host-authored value and wins over a lower claim.
    expect(adoptedSyncHostCursorForPeer({
      peer: { ...peer, dbVersionBySite: { "site-host": 3_000 } },
      serverDbSiteId: "site-host",
      serverDbVersion: 4_120,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 4_000,
      hostWatermark: 4_090,
    })).toBe(4_000);

    // Without a delivery record there is nothing to clamp against: the
    // deposited cursor came from this process, so it is all the host has.
    expect(adoptedSyncHostCursorForPeer({
      peer,
      serverDbSiteId: "site-host",
      serverDbVersion: 4_120,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 3_000,
    })).toBe(3_000);
  });

  it("preserves an invalidation browser's same-DB handoff cursor but resets for a new DB", () => {
    const peer = {
      deviceType: "browser" as const,
      dbVersion: 0,
      dbVersionBySite: { "site-host": 4 },
      capabilities: [SYNC_INVALIDATION_ONLY_V1_CAPABILITY],
    };

    expect(adoptedSyncHostCursorForPeer({
      peer,
      serverDbSiteId: "site-host",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 6,
    })).toBe(6);
    expect(adoptedSyncHostCursorForPeer({
      peer,
      serverDbSiteId: "site-new",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 6,
    })).toBe(9);
    expect(adoptedSyncHostCursorForPeer({
      peer,
      serverDbSiteId: "site-host",
      serverDbVersion: 9,
      snapshotServerDbSiteId: "site-host",
      snapshotLastKnownServerDbVersion: 12,
    })).toBe(9);
  });
});

describe("outbound changeset ack retries", () => {
  beforeEach(resetSyncHostMocks);

  function createControlledChangesetHost(
    projectRoot: string,
    state: { dbVersion: number; changes: CrsqlChangeRow[] },
    logger = createDiscoveryLogger(),
    options: { pollIntervalMs?: number } = {},
  ) {
    const base = createHostArgs(projectRoot, []);
    const exportChangesSince = vi.fn(
      (fromDbVersion: number, options?: {
        maxRows?: number;
        throughDbVersion?: number;
        excludeTables?: readonly string[];
        rejectOversizedVersionGroup?: boolean;
      }) =>
        state.changes
          .filter((change) => Number(change.db_version) > fromDbVersion)
          .filter((change) => Number(change.db_version) <= (options?.throughDbVersion ?? Number.MAX_SAFE_INTEGER))
          .filter((change) => !options?.excludeTables?.includes(change.table))
          .slice(0, options?.maxRows ?? state.changes.length),
    );
    const host = createSyncHostService({
      ...base,
      logger,
      pollIntervalMs: options.pollIntervalMs ?? 25,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-controlled",
          getDbVersion: () => state.dbVersion,
          exportChangesSince,
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    return { host, logger, exportChangesSince };
  }

  /** The host's clock: real time plus an offset the test moves forward. */
  function createHostClock() {
    const realDateNow = Date.now.bind(Date);
    let offsetMs = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + offsetMs);
    return {
      advance(ms: number) { offsetMs += ms; },
      restore() { spy.mockRestore(); },
    };
  }

  function ackChangeset(peer: { ws: WebSocket }, batch: SyncChangesetBatchPayload): void {
    peer.ws.send(encodeSyncEnvelope({
      type: "changeset_ack",
      requestId: batch.batchId,
      payload: {
        batchId: batch.batchId,
        fromDbVersion: batch.fromDbVersion,
        toDbVersion: batch.toDbVersion,
        appliedDbVersion: batch.toDbVersion,
        appliedCount: batch.changes.length,
        ok: true,
      } satisfies SyncChangesetAckPayload,
    }));
  }

  /**
   * A phone's first screen. Its first batch goes out right after hello as an
   * ordinary batch, even while a compact reseed builds (it carries the rows
   * the first screen waits for), and catch-up then waits out the first
   * seconds after hello. Acks that batch, moves the clock past that window
   * (3 s, at most 8 s while a first chat page is on the wire) and returns it.
   */
  async function finishPhoneFirstScreen(
    peer: { ws: WebSocket; envelopes: Array<{ type: string; payload?: unknown }> },
    clock: { advance(ms: number): void },
  ): Promise<SyncChangesetBatchPayload> {
    const envelope = await waitForValue(
      () => peer.envelopes.find((candidate) => candidate.type === "changeset_batch"),
      "phone first batch",
    );
    const first = envelope.payload as SyncChangesetBatchPayload;
    expect(first.reason).toBe("broadcast");
    ackChangeset(peer, first);
    clock.advance(8_000);
    return first;
  }

  /**
   * A receiver drops the connection at an envelope over 25 MB, and one step
   * (all changes of one transaction) can be larger. The fake phone keeps
   * iPhone 1.1.23's rules: a batch's `toDbVersion` becomes its cursor, and only
   * a batch that starts after the cursor is refused behind a failed one.
   */
  it("sends a step too large for one envelope in parts, across a failed part and a lost connection", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const logger = createDiscoveryLogger();
    const db = await openKvDb(path.join(projectRoot, "host.db"), logger as never);
    const phoneDb = await openKvDb(path.join(projectRoot, "phone.db"), logger as never);
    const chats = (from: typeof db) => from.all("select id, title, goal, summary from terminal_sessions order by id");
    const addChat = (id: string) => db.run(
      `insert into terminal_sessions(id, lane_id, title, started_at, transcript_path, status, summary)
       values (?, 'lane-1', ?, '2026-01-01', '', 'idle', ?)`,
      [id, `Chat ${id}`, "s".repeat(1_500)],
    );
    db.run("begin");
    for (let index = 0; index < 300; index += 1) addChat(`chat-${index}`);
    db.run("commit");
    const stepVersion = db.sync.getDbVersion();
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      pollIntervalMs: 25,
      projectId: "project-1",
      db,
      deviceRegistryService: { ...base.deviceRegistryService, upsertPeerMetadata: vi.fn() },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clock = createHostClock();
    let cursor = 0;
    let received = 0;
    let largestBatchBytes = 0;
    const connect = async () => {
      const peer = await connectPeer(await host.waitUntilListening(), host.getBootstrapToken(), "ios-large-step", {
        dbVersion: cursor,
        capabilities: ["changesetAck", SYNC_CHANGESET_ACK_WINDOW_CAPABILITY],
      });
      let handled = 0;
      const nextBatch = async () => {
        const batches = () => peer.envelopes.filter((envelope) => envelope.type === "changeset_batch");
        const batch = (await waitForValue(() => batches()[handled], `batch ${received + 1}`)).payload as SyncChangesetBatchPayload;
        handled += 1;
        received += 1;
        largestBatchBytes = Math.max(largestBatchBytes, JSON.stringify(batch).length);
        return batch;
      };
      const apply = (batch: SyncChangesetBatchPayload) => {
        phoneDb.sync.applyChanges(batch.changes);
        cursor = batch.toDbVersion;
        // The cursor passes the step only once every chat of it is there.
        if (cursor >= stepVersion) expect(phoneDb.get<{ n: number }>("select count(*) n from terminal_sessions")!.n).toBeGreaterThanOrEqual(299);
      };
      return { peer, nextBatch, apply };
    };
    try {
      let phone = await connect();
      const first = await phone.nextBatch();
      expect(first.toDbVersion).toBe(first.fromDbVersion);
      phone.apply(first);
      ackChangeset(phone.peer, first);
      clock.advance(8_000); // Past the phone's first screen: catch-up may go on.
      // A chat of the step changes, one goes, one comes while the parts are on their way.
      db.run("update terminal_sessions set goal = 'changed' where id = 'chat-9'");
      db.run("delete from terminal_sessions where id = 'chat-299'");
      addChat("chat-new");
      const lost = await phone.nextBatch();
      phone.apply(lost);
      phone.peer.ws.terminate();

      phone = await connect();
      const again = await phone.nextBatch();
      expect(again.changes[0]).toEqual(first.changes[0]);
      phone.peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: again.batchId,
        payload: {
          batchId: again.batchId,
          fromDbVersion: again.fromDbVersion,
          toDbVersion: again.toDbVersion,
          appliedDbVersion: 0,
          appliedCount: 0,
          ok: false,
          error: { code: "changeset_apply_failed", message: "disk busy" },
        } satisfies SyncChangesetAckPayload,
      }));
      clock.advance(8_000);
      while (cursor < db.sync.getDbVersion()) {
        const batch = await phone.nextBatch();
        phone.apply(batch);
        ackChangeset(phone.peer, batch);
      }
      expect(chats(phoneDb)).toEqual(chats(db));
      expect(largestBatchBytes).toBeLessThan(2 * 1024 * 1024);
      phone.peer.ws.terminate();
    } finally {
      clock.restore();
      await host.dispose();
      db.close();
      phoneDb.close();
      cleanup();
    }
  }, 30_000);

  it("keeps an ack window intact when a phone acks a later batch short of its end", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const state = {
      dbVersion: 1_000,
      changes: Array.from({ length: 1_000 }, (_, index) => makeChange(index + 1, index)),
    };
    const { host } = createControlledChangesetHost(projectRoot, state);
    const clock = createHostClock();
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-ack-window", {
        capabilities: ["changesetAck", SYNC_CHANGESET_ACK_WINDOW_CAPABILITY],
      });
      const batches = () => peer!.envelopes
        .filter((envelope) => envelope.type === "changeset_batch")
        .map((envelope) => envelope.payload as SyncChangesetBatchPayload);
      const first = await finishPhoneFirstScreen(peer, clock);
      // Past the first screen, several batches go out without waiting for acks.
      await waitForValue(() => (batches().length >= 4 ? true : null), "a window of batches in flight");
      const [, pending, , last] = batches();
      expect(pending!.fromDbVersion).toBe(first.toDbVersion);
      expect(last!.toDbVersion).toBe(state.dbVersion);

      // The phone applied only part of the last batch.
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: last!.batchId,
        payload: {
          batchId: last!.batchId,
          fromDbVersion: last!.fromDbVersion,
          toDbVersion: last!.toDbVersion - 1,
          appliedDbVersion: last!.toDbVersion - 1,
          appliedCount: last!.changes.length - 1,
          ok: true,
        } satisfies SyncChangesetAckPayload,
      }));
      // Frames are handled in order: the pong means the ack was handled.
      peer.ws.send(encodeSyncEnvelope({
        type: "heartbeat",
        requestId: "after-short-ack",
        payload: { kind: "ping", sentAt: new Date().toISOString() },
      }));
      await waitForEnvelope(peer.envelopes, "heartbeat", "after-short-ack");
      // No ack covers the pending batch, so it is the one sent again; resending
      // the last one would skip the versions between them.
      clock.advance(11_000);
      const resent = await waitForValue(() => batches()[4], "resend after the ack timeout");
      expect(resent.batchId).toBe(pending!.batchId);
      expect(resent.fromDbVersion).toBe(first.toDbVersion);
    } finally {
      clock.restore();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("keeps the 4 MiB hard gate even after the fairness deadline", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const state = { dbVersion: 0, changes: [makeChange(1, 0)] };
    const { host, logger } = createControlledChangesetHost(projectRoot, state);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let bufferedAmountSpy: { mockRestore(): void } | null = null;
    let dateNowSpy: { mockRestore(): void } | null = null;
    let bufferedAmount = 4 * 1024 * 1024;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-chat-hard-gate", {
        capabilities: ["changesetAck"],
      });
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "chat-hard-gate-subscribe",
        payload: { sessionId: "session-1" },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "chat-hard-gate-subscribe");

      bufferedAmountSpy = vi
        .spyOn(WebSocket.prototype, "bufferedAmount", "get")
        .mockImplementation(() => bufferedAmount);
      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = SYNC_HOST_PRIORITY_MAX_CHANGESET_DEFER_MS + 5_000;
      dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + clockOffsetMs);
      state.dbVersion = 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(peer.envelopes.some((envelope) => envelope.type === "changeset_batch")).toBe(false);
      expect(logger.debug.mock.calls.some(([event]) => event === "sync_host.changeset_priority_deferral_started")).toBe(false);

      bufferedAmount = SYNC_HOST_CHAT_ACTIVE_BACKGROUND_BACKPRESSURE_BYTES;
      await waitForValue(
        () => logger.debug.mock.calls.find(([event]) => event === "sync_host.changeset_priority_deferral_started"),
        "soft deferral after hard pressure clears",
      );
      clockOffsetMs += SYNC_HOST_PRIORITY_MAX_CHANGESET_DEFER_MS + 25;
      await waitForValue(
        () => peer?.envelopes.find((envelope) => envelope.type === "changeset_batch"),
        "changeset after hard pressure clears",
      );
    } finally {
      dateNowSpy?.mockRestore();
      bufferedAmountSpy?.mockRestore();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("rewindows an exhausted batch without closing or advancing, ignores its late ACK, then resets", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    // The host's cursor first crosses a whole window that holds nothing for the phone, and no batch says so.
    // Every batch below still starts at 0: a phone refuses one that starts after its own position.
    const crossed = 300_000;
    const state = { dbVersion: 0, changes: Array.from({ length: 600 }, (_, index) => makeChange(crossed + index + 1, index)) };
    const { host, logger } = createControlledChangesetHost(projectRoot, state);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let dateNowSpy: { mockRestore(): void } | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-ack-recovery", {
        capabilities: ["changesetAck"],
      });
      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + clockOffsetMs);
      state.dbVersion = crossed + 600;

      const firstBatch = await waitForValue(
        () => peer?.envelopes.find((envelope) => envelope.type === "changeset_batch"),
        "initial recovery batch",
      );
      const firstPayload = firstBatch.payload as SyncChangesetBatchPayload;
      expect(firstPayload.fromDbVersion).toBe(0);
      expect(firstPayload.changes).toHaveLength(250);

      for (let attemptCount = 2; attemptCount <= 6; attemptCount += 1) {
        clockOffsetMs += 11_000;
        await waitForValue(
          () => peer?.envelopes.filter((envelope) =>
            envelope.type === "changeset_batch"
            && (envelope.payload as SyncChangesetBatchPayload).batchId === firstPayload.batchId
          )[attemptCount - 1],
          `changeset send attempt ${attemptCount}`,
        );
      }
      clockOffsetMs += 11_000;
      await waitForValue(
        () => logger.warn.mock.calls.find(([event]) => event === "sync_host.changeset_recovery_started"),
        "host changeset recovery",
      );
      expect(peer.ws.readyState).toBe(WebSocket.OPEN);
      expect(peer.closeEvents).toEqual([]);

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(peer.envelopes.filter((envelope) =>
        envelope.type === "changeset_batch"
        && (envelope.payload as SyncChangesetBatchPayload).batchId !== firstPayload.batchId
      )).toHaveLength(0);

      clockOffsetMs += 500;
      const recoveredBatch = await waitForValue(
        () => peer?.envelopes.find((envelope) =>
          envelope.type === "changeset_batch"
          && (envelope.payload as SyncChangesetBatchPayload).batchId !== firstPayload.batchId),
        "rewindowed changeset batch",
      );
      const recoveredPayload = recoveredBatch.payload as SyncChangesetBatchPayload;
      expect(recoveredPayload.batchId).not.toBe(firstPayload.batchId);
      expect(recoveredPayload.fromDbVersion).toBe(0);
      expect(recoveredPayload.changes).toHaveLength(125);

      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: firstPayload.batchId,
        payload: {
          batchId: firstPayload.batchId,
          fromDbVersion: firstPayload.fromDbVersion,
          toDbVersion: firstPayload.toDbVersion,
          appliedDbVersion: firstPayload.toDbVersion,
          appliedCount: firstPayload.changes.length,
          ok: true,
        } satisfies SyncChangesetAckPayload,
      }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(peer.envelopes.filter((envelope) => envelope.type === "changeset_batch")).toHaveLength(7);

      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: recoveredPayload.batchId,
        payload: {
          batchId: recoveredPayload.batchId,
          fromDbVersion: recoveredPayload.fromDbVersion,
          toDbVersion: recoveredPayload.toDbVersion,
          appliedDbVersion: recoveredPayload.toDbVersion,
          appliedCount: recoveredPayload.changes.length,
          ok: true,
        } satisfies SyncChangesetAckPayload,
      }));
      const resetBatch = await waitForValue(
        () => peer?.envelopes.find((envelope) =>
          envelope.type === "changeset_batch"
          && ![firstPayload.batchId, recoveredPayload.batchId]
            .includes((envelope.payload as SyncChangesetBatchPayload).batchId)),
        "normal-window batch after recovery ACK",
      );
      const resetPayload = resetBatch.payload as SyncChangesetBatchPayload;
      expect(resetPayload.fromDbVersion).toBe(recoveredPayload.toDbVersion);
      expect(resetPayload.changes).toHaveLength(250);
      expect(logger.debug).toHaveBeenCalledWith(
        "sync_host.changeset_recovery_reset",
        expect.objectContaining({ previousRecoveryLevel: 1 }),
      );
    } finally {
      dateNowSpy?.mockRestore();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  }, 15_000);
});

describe("mobile command result ledger", () => {
  beforeEach(resetSyncHostMocks);

  it("persists chat.send results so restart replays do not duplicate messages", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const sendMessage = vi.fn(async () => {});
    let firstHost: ReturnType<typeof createSyncHostService> | null = null;
    let secondHost: ReturnType<typeof createSyncHostService> | null = null;
    let firstClient: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let secondClient: Awaited<ReturnType<typeof connectPeer>> | null = null;
    const commandId = "cmd-chat-send-1";

    const makeHost = () => {
      const base = createHostArgs(projectRoot, []);
      return createSyncHostService({
        ...base,
        projectId: "project-1",
        deviceRegistryService: {
          ...base.deviceRegistryService,
          upsertPeerMetadata: vi.fn(),
        },
        agentChatService: {
          sendMessage,
          subscribeToEvents: vi.fn(() => vi.fn()),
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
    };
    const sendChatCommand = (client: Awaited<ReturnType<typeof connectPeer>>, requestId: string): void => {
      client.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId,
        projectId: "project-1",
        payload: {
          commandId,
          action: "chat.send",
          projectId: "project-1",
          args: {
            sessionId: "session-1",
            text: "hello from iOS",
          },
        },
      }));
    };

    try {
      firstHost = makeHost();
      const firstPort = await firstHost.waitUntilListening();
      const token = firstHost.getBootstrapToken();
      firstClient = await connectPeer(firstPort, token, "ios-chat-1");
      sendChatCommand(firstClient, "send-1");
      await waitForEnvelope(firstClient.envelopes, "command_ack", "send-1");
      const firstResult = await waitForEnvelope(firstClient.envelopes, "command_result", "send-1");
      expect(firstResult.payload).toMatchObject({
        commandId,
        ok: true,
        result: { ok: true },
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);

      firstClient.ws.close();
      await firstHost.dispose();
      firstHost = null;

      secondHost = makeHost();
      const secondPort = await secondHost.waitUntilListening();
      secondClient = await connectPeer(secondPort, token, "ios-chat-1");
      sendChatCommand(secondClient, "send-2");
      await waitForEnvelope(secondClient.envelopes, "command_ack", "send-2");
      const replayResult = await waitForEnvelope(secondClient.envelopes, "command_result", "send-2");
      expect(replayResult.payload).toMatchObject({
        commandId,
        ok: true,
        result: { ok: true },
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      try {
        firstClient?.ws.close();
        secondClient?.ws.close();
      } catch {
        // ignore
      }
      await firstHost?.dispose();
      await secondHost?.dispose();
      cleanup();
    }
  });
});

describe("paired-client product analytics consent", () => {
  beforeEach(resetSyncHostMocks);

  it("binds analytics identity to the peer and permanently suppresses opted-out usage rows from export", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const base = createHostArgs(projectRoot, []);
    const dbRun = vi.fn();
    const execute = vi.fn(async (payload: { action: string; args?: Record<string, unknown> }) => {
      if (payload.action === "analytics.capture") return { accepted: true, reason: "accepted" };
      if (payload.action === "analytics.getStatus") return { configured: true, effective: true };
      if (payload.action === "analytics.setClientEnabled") return { configured: true, effective: true };
      return { ok: true };
    });
    const analyticsDescriptor = (action: string): SyncRemoteCommandDescriptor => ({
      action: action as SyncRemoteCommandDescriptor["action"],
      scope: "runtime",
      policy: { viewerAllowed: true },
    });
    const descriptors: SyncRemoteCommandDescriptor[] = [
      analyticsDescriptor("analytics.capture"),
      analyticsDescriptor("analytics.getStatus"),
      analyticsDescriptor("analytics.setClientEnabled"),
      {
        action: "lanes.create",
        scope: "project",
        policy: { viewerAllowed: true, queueable: true },
      },
    ];
    const remoteCommandService = {
      execute,
      getDescriptor: (action: string) => descriptors.find((descriptor) => descriptor.action === action) ?? null,
      getDescriptors: () => descriptors,
      getSupportedActions: () => descriptors.map((descriptor) => descriptor.action),
      getBudgetMs: () => null,
    };
    const host = createSyncHostService({
      ...base,
      projectId: "project-1",
      db: {
        ...base.db,
        run: dbRun,
      },
      discoveryEnabled: false,
      remoteCommandService,
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      productAnalyticsService: {
        getStatus: () => ({ effective: true }),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;

    const sendCommand = async (
      action: SyncRemoteCommandDescriptor["action"],
      args: Record<string, unknown>,
      requestId: string,
      requestedProjectId = "project-1",
    ): Promise<ParsedSyncEnvelope> => {
      peer!.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId,
        projectId: requestedProjectId,
        payload: {
          commandId: requestId,
          action,
          projectId: requestedProjectId,
          args,
        },
      }));
      await waitForEnvelope(peer!.envelopes, "command_ack", requestId);
      return waitForEnvelope(peer!.envelopes, "command_result", requestId);
    };

    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "browser-analytics", {
        platform: "macOS",
        deviceType: "browser",
      });

      const preConsentCapture = await sendCommand("analytics.capture", {
        event: "ade_project_opened",
        surface: "desktop",
        projectId: "client-spoofed-project",
        properties: { source: "navigation" },
      }, "analytics-before-consent");
      expect(preConsentCapture.payload).toMatchObject({
        ok: true,
        result: { accepted: false, reason: "disabled" },
      });
      expect(execute).not.toHaveBeenCalled();

      await expect(sendCommand("lanes.create", { name: "reconnect-race" }, "mutation-before-consent"))
        .resolves.toMatchObject({ payload: { ok: true, result: { ok: true } } });
      const preConsentUsageInsert = dbRun.mock.calls.find(([sql]) => String(sql).includes("insert into usage_events"));
      expect(preConsentUsageInsert?.[1]).toEqual([
        expect.any(String),
        "project-1",
        "web",
        "lanes.create",
        "lanes",
        null,
        expect.any(String),
        "suppressed:analytics_inactive",
      ]);

      await expect(sendCommand("analytics.setClientEnabled", { enabled: true }, "analytics-initial-consent"))
        .resolves.toMatchObject({ payload: { ok: true } });
      execute.mockClear();
      dbRun.mockClear();

      const canonicalCapture = await sendCommand("analytics.capture", {
        event: "ade_project_opened",
        surface: "desktop",
        projectId: "client-spoofed-project",
        dedupeKey: "client-controlled-dedupe",
        properties: { source: "navigation" },
      }, "analytics-canonical");
      expect(canonicalCapture.payload).toMatchObject({
        ok: true,
        result: { accepted: true, reason: "accepted" },
      });
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "analytics.capture",
          projectId: "project-1",
          args: expect.objectContaining({
            event: "ade_project_opened",
            surface: "web",
            projectId: "project-1",
            dedupeKey: "web_project_opened:project-1",
          }),
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      execute.mockClear();
      const foreignProjectCapture = await sendCommand("analytics.capture", {
        event: "ade_screen_viewed",
        surface: "desktop",
        projectId: "client-spoofed-project",
        properties: { screen: "work" },
      }, "analytics-foreign-project", "forged-project-id");
      expect(foreignProjectCapture.payload).toMatchObject({
        ok: false,
        error: {
          code: "project_not_open",
          message: expect.stringContaining("hosting a different project"),
        },
      });
      expect(execute).not.toHaveBeenCalled();

      await expect(sendCommand("analytics.setClientEnabled", { enabled: false }, "analytics-disable"))
        .resolves.toMatchObject({ payload: { ok: true } });
      execute.mockClear();
      dbRun.mockClear();

      const disabledCapture = await sendCommand("analytics.capture", {
        event: "ade_feature_used",
        surface: "desktop",
        projectId: "client-spoofed-project",
        properties: { feature: "lanes", action: "lanes.create", outcome: "success" },
      }, "analytics-disabled-capture");
      expect(disabledCapture.payload).toMatchObject({
        ok: true,
        result: { accepted: false, reason: "disabled" },
      });
      expect(execute).not.toHaveBeenCalled();

      await expect(sendCommand("lanes.create", { name: "private-lane" }, "mutation-while-disabled"))
        .resolves.toMatchObject({ payload: { ok: true, result: { ok: true } } });
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({ action: "lanes.create" }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      const suppressedUsageInsert = dbRun.mock.calls.find(([sql]) => String(sql).includes("insert into usage_events"));
      expect(suppressedUsageInsert?.[1]).toEqual([
        expect.any(String),
        "project-1",
        "web",
        "lanes.create",
        "lanes",
        null,
        expect.any(String),
        "suppressed:analytics_inactive",
      ]);

      await expect(sendCommand("analytics.setClientEnabled", { enabled: true }, "analytics-enable"))
        .resolves.toMatchObject({ payload: { ok: true } });
      dbRun.mockClear();

      await expect(sendCommand("lanes.create", { name: "tracked-lane" }, "mutation-after-enable"))
        .resolves.toMatchObject({ payload: { ok: true, result: { ok: true } } });
      const usageInsert = dbRun.mock.calls.find(([sql]) => String(sql).includes("insert into usage_events"));
      expect(usageInsert?.[1]).toEqual([
        expect.any(String),
        "project-1",
        "web",
        "lanes.create",
        "lanes",
        null,
        expect.any(String),
        null,
      ]);

      const malformedConsent = await sendCommand(
        "analytics.setClientEnabled",
        { enabled: "false" },
        "analytics-malformed-consent",
      );
      expect(malformedConsent.payload).toMatchObject({
        ok: false,
        error: {
          code: "command_failed",
          message: "analytics.setClientEnabled requires a boolean enabled value.",
        },
      });
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });
});

describe("inbound changeset_batch guards", () => {
  beforeEach(resetSyncHostMocks);

  function makePeerChange(table: string, dbVersion: number, seq: number, val = `value-${seq}`): CrsqlChangeRow {
    return {
      table,
      pk: `${table}-pk-${seq}`,
      cid: "value",
      val,
      col_version: dbVersion,
      db_version: dbVersion,
      site_id: "peer-site-1",
      cl: 1,
      seq,
    };
  }

  /** One column of one `terminal_sessions` row, as a peer would author it. */
  function makeTerminalSessionChange(cid: string, dbVersion: number, seq: number, val: string): CrsqlChangeRow {
    const change = makePeerChange("terminal_sessions", dbVersion, seq, val);
    change.cid = cid;
    change.pk = "session-1";
    return change;
  }

  function makeLaneChange(cid: string, dbVersion: number, seq: number, val: string | null): CrsqlChangeRow {
    const change = makePeerChange("lanes", dbVersion, seq, val as string);
    change.cid = cid;
    change.pk = "lane-1";
    return change;
  }

  function createGuardHost(projectRoot: string, applyChanges: ReturnType<typeof vi.fn>) {
    const base = createHostArgs(projectRoot, []);
    return createSyncHostService({
      ...base,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-guard",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges,
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
  }

  it("keeps roster sockets out of inbound and outbound replica sync", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const base = createHostArgs(projectRoot, []);
    const upsertPeerMetadata = vi.fn();
    const applyChanges = vi.fn((changes: CrsqlChangeRow[]) => ({ appliedCount: changes.length }));
    const host = createSyncHostService({
      ...base,
      projectId: "project-1",
      pollIntervalMs: 25,
      db: {
        sync: {
          getSiteId: () => "site-host-roster-gate",
          getDbVersion: () => 1,
          exportChangesSince: (fromDbVersion: number) =>
            fromDbVersion < 1 ? [makePeerChange("kv", 1, 0)] : [],
          applyChanges,
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: { ...base.deviceRegistryService, upsertPeerMetadata },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let roster: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let replica: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      roster = await connectPeer(port, host.getBootstrapToken(), "roster-only", { syncRole: "roster" });
      replica = await connectPeer(port, host.getBootstrapToken(), "replica-peer");
      await waitForValue(
        () => replica?.envelopes.find((envelope) => envelope.type === "changeset_batch"),
        "replica catch-up batch",
      );
      expect(roster.envelopes.some((envelope) => envelope.type === "changeset_batch")).toBe(false);
      expect(upsertPeerMetadata.mock.calls.some(([metadata]) =>
        (metadata as SyncPeerMetadata | undefined)?.deviceId === "roster-only"
      )).toBe(false);

      roster.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId: "roster-inbound-batch",
        payload: {
          batchId: "roster-inbound-batch",
          fromDbVersion: 0,
          toDbVersion: 1,
          changes: [makePeerChange("kv", 1, 1)],
        },
      }));
      await waitForValue(
        () => base.logger.debug.mock.calls.find(([event]) => event === "sync_host.roster_peer_changeset_ignored"),
        "roster changeset rejection",
      );
      expect(applyChanges).not.toHaveBeenCalled();

      replica.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId: "replica-inbound-batch",
        payload: {
          batchId: "replica-inbound-batch",
          fromDbVersion: 0,
          toDbVersion: 1,
          changes: [makePeerChange("kv", 1, 2)],
        },
      }));
      const ack = await waitForEnvelope(replica.envelopes, "changeset_ack", "replica-inbound-batch");
      expect(ack.payload).toMatchObject({ ok: true, appliedCount: 1 });
      expect(applyChanges).toHaveBeenCalledTimes(1);
    } finally {
      roster?.ws.close();
      replica?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("rejects an oversized inbound batch with changeset_too_large and does not apply it (M6)", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const applyChanges = vi.fn(() => ({ appliedCount: 0 }));
    const host = createGuardHost(projectRoot, applyChanges);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-oversized");

      // 10_001 rows is one past MAX_INBOUND_CHANGESET_ROWS (250 * 40).
      const tooMany = Array.from({ length: 10_001 }, (_, seq) => makePeerChange("kv", 1, seq));
      const requestId = "batch-too-large";
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId,
        payload: { batchId: requestId, fromDbVersion: 0, toDbVersion: 1, changes: tooMany },
      }));

      const ack = await waitForEnvelope(peer.envelopes, "changeset_ack", requestId);
      const ackPayload = ack.payload as { ok?: boolean; appliedCount?: number; error?: { code?: string } };
      expect(ackPayload.ok).toBe(false);
      expect(ackPayload.error?.code).toBe("changeset_too_large");
      expect(ackPayload.appliedCount).toBe(0);
      expect(applyChanges).not.toHaveBeenCalled();
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  it("applies an at/under-cap inbound batch (M6)", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const applyChanges = vi.fn((changes: CrsqlChangeRow[]) => ({ appliedCount: changes.length }));
    const host = createGuardHost(projectRoot, applyChanges);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-undercap");

      const okBatch = Array.from({ length: 5 }, (_, seq) => makePeerChange("kv", 1, seq));
      const requestId = "batch-under-cap";
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId,
        payload: { batchId: requestId, fromDbVersion: 0, toDbVersion: 1, changes: okBatch },
      }));

      const ack = await waitForEnvelope(peer.envelopes, "changeset_ack", requestId);
      const ackPayload = ack.payload as { ok?: boolean; appliedCount?: number };
      expect(ackPayload.ok).toBe(true);
      expect(ackPayload.appliedCount).toBe(5);
      expect(applyChanges).toHaveBeenCalledTimes(1);
      expect(applyChanges.mock.calls[0]?.[0]).toHaveLength(5);
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  it("strips a peer's sync_cluster_state row so brain ownership cannot be seized (M7)", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const applyChanges = vi.fn((changes: CrsqlChangeRow[]) => ({ appliedCount: changes.length }));
    const host = createGuardHost(projectRoot, applyChanges);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-seizer");

      // The peer tries to author a winning sync_cluster_state row that would
      // flip brain_device_id to itself, alongside a benign kv row.
      const brainSeizure = makePeerChange("sync_cluster_state", 1, 0, "ios-seizer-device");
      brainSeizure.cid = "brain_device_id";
      brainSeizure.pk = "default-cluster";
      const benign = makePeerChange("kv", 2, 1);
      const requestId = "batch-seizure";
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId,
        payload: { batchId: requestId, fromDbVersion: 0, toDbVersion: 2, changes: [brainSeizure, benign] },
      }));

      const ack = await waitForEnvelope(peer.envelopes, "changeset_ack", requestId);
      const ackPayload = ack.payload as { ok?: boolean; appliedCount?: number };
      expect(ackPayload.ok).toBe(true);
      // Only the benign kv row reaches applyChanges; the brain row is filtered out.
      expect(applyChanges).toHaveBeenCalledTimes(1);
      const appliedRows = applyChanges.mock.calls[0]?.[0] as CrsqlChangeRow[];
      expect(appliedRows).toHaveLength(1);
      expect(appliedRows.every((row) => row.table !== "sync_cluster_state")).toBe(true);
      expect(ackPayload.appliedCount).toBe(1);
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  it("strips a phone's host-authoritative session columns while applying the rest of the batch", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const applyChanges = vi.fn((changes: CrsqlChangeRow[]) => ({ appliedCount: changes.length }));
    const host = createGuardHost(projectRoot, applyChanges);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-settler");

      // The host owns both settlement and agent activity reports. A phone on an
      // older build can write these columns optimistically into its own CRR
      // replica; without this filter, those values merge upstream even though
      // the host did not authorize them. The guard has to live here because a
      // CRDT merge never reaches the caller a host-side check would guard.
      const requestId = "batch-settle";
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId,
        payload: {
          batchId: requestId,
          fromDbVersion: 0,
          toDbVersion: 7,
          changes: [
            makeTerminalSessionChange("settled_at", 1, 0, "2026-08-10T00:00:00.000Z"),
            makeTerminalSessionChange("settle_override", 2, 1, "settled"),
            makeTerminalSessionChange("settle_source", 3, 2, "user"),
            // The snooze overlay is NOT host-authoritative — the phone owns its
            // optimistic write there and it must keep replicating.
            makeTerminalSessionChange("snoozed_until", 4, 3, "2026-08-11T00:00:00.000Z"),
            makeTerminalSessionChange("title", 5, 4, "renamed from phone"),
            makeTerminalSessionChange("activity_status_json", 6, 5, '{"value":"testing"}'),
            makeTerminalSessionChange("activity_status_changed_at", 7, 6, "2026-08-10T00:01:00.000Z"),
            // A phone that predates lane emoji writes NULL into `lanes.icon`
            // from a lane summary; the emoji lives there, so it is dropped.
            // Other lane columns from the phone still apply.
            makeLaneChange("icon", 8, 7, null),
            makeLaneChange("color", 9, 8, "#22d3ee"),
          ],
        },
      }));

      const ack = await waitForEnvelope(peer.envelopes, "changeset_ack", requestId);
      const ackPayload = ack.payload as { ok?: boolean; appliedCount?: number };
      expect(ackPayload.ok).toBe(true);
      expect(ackPayload.appliedCount).toBe(3);
      expect(applyChanges).toHaveBeenCalledTimes(1);
      const appliedRows = applyChanges.mock.calls[0]?.[0] as CrsqlChangeRow[];
      expect(appliedRows.map((row) => `${row.table}.${row.cid}`)).toEqual([
        "terminal_sessions.snoozed_until",
        "terminal_sessions.title",
        "lanes.color",
      ]);
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  it("acks a batch made entirely of host-authoritative session columns", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const applyChanges = vi.fn((changes: CrsqlChangeRow[]) => ({ appliedCount: changes.length }));
    const host = createGuardHost(projectRoot, applyChanges);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-settler-only");

      const requestId = "batch-settle-only";
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_batch",
        requestId,
        payload: {
          batchId: requestId,
          fromDbVersion: 0,
          toDbVersion: 4,
          changes: [
            makeTerminalSessionChange("settled_at", 1, 0, "2026-08-10T00:00:00.000Z"),
            makeTerminalSessionChange("settle_override", 2, 1, "settled"),
            makeTerminalSessionChange("activity_status_json", 3, 2, '{"value":"testing"}'),
            makeTerminalSessionChange("activity_status_changed_at", 4, 3, "2026-08-10T00:01:00.000Z"),
          ],
        },
      }));

      // A silent drop must still ack ok, or the phone re-sends the same range
      // forever: its outbound cursor only advances on an ok ack.
      const ack = await waitForEnvelope(peer.envelopes, "changeset_ack", requestId);
      const ackPayload = ack.payload as { ok?: boolean; appliedCount?: number };
      expect(ackPayload.ok).toBe(true);
      expect(ackPayload.appliedCount).toBe(0);
      expect(applyChanges).not.toHaveBeenCalled();
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });
});

describe("sync host handoff over a shared listener", () => {
  beforeEach(resetSyncHostMocks);

  function makeHostChange(dbVersion: number, seq: number): CrsqlChangeRow {
    return {
      table: "kv",
      pk: `key-${seq}`,
      cid: "value",
      val: `value-${seq}`,
      col_version: dbVersion,
      db_version: dbVersion,
      site_id: "site-host-origin",
      cl: 1,
      seq,
    };
  }

  it("carries terminal input receipts across host handoff so a lost ACK retry cannot rewrite", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "shared-terminal-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const writeBySessionId = vi.fn().mockReturnValue(true);
    const makeTerminalArgs = (projectRoot: string, sessionAvailable: boolean) => {
      const base = createHandoffHostArgs(projectRoot, tokenPath, {
        siteId: `site-${path.basename(projectRoot)}`,
        dbVersion: 0,
        changes: [],
      });
      const transcriptPath = path.join(projectRoot, "terminal.log");
      fs.writeFileSync(transcriptPath, "", "utf8");
      const session = {
        id: "session-1",
        laneId: "lane-1",
        transcriptPath,
        status: "running",
        runtimeState: "running",
      };
      return {
        ...base,
        projectId: "project-1",
        sharedListener: listener,
        sessionService: {
          list: () => sessionAvailable ? [session] : [],
          get: (id: string) => sessionAvailable && id === session.id ? session : null,
          readTranscriptTail: async () => "",
        },
        ptyService: {
          create: vi.fn(),
          readTranscriptTail: vi.fn(async () => ""),
          readTranscriptSnapshot: vi.fn(async () => ({ data: "", startOffset: 0, endOffset: 0 })),
          readTranscriptRange: vi.fn(async () => null),
          getTranscriptWindow: vi.fn(() => ({ startOffset: 0, endOffset: 0, retainedBytes: 0 })),
          writeBySessionId,
          resizeBySessionId: vi.fn().mockReturnValue(true),
          restoreDesktopSizeBySessionId: vi.fn().mockReturnValue(true),
          hasLivePty: vi.fn().mockReturnValue(sessionAvailable),
          enrichSessions: (rows: unknown[]) => rows,
        },
      };
    };
    let client: WebSocket | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    try {
      const port = await listener.ensureListening([0]);
      const hostA = createSyncHostService(
        makeTerminalArgs(rootA.projectRoot, true) as unknown as Parameters<typeof createSyncHostService>[0],
      );
      await hostA.waitUntilListening();
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      sendHello(client, hostA.getBootstrapToken());
      await waitForValue(() => envelopes.find((entry) => entry.type === "hello_ok"), "terminal handoff hello");
      client.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "handoff-subscribe",
        projectId: "project-1",
        payload: { sessionId: "session-1" },
      }));
      await waitForEnvelope(envelopes, "terminal_snapshot", "handoff-subscribe");
      const inputPayload = { sessionId: "session-1", inputId: "handoff-input", data: "x" };
      client.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "handoff-input-first",
        projectId: "project-1",
        payload: inputPayload,
      }));
      await expect(waitForEnvelope(
        envelopes,
        "terminal_input_ack",
        "handoff-input-first",
      )).resolves.toMatchObject({ payload: { ok: true, duplicate: false } });
      expect(writeBySessionId).toHaveBeenCalledTimes(1);

      await hostA.dispose();
      hostB = createSyncHostService(
        makeTerminalArgs(rootB.projectRoot, false) as unknown as Parameters<typeof createSyncHostService>[0],
      );
      await hostB.waitUntilListening();
      client.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "handoff-input-retry",
        projectId: "project-1",
        payload: inputPayload,
      }));
      await expect(waitForEnvelope(
        envelopes,
        "terminal_input_ack",
        "handoff-input-retry",
      )).resolves.toMatchObject({ payload: { ok: true, duplicate: true } });
      expect(writeBySessionId).toHaveBeenCalledTimes(1);
    } finally {
      try { client?.close(); } catch { /* ignore */ }
      await hostB?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("keeps an authenticated peer connected across a host service swap and streams the new host's changesets", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "shared-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const capture = vi.fn(() => ({ accepted: true, reason: "accepted" as const }));
    const productAnalyticsService = {
      capture,
      getStatus: () => ({ configured: true, enabled: true, effective: true }),
      flush: vi.fn(async () => true),
    };
    let client: WebSocket | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    try {
      const port = await listener.ensureListening([0]);
      const hostA = createSyncHostService({
        ...createHandoffHostArgs(rootA.projectRoot, tokenPath, {
          siteId: "site-a",
          dbVersion: 0,
          changes: [],
        }),
        sharedListener: listener,
        productAnalyticsService,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      expect(await hostA.waitUntilListening()).toBe(port);

      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes, closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      sendHello(client, hostA.getBootstrapToken());
      await waitForValue(
        () => envelopes.find((envelope) => envelope.type === "hello_ok"),
        "hello_ok from host A",
      );
      expect(hostA.getPeerStates()).toHaveLength(1);
      client.send(encodeSyncEnvelope({
        type: "command",
        requestId: "analytics-consent-before-handoff",
        projectId: null,
        payload: {
          commandId: "analytics-consent-before-handoff",
          action: "analytics.setClientEnabled",
          projectId: null,
          args: { enabled: true },
        },
      }));
      await waitForEnvelope(envelopes, "command_result", "analytics-consent-before-handoff");

      // Project switch: host A dies, host B (a different project DB) takes
      // over the shared listener and must adopt the live socket.
      await hostA.dispose();
      const envelopeCountAfterDispose = envelopes.length;
      hostB = createSyncHostService({
        ...createHandoffHostArgs(rootB.projectRoot, tokenPath, {
          siteId: "site-b",
          dbVersion: 2,
          changes: [makeHostChange(1, 0), makeHostChange(2, 1)],
        }),
        sharedListener: listener,
        productAnalyticsService,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      expect(await hostB.waitUntilListening()).toBe(port);

      const changesetBatch = await waitForValue(
        () => envelopes.slice(envelopeCountAfterDispose).find((envelope) => envelope.type === "changeset_batch"),
        "changeset_batch from host B",
      );
      const payload = changesetBatch.payload as { changes?: CrsqlChangeRow[] };
      expect(payload.changes).toHaveLength(2);
      expect(payload.changes?.every((change) => change.site_id === "site-host-origin")).toBe(true);
      // The adopting host re-announces context so the phone notices the
      // hosted project changed without re-helloing.
      expect(envelopes.slice(envelopeCountAfterDispose).some((envelope) => envelope.type === "brain_status")).toBe(true);
      expect(envelopes.slice(envelopeCountAfterDispose).some((envelope) => envelope.type === "project_catalog")).toBe(true);
      // The whole point: the socket never closed during the swap.
      expect(closeEvents).toEqual([]);
      expect(client.readyState).toBe(WebSocket.OPEN);
      const adoptedPeer = hostB.getPeerStates();
      expect(adoptedPeer).toHaveLength(1);
      expect(adoptedPeer[0]?.deviceId).toBe("ios-device-1");

      client.send(encodeSyncEnvelope({
        type: "command",
        requestId: "analytics-capture-after-handoff",
        projectId: null,
        payload: {
          commandId: "analytics-capture-after-handoff",
          action: "analytics.capture",
          projectId: null,
          args: {
            event: "ade_screen_viewed",
            surface: "desktop",
            properties: { screen: "work" },
          },
        },
      }));
      await expect(waitForEnvelope(
        envelopes,
        "command_result",
        "analytics-capture-after-handoff",
      )).resolves.toMatchObject({
        payload: { ok: true, result: { accepted: true, reason: "accepted" } },
      });
      expect(capture).toHaveBeenCalledWith(expect.objectContaining({
        event: "ade_screen_viewed",
        surface: "mobile",
      }));
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await hostB?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("flushes coalesced subagent progress to the wire before handing off its cursor", async () => {
    // A slim progress event is marked delivered the moment the coalescer
    // accepts it — this host promised to send it when the one-second window
    // closed. A handoff exports the cursor and not the window, so without a
    // flush on the way out the adopted host resumes past that sequence and the
    // update dies with the process, leaving the phone's subagent card stale.
    const { projectRoot, cleanup } = createTempProjectRoot();
    const tokenPath = path.join(projectRoot, "shared-chat-handoff-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const transcriptPath = path.join(projectRoot, "chat-handoff.jsonl");
    fs.writeFileSync(transcriptPath, "", "utf8");
    const sessionId = "chat-handoff";
    const session = {
      id: sessionId,
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "",
    };
    const chatEventEmitter: { current?: (event: AgentChatEventEnvelope) => void } = {};
    const makeArgs = () => ({
      ...createHandoffHostArgs(projectRoot, tokenPath, {
        siteId: "site-chat-handoff",
        dbVersion: 0,
        changes: [],
      }),
      pollIntervalMs: 60_000,
      projectId: "project-1",
      sessionService: {
        list: () => [session],
        get: (id: string) => (id === sessionId ? session : null),
        readTranscriptTail: async () => "",
      },
      agentChatService: {
        subscribeToEvents: vi.fn((callback: (event: AgentChatEventEnvelope) => void) => {
          chatEventEmitter.current = callback;
          return () => {};
        }),
        getChatEventHistory: vi.fn().mockReturnValue({
          sessionId,
          events: [],
          truncated: false,
          transcriptTruncated: false,
          windowTruncated: false,
          sessionFound: true,
        }),
        getSessionSummary: vi.fn().mockResolvedValue({ status: "active" }),
      },
      sharedListener: listener,
    });
    const progress = (sequence: number, summary: string): AgentChatEventEnvelope => ({
      sessionId,
      timestamp: `2026-09-20T10:00:0${sequence}.000Z`,
      sequence,
      event: {
        type: "subagent_progress",
        taskId: "agent-1",
        agentId: "agent-1",
        summary,
      },
    } as AgentChatEventEnvelope);
    const emitChatEvent = (event: AgentChatEventEnvelope): void => {
      const callback = chatEventEmitter.current;
      if (!callback) throw new Error("chat event subscription was not installed");
      callback(event);
    };
    const chatEvents = (peerEnvelopes: ParsedSyncEnvelope[]) =>
      peerEnvelopes.filter((envelope) => envelope.type === "chat_event");

    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      hostA = createSyncHostService(
        makeArgs() as unknown as Parameters<typeof createSyncHostService>[0],
      );
      const port = await hostA.waitUntilListening();
      peer = await connectPeer(port, hostA.getBootstrapToken(), "ios-chat-handoff", {
        capabilities: [SYNC_MOBILE_CHAT_SLIM_CAPABILITY],
      });
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "chat-handoff-subscribe",
        payload: { sessionId },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "chat-handoff-subscribe");

      // The first progress for an agent goes straight out and opens the
      // window; the second is held inside it.
      emitChatEvent(progress(1, "first"));
      await waitForValue(
        () => (chatEvents(peer!.envelopes).length === 1 ? true : undefined),
        "first progress on the wire",
      );
      emitChatEvent(progress(2, "second"));
      expect(chatEvents(peer.envelopes)).toHaveLength(1);

      // Handoff. The held entry has to leave before the cursor does.
      await hostA.dispose();
      hostA = null;

      const flushed = await waitForValue(
        () => chatEvents(peer!.envelopes)[1],
        "held progress flushed by the handoff",
      );
      expect(flushed.payload).toMatchObject({
        event: { type: "subagent_progress", agentId: "agent-1", summary: "second" },
      });

      // And the cursor it exported still covers both, so the adopted host
      // does not replay them onto the same socket.
      hostB = createSyncHostService(
        makeArgs() as unknown as Parameters<typeof createSyncHostService>[0],
      );
      expect(await hostB.waitUntilListening()).toBe(port);
      await waitForValue(
        () => (hostB!.getPeerStates().length === 1 ? true : undefined),
        "adopted peer on host B",
      );
      expect(chatEvents(peer.envelopes)).toHaveLength(2);
    } finally {
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await hostA?.dispose();
      await hostB?.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("preserves an invalidation browser's cursor across a same-database handoff", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const tokenPath = path.join(projectRoot, "shared-browser-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const db = {
      siteId: "site-shared-browser-db",
      dbVersion: 1,
      changes: [makeHostChange(1, 0)],
    };
    let browser: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;

    try {
      const port = await listener.ensureListening([0]);
      hostA = createSyncHostService({
        ...createHandoffHostArgs(projectRoot, tokenPath, db),
        sharedListener: listener,
        pollIntervalMs: 25,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostA.waitUntilListening();
      browser = await connectPeer(port, hostA.getBootstrapToken(), "browser-handoff-peer", {
        platform: "macOS",
        deviceType: "browser",
        capabilities: [
          SYNC_INVALIDATION_ONLY_V1_CAPABILITY,
          SYNC_COMPACT_INVALIDATION_V1_CAPABILITY,
        ],
      });

      expect(hostA.getPeerStates()).toEqual([
        expect.objectContaining({
          deviceId: "browser-handoff-peer",
          syncLag: 0,
        }),
      ]);
      expect(browser.envelopes.some((envelope) =>
        envelope.type === "changeset_batch" || envelope.type === "invalidation_batch"
      )).toBe(false);

      await hostA.dispose();
      hostA = null;
      const envelopeCountAfterDeposit = browser.envelopes.length;

      // This write lands after the old owner deposits the live socket but
      // before the new owner adopts it. The deposited cursor is the only safe
      // boundary for a same-DB invalidation-only browser.
      db.dbVersion = 2;
      db.changes.push(makeHostChange(2, 1));
      hostB = createSyncHostService({
        ...createHandoffHostArgs(projectRoot, tokenPath, db),
        sharedListener: listener,
        pollIntervalMs: 25,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostB.waitUntilListening();

      const postHandoffBatch = await waitForValue(
        () => browser?.envelopes
          .slice(envelopeCountAfterDeposit)
          .find((envelope) => envelope.type === "invalidation_batch"),
        "same-DB post-handoff browser invalidation",
      );
      expect(postHandoffBatch.payload as SyncInvalidationBatchPayload).toEqual({
        fromDbVersion: 1,
        toDbVersion: 2,
        tables: ["kv"],
        fullRefresh: false,
      });
      expect(browser.closeEvents).toEqual([]);
      expect(browser.ws.readyState).toBe(WebSocket.OPEN);
      expect(hostB.getPeerStates()).toEqual([
        expect.objectContaining({
          deviceId: "browser-handoff-peer",
        }),
      ]);
    } finally {
      browser?.ws.close();
      await hostA?.dispose();
      await hostB?.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("names the new database before anything else when a socket moves to another project", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "shared-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const dbA = { siteId: "site-a", dbVersion: 3, changes: [makeHostChange(3, 0)] };
    const dbB = { siteId: "site-b", dbVersion: 50, changes: [makeHostChange(44, 1), makeHostChange(50, 2)] };
    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    const phones: Array<Awaited<ReturnType<typeof connectPeer>>> = [];
    const personalTranscriptPath = path.join(rootA.projectRoot, "personal.chat.jsonl");
    fs.writeFileSync(personalTranscriptPath, "", "utf8");
    const hostArgs = (root: string, projectId: string, db: typeof dbA) => {
      const base = createHandoffHostArgs(root, tokenPath, db);
      return {
        ...base,
        projectId,
        sharedListener: listener,
        pollIntervalMs: 25,
        personalChatScope: {
          call: vi.fn(),
          streamEvents: vi.fn(),
          transcriptPath: async () => personalTranscriptPath,
          isTurnActive: async () => false,
        },
        // This host's record: it delivered up to 45 of its database before.
        db: { ...base.db, run: () => {}, get: () => ({ db_version: 45 }) },
      };
    };
    const startHostB = async () => {
      await hostA!.dispose();
      hostA = null;
      hostB = createSyncHostService(
        hostArgs(rootB.projectRoot, "project-b", dbB) as unknown as Parameters<typeof createSyncHostService>[0],
      );
      await hostB.waitUntilListening();
    };
    const completeProjectConnection = vi.fn(async (request: { projectId?: string | null }) => {
      if (request.projectId === "project-b") await startHostB();
    });

    try {
      const port = await listener.ensureListening([0]);
      hostA = createSyncHostService({
        ...hostArgs(rootA.projectRoot, "project-a", dbA),
        projectCatalogProvider: {
          listProjects: async () => ({ projects: [] }),
          prepareProjectConnection: async () => ({ ok: true, connection: null }),
          completeProjectConnection,
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostA.waitUntilListening();
      const token = hostA.getBootstrapToken();
      const capabilities = [SYNC_PROJECT_SWITCH_IN_PLACE_CAPABILITY];
      const phone = await connectPeer(port, token, "switching-phone", { capabilities, dbVersionBySite: { "site-a": 0 } });
      const bystander = await connectPeer(port, token, "bystander-phone", { capabilities });
      const oldPhone = await connectPeer(port, token, "old-phone");
      phones.push(phone, bystander, oldPhone);
      expect((phone.envelopes.find((envelope) => envelope.type === "hello_ok")?.payload as SyncHelloOkPayload)
        .features.projectSwitchInPlaceV1).toBe(true);
      const batchA = await waitForValue(
        () => phone.envelopes.find((envelope) => envelope.type === "changeset_batch"),
        "batch from host A",
      );
      expect((batchA.payload as SyncChangesetBatchPayload).serverDbSiteId).toBe("site-a");

      const requestSwitch = (projectId: string, requestId: string) => phone.ws.send(encodeSyncEnvelope({
        type: "project_switch_request",
        requestId,
        payload: { projectId, dbVersionBySite: { "site-a": 3, "site-b": 48 } },
      }));

      // No other host takes the socket: this one answers for itself.
      requestSwitch("project-a", "switch-a");
      const unchanged = await waitForEnvelope(phone.envelopes, "project_host_changed", "switch-a");
      expect(unchanged.payload).toMatchObject({ projectId: "project-a", serverDbSiteId: "site-a" });

      const chatOnPhone = { sessionId: "personal-chat", chatScope: "personal" };
      phone.ws.send(encodeSyncEnvelope({ type: "chat_subscribe", requestId: "chat", payload: chatOnPhone }));
      await waitForEnvelope(phone.envelopes, "chat_subscribe", "chat");
      requestSwitch("project-b", "switch-b");

      for (const peer of phones) {
        await waitForValue(
          () => peer.envelopes.find((envelope) =>
            envelope.type === "changeset_batch"
            && (envelope.payload as SyncChangesetBatchPayload).serverDbSiteId === "site-b"),
          "batch from host B",
        );
      }
      for (const peer of [phone, bystander]) {
        const changedAt = peer.envelopes.findIndex((envelope) =>
          envelope.type === "project_host_changed"
          && (envelope.payload as SyncProjectHostChangedPayload).projectId === "project-b");
        expect(peer.envelopes[changedAt]?.payload).toMatchObject({
          projectId: "project-b",
          rootPath: rootB.projectRoot,
          serverDbSiteId: "site-b",
          serverDbVersion: 50,
          // Same build, same commands: the list is not sent again.
          features: { projectSwitchInPlaceV1: true, commandRouting: { actionsUnchanged: true } },
        });
        const batches = peer.envelopes.map((envelope, index) => ({ envelope, index }))
          .filter(({ envelope }) => envelope.type === "changeset_batch");
        for (const { envelope, index } of batches) {
          expect((envelope.payload as SyncChangesetBatchPayload).serverDbSiteId)
            .toBe(index < changedAt ? "site-a" : "site-b");
        }
      }
      // Host B restores the chat subscription, and only after naming itself.
      const order = phone.envelopes.flatMap((envelope) => {
        if (envelope.type === "project_host_changed" && !envelope.requestId) return ["changed"];
        return envelope.type === "chat_subscribe" && !envelope.requestId ? ["chat"] : [];
      });
      expect(order).toEqual(["changed", "chat"]);
      const firstFromB = phone.envelopes.find((envelope) =>
        envelope.type === "changeset_batch"
        && (envelope.payload as SyncChangesetBatchPayload).serverDbSiteId === "site-b");
      // The request's cursor (48), not the hello's (none, so 0), held to the
      // host's own delivery record (45).
      expect((firstFromB?.payload as SyncChangesetBatchPayload).fromDbVersion).toBe(45);
      expect(oldPhone.envelopes.some((envelope) => envelope.type === "project_host_changed")).toBe(false);
      for (const peer of phones) expect(peer.closeEvents).toEqual([]);
    } finally {
      for (const peer of phones) peer.ws.close();
      await hostA?.dispose();
      await (hostB as ReturnType<typeof createSyncHostService> | null)?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("keeps personal and project chat subscriptions across handoff without restoring foreign quick looks", async () => {
    const rootA = createTempProjectRoot();
    const rootB = createTempProjectRoot();
    const tokenPath = path.join(rootA.projectRoot, "shared-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const personalTranscriptPath = path.join(rootA.projectRoot, "personal.chat.jsonl");
    const projectTranscriptPath = path.join(rootA.projectRoot, "project.chat.jsonl");
    const foreignTranscriptPath = path.join(rootA.projectRoot, "foreign.chat.jsonl");
    const collidingLocalTranscriptPath = path.join(rootB.projectRoot, "foreign.chat.jsonl");
    for (const transcriptPath of [
      personalTranscriptPath,
      projectTranscriptPath,
      foreignTranscriptPath,
      collidingLocalTranscriptPath,
    ]) {
      fs.writeFileSync(transcriptPath, "", "utf8");
    }
    const personalChatScope = {
      call: vi.fn(),
      streamEvents: vi.fn(),
      transcriptPath: vi.fn(async (sessionId: string) =>
        sessionId === "personal-chat" ? personalTranscriptPath : null
      ),
      isTurnActive: vi.fn(async () => false),
    };
    let client: WebSocket | null = null;
    let rosterPeer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let hostA: ReturnType<typeof createSyncHostService> | null = null;
    let hostB: ReturnType<typeof createSyncHostService> | null = null;
    try {
      const port = await listener.ensureListening([0]);
      const hostAArgs = createHandoffHostArgs(rootA.projectRoot, tokenPath, {
        siteId: "site-a",
        dbVersion: 0,
        changes: [],
      });
      hostA = createSyncHostService({
        ...hostAArgs,
        projectId: "project-a",
        pollIntervalMs: 100,
        sharedListener: listener,
        personalChatScope,
        sessionService: {
          ...hostAArgs.sessionService,
          get: (sessionId: string) => sessionId === "project-chat"
            ? { id: sessionId, transcriptPath: projectTranscriptPath }
            : null,
        },
        foreignChatProvider: {
          resolveTranscriptPath: ({ projectId, sessionId }: { projectId?: string | null; sessionId: string }) =>
            projectId === "foreign-project" && sessionId === "foreign-chat"
              ? foreignTranscriptPath
              : null,
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostA.waitUntilListening();

      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes, closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      sendHello(client, hostA.getBootstrapToken());
      await waitForValue(
        () => envelopes.find((envelope) => envelope.type === "hello_ok"),
        "hello_ok from host A",
      );
      rosterPeer = await connectPeer(port, hostA.getBootstrapToken(), "roster-phone", {
        syncRole: "roster",
      });

      client.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "personal-subscribe",
        payload: { sessionId: "personal-chat", chatScope: "personal" },
      }));
      client.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "project-subscribe",
        payload: { sessionId: "project-chat" },
      }));
      client.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "foreign-subscribe",
        payload: { sessionId: "foreign-chat", projectId: "foreign-project" },
      }));
      await Promise.all([
        waitForEnvelope(envelopes, "chat_subscribe", "personal-subscribe"),
        waitForEnvelope(envelopes, "chat_subscribe", "project-subscribe"),
        waitForEnvelope(envelopes, "chat_subscribe", "foreign-subscribe"),
      ]);

      const beforeHandoffEvent: AgentChatEventEnvelope = {
        sessionId: "personal-chat",
        timestamp: "2026-07-09T11:59:00.000Z",
        sequence: 40,
        event: { type: "text", text: "personal update before handoff" },
      };
      fs.appendFileSync(personalTranscriptPath, `${JSON.stringify(beforeHandoffEvent)}\n`, "utf8");
      const beforeHandoffStreamed = await waitForValue(
        () => envelopes.find((envelope) => {
          if (envelope.type !== "chat_event") return false;
          const payload = envelope.payload as AgentChatEventEnvelope & { event: { text?: string } };
          return payload.sessionId === "personal-chat"
            && payload.event.text === "personal update before handoff";
        }),
        "personal chat event before handoff",
      );
      expect(beforeHandoffStreamed.payload).toMatchObject({ seq: 40 });

      await hostA.dispose();
      hostA = null;
      const envelopeCountAfterDispose = envelopes.length;
      const hostBArgs = createHandoffHostArgs(rootB.projectRoot, tokenPath, {
        siteId: "site-b",
        dbVersion: 0,
        changes: [],
      });
      hostB = createSyncHostService({
        ...hostBArgs,
        projectId: "project-b",
        pollIntervalMs: 100,
        sharedListener: listener,
        personalChatScope,
        sessionService: {
          ...hostBArgs.sessionService,
          get: (sessionId: string) => {
            if (sessionId === "project-chat") return { id: sessionId, transcriptPath: projectTranscriptPath };
            if (sessionId === "foreign-chat") return { id: sessionId, transcriptPath: collidingLocalTranscriptPath };
            return null;
          },
        },
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await hostB.waitUntilListening();

      const rosterClosed = await waitForValue(
        () => rosterPeer?.closeEvents[0],
        "roster peer closed at project handoff",
      );
      expect(rosterClosed).toMatchObject({
        code: 4002,
        reason: "Sync host changed projects",
      });

      const handedOffEnvelopes = () => envelopes.slice(envelopeCountAfterDispose);
      await waitForValue(
        () => handedOffEnvelopes().find((envelope) =>
          envelope.type === "chat_subscribe"
          && (envelope.payload as { sessionId?: string }).sessionId === "personal-chat"
        ),
        "personal chat handoff subscription",
      );
      await waitForValue(
        () => handedOffEnvelopes().find((envelope) =>
          envelope.type === "chat_subscribe"
          && (envelope.payload as { sessionId?: string }).sessionId === "project-chat"
        ),
        "project chat handoff subscription",
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(handedOffEnvelopes().some((envelope) =>
        envelope.type === "chat_subscribe"
        && (envelope.payload as { sessionId?: string }).sessionId === "foreign-chat"
      )).toBe(false);

      const personalEvent: AgentChatEventEnvelope = {
        sessionId: "personal-chat",
        timestamp: "2026-07-09T12:00:00.000Z",
        // Simulate a rehydrated legacy source that restarted its own counter.
        // The sync host's carried high-water still owns the wire identity.
        sequence: 1,
        event: { type: "text", text: "personal update after handoff" },
      };
      fs.appendFileSync(personalTranscriptPath, `${JSON.stringify(personalEvent)}\n`, "utf8");
      const streamed = await waitForValue(
        () => handedOffEnvelopes().find((envelope) =>
          envelope.type === "chat_event"
          && (envelope.payload as AgentChatEventEnvelope).sessionId === "personal-chat"
        ),
        "personal chat event after handoff",
      );
      expect(streamed.payload).toMatchObject({
        sessionId: "personal-chat",
        seq: 41,
        event: { type: "text", text: "personal update after handoff" },
      });
      expect(closeEvents).toEqual([]);
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await hostA?.dispose();
      await hostB?.dispose();
      await listener.close();
      rootA.cleanup();
      rootB.cleanup();
    }
  });

  it("parks a connection that arrives while no host owns the listener and replays its hello to the next host", async () => {
    const root = createTempProjectRoot();
    const tokenPath = path.join(root.projectRoot, "shared-bootstrap-token");
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    let client: WebSocket | null = null;
    let host: ReturnType<typeof createSyncHostService> | null = null;
    try {
      const port = await listener.ensureListening([0]);
      // No host service attached yet: the socket is parked and its frames buffered.
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { envelopes, closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      const hostArgs = createHandoffHostArgs(root.projectRoot, tokenPath, {
        siteId: "site-a",
        dbVersion: 0,
        changes: [],
      });
      // The bootstrap token file is created by the host; pre-create it via a
      // throwaway self-owned host so the parked hello can carry a valid token.
      const tokenSeedHost = createSyncHostService({
        ...hostArgs,
        port: 0,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      const token = tokenSeedHost.getBootstrapToken();
      await tokenSeedHost.dispose();
      sendHello(client, token);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(envelopes).toEqual([]);

      host = createSyncHostService({
        ...hostArgs,
        sharedListener: listener,
      } as unknown as Parameters<typeof createSyncHostService>[0]);
      await host.waitUntilListening();
      await waitForValue(
        () => envelopes.find((envelope) => envelope.type === "hello_ok"),
        "hello_ok replayed after adoption",
      );
      expect(closeEvents).toEqual([]);
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await host?.dispose();
      await listener.close();
      root.cleanup();
    }
  });

  it("parks new connections during handler handoff instead of dispatching them to the fallback handler", async () => {
    // The grace is also the handoff window, timed from the detach: it must
    // outlast a slow runner's connect, which this test does not time.
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1", parkedPeerGraceMs: 30_000 });
    const fallbackHandler = vi.fn((connection: { ws: WebSocket }) => {
      connection.ws.close(4010, "Fallback claimed socket");
    });
    const primaryHandler = vi.fn((connection: { ws: WebSocket }) => {
      connection.ws.close(4011, "Primary claimed socket");
    });
    let client: WebSocket | null = null;

    try {
      const port = await listener.ensureListening([0]);
      const detachPrimary = listener.setConnectionHandler(primaryHandler);
      listener.setFallbackConnectionHandler(fallbackHandler);
      detachPrimary();

      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      client.send("hello-during-handoff");
      // Frames arrive in order, so the pong comes back only after the server
      // has handled the message before it.
      const pong = new Promise<void>((resolve) => client!.once("pong", () => resolve()));
      client.ping();
      await pong;

      expect(primaryHandler).not.toHaveBeenCalled();
      expect(fallbackHandler).not.toHaveBeenCalled();
      const parkedPeers = [...listener.takePeers()];
      expect(parkedPeers).toHaveLength(1);
      expect(parkedPeers[0]?.bufferedMessages).toHaveLength(1);
      expect(wsDataToText(parkedPeers[0]!.bufferedMessages![0]!.data)).toBe("hello-during-handoff");
      expect(closeEvents).toEqual([]);
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await listener.close();
    }
  });

  it("closes parked peers with 4002 when no host adopts them in time", async () => {
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1", parkedPeerGraceMs: 150 });
    let client: WebSocket | null = null;
    try {
      const port = await listener.ensureListening([0]);
      expect(await listener.ensureListening([0])).toBe(port);
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      const closeEvent = await waitForValue(
        () => closeEvents[0],
        "grace-period close",
      );
      expect(closeEvent.code).toBe(4002);
      expect(closeEvent.reason).toBe("Sync host changed projects");
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await listener.close();
    }
  });

  it("closes parked peers when buffered handoff frames exceed the byte budget", async () => {
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1", parkedPeerGraceMs: 500 });
    const logger = createDiscoveryLogger();
    const loggedListener = createSharedSyncListener({
      logger,
      bindHost: "127.0.0.1",
      parkedPeerGraceMs: 500,
    });
    let client: WebSocket | null = null;
    try {
      await listener.close();
      const port = await loggedListener.ensureListening([0]);
      client = new WebSocket(`ws://127.0.0.1:${port}`);
      const { closeEvents } = trackClientEnvelopes(client);
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });
      client.send(Buffer.alloc(600 * 1024, "x"));

      const closeEvent = await waitForValue(
        () => closeEvents[0],
        "parked byte-budget close",
      );
      expect(closeEvent.code).toBe(4002);
      expect(closeEvent.reason).toBe("Sync host handoff buffer exceeded");
      expect(logger.warn).toHaveBeenCalledWith(
        "sync_listener.parked_peer_buffer_overflow",
        expect.objectContaining({ nextMessageBytes: 600 * 1024 }),
      );
    } finally {
      try {
        client?.close();
      } catch {
        // ignore
      }
      await loggedListener.close();
    }
  });
});

describe("shared listener waitUntilListening loopback verdict", () => {
  beforeEach(() => {
    publishMock.mockReset();
    spawnMock.mockReset();
    bonjourDestroyMock.mockReset();
    bonjourConstructorMock.mockReset();
    spawnMock.mockImplementation(() => ({ kill: vi.fn(), once: vi.fn(), unref: vi.fn() }));
    bonjourConstructorMock.mockImplementation(() => ({
      publish: publishMock,
      destroy: bonjourDestroyMock,
    }));
    publishMock.mockImplementation(() => ({ on: vi.fn(), stop: vi.fn() }));
  });

  // A program holding 127.0.0.1:<port> costs only the Tailscale route (Serve
  // forwards to loopback). Relay pipes arrive in process and LAN reaches the
  // wildcard bind, so the host keeps hosting; refusing to host here once took
  // every route down at once.
  it("keeps hosting through a post-bind loopback shadow and records it", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    let probeOk = true;
    const loopbackProbe = vi.fn(async (
      port: number,
      expectedNonce: string,
    ): Promise<SyncLoopbackProbeResult> => probeOk
      ? {
          ok: true,
          port,
          statusCode: 426,
          statusMessage: "Upgrade Required",
          markerValue: expectedNonce,
          checkedAt: new Date().toISOString(),
          reason: null,
        }
      : {
          ok: false,
          port,
          statusCode: 426,
          statusMessage: "Upgrade Required",
          markerValue: "post-bind-shadow",
          checkedAt: new Date().toISOString(),
          reason: "post-bind shadow presented a different loopback identity",
        });
    const listener = createSharedSyncListener({
      bindHost: "127.0.0.1",
      loopbackProbe,
      inspectPort: (port) => ({ port, holders: [] }),
    });
    const boundPort = await listener.ensureListening([0]);
    const bindProbeCalls = loopbackProbe.mock.calls.length;
    probeOk = false;
    const host = createSyncHostService({
      ...createHostArgs(projectRoot, [createDiscoveryProject({ id: "project-1" })]),
      sharedListener: listener,
    } as unknown as Parameters<typeof createSyncHostService>[0]);

    try {
      await expect(host.waitUntilListening()).resolves.toBe(boundPort);
      expect(loopbackProbe.mock.calls.length).toBeGreaterThan(bindProbeCalls);
      expect(host.getLoopbackValidationStatus()).toMatchObject({
        port: boundPort,
        loopbackAdeValidated: false,
        reason: expect.stringMatching(/post-bind shadow/),
      });
    } finally {
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });
});

describe("sync host reliability guards", () => {
  beforeEach(resetSyncHostMocks);

  function createReliabilityHost(
    projectRoot: string,
    overrides: Partial<Parameters<typeof createSyncHostService>[0]> = {},
  ) {
    const project = createDiscoveryProject({
      id: "project-1",
      rootPath: projectRoot,
      isOpen: true,
    });
    const base = createHostArgs(projectRoot, [project]);
    return createSyncHostService({
      ...base,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-reliability",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      ...overrides,
    } as unknown as Parameters<typeof createSyncHostService>[0]);
  }

  it("completes a prepared project switch even when result delivery fails", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const project = createDiscoveryProject({
      id: "project-1",
      rootPath: projectRoot,
      isOpen: true,
    });
    const completeProjectConnection = vi.fn(async () => {});
    const host = createReliabilityHost(projectRoot, {
      projectCatalogProvider: {
        listProjects: vi.fn(async () => ({ projects: [project] })),
        prepareProjectConnection: vi.fn(async () => ({ ok: true, project, connection: null })),
        completeProjectConnection,
      },
    });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let bufferedAmountSpy: { mockRestore(): void } | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-project-switch-stall");
      bufferedAmountSpy = vi
        .spyOn(WebSocket.prototype, "bufferedAmount", "get")
        .mockReturnValue(17 * 1024 * 1024);

      peer.ws.send(encodeSyncEnvelope({
        type: "project_switch_request",
        requestId: "switch-stalled",
        payload: { projectId: "project-1" },
      }));

      await waitForValue(
        () => completeProjectConnection.mock.calls[0],
        "project switch completion after send failure",
      );
      expect(completeProjectConnection).toHaveBeenCalledWith(
        { projectId: "project-1" },
        expect.objectContaining({ ok: true }),
      );
    } finally {
      bufferedAmountSpy?.mockRestore();
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  it("closes peers instead of queueing required sends beyond the byte budget", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createReliabilityHost(projectRoot);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let bufferedAmountSpy: { mockRestore(): void } | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-required-backpressure");
      bufferedAmountSpy = vi
        .spyOn(WebSocket.prototype, "bufferedAmount", "get")
        .mockReturnValue(17 * 1024 * 1024);

      peer.ws.send(encodeSyncEnvelope({
        type: "file_request",
        requestId: "required-backpressure",
        payload: { action: "listWorkspaces", args: {} },
      }));

      const closeEvent = await waitForValue(
        () => peer?.closeEvents[0],
        "required-send backpressure close",
      );
      expect(closeEvent.code).toBe(4001);
      expect(closeEvent.reason).toBe("Required sync response backpressured");
    } finally {
      bufferedAmountSpy?.mockRestore();
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
	  });

  it("closes peers instead of dropping project catalog chunks under backpressure", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const host = createReliabilityHost(projectRoot);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let bufferedAmountSpy: { mockRestore(): void } | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-catalog-backpressure");
      bufferedAmountSpy = vi
        .spyOn(WebSocket.prototype, "bufferedAmount", "get")
        .mockReturnValue(17 * 1024 * 1024);

      peer.ws.send(encodeSyncEnvelope({
        type: "project_catalog_request",
        requestId: "catalog-backpressure",
        payload: {},
      }));

      const closeEvent = await waitForValue(
        () => peer?.closeEvents[0],
        "project catalog required-send backpressure close",
      );
      expect(closeEvent.code).toBe(4001);
      expect(closeEvent.reason).toBe("Required sync response backpressured");
    } finally {
      bufferedAmountSpy?.mockRestore();
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  // ADE-123: a write past its budget used to close the socket (4002), failing
  // every other request on it while the write went on. Now the socket stays,
  // the requests behind it are answered, and the write's real outcome reaches
  // the original request, a resend on the same socket and one from a
  // replacement connection, exactly once.
  it("keeps a slow write's socket open, answers its neighbours, and completes it exactly once", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const logger = createDiscoveryLogger();
    let releaseSendMessage!: () => void;
    const sendMessageGate = new Promise<void>((resolve) => { releaseSendMessage = resolve; });
    const sendMessage = vi.fn(async () => { await sendMessageGate; });
    const host = createReliabilityHost(projectRoot, {
      logger,
      messageTimeoutMs: 100,
      agentChatService: {
        sendMessage,
        subscribeToEvents: vi.fn(() => vi.fn()),
      } as unknown as Parameters<typeof createSyncHostService>[0]["agentChatService"],
    });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let replacement: Awaited<ReturnType<typeof connectPeer>> | null = null;
    const sendCommand = (client: Awaited<ReturnType<typeof connectPeer>>, requestId: string): void => {
      client.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId,
        projectId: "project-1",
        payload: {
          commandId: "hung-command",
          action: "chat.send",
          projectId: "project-1",
          args: {
            sessionId: "session-1",
            text: "hello",
          },
        },
      }));
    };
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "desktop-timeout");

      sendCommand(peer, "hung-command");
      await waitForEnvelope(peer.envelopes, "command_ack", "hung-command");

      peer.ws.send(encodeSyncEnvelope({
        type: "project_catalog_request",
        requestId: "catalog-after-timeout",
        payload: {},
      }));

      // The request behind the slow write is answered once the write's queue hold ends.
      await waitForValue(
        () => peer?.envelopes.find((envelope) => envelope.requestId === "catalog-after-timeout"),
        "catalog answered behind a slow write",
      );
      await waitForValue(
        () => logger.info.mock.calls.find(([event]) => event === "sync_host.command_still_running") ?? null,
        "command past its budget",
      );
      expect(logger.info).toHaveBeenCalledWith("sync_host.command_still_running", expect.objectContaining({
        action: "chat.send",
      }));
      expect(logger.warn).not.toHaveBeenCalledWith("sync_host.command_timed_out", expect.anything());
      // A write past its budget is not failed: no error result, no close.
      expect(peer.envelopes.some((envelope) => envelope.type === "command_result" && envelope.requestId === "hung-command")).toBe(false);
      expect(peer.closeEvents).toEqual([]);

      // A resend on the same socket joins the running write.
      sendCommand(peer, "hung-command-same-socket");
      await waitForEnvelope(peer.envelopes, "command_ack", "hung-command-same-socket");
      expect(sendMessage).toHaveBeenCalledTimes(1);
      releaseSendMessage();
      for (const requestId of ["hung-command", "hung-command-same-socket"]) {
        await expect(waitForEnvelope(peer.envelopes, "command_result", requestId)).resolves.toMatchObject({
          payload: { commandId: "hung-command", ok: true, result: { ok: true } },
        });
      }
      expect(peer.closeEvents).toEqual([]);

      // A phone that reconnected (a replacement connection of the same device) gets the outcome replayed.
      replacement = await connectPeer(port, host.getBootstrapToken(), "desktop-timeout");
      sendCommand(replacement, "hung-command-retry");
      await expect(waitForEnvelope(
        replacement.envelopes,
        "command_result",
        "hung-command-retry",
      )).resolves.toMatchObject({
        payload: {
          commandId: "hung-command",
          ok: true,
          result: { ok: true },
        },
      });

      sendCommand(replacement, "hung-command-replay");
      await waitForEnvelope(replacement.envelopes, "command_ack", "hung-command-replay");
      await expect(waitForEnvelope(
        replacement.envelopes,
        "command_result",
        "hung-command-replay",
      )).resolves.toMatchObject({ payload: { commandId: "hung-command", ok: true } });
      expect(sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      releaseSendMessage();
      try {
        peer?.ws.close();
        replacement?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });

  // Real sockets with the host's timers on fake time: a client message still
  // arrives as I/O, so it is waited for on the socket and the host is given a
  // few real turns of the event loop to handle it.
  const FAKE_HOST_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] };
  const hostTurns = async (): Promise<void> => {
    for (let i = 0; i < 30; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const envelopeOn = (
    client: { ws: WebSocket; envelopes: ParsedSyncEnvelope[] },
    type: string,
    requestId: string,
  ): Promise<ParsedSyncEnvelope> => new Promise((resolve) => {
    const find = (): boolean => {
      const match = client.envelopes.find((envelope) => envelope.type === type && envelope.requestId === requestId);
      if (!match) return false;
      client.ws.off("message", find);
      resolve(match);
      return true;
    };
    if (!find()) client.ws.on("message", find);
  });
  const sendChat = (client: { ws: WebSocket }, requestId: string, text: string): void => {
    client.ws.send(encodeSyncEnvelope({
      type: "command",
      requestId,
      projectId: "project-1",
      payload: { commandId: requestId, action: "chat.send", projectId: "project-1", args: { sessionId: "session-1", text } },
    }));
  };

  // A peer's writes run in order inside their budget: a write that takes 20 s
  // (a commit with slow hooks) holds the next one (a push) until it lands. At
  // its budget a write releases the queue and is still answered once, with its
  // real outcome, when it lands.
  it("runs one peer's writes in order inside their budget and releases the queue only at the budget", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const logger = createDiscoveryLogger();
    const gates = new Map<string, () => void>();
    const started: string[] = [];
    const sendMessage = vi.fn((args: { text?: string }) => {
      const text = String(args?.text ?? "");
      started.push(text);
      if (text === "second") return Promise.resolve();
      return new Promise<void>((resolve) => gates.set(text, resolve));
    });
    const host = createReliabilityHost(projectRoot, {
      logger,
      messageTimeoutMs: 60_000,
      agentChatService: {
        sendMessage,
        subscribeToEvents: vi.fn(() => vi.fn()),
      } as unknown as Parameters<typeof createSyncHostService>[0]["agentChatService"],
    });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      peer = await connectPeer(await host.waitUntilListening(), host.getBootstrapToken(), "desktop-write-order");
      vi.useFakeTimers(FAKE_HOST_TIMERS);

      sendChat(peer, "w1", "first");
      await envelopeOn(peer, "command_ack", "w1");
      sendChat(peer, "w2", "second");
      await hostTurns();
      await vi.advanceTimersByTimeAsync(20_000);
      await hostTurns();
      // Inside the first write's budget the second has not started.
      expect(started).toEqual(["first"]);
      gates.get("first")!();
      await envelopeOn(peer, "command_result", "w1");
      await envelopeOn(peer, "command_result", "w2");
      expect(started).toEqual(["first", "second"]);
      const resultOrder = peer.envelopes.filter((envelope) => envelope.type === "command_result").map((envelope) => envelope.requestId);
      expect(resultOrder).toEqual(["w1", "w2"]);

      // A write past its budget: the request behind it waits for the budget, then goes on.
      sendChat(peer, "w3", "slow");
      await envelopeOn(peer, "command_ack", "w3");
      peer.ws.send(encodeSyncEnvelope({ type: "project_catalog_request", requestId: "catalog-behind-slow", payload: {} }));
      await hostTurns();
      await vi.advanceTimersByTimeAsync(30_000);
      await hostTurns();
      expect(peer.envelopes.some((envelope) => envelope.requestId === "catalog-behind-slow")).toBe(false);
      await vi.advanceTimersByTimeAsync(31_000);
      await envelopeOn(peer, "project_catalog", "catalog-behind-slow");
      expect(logger.info).toHaveBeenCalledWith("sync_host.command_still_running", expect.objectContaining({ action: "chat.send" }));
      expect(peer.envelopes.some((envelope) => envelope.type === "command_result" && envelope.requestId === "w3")).toBe(false);
      gates.get("slow")!();
      await expect(envelopeOn(peer, "command_result", "w3")).resolves.toMatchObject({ payload: { commandId: "w3", ok: true } });
      await hostTurns();
      expect(peer.envelopes.filter((envelope) => envelope.type === "command_result" && envelope.requestId === "w3")).toHaveLength(1);
      expect(peer.closeEvents).toEqual([]);
    } finally {
      vi.useRealTimers();
      for (const release of gates.values()) release();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  // Behind a commit with slow hooks, a call's heartbeat came too late and the
  // brain ended a healthy call. Only the queue is under test: this peer is not
  // the person's paired phone, so the voice commands themselves are refused.
  it("answers a voice call's commands while a slow write from the same peer runs", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    let release: () => void = () => {};
    const host = createReliabilityHost(projectRoot, {
      agentChatService: {
        sendMessage: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
        subscribeToEvents: vi.fn(() => vi.fn()),
      } as unknown as Parameters<typeof createSyncHostService>[0]["agentChatService"],
    });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      peer = await connectPeer(await host.waitUntilListening(), host.getBootstrapToken(), "voice-queue");
      const command = (requestId: string, action: string, args: Record<string, unknown>) => peer!.ws.send(encodeSyncEnvelope({
        type: "command", requestId, projectId: "project-1", payload: { commandId: requestId, action, projectId: "project-1", args },
      }));
      sendChat(peer, "slow", "commit");
      await envelopeOn(peer, "command_ack", "slow");
      command("other", "bots.call", { botId: "b", method: "getState" });
      command("sync", "chat.syncGeminiVoiceState", { sessionId: "session-1", token: "t" });
      command("stop", "chat.stopCodexRealtime", { sessionId: "session-1", token: "t" });
      command("scout", "bots.call", { botId: "b", method: "chat.executeGeminiVoiceTool" });
      await Promise.all(["sync", "stop", "scout"].map((id) => envelopeOn(peer!, "command_result", id)));
      expect(peer.envelopes.some((envelope) => envelope.requestId === "other")).toBe(false);
      release();
      await envelopeOn(peer, "command_result", "other");
    } finally {
      release();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("aborts an opt-in remote command executor when its peer closes", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    let markAborted!: () => void;
    const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
    const execute = vi.fn((
      _payload: SyncCommandPayload,
      context?: { signal?: AbortSignal },
    ): Promise<unknown> => new Promise((_resolve, reject) => {
      const onAbort = () => {
        markAborted();
        reject(context?.signal?.reason ?? new Error("aborted"));
      };
      if (context?.signal?.aborted) onAbort();
      else context?.signal?.addEventListener("abort", onAbort, { once: true });
    }));
    const host = createReliabilityHost(projectRoot, {
      messageTimeoutMs: 5_000,
      remoteCommandExecutor: { execute },
    });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      peer = await connectPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-command-close-abort",
      );
      peer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "close-abort",
        projectId: "project-2",
        payload: {
          commandId: "close-abort",
          action: "lanes.list",
          projectId: "project-2",
          args: {},
        },
      }));
      await waitForEnvelope(peer.envelopes, "command_ack", "close-abort");
      peer.ws.close();
      await aborted;
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("routes desktop acknowledgements across project handoff without blocking behind commands or leaking across peers", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const receivedAcks: Array<{ subscriptionId: string; ackId: number }> = [];
    let releaseBlockedCommand!: () => void;
    const blockedCommand = new Promise<void>((resolve) => {
      releaseBlockedCommand = resolve;
    });
    let streamConnection: string | undefined;
    const unregisters: Array<() => void> = [];
    const execute = vi.fn(async (payload: { action?: string }, context?: { macDesktopStream?: { connectionId: string; registerAckHandler?: (subId: string, handler: (ackId: number) => boolean) => () => void } }) => {
      if (payload.action === "lanes.list") {
        await blockedCommand;
        return [];
      }
      if (payload.action === "macDesktop.streamSubscribe") {
        streamConnection = context?.macDesktopStream?.connectionId;
        const unregister = context?.macDesktopStream?.registerAckHandler?.("sub-fast", (ackId) => {
          receivedAcks.push({ subscriptionId: "sub-fast", ackId });
          return true;
        });
        if (unregister) unregisters.push(unregister);
        return { ok: true, width: 1280, height: 720, codec: "avc1.640032" };
      }
      return { ok: true };
    });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const releaseConnection = vi.fn();
    const chatPath = path.join(projectRoot, "personal.chat.jsonl");
    fs.writeFileSync(chatPath, "", "utf8");
    let resumeRestore!: () => void;
    const restore = new Promise<void>((resolve) => { resumeRestore = resolve; });
    let restoring = false;
    const makeHost = (projectId: string) => createReliabilityHost(projectRoot, {
      projectId,
      sharedListener: listener,
      personalChatScope: {
        call: vi.fn(),
        streamEvents: vi.fn(),
        transcriptPath: async () => {
          if (projectId === "project-3") {
            restoring = true;
            await restore;
          }
          return chatPath;
        },
        isTurnActive: async () => false, answerCloudTierRequest: vi.fn(),
      },
      messageTimeoutMs: 5_000,
      macDesktopService: {} as never,
      macDesktopSyncStream: {
        subscribe: vi.fn(),
        unsubscribe: vi.fn(() => ({ ok: true })),
        releaseConnection,
      } as never,
      remoteCommandExecutor: { execute },
    });
    let host = makeHost("project-1");
    let ownerPeer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let otherPeer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      otherPeer = await connectPeer(port, host.getBootstrapToken(), "ios-ack-other");
      otherPeer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe", requestId: "hold", payload: { sessionId: "personal-chat", chatScope: "personal" },
      }));
      await waitForEnvelope(otherPeer.envelopes, "chat_subscribe", "hold");
      ownerPeer = await connectPeer(port, host.getBootstrapToken(), "ios-ack-owner");

      // Subscribe routed to another project (via remoteCommandExecutor) registers
      // its O(1) ACK handler directly on `ownerPeer`.
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "sub-1",
        projectId: "project-2",
        payload: {
          commandId: "sub-1",
          action: "macDesktop.streamSubscribe",
          projectId: "project-2",
          args: { laneId: "lane-1", subscriptionId: "sub-fast", acknowledgements: true },
        },
      }));
      await waitForEnvelope(ownerPeer.envelopes, "command_result", "sub-1");
      expect(unregisters).toHaveLength(1);

      // Another project takes ownership of both live sockets. The subscription
      // and its original cleanup must keep working without a new subscribe.
      await host.dispose();
      host = makeHost("project-3");
      await vi.waitFor(() => expect(restoring).toBe(true));
      // A ping is ordered after the receipt on this socket. Keep the first
      // peer's chat restore blocked until the last receipt has reached the host.
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "macDesktop.streamAck",
        payload: { subscriptionId: "sub-fast", ackId: 41 },
      }));
      const pong = new Promise<void>((resolve) => ownerPeer!.ws.once("pong", () => resolve()));
      ownerPeer.ws.ping();
      await pong;
      resumeRestore();
      expect(await host.waitUntilListening()).toBe(port);
      await vi.waitFor(() => expect(receivedAcks).toEqual([{ subscriptionId: "sub-fast", ackId: 41 }]));
      receivedAcks.length = 0;
      await vi.waitFor(() => expect(host.getPeerStates()).toHaveLength(2));
      expect(releaseConnection).not.toHaveBeenCalled();

      // Block ownerPeer's command queue with a slow command, then send a streamAck.
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "slow-cmd",
        projectId: "project-2",
        payload: { commandId: "slow-cmd", action: "lanes.list", projectId: "project-2", args: {} },
      }));
      await waitForEnvelope(ownerPeer.envelopes, "command_ack", "slow-cmd");

      // Another peer cannot spoof ACKs for ownerPeer's subscriptionId.
      otherPeer.ws.send(encodeSyncEnvelope({
        type: "macDesktop.streamAck",
        payload: { subscriptionId: "sub-fast", ackId: 1 },
      }));
      // Invalid ackIds are ignored; valid ackId from ownerPeer is delivered immediately.
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "macDesktop.streamAck",
        payload: { subscriptionId: "sub-fast", ackId: 0 },
      }));
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "macDesktop.streamAck",
        payload: { subscriptionId: "sub-fast", ackId: 42 },
      }));

      await vi.waitFor(() => {
        expect(receivedAcks).toEqual([{ subscriptionId: "sub-fast", ackId: 42 }]);
      });
      // Unregistering clears the slot cleanly so later ACKs are no-ops.
      unregisters[0]!();
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "macDesktop.streamAck",
        payload: { subscriptionId: "sub-fast", ackId: 43 },
      }));
      releaseBlockedCommand();
      await waitForEnvelope(ownerPeer.envelopes, "command_result", "slow-cmd");
      expect(receivedAcks).toEqual([{ subscriptionId: "sub-fast", ackId: 42 }]);
      // ACK envelopes never invoked remoteCommandExecutor.execute.
      expect(execute).toHaveBeenCalledTimes(2);
      ownerPeer.ws.close();
      await vi.waitFor(() => expect(releaseConnection).toHaveBeenCalledWith(streamConnection));
      expect(releaseConnection).toHaveBeenCalledTimes(1);
    } finally {
      resumeRestore();
      releaseBlockedCommand();
      ownerPeer?.ws.close();
      otherPeer?.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("routes appControl.streamAck across project handoff without blocking behind commands or leaking across peers", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const receivedAcks: Array<{ subscriptionId: string; ackId: number }> = [];
    let releaseBlockedCommand!: () => void;
    const blockedCommand = new Promise<void>((resolve) => {
      releaseBlockedCommand = resolve;
    });
    let streamConnection: string | undefined;
    const unregisters: Array<() => void> = [];
    const execute = vi.fn(async (payload: { action?: string }, context?: { appControlStream?: { connectionId: string; registerAckHandler?: (subId: string, handler: (ackId: number) => boolean) => () => void } }) => {
      if (payload.action === "lanes.list") {
        await blockedCommand;
        return [];
      }
      if (payload.action === "appControl.streamSubscribe") {
        streamConnection = context?.appControlStream?.connectionId;
        const unregister = context?.appControlStream?.registerAckHandler?.("app-sub-fast", (ackId) => {
          receivedAcks.push({ subscriptionId: "app-sub-fast", ackId });
          return true;
        });
        if (unregister) unregisters.push(unregister);
        return { ok: true, laneId: "lane-1", maxFps: 10, session: null, width: 1280, height: 800 };
      }
      return { ok: true };
    });
    const listener = createSharedSyncListener({ bindHost: "127.0.0.1" });
    const releaseConnection = vi.fn();
    const chatPath = path.join(projectRoot, "personal.chat.jsonl");
    fs.writeFileSync(chatPath, "", "utf8");
    let resumeRestore!: () => void;
    const restore = new Promise<void>((resolve) => { resumeRestore = resolve; });
    let restoring = false;
    const makeHost = (projectId: string) => createReliabilityHost(projectRoot, {
      projectId,
      sharedListener: listener,
      personalChatScope: {
        call: vi.fn(),
        streamEvents: vi.fn(),
        transcriptPath: async () => {
          if (projectId === "project-3") {
            restoring = true;
            await restore;
          }
          return chatPath;
        },
        isTurnActive: async () => false, answerCloudTierRequest: vi.fn(),
      },
      messageTimeoutMs: 5_000,
      appControlSyncStream: {
        getStatus: vi.fn(),
        inspectPoint: vi.fn(),
        input: vi.fn(),
        windows: vi.fn(),
        switchWindow: vi.fn(),
        reload: vi.fn(),
        resizeWindow: vi.fn(),
        logs: vi.fn(),
        subscribe: vi.fn(),
        unsubscribe: vi.fn(() => ({ ok: true as const })),
        acknowledge: vi.fn(() => false),
        releaseConnection,
        subscriptionCount: vi.fn(() => 0),
        dispose: vi.fn(),
      },
      remoteCommandExecutor: { execute },
    });
    let host = makeHost("project-1");
    let ownerPeer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let otherPeer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      otherPeer = await connectPeer(port, host.getBootstrapToken(), "ios-app-ack-other");
      otherPeer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe", requestId: "hold-app", payload: { sessionId: "personal-chat", chatScope: "personal" },
      }));
      await waitForEnvelope(otherPeer.envelopes, "chat_subscribe", "hold-app");
      ownerPeer = await connectPeer(port, host.getBootstrapToken(), "ios-app-ack-owner");

      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "app-sub-1",
        projectId: "project-2",
        payload: {
          commandId: "app-sub-1",
          action: "appControl.streamSubscribe",
          projectId: "project-2",
          args: { laneId: "lane-1", subscriptionId: "app-sub-fast", acknowledgements: true },
        },
      }));
      await waitForEnvelope(ownerPeer.envelopes, "command_result", "app-sub-1");
      expect(unregisters).toHaveLength(1);

      await host.dispose();
      host = makeHost("project-3");
      await vi.waitFor(() => expect(restoring).toBe(true));
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "appControl.streamAck",
        payload: { subscriptionId: "app-sub-fast", ackId: 11 },
      }));
      const pong = new Promise<void>((resolve) => ownerPeer!.ws.once("pong", () => resolve()));
      ownerPeer.ws.ping();
      await pong;
      resumeRestore();
      expect(await host.waitUntilListening()).toBe(port);
      await vi.waitFor(() => expect(receivedAcks).toEqual([{ subscriptionId: "app-sub-fast", ackId: 11 }]));
      receivedAcks.length = 0;
      await vi.waitFor(() => expect(host.getPeerStates()).toHaveLength(2));
      expect(releaseConnection).not.toHaveBeenCalled();

      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "command",
        requestId: "slow-app-cmd",
        projectId: "project-2",
        payload: { commandId: "slow-app-cmd", action: "lanes.list", projectId: "project-2", args: {} },
      }));
      await waitForEnvelope(ownerPeer.envelopes, "command_ack", "slow-app-cmd");

      // Another peer cannot spoof ACKs; invalid ackIds are ignored; valid ack arrives unblocked.
      otherPeer.ws.send(encodeSyncEnvelope({
        type: "appControl.streamAck",
        payload: { subscriptionId: "app-sub-fast", ackId: 1 },
      }));
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "appControl.streamAck",
        payload: { subscriptionId: "app-sub-fast", ackId: 0 },
      }));
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "appControl.streamAck",
        payload: { subscriptionId: "app-sub-fast", ackId: 12 },
      }));

      await vi.waitFor(() => {
        expect(receivedAcks).toEqual([{ subscriptionId: "app-sub-fast", ackId: 12 }]);
      });
      unregisters[0]!();
      ownerPeer.ws.send(encodeSyncEnvelope({
        type: "appControl.streamAck",
        payload: { subscriptionId: "app-sub-fast", ackId: 13 },
      }));
      releaseBlockedCommand();
      await waitForEnvelope(ownerPeer.envelopes, "command_result", "slow-app-cmd");
      expect(receivedAcks).toEqual([{ subscriptionId: "app-sub-fast", ackId: 12 }]);
      expect(execute).toHaveBeenCalledTimes(2);
      ownerPeer.ws.close();
      await vi.waitFor(() => expect(releaseConnection).toHaveBeenCalledWith(streamConnection));
      expect(releaseConnection).toHaveBeenCalledTimes(1);
    } finally {
      resumeRestore();
      releaseBlockedCommand();
      ownerPeer?.ws.close();
      otherPeer?.ws.close();
      await host.dispose();
      await listener.close();
      cleanup();
    }
  });

  it("keeps external workspaces and artifact/watch actions unavailable on mobile file requests", async () => {
    const readFile = vi.fn();
    const externalFileService = {
      listWorkspaces: vi.fn(() => [{ id: "external-1", kind: "external" }]),
      readFile,
    };
    await expect(runSyncFileServiceRequest(externalFileService as never, {
      action: "readFile",
      args: { workspaceId: "external-1", path: "private.txt" },
    }, { isMobile: true })).rejects.toThrow(/External local files are not available on mobile/);
    expect(readFile).not.toHaveBeenCalled();

    const localFileService = { listWorkspaces: vi.fn(() => []) };
    await expect(runSyncFileServiceRequest(localFileService as never, {
      action: "readArtifact",
      args: { uri: ".ade/artifacts/shot.png" },
    }, { isMobile: true })).rejects.toThrow(/Unsupported file action: readArtifact/);
    await expect(runSyncFileServiceRequest(localFileService as never, {
      action: "watchChanges",
      args: { workspaceId: "workspace-1" },
    }, { isMobile: true })).rejects.toThrow(/Unsupported file action: watchChanges/);
    expect(localFileService.listWorkspaces).toHaveBeenCalledTimes(1);

    // Given a project's proof reads (the brain serving a phone the proof of a
    // chat in a project it does not host), the same request is answered by id,
    // inside that project's `.ade/artifacts` and nowhere else.
    const { projectRoot, cleanup } = createTempProjectRoot();
    try {
      const artifactsDir = path.join(projectRoot, ".daex", "artifacts");
      fs.mkdirSync(path.join(artifactsDir, "computer-use"), { recursive: true });
      fs.writeFileSync(path.join(artifactsDir, "computer-use", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(path.join(projectRoot, "secret.txt"), "not proof");
      const artifacts = createSyncArtifactReads({
        projectRoot,
        artifactsDir,
        findArtifactUri: (artifactId) => artifactId === "proof-1"
          ? "ade-artifact://project/.daex/artifacts/computer-use/shot.png"
          : null,
      });
      await expect(runSyncFileServiceRequest(localFileService as never, {
        action: "readArtifact",
        args: { artifactId: "proof-1" },
      }, { isMobile: true, artifacts })).resolves.toMatchObject({
        mimeType: "image/png",
        isBinary: true,
        content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
      });
      await expect(runSyncFileServiceRequest(localFileService as never, {
        action: "readArtifactRange",
        args: { artifactId: "proof-1", offset: 1, length: 2 },
      }, { isMobile: true, artifacts })).resolves.toMatchObject({ totalSize: 4, rangeStart: 1 });
      await expect(runSyncFileServiceRequest(localFileService as never, {
        action: "readArtifact",
        args: { uri: ".daex/artifacts/../secret.txt" },
      }, { isMobile: true, artifacts })).rejects.toThrow(/must resolve within \.daex\/artifacts/);
    } finally {
      cleanup();
    }
  });
});

describe("chat_subscribe snapshots", () => {
  beforeEach(resetSyncHostMocks);

  it("holds live pumping behind a slow snapshot and replays only concurrent appends after the ack", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const transcriptPath = path.join(projectRoot, "transcripts", "slow-snapshot.chat.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const snapshotEvent: AgentChatEventEnvelope = {
      sessionId: "slow-snapshot",
      timestamp: "2026-07-24T09:10:00.000Z",
      sequence: 1,
      event: { type: "text", text: "snapshot history" },
    };
    const concurrentEvent: AgentChatEventEnvelope = {
      sessionId: "slow-snapshot",
      timestamp: "2026-07-24T09:10:01.000Z",
      sequence: 2,
      event: { type: "text", text: "appended during hydration" },
    };
    fs.writeFileSync(transcriptPath, `${JSON.stringify(snapshotEvent)}\n`, "utf8");
    const session = {
      id: snapshotEvent.sessionId,
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "",
    };
    let markSnapshotStarted = () => {};
    const snapshotStarted = new Promise<void>((resolve) => {
      markSnapshotStarted = resolve;
    });
    let releaseSnapshot = () => {};
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      pollIntervalMs: 25,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-slow-snapshot",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      sessionService: {
        list: () => [session],
        get: (id: string) => id === session.id ? session : null,
        readTranscriptTail: async () => "",
      },
      agentChatService: {
        subscribeToEvents: vi.fn().mockReturnValue(() => {}),
        getChatEventHistory: vi.fn(async () => {
          markSnapshotStarted();
          await snapshotGate;
          return {
            sessionId: session.id,
            events: [snapshotEvent],
            truncated: false,
            transcriptTruncated: false,
            windowTruncated: false,
            sessionFound: true,
          };
        }),
        getChatEventHistoryPage: vi.fn(async () => ({
          sessionId: session.id,
          events: [],
          startOffset: 0,
          hasMore: false,
          sessionFound: true,
        })),
        getSessionSummary: vi.fn().mockResolvedValue({ status: "active" }),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;

    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "slow-snapshot-peer");
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "slow-snapshot-subscribe",
        payload: { sessionId: session.id },
      }));
      await snapshotStarted;
      fs.appendFileSync(transcriptPath, `${JSON.stringify(concurrentEvent)}\n`, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(peer.envelopes.some((entry) => entry.type === "chat_event")).toBe(false);
      // An older page of the chat needs the open before it, so it waits. A read of something else does not.
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_history",
        requestId: "page-behind-open",
        payload: { sessionId: session.id, beforeOffset: 1 },
      }));
      peer.ws.send(encodeSyncEnvelope({
        type: "terminal_history",
        requestId: "other-read",
        payload: { sessionId: "another-terminal", beforeOffset: 0 },
      }));
      await waitForEnvelope(peer.envelopes, "terminal_history", "other-read");
      expect(peer.envelopes.some((entry) => entry.requestId === "page-behind-open")).toBe(false);
      expect(peer.envelopes.some((entry) =>
        entry.type === "chat_subscribe" && entry.requestId === "slow-snapshot-subscribe"
      )).toBe(false);

      releaseSnapshot();
      await expect(waitForEnvelope(peer.envelopes, "chat_history", "page-behind-open"))
        .resolves.toMatchObject({ payload: { sessionFound: true } });
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "slow-snapshot-subscribe");
      const delivered = await waitForValue(
        () => peer?.envelopes.find((entry) => entry.type === "chat_event"),
        "concurrent post-snapshot chat event",
      );
      expect(delivered.payload).toMatchObject({
        sessionId: session.id,
        event: { type: "text", text: "appended during hydration" },
      });
      expect(peer.envelopes.filter((entry) => entry.type === "chat_event")).toHaveLength(1);
    } finally {
      releaseSnapshot();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("restores an existing live subscription when a refresh snapshot fails", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const transcriptPath = path.join(projectRoot, "transcripts", "refresh-failure.chat.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const initialEvent: AgentChatEventEnvelope = {
      sessionId: "refresh-failure",
      timestamp: "2026-07-24T09:20:00.000Z",
      sequence: 1,
      event: { type: "text", text: "initial snapshot" },
    };
    const laterEvent: AgentChatEventEnvelope = {
      sessionId: "refresh-failure",
      timestamp: "2026-07-24T09:20:01.000Z",
      sequence: 2,
      event: { type: "text", text: "still live after failed refresh" },
    };
    fs.writeFileSync(transcriptPath, `${JSON.stringify(initialEvent)}\n`, "utf8");
    const session = {
      id: initialEvent.sessionId,
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "",
    };
    const getChatEventHistory = vi.fn()
      .mockResolvedValueOnce({
        sessionId: session.id,
        events: [initialEvent],
        truncated: false,
        transcriptTruncated: false,
        windowTruncated: false,
        sessionFound: true,
      })
      .mockRejectedValueOnce(new Error("compressed_history_read_superseded"));
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      pollIntervalMs: 25,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-refresh-failure",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      sessionService: {
        list: () => [session],
        get: (id: string) => id === session.id ? session : null,
        readTranscriptTail: async () => "",
      },
      agentChatService: {
        subscribeToEvents: vi.fn().mockReturnValue(() => {}),
        getChatEventHistory,
        getSessionSummary: vi.fn().mockResolvedValue({ status: "active" }),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;

    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "refresh-failure-peer");
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "refresh-initial",
        payload: { sessionId: session.id },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "refresh-initial");

      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "refresh-rejected",
        payload: { sessionId: session.id },
      }));
      await waitForValue(
        () => getChatEventHistory.mock.calls.length >= 2,
        "failed refresh snapshot attempt",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      fs.appendFileSync(transcriptPath, `${JSON.stringify(laterEvent)}\n`, "utf8");

      const delivered = await waitForValue(
        () => peer?.envelopes.find((entry) =>
          entry.type === "chat_event"
          && (entry.payload as AgentChatEventEnvelope).sequence === laterEvent.sequence),
        "live event after rejected refresh",
      );
      expect(delivered.payload).toMatchObject({
        sessionId: session.id,
        event: { type: "text", text: "still live after failed refresh" },
      });
    } finally {
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("bounds transcript deltas at complete JSONL boundaries and recovers partial and oversized records", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const transcriptPath = path.join(projectRoot, "transcripts", "bounded-chat.chat.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, "", "utf8");
    const session = {
      id: "bounded-chat",
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "",
    };
    const logger = createDiscoveryLogger();
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      logger,
      pollIntervalMs: 100,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-bounded-chat",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      sessionService: {
        list: () => [session],
        get: (id: string) => id === session.id ? session : null,
        readTranscriptTail: async () => "",
      },
      agentChatService: {
        subscribeToEvents: vi.fn().mockReturnValue(() => {}),
        getChatEventHistory: vi.fn().mockReturnValue({
          sessionId: session.id,
          events: [],
          truncated: false,
          transcriptTruncated: false,
          windowTruncated: false,
          sessionFound: true,
        }),
        getSessionSummary: vi.fn().mockResolvedValue({ status: "active" }),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let openSpy: { mockRestore(): void } | null = null;
    let releaseSecondRead = () => {};

    const event = (sequence: number, text: string): AgentChatEventEnvelope => ({
      sessionId: session.id,
      timestamp: new Date(Date.UTC(2026, 6, 22, 11, 0, sequence)).toISOString(),
      sequence,
      event: { type: "text", text },
    });
    const line = (entry: AgentChatEventEnvelope): Buffer =>
      Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    const deliveredSequences = (): number[] => (peer?.envelopes ?? [])
      .filter((entry) => entry.type === "chat_event")
      .map((entry) => Number((entry.payload as AgentChatEventEnvelope).sequence));

    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "bounded-chat-peer");
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "bounded-chat-subscribe",
        projectId: "project-1",
        payload: { sessionId: session.id },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "bounded-chat-subscribe");

      const largeText = "🙂".repeat(18_000);
      const completeLines = [line(event(1, largeText)), line(event(2, largeText)), line(event(3, largeText))];
      expect(completeLines[0].length).toBeLessThan(SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES);
      expect(completeLines[0].length + completeLines[1].length).toBeGreaterThan(
        SYNC_HOST_CHAT_TRANSCRIPT_DELTA_MAX_BYTES,
      );
      const partialLine = line(event(4, "split-🙂-record"));
      const emojiOffset = partialLine.indexOf(Buffer.from("🙂", "utf8"));
      expect(emojiOffset).toBeGreaterThan(0);
      const splitOffset = emojiOffset + 2;

      const realOpen = fs.promises.open.bind(fs.promises);
      let openCount = 0;
      let markSecondReadStarted = () => {};
      const secondReadStarted = new Promise<void>((resolve) => {
        markSecondReadStarted = resolve;
      });
      let markPartialRetryStarted = () => {};
      const partialRetryStarted = new Promise<void>((resolve) => {
        markPartialRetryStarted = resolve;
      });
      const secondReadGate = new Promise<void>((resolve) => {
        releaseSecondRead = resolve;
      });
      openSpy = vi.spyOn(fs.promises, "open").mockImplementation((async (
        ...openArgs: Parameters<typeof fs.promises.open>
      ) => {
        if (String(openArgs[0]) === transcriptPath) {
          openCount += 1;
          if (openCount === 2) {
            markSecondReadStarted();
            await secondReadGate;
          } else if (openCount === 4) {
            markPartialRetryStarted();
          }
        }
        return realOpen(...openArgs);
      }) as typeof fs.promises.open);

      fs.writeFileSync(
        transcriptPath,
        Buffer.concat([...completeLines, partialLine.subarray(0, splitOffset)]),
      );
      await secondReadStarted;
      await waitForValue(
        () => deliveredSequences().length === 1 ? true : null,
        "first bounded transcript chunk",
      );
      expect(deliveredSequences()).toEqual([1]);

      releaseSecondRead();
      await partialRetryStarted;
      await waitForValue(
        () => deliveredSequences().length === 3 ? true : null,
        "three complete bounded transcript records",
      );
      expect(deliveredSequences()).toEqual([1, 2, 3]);
      fs.appendFileSync(transcriptPath, partialLine.subarray(splitOffset));
      await waitForValue(
        () => deliveredSequences().includes(4) ? true : null,
        "UTF-8 split transcript record recovery",
      );

      const oversized = line(event(
        5,
        "x".repeat(SYNC_HOST_CHAT_TRANSCRIPT_MAX_RECORD_BYTES + 1_024),
      ));
      const recovered = line(event(6, "record after explicit oversized recovery"));
      fs.appendFileSync(transcriptPath, Buffer.concat([oversized, recovered]));
      await waitForValue(
        () => deliveredSequences().includes(6) ? true : null,
        "record after oversized transcript recovery",
      );
      expect(deliveredSequences()).toEqual([1, 2, 3, 4, 6]);
      expect(logger.warn).toHaveBeenCalledWith(
        "sync_host.chat_transcript_record_too_large",
        expect.objectContaining({
          peerDeviceId: "bounded-chat-peer",
          sessionId: session.id,
          recordBytes: oversized.length,
          maxRecordBytes: SYNC_HOST_CHAT_TRANSCRIPT_MAX_RECORD_BYTES,
        }),
      );
    } finally {
      releaseSecondRead();
      openSpy?.mockRestore();
      peer?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("replays a chat event whose optional live send was backpressured", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const transcriptPath = path.join(projectRoot, "transcripts", "chat-replay.chat.jsonl");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, "", "utf8");
    const session = {
      id: "chat-replay",
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "",
    };
    const chatEventEmitter: { current?: (event: AgentChatEventEnvelope) => void } = {};
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      pollIntervalMs: 60_000,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-chat-replay",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      sessionService: {
        list: () => [session],
        get: (id: string) => (id === "chat-replay" ? session : null),
        readTranscriptTail: async () => "",
      },
      agentChatService: {
        subscribeToEvents: vi.fn((callback: (event: AgentChatEventEnvelope) => void) => {
          chatEventEmitter.current = callback;
          return () => {};
        }),
        getChatEventHistory: vi.fn().mockReturnValue({
          sessionId: "chat-replay",
          events: [],
          truncated: false,
          transcriptTruncated: false,
          windowTruncated: false,
          sessionFound: true,
        }),
        getSessionSummary: vi.fn().mockResolvedValue({ status: "active" }),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let bufferedAmountSpy: { mockRestore(): void } | null = null;

    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-chat-replay");
      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "chat-subscribe-initial",
        payload: { sessionId: "chat-replay" },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "chat-subscribe-initial");

      const firstEvent: AgentChatEventEnvelope = {
        sessionId: "chat-replay",
        timestamp: "2026-04-23T10:00:00.000Z",
        sequence: 1,
        event: { type: "text", text: "first live text" },
      };
      chatEventEmitter.current?.(firstEvent);
      await waitForValue(
        () => peer?.envelopes.find((envelope) =>
          envelope.type === "chat_event"
          && (envelope.payload as { event?: { text?: string } }).event?.text === "first live text"
        ),
        "first live chat event",
      );

      const secondEvent: AgentChatEventEnvelope = {
        sessionId: "chat-replay",
        timestamp: "2026-04-23T10:00:01.000Z",
        sequence: 2,
        event: { type: "text", text: "second replay text" },
      };
      bufferedAmountSpy = vi
        .spyOn(WebSocket.prototype, "bufferedAmount", "get")
        // `broadcastChatEvent` first checks peer backpressure, then `send`
        // checks the raw socket. Recreate the race where the peer looked
        // writable but the optional chat_event send itself was dropped.
        .mockReturnValueOnce(0)
        .mockReturnValue(4 * 1024 * 1024);
      chatEventEmitter.current?.(secondEvent);
      bufferedAmountSpy.mockRestore();
      bufferedAmountSpy = null;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(peer.envelopes.filter((envelope) => envelope.type === "chat_event")).toHaveLength(1);

      peer.ws.send(encodeSyncEnvelope({
        type: "chat_subscribe",
        requestId: "chat-subscribe-resume",
        payload: { sessionId: "chat-replay", sinceSeq: 1 },
      }));
      await waitForEnvelope(peer.envelopes, "chat_subscribe", "chat-subscribe-resume");
      const replayed = await waitForValue(
        () => peer?.envelopes.find((envelope) =>
          envelope.type === "chat_event"
          && (envelope.payload as { event?: { text?: string } }).event?.text === "second replay text"
        ),
        "replayed backpressured chat event",
      );
      expect(replayed.payload).toMatchObject({ seq: 2 });
    } finally {
      bufferedAmountSpy?.mockRestore();
      try {
        peer?.ws.close();
      } catch {
        // ignore
      }
      await host.dispose();
      cleanup();
    }
  });
});

describe("terminal byte-offset streaming, history paging, and resize ownership", () => {
  // 5000 ASCII bytes so byte offsets equal string indices in assertions.
  const TRANSCRIPT_CONTENT = "0123456789".repeat(500);
  const SCREEN_CSI = "\x1b[?1049h\x1b[Hhello";

  beforeEach(resetSyncHostMocks);

  function createTerminalHost(
    projectRoot: string,
    overrides: Partial<Parameters<typeof createSyncHostService>[0]> = {},
  ) {
    const transcriptPath = path.join(projectRoot, "transcripts", "session-1.log");
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, TRANSCRIPT_CONTENT);
    const session = {
      id: "session-1",
      laneId: "lane-1",
      transcriptPath,
      status: "running",
      runtimeState: "running",
      lastOutputPreview: "preview",
    };
    const readTranscriptTail = vi.fn(async () => "tail-snapshot");
    const readTranscriptSnapshot = vi.fn(async (args: { sessionId: string; maxBytes: number }) => {
      const endOffset = Buffer.byteLength(TRANSCRIPT_CONTENT, "utf8");
      const startOffset = Math.max(0, endOffset - args.maxBytes);
      return {
        data: TRANSCRIPT_CONTENT.slice(startOffset),
        startOffset,
        endOffset,
      };
    });
    const readTranscriptRange = vi.fn(async (args: { sessionId: string; startOffset: number; endOffset: number }) => ({
      data: TRANSCRIPT_CONTENT.slice(args.startOffset, args.endOffset),
      startOffset: args.startOffset,
      endOffset: args.endOffset,
    }));
    const getTranscriptWindow = vi.fn(() => ({
      startOffset: 0,
      endOffset: Buffer.byteLength(TRANSCRIPT_CONTENT, "utf8"),
      retainedBytes: Buffer.byteLength(TRANSCRIPT_CONTENT, "utf8"),
    }));
    const resizeBySessionId = vi.fn().mockReturnValue(true);
    const restoreDesktopSizeBySessionId = vi.fn().mockReturnValue(true);
    const hasLivePty = vi.fn().mockReturnValue(true);
    const writeBySessionId = vi.fn().mockReturnValue(true);
    const readScreenSnapshot = vi.fn((id: string) => (
      id === "session-1"
        ? { cols: 80, rows: 24, bufferType: "alternate" as const, serialized: SCREEN_CSI }
        : null
    ));
    let sessionAvailable = true;
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      projectId: "project-1",
      db: {
        sync: {
          getSiteId: () => "site-host-terminal",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      sessionService: {
        list: () => [session],
        get: (id: string) => (sessionAvailable && id === "session-1" ? session : null),
        readTranscriptTail: async () => "",
      },
      ptyService: {
        create: vi.fn(),
        readTranscriptTail,
        readTranscriptSnapshot,
        readTranscriptRange,
        getTranscriptWindow,
        writeBySessionId,
        resizeBySessionId,
        restoreDesktopSizeBySessionId,
        hasLivePty,
        getLivePtyId: () => "pty-1",
        readScreenSnapshot,
        enrichSessions: (rows: unknown[]) => rows,
      },
      ...overrides,
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    return {
      host,
      readTranscriptTail,
      readTranscriptSnapshot,
      readTranscriptRange,
      getTranscriptWindow,
      writeBySessionId,
      resizeBySessionId,
      restoreDesktopSizeBySessionId,
      hasLivePty,
      readScreenSnapshot,
      setSessionAvailable: (available: boolean) => { sessionAvailable = available; },
    };
  }

  async function connectTerminalPeer(port: number, token: string, deviceId: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const tracked = trackClientEnvelopes(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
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
        },
        auth: { kind: "bootstrap", token },
      },
    }));
    await waitForValue(
      () => tracked.envelopes.find((envelope) => envelope.type === "hello_ok"),
      `hello_ok for ${deviceId}`,
    );
    return { ws, ...tracked };
  }

  function nextResponse(envelopes: ParsedSyncEnvelope[], type: string, requestId: string) {
    return waitForValue(
      () => envelopes.find((envelope) => envelope.type === type && envelope.requestId === requestId),
      `${type} response ${requestId}`,
    );
  }

  it("keeps the sync socket open when snapshot catch-up overflows unreconstructable events", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const { host, readTranscriptSnapshot } = createTerminalHost(projectRoot);
    let resolveFirstSnapshot!: (snapshot: { data: string; startOffset: number; endOffset: number }) => void;
    readTranscriptSnapshot.mockImplementationOnce(() => new Promise<{
      data: string;
      startOffset: number;
      endOffset: number;
    }>((resolve) => {
      resolveFirstSnapshot = resolve;
    }));
    let client: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    try {
      client = await connectTerminalPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-terminal-catchup-overflow",
      );
      client.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "overflow-untracked",
        payload: { sessionId: "session-1", maxBytes: 32_000 },
      }));
      await waitForValue(
        () => readTranscriptSnapshot.mock.calls.length > 0 ? true : null,
        "overflow terminal snapshot capture",
      );
      for (let i = 0; i < 257; i += 1) {
        host.handlePtyData({
          sessionId: "session-1",
          ptyId: "pty-1",
          data: "x",
          offset: null,
        });
      }
      resolveFirstSnapshot({ data: TRANSCRIPT_CONTENT, startOffset: 0, endOffset: 5_000 });

      const snapshot = await nextResponse(client.envelopes, "terminal_snapshot", "overflow-untracked");
      expect(snapshot.payload).toMatchObject({
        sessionId: "session-1",
        transcript: TRANSCRIPT_CONTENT,
        screen: { serialized: SCREEN_CSI },
      });
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      expect(client.closeEvents).toEqual([]);
    } finally {
      try { client?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("sends a deferred terminal snapshot before newer data and exit events", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const { host, readTranscriptSnapshot } = createTerminalHost(projectRoot);
    let resolveSnapshot!: (snapshot: { data: string; startOffset: number; endOffset: number }) => void;
    readTranscriptSnapshot.mockImplementationOnce(() => new Promise<{
      data: string;
      startOffset: number;
      endOffset: number;
    }>((resolve) => {
      resolveSnapshot = resolve;
    }));
    let client: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    try {
      client = await connectTerminalPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-terminal-snapshot-order",
      );
      client.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "ordered-subscribe",
        payload: { sessionId: "session-1", maxBytes: 32_000 },
      }));
      await waitForValue(
        () => readTranscriptSnapshot.mock.calls.length > 0 ? true : null,
        "deferred terminal snapshot capture",
      );

      host.handlePtyData({
        sessionId: "session-1",
        ptyId: "pty-1",
        data: "new",
        offset: 5_003,
      });
      host.handlePtyExit({ sessionId: "session-1", ptyId: "pty-1", exitCode: 0 });
      expect(client.envelopes.some((envelope) => (
        envelope.type === "terminal_snapshot" || envelope.type === "terminal_data" || envelope.type === "terminal_exit"
      ))).toBe(false);

      resolveSnapshot({ data: TRANSCRIPT_CONTENT, startOffset: 0, endOffset: 5_000 });
      await nextResponse(client.envelopes, "terminal_snapshot", "ordered-subscribe");
      await waitForValue(
        () => client!.envelopes.find((envelope) => envelope.type === "terminal_exit"),
        "queued terminal exit",
      );
      const streamed = client.envelopes.filter((envelope) => (
        envelope.type === "terminal_snapshot" || envelope.type === "terminal_data" || envelope.type === "terminal_exit"
      ));
      expect(streamed.map((envelope) => envelope.type)).toEqual([
        "terminal_snapshot",
        "terminal_data",
        "terminal_exit",
      ]);
      expect(streamed[1]!.payload).toMatchObject({ data: "new", offset: 5_003 });
    } finally {
      try { client?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("does not replay terminal data already covered by a deferred snapshot", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const { host, readTranscriptSnapshot } = createTerminalHost(projectRoot);
    let resolveSnapshot!: (snapshot: { data: string; startOffset: number; endOffset: number }) => void;
    readTranscriptSnapshot.mockImplementationOnce(() => new Promise<{
      data: string;
      startOffset: number;
      endOffset: number;
    }>((resolve) => {
      resolveSnapshot = resolve;
    }));
    let client: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    try {
      client = await connectTerminalPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-terminal-snapshot-dedupe",
      );
      client.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "covered-subscribe",
        payload: { sessionId: "session-1", maxBytes: 32_000 },
      }));
      await waitForValue(
        () => readTranscriptSnapshot.mock.calls.length > 0 ? true : null,
        "covered terminal snapshot capture",
      );
      host.handlePtyData({
        sessionId: "session-1",
        ptyId: "pty-1",
        data: "!",
        offset: 5_001,
      });
      resolveSnapshot({ data: `${TRANSCRIPT_CONTENT}!`, startOffset: 0, endOffset: 5_001 });

      const snapshot = await nextResponse(client.envelopes, "terminal_snapshot", "covered-subscribe");
      expect(snapshot.payload).toMatchObject({ ptyId: "pty-1", transcript: `${TRANSCRIPT_CONTENT}!`, endOffset: 5_001 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(client.envelopes.filter((envelope) => envelope.type === "terminal_data")).toEqual([]);
    } finally {
      try { client?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("ACKs terminal input success, duplicates, collisions, and every typed rejection", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const {
      host,
      writeBySessionId,
      hasLivePty,
      setSessionAvailable,
    } = createTerminalHost(projectRoot);
    let client: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    const ack = (requestId: string) => waitForEnvelope(
      client!.envelopes,
      "terminal_input_ack",
      requestId,
    );
    const sendInput = (
      requestId: string,
      inputId: string | undefined,
      data = "x",
      projectId: string | null = "project-1",
    ): void => {
      client!.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId,
        projectId,
        payload: {
          sessionId: "session-1",
          data,
          ...(inputId !== undefined ? { inputId } : {}),
        },
      }));
    };
    try {
      client = await connectTerminalPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-terminal-input-contract",
      );

      sendInput("invalid-id", " ");
      await expect(ack("invalid-id")).resolves.toMatchObject({
        payload: {
          ok: false,
          duplicate: false,
          error: { code: "invalid_input_id", retryable: false },
        },
      });

      sendInput("not-subscribed", "input-not-subscribed");
      await expect(ack("not-subscribed")).resolves.toMatchObject({
        payload: {
          inputId: "input-not-subscribed",
          ok: false,
          error: { code: "not_subscribed", retryable: true },
        },
      });

      client.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "input-subscribe",
        payload: { sessionId: "session-1", maxBytes: 32_000 },
      }));
      await nextResponse(client.envelopes, "terminal_snapshot", "input-subscribe");

      sendInput("wrong-project", "input-wrong-project", "x", "project-2");
      await expect(ack("wrong-project")).resolves.toMatchObject({
        payload: {
          ok: false,
          error: { code: "project_mismatch", retryable: false },
        },
      });

      setSessionAvailable(false);
      sendInput("missing-session", "input-missing-session");
      await expect(ack("missing-session")).resolves.toMatchObject({
        payload: {
          ok: false,
          error: { code: "project_mismatch", retryable: false },
        },
      });
      setSessionAvailable(true);

      hasLivePty.mockReturnValue(false);
      sendInput("dead-session", "input-dead-session");
      await expect(ack("dead-session")).resolves.toMatchObject({
        payload: {
          ok: false,
          error: { code: "session_not_live", retryable: false },
        },
      });
      hasLivePty.mockReturnValue(true);

      writeBySessionId.mockReturnValueOnce(false);
      sendInput("exit-race", "input-exit-race");
      await expect(ack("exit-race")).resolves.toMatchObject({
        payload: {
          ok: false,
          error: { code: "session_not_live", retryable: false },
        },
      });

      sendInput("written", "input-written", "hello");
      await expect(ack("written")).resolves.toMatchObject({
        payload: {
          sessionId: "session-1",
          inputId: "input-written",
          ok: true,
          duplicate: false,
        },
      });
      // Receipt identity is immutable and wins over mutable session state: a
      // lost success ACK retried after the PTY exits is still a duplicate.
      setSessionAvailable(false);
      sendInput("duplicate", "input-written", "hello");
      await expect(ack("duplicate")).resolves.toMatchObject({
        payload: { ok: true, duplicate: true },
      });
      setSessionAvailable(true);
      sendInput("collision", "input-written", "different");
      await expect(ack("collision")).resolves.toMatchObject({
        payload: {
          ok: false,
          duplicate: false,
          error: { code: "input_id_conflict", retryable: false },
        },
      });

      // Old clients remain write-only: no inputId means no ACK requirement.
      sendInput("legacy-input", undefined, "legacy");
      sendInput("legacy-fence", "input-fence", "fence");
      await ack("legacy-fence");
      expect(client.envelopes.some((envelope) =>
        envelope.type === "terminal_input_ack" && envelope.requestId === "legacy-input"
      )).toBe(false);
      expect(writeBySessionId.mock.calls).toEqual([
        ["session-1", "x"],
        ["session-1", "hello"],
        ["session-1", "legacy"],
        ["session-1", "fence"],
      ]);
    } finally {
      try { client?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("ACKs an exact retry on a replacement socket without a second PTY write", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const { host, writeBySessionId, hasLivePty } = createTerminalHost(projectRoot);
    let first: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    let replacement: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    const input = { sessionId: "session-1", inputId: "cross-socket-input", data: "x" };
    try {
      const port = await host.waitUntilListening();
      first = await connectTerminalPeer(port, host.getBootstrapToken(), "ios-cross-socket-input");
      first.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "cross-socket-sub-1",
        payload: { sessionId: "session-1" },
      }));
      await nextResponse(first.envelopes, "terminal_snapshot", "cross-socket-sub-1");
      first.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "cross-socket-first",
        payload: input,
      }));
      await expect(waitForEnvelope(
        first.envelopes,
        "terminal_input_ack",
        "cross-socket-first",
      )).resolves.toMatchObject({ payload: { ok: true, duplicate: false } });
      first.ws.close();
      await waitForValue(() => first?.closeEvents[0], "first terminal socket close");

      replacement = await connectTerminalPeer(port, host.getBootstrapToken(), "ios-cross-socket-input");
      hasLivePty.mockReturnValue(false);
      replacement.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "cross-socket-retry",
        payload: input,
      }));
      await expect(waitForEnvelope(
        replacement.envelopes,
        "terminal_input_ack",
        "cross-socket-retry",
      )).resolves.toMatchObject({ payload: { ok: true, duplicate: true } });
      expect(writeBySessionId).toHaveBeenCalledTimes(1);
    } finally {
      try { first?.ws.close(); } catch { /* ignore */ }
      try { replacement?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("streams a terminal of another open project and refuses its input under a different project", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const otherPty = {
      readTranscriptSnapshot: vi.fn(async (args: { maxBytes: number }) => ({
        data: "other-output",
        startOffset: 0,
        endOffset: 12,
      })),
      readTranscriptTail: vi.fn(async () => "other-tail"),
      readTranscriptRange: vi.fn(async (args: { startOffset: number; endOffset: number }) => ({
        data: "",
        startOffset: args.startOffset,
        endOffset: args.endOffset,
      })),
      getTranscriptWindow: vi.fn(() => ({ startOffset: 0, endOffset: 12, retainedBytes: 12 })),
      resizeBySessionId: vi.fn().mockReturnValue(true),
      restoreDesktopSizeBySessionId: vi.fn().mockReturnValue(true),
      hasLivePty: vi.fn().mockReturnValue(true),
      writeBySessionId: vi.fn().mockReturnValue(true),
      readScreenSnapshot: vi.fn(() => null),
    };
    const otherRuntime = {
      ptyService: otherPty,
      sessionService: {
        get: vi.fn((id: string) => (id === "other-session"
          ? { id, laneId: "lane-2", transcriptPath: "", status: "running", runtimeState: "running" }
          : null)),
      },
      eventBuffer: { subscribe: vi.fn(() => () => {}) },
    };
    const getIfBooted = vi.fn((projectId: string) => (
      projectId === "project-2" ? Promise.resolve({ runtime: otherRuntime }) : null
    ));
    const {
      host,
      readTranscriptSnapshot,
      writeBySessionId,
    } = createTerminalHost(projectRoot, { projectScopes: { getIfBooted } });
    let client: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    try {
      client = await connectTerminalPeer(
        await host.waitUntilListening(),
        host.getBootstrapToken(),
        "ios-routed-terminal",
      );
      client.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "routed-subscribe",
        projectId: "project-2",
        payload: { sessionId: "other-session", maxBytes: 32_000 },
      }));
      const snapshot = await nextResponse(client.envelopes, "terminal_snapshot", "routed-subscribe");
      // The transcript comes from project-2's runtime, not the host's own.
      expect(snapshot.payload).toMatchObject({ sessionId: "other-session", transcript: "other-output" });
      expect((snapshot.payload as { error?: unknown }).error).toBeUndefined();
      expect(readTranscriptSnapshot).not.toHaveBeenCalled();

      client.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "routed-input",
        projectId: "project-2",
        payload: { sessionId: "other-session", data: "ls\r", inputId: "routed-1" },
      }));
      await expect(waitForEnvelope(client.envelopes, "terminal_input_ack", "routed-input"))
        .resolves.toMatchObject({ payload: { ok: true, duplicate: false, inputId: "routed-1" } });
      expect(otherPty.writeBySessionId).toHaveBeenCalledWith("other-session", "ls\r");
      expect(writeBySessionId).not.toHaveBeenCalled();

      client.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "wrong-routed-input",
        projectId: "project-3",
        payload: { sessionId: "other-session", data: "rm\r", inputId: "routed-2" },
      }));
      await expect(waitForEnvelope(client.envelopes, "terminal_input_ack", "wrong-routed-input"))
        .resolves.toMatchObject({
          payload: { ok: false, error: { code: "project_mismatch", retryable: false } },
        });
      expect(otherPty.writeBySessionId).toHaveBeenCalledTimes(1);
    } finally {
      try { client?.ws.close(); } catch { /* ignore */ }
      await host.dispose();
      cleanup();
    }
  });

  it("treats input resent to a second host that shares the ledger as a duplicate", async () => {
    const sharedLedger = createTerminalInputDedupeLedger();
    const projectScopes = { getIfBooted: vi.fn(() => null), terminalInputDedupeLedger: sharedLedger };
    let first: ReturnType<typeof createTempProjectRoot> | null = null;
    let second: ReturnType<typeof createTempProjectRoot> | null = null;
    let hostA: ReturnType<typeof createTerminalHost> | null = null;
    let hostB: ReturnType<typeof createTerminalHost> | null = null;
    let clientA: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    let clientB: Awaited<ReturnType<typeof connectTerminalPeer>> | null = null;
    try {
      first = createTempProjectRoot();
      second = createTempProjectRoot();
      hostA = createTerminalHost(first.projectRoot, { projectScopes });
      hostB = createTerminalHost(second.projectRoot, { projectScopes });
      clientA = await connectTerminalPeer(
        await hostA.host.waitUntilListening(),
        hostA.host.getBootstrapToken(),
        "ios-shared-ledger",
      );
      clientA.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "ledger-sub-a",
        payload: { sessionId: "session-1" },
      }));
      await nextResponse(clientA.envelopes, "terminal_snapshot", "ledger-sub-a");
      clientA.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "ledger-input-a",
        payload: { sessionId: "session-1", inputId: "dup-1", data: "echo once\r" },
      }));
      await expect(waitForEnvelope(clientA.envelopes, "terminal_input_ack", "ledger-input-a"))
        .resolves.toMatchObject({ payload: { ok: true, duplicate: false } });
      expect(hostA.writeBySessionId).toHaveBeenCalledTimes(1);
      expect(hostA.writeBySessionId).toHaveBeenCalledWith("session-1", "echo once\r");

      clientB = await connectTerminalPeer(
        await hostB.host.waitUntilListening(),
        hostB.host.getBootstrapToken(),
        "ios-shared-ledger",
      );
      clientB.ws.send(encodeSyncEnvelope({
        type: "terminal_subscribe",
        requestId: "ledger-sub-b",
        payload: { sessionId: "session-1" },
      }));
      await nextResponse(clientB.envelopes, "terminal_snapshot", "ledger-sub-b");
      clientB.ws.send(encodeSyncEnvelope({
        type: "terminal_input",
        requestId: "ledger-input-b",
        payload: { sessionId: "session-1", inputId: "dup-1", data: "echo once\r" },
      }));
      await expect(waitForEnvelope(clientB.envelopes, "terminal_input_ack", "ledger-input-b"))
        .resolves.toMatchObject({ payload: { ok: true, duplicate: true } });
      expect(hostB.writeBySessionId).not.toHaveBeenCalled();
      expect(hostA.writeBySessionId).toHaveBeenCalledTimes(1);
    } finally {
      try { clientA?.ws.close(); } catch { /* ignore */ }
      try { clientB?.ws.close(); } catch { /* ignore */ }
      await hostA?.host.dispose();
      await hostB?.host.dispose();
      first?.cleanup();
      second?.cleanup();
    }
  });

  it("retains eligible dedupe receipts instead of evicting them at the bound", () => {
    let now = 10_000;
    const ledger = createTerminalInputDedupeLedger({
      maxEntries: 2,
      retryWindowMs: 1_000,
      now: () => now,
    });
    expect(ledger.remember("device", "session", "a", "a".repeat(64))).toBe("recorded");
    expect(ledger.remember("device", "session", "b", "b".repeat(64))).toBe("recorded");
    expect(ledger.remember("device", "session", "c", "c".repeat(64))).toBe("capacity");
    expect(ledger.fingerprint("device", "session", "a")).toBe("a".repeat(64));
    now += 1_001;
    expect(ledger.remember("device", "session", "c", "c".repeat(64))).toBe("recorded");
    expect(ledger.size).toBe(1);
  });
});

/**
 * A phone can advertise a host cursor it never received: an iOS build folded
 * its own local write clock into `dbVersionBySite[hostSiteId]`, so the host
 * exported only `db_version > <inflated>` and silently skipped every row in
 * between. The heal has to be host-side, because phones already in the field
 * keep sending the inflated claim.
 */
describe("peer changeset cursor watermarks", () => {
  const require_ = createRequire(import.meta.url);
  const { DatabaseSync } = require_("node:sqlite") as {
    DatabaseSync: new (p: string) => DatabaseSyncType;
  };

  function createWatermarkHost(
    projectRoot: string,
    state: { dbVersion: number; changes: CrsqlChangeRow[] },
    options?: { sqlite?: DatabaseSyncType; siteId?: string },
  ) {
    const base = createHostArgs(projectRoot, []);
    const logger = createDiscoveryLogger();
    // Back `run`/`get` with real SQLite so the upsert statement itself is
    // under test, not just the code that calls it.
    const sqlite = options?.sqlite ?? new DatabaseSync(":memory:");
    const hostSiteId = options?.siteId ?? "site-host-watermark";
    const host = createSyncHostService({
      ...base,
      logger,
      pollIntervalMs: 25,
      projectId: "project-1",
      db: {
        run: (sql: string, params: unknown[] = []) => {
          sqlite.prepare(sql).run(...(params as never[]));
        },
        get: (sql: string, params: unknown[] = []) =>
          sqlite.prepare(sql).get(...(params as never[])) ?? null,
        sync: {
          getSiteId: () => hostSiteId,
          getDbVersion: () => state.dbVersion,
          exportChangesSince: (fromDbVersion: number, options?: { throughDbVersion?: number; maxRows?: number }) =>
            state.changes
              .filter((change) => Number(change.db_version) > fromDbVersion)
              .filter((change) => Number(change.db_version) <= (options?.throughDbVersion ?? Number.MAX_SAFE_INTEGER))
              .slice(0, options?.maxRows ?? state.changes.length),
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const readWatermark = (peerDeviceId: string, siteId: string = hostSiteId) =>
      sqlite
        .prepare(
          "select host_site_id, db_version from sync_peer_changeset_watermarks where peer_device_id = ? and host_site_id = ?",
        )
        .get(peerDeviceId, siteId) as { host_site_id: string; db_version: number } | undefined;
    const readAllWatermarks = (peerDeviceId: string) =>
      sqlite
        .prepare(
          "select host_site_id, db_version from sync_peer_changeset_watermarks where peer_device_id = ? order by host_site_id",
        )
        .all(peerDeviceId) as Array<{ host_site_id: string; db_version: number }>;
    return { host, logger, sqlite, readWatermark, readAllWatermarks };
  }

  function ackBatch(peer: { ws: WebSocket }, batch: SyncChangesetBatchPayload): void {
    peer.ws.send(encodeSyncEnvelope({
      type: "changeset_ack",
      requestId: batch.batchId,
      payload: {
        batchId: batch.batchId,
        fromDbVersion: batch.fromDbVersion,
        toDbVersion: batch.toDbVersion,
        appliedDbVersion: batch.toDbVersion,
        appliedCount: batch.changes.length,
        ok: true,
      } satisfies SyncChangesetAckPayload,
    }));
  }

  const firstBatch = (envelopes: Array<{ type: string; payload?: unknown }>) =>
    envelopes
      .filter((envelope) => envelope.type === "changeset_batch")
      .map((envelope) => envelope.payload as SyncChangesetBatchPayload)[0];

  const rewoundCalls = (logger: ReturnType<typeof createDiscoveryLogger>) =>
    logger.warn.mock.calls.filter(([event]) => event === "sync_host.peer_cursor_rewound");

  it("replays from zero for a poisoned claim, records the delivered watermark, and clamps the next hello", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const state = {
      dbVersion: 40,
      changes: Array.from({ length: 40 }, (_, index) => makeChange(index + 1, index)),
    };
    const { host, logger, readWatermark } = createWatermarkHost(projectRoot, state);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let reconnected: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      // The real inflated value observed in the field: a local write clock in
      // the sixty-million range advertised as the HOST's cursor.
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-poisoned", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-watermark": 60_210_853 },
      });

      const batch = await waitForValue(
        () => peer?.envelopes
          .filter((envelope) => envelope.type === "changeset_batch")
          .map((envelope) => envelope.payload as SyncChangesetBatchPayload)[0],
        "poisoned-claim replay batch",
      );
      expect(batch.fromDbVersion).toBe(0);
      expect(batch.changes.length).toBeGreaterThan(0);
      expect(rewoundCalls(logger)[0]?.[1]).toMatchObject({
        peerDeviceId: "ios-poisoned",
        claimed: 60_210_853,
        resolved: 0,
        reason: "no_watermark_full_replay",
        claimExceededHostDbVersion: true,
      });
      // The rewind is recorded before the first ack lands, so a phone that
      // dies mid-replay reconnects to a watermark of 0 (resume from the last
      // ack) instead of no watermark at all.
      expect(readWatermark("ios-poisoned")).toMatchObject({ db_version: 0 });

      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: batch.batchId,
        payload: {
          batchId: batch.batchId,
          fromDbVersion: batch.fromDbVersion,
          toDbVersion: batch.toDbVersion,
          appliedDbVersion: batch.toDbVersion,
          appliedCount: batch.changes.length,
          ok: true,
        } satisfies SyncChangesetAckPayload,
      }));

      const stored = await waitForValue(
        () => {
          const row = readWatermark("ios-poisoned");
          return row?.db_version === batch.toDbVersion ? row : undefined;
        },
        "peer watermark advanced by the ack",
      );
      expect(stored.host_site_id).toBe("site-host-watermark");

      peer.ws.close();
      peer = null;
      // Same phone, same poisoned claim: the host now has its own record of
      // what it delivered and refuses to skip past it.
      reconnected = await connectPeer(port, host.getBootstrapToken(), "ios-poisoned", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-watermark": 60_210_853 },
      });
      const clamped = await waitForValue(
        () => rewoundCalls(logger).find(([, detail]) =>
          (detail as { reason?: string }).reason === "watermark_clamp"),
        "clamped reconnect cursor",
      );
      expect(clamped[1]).toMatchObject({
        peerDeviceId: "ios-poisoned",
        claimed: 60_210_853,
        resolved: stored.db_version,
      });
      // Nothing new was written, so the clamped cursor must not resend the
      // backlog it already acknowledged.
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(reconnected.envelopes.filter((envelope) => envelope.type === "changeset_batch")).toHaveLength(0);
    } finally {
      peer?.ws.close();
      reconnected?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("keeps a reinstalled phone's lower claim rather than raising it to the stored watermark", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const state = {
      dbVersion: 12,
      changes: Array.from({ length: 12 }, (_, index) => makeChange(index + 1, index)),
    };
    const { host, logger, readWatermark } = createWatermarkHost(projectRoot, state);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let reinstalled: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-reinstalled", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-watermark": 0 },
      });
      const batch = await waitForValue(
        () => peer?.envelopes
          .filter((envelope) => envelope.type === "changeset_batch")
          .map((envelope) => envelope.payload as SyncChangesetBatchPayload)[0],
        "initial catch-up batch",
      );
      peer.ws.send(encodeSyncEnvelope({
        type: "changeset_ack",
        requestId: batch.batchId,
        payload: {
          batchId: batch.batchId,
          fromDbVersion: batch.fromDbVersion,
          toDbVersion: batch.toDbVersion,
          appliedDbVersion: batch.toDbVersion,
          appliedCount: batch.changes.length,
          ok: true,
        } satisfies SyncChangesetAckPayload,
      }));
      await waitForValue(() => readWatermark("ios-reinstalled"), "persisted peer watermark");
      peer.ws.close();
      peer = null;

      reinstalled = await connectPeer(port, host.getBootstrapToken(), "ios-reinstalled", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-watermark": 0 },
      });
      const replay = await waitForValue(
        () => reinstalled?.envelopes
          .filter((envelope) => envelope.type === "changeset_batch")
          .map((envelope) => envelope.payload as SyncChangesetBatchPayload)[0],
        "reinstall replay batch",
      );
      expect(replay.fromDbVersion).toBe(0);
      expect(rewoundCalls(logger)).toHaveLength(0);
    } finally {
      peer?.ws.close();
      reinstalled?.ws.close();
      await host.dispose();
      cleanup();
    }
  });
  it("resumes a partially replayed peer from the acked watermark instead of restarting at zero", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const state = {
      dbVersion: 20,
      changes: Array.from({ length: 20 }, (_, index) => makeChange(index + 1, index)),
    };
    const { host, readWatermark } = createWatermarkHost(projectRoot, state);
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let resumed: Awaited<ReturnType<typeof connectPeer>> | null = null;
    try {
      const port = await host.waitUntilListening();
      const claim = { capabilities: ["changesetAck"], dbVersionBySite: { "site-host-watermark": 60_210_853 } };
      peer = await connectPeer(port, host.getBootstrapToken(), "ios-partial", claim);
      const first = await waitForValue(() => firstBatch(peer!.envelopes), "first replay batch");
      expect(first.fromDbVersion).toBe(0);
      ackBatch(peer, first);
      await waitForValue(
        () => (readWatermark("ios-partial")?.db_version === first.toDbVersion ? true : undefined),
        "watermark advanced to the acked batch",
      );
      peer.ws.close();
      peer = null;

      // The peer died here, still advertising the same poisoned claim. New host
      // rows land while it is away.
      state.changes.push(...Array.from({ length: 10 }, (_, index) => makeChange(21 + index, index)));
      state.dbVersion = 30;

      resumed = await connectPeer(port, host.getBootstrapToken(), "ios-partial", claim);
      const next = await waitForValue(() => firstBatch(resumed!.envelopes), "resumed batch");
      expect(next.fromDbVersion).toBe(first.toDbVersion);
      expect(next.changes.every((change) => Number(change.db_version) > first.toDbVersion)).toBe(true);
    } finally {
      peer?.ws.close();
      resumed?.ws.close();
      await host.dispose();
      cleanup();
    }
  });

  it("keys the watermark by host site, so a brain on another project DB starts the peer over", async () => {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const shared = new DatabaseSync(":memory:");
    const firstState = {
      dbVersion: 15,
      changes: Array.from({ length: 15 }, (_, index) => makeChange(index + 1, index)),
    };
    const first = createWatermarkHost(projectRoot, firstState, { sqlite: shared });
    let peer: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let switched: Awaited<ReturnType<typeof connectPeer>> | null = null;
    let second: ReturnType<typeof createWatermarkHost> | null = null;
    let firstDisposed = false;
    try {
      const port = await first.host.waitUntilListening();
      peer = await connectPeer(port, first.host.getBootstrapToken(), "ios-site-switch", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-watermark": 0 },
      });
      const batch = await waitForValue(() => firstBatch(peer!.envelopes), "first project DB batch");
      ackBatch(peer, batch);
      await waitForValue(
        () => (first.readWatermark("ios-site-switch")?.db_version === batch.toDbVersion ? true : undefined),
        "first project DB watermark",
      );
      peer.ws.close();
      peer = null;
      await first.host.dispose();
      firstDisposed = true;

      // Same machine, same device, different project DB: its db_version
      // sequence is unrelated, so the row for the old site must not be read as
      // a delivery record for the new one.
      const secondState = {
        dbVersion: 6,
        changes: Array.from({ length: 6 }, (_, index) => makeChange(index + 1, index)),
      };
      second = createWatermarkHost(projectRoot, secondState, { sqlite: shared, siteId: "site-host-other-db" });
      const secondPort = await second.host.waitUntilListening();
      switched = await connectPeer(secondPort, second.host.getBootstrapToken(), "ios-site-switch", {
        capabilities: ["changesetAck"],
        dbVersionBySite: { "site-host-other-db": 14 },
      });
      const replay = await waitForValue(() => firstBatch(switched!.envelopes), "second project DB batch");
      expect(replay.fromDbVersion).toBe(0);

      const rows = second.readAllWatermarks("ios-site-switch");
      expect(rows.map((row) => row.host_site_id)).toEqual(["site-host-other-db", "site-host-watermark"]);
      // The old site's record survives untouched — it is still the truth for
      // that DB if the brain switches back.
      expect(rows.find((row) => row.host_site_id === "site-host-watermark")?.db_version).toBe(batch.toDbVersion);
    } finally {
      peer?.ws.close();
      switched?.ws.close();
      await second?.host.dispose();
      if (!firstDisposed) await first.host.dispose();
      cleanup();
    }
  });
});

describe("chatLogV2 durable chat log", () => {
  const SESSION_ID = "log-chat";
  const envelopeRow = (sequence: number, text = `t${sequence}`): AgentChatEventEnvelope => ({
    sessionId: SESSION_ID,
    timestamp: `2026-09-23T10:00:${String(sequence % 60).padStart(2, "0")}.${String(sequence).padStart(3, "0")}Z`,
    sequence,
    event: { type: "text", text, turnId: "turn-1" },
  });
  const line = (envelope: AgentChatEventEnvelope) => `${JSON.stringify(envelope)}\n`;

  async function startLogHost(options: {
    generation?: number;
    maxSequence?: number;
    history?: Partial<AgentChatEventHistorySnapshot>;
    legacyTranscript?: string;
    getKnownLiveTranscriptFlushState?: (filePath: string) => {
      range: { startOffset: number; endOffset: number } | null;
      queuedSeq: number;
      flushedSeq: number;
    } | null;
  } = {}) {
    const { projectRoot, cleanup } = createTempProjectRoot();
    const durablePath = path.join(projectRoot, ".ade", "transcripts", "chat", `${SESSION_ID}.jsonl`);
    const legacyPath = path.join(projectRoot, "transcripts", `${SESSION_ID}.chat.jsonl`);
    fs.mkdirSync(path.dirname(durablePath), { recursive: true });
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, options.legacyTranscript ?? "", "utf8");
    let liveListener: ((event: AgentChatEventEnvelope) => void) | null = null;
    const agentChatService = {
      subscribeToEvents: vi.fn((listener: (event: AgentChatEventEnvelope) => void) => {
        liveListener = listener;
        return () => {};
      }),
      resolveChatTranscriptPath: vi.fn(async () => durablePath),
      getChatLogState: vi.fn(() => ({
        historyGeneration: options.generation ?? 1,
        maxSequence: options.maxSequence ?? 0,
      })),
      getChatEventHistory: vi.fn(async () => ({
        sessionId: SESSION_ID,
        events: [],
        truncated: false,
        sessionFound: true,
        ...options.history,
      })),
      getChatEventHistoryPage: vi.fn(async () => ({
        sessionId: SESSION_ID,
        events: [envelopeRow(1)],
        startOffset: 0,
        hasMore: false,
        sessionFound: true,
      })),
      getSessionSummary: vi.fn(() => Promise.resolve({ status: "idle" })),
      ...(options.getKnownLiveTranscriptFlushState
        ? { getKnownLiveTranscriptFlushState: options.getKnownLiveTranscriptFlushState }
        : {}),
    };
    const base = createHostArgs(projectRoot, []);
    const host = createSyncHostService({
      ...base,
      deviceRegistryService: {
        ...base.deviceRegistryService,
        upsertPeerMetadata: vi.fn(),
      },
      projectId: "project-1",
      discoveryEnabled: false,
      pollIntervalMs: 50,
      db: {
        sync: {
          getSiteId: () => "site-chat-log",
          getDbVersion: () => 0,
          exportChangesSince: () => [],
          applyChanges: () => ({ appliedCount: 0 }),
          discardUnpublishedChangesForTables: () => {},
        },
      },
      sessionService: {
        list: () => [],
        get: (sessionId: string) => sessionId === SESSION_ID
          ? { id: sessionId, transcriptPath: legacyPath, status: "running" }
          : null,
        readTranscriptTail: async () => "",
      },
      agentChatService,
    } as unknown as Parameters<typeof createSyncHostService>[0]);
    const clients: WebSocket[] = [];
    const connect = async (deviceId: string, capabilities: string[] = []) => {
      const port = await host.waitUntilListening();
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      clients.push(ws);
      const tracked = trackClientEnvelopes(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(encodeSyncEnvelope({
        type: "hello",
        requestId: `${deviceId}-hello`,
        payload: {
          peer: {
            deviceId,
            deviceName: deviceId,
            platform: "macOS",
            deviceType: "browser",
            siteId: `${deviceId}-site`,
            dbVersion: 0,
            capabilities,
          },
          auth: { kind: "bootstrap", token: host.getBootstrapToken() },
        },
      }));
      await waitForEnvelope(tracked.envelopes, "hello_ok", `${deviceId}-hello`);
      const send = (type: string, requestId: string, payload: Record<string, unknown>) => ws.send(encodeSyncEnvelope({
        type: type as never,
        requestId,
        projectId: "project-1",
        payload,
      }));
      return { ws, ...tracked, send };
    };
    const chatEventSequences = (envelopes: ParsedSyncEnvelope[]) => envelopes
      .filter((envelope) => envelope.type === "chat_event")
      .map((envelope) => (envelope.payload as AgentChatEventEnvelope).sequence);
    return {
      host,
      durablePath,
      legacyPath,
      agentChatService,
      connect,
      chatEventSequences,
      emitLive: (event: AgentChatEventEnvelope) => liveListener?.(event),
      dispose: async () => {
        for (const ws of clients) {
          try { ws.close(); } catch { /* ignore */ }
        }
        await host.dispose();
        cleanup();
      },
    };
  }

  it("resumes by durable sequence on a fresh host, then streams new rows once each", async () => {
    // A fresh host has no in-memory ring: this is the brain-restart case.
    const harness = await startLogHost({ maxSequence: 6 });
    fs.writeFileSync(harness.durablePath, [1, 2, 3, 4, 5, 6].map((sequence) => line(envelopeRow(sequence))).join(""));
    try {
      const client = await harness.connect("phone-resume", ["mobileChatSlimV1"]);
      client.send("chat_subscribe", "resume-1", { sessionId: SESSION_ID, sinceSequence: 3, generation: 1, chatLogV2: true });
      const ack = await waitForEnvelope(client.envelopes, "chat_subscribe", "resume-1");
      expect(ack.payload).toMatchObject({
        resumed: true,
        resumeKind: "sequence",
        historyGeneration: 1,
        maxSequence: 6,
        events: [],
      });
      expect((ack.payload as { gap?: boolean }).gap).toBeUndefined();
      await waitForValue(() => (harness.chatEventSequences(client.envelopes).length >= 3 ? true : null), "resumed rows");
      expect(harness.chatEventSequences(client.envelopes)).toEqual([4, 5, 6]);
      expect(harness.agentChatService.getChatEventHistory).not.toHaveBeenCalled();

      // Row 7 arrives on both paths (live broadcast and the transcript pump);
      // row 8 only via the pump. Each reaches the client exactly once.
      const seven = envelopeRow(7);
      fs.appendFileSync(harness.durablePath, line(seven));
      harness.emitLive(seven);
      fs.appendFileSync(harness.durablePath, line(envelopeRow(8)));
      await waitForValue(() => (harness.chatEventSequences(client.envelopes).includes(8) ? true : null), "row 8");
      expect(harness.chatEventSequences(client.envelopes)).toEqual([4, 5, 6, 7, 8]);
    } finally {
      await harness.dispose();
    }
  });

  it("re-sends unresolved pre-cursor cards as pinnedEvents on chatLogV2 sequence resume", async () => {
    const harness = await startLogHost({ maxSequence: 6 });
    const preCursorApproval: AgentChatEventEnvelope = {
      sessionId: SESSION_ID,
      timestamp: "2026-04-06T00:00:01.000Z",
      sequence: 1,
      event: {
        type: "approval_request",
        itemId: "pinned-old-card",
        kind: "tool_call",
        requestKind: "structured_question",
        description: "Pick an option",
      },
    };
    const afterCursorApproval: AgentChatEventEnvelope = {
      sessionId: SESSION_ID,
      timestamp: "2026-04-06T00:00:05.000Z",
      sequence: 5,
      event: {
        type: "approval_request",
        itemId: "after-cursor-card",
        kind: "tool_call",
        requestKind: "structured_question",
        description: "Newer question",
      },
    };
    (harness.agentChatService as Record<string, unknown>).listUnresolvedPendingInputEnvelopes = vi.fn(
      async () => ({ envelopes: [preCursorApproval, afterCursorApproval], complete: true }),
    );
    fs.writeFileSync(
      harness.durablePath,
      [preCursorApproval, envelopeRow(2), envelopeRow(3), envelopeRow(4), afterCursorApproval, envelopeRow(6)]
        .map((entry) => line(entry))
        .join(""),
    );
    try {
      const client = await harness.connect("phone-resume-pinned", ["mobileChatSlimV1", "chatLogV2PinnedEventsV1"]);
      client.send("chat_subscribe", "resume-pinned-1", { sessionId: SESSION_ID, sinceSequence: 3, generation: 1, chatLogV2: true });
      const ack = await waitForEnvelope(client.envelopes, "chat_subscribe", "resume-pinned-1");
      const payload = ack.payload as {
        resumed?: boolean;
        resumeKind?: string;
        pinnedEvents?: AgentChatEventEnvelope[];
      };
      expect(payload.resumed).toBe(true);
      expect(payload.resumeKind).toBe("sequence");
      expect(payload.pinnedEvents?.map((event) => event.sequence)).toEqual([1]);
      await waitForValue(() => (harness.chatEventSequences(client.envelopes).length >= 3 ? true : null), "resumed rows");
      expect(harness.chatEventSequences(client.envelopes)).toEqual([4, 5, 6]);

      // Older iOS builds without `chatLogV2PinnedEventsV1` must not receive
      // pre-cursor `pinnedEvents` on sequence resume (avoids ChatLogStore holes).
      const legacyClient = await harness.connect("phone-resume-legacy", ["mobileChatSlimV1"]);
      legacyClient.send("chat_subscribe", "resume-pinned-legacy", { sessionId: SESSION_ID, sinceSequence: 3, generation: 1, chatLogV2: true });
      const legacyAck = await waitForEnvelope(legacyClient.envelopes, "chat_subscribe", "resume-pinned-legacy");
      expect((legacyAck.payload as { pinnedEvents?: unknown }).pinnedEvents).toBeUndefined();

      // An incomplete transcript inspection must omit `pinnedEvents` rather
      // than sending an authoritative list that wipes already-visible pins.
      (harness.agentChatService as Record<string, unknown>).listUnresolvedPendingInputEnvelopes = vi.fn(
        async () => ({ envelopes: [], complete: false }),
      );
      const incompleteClient = await harness.connect("phone-resume-incomplete", ["mobileChatSlimV1", "chatLogV2PinnedEventsV1"]);
      incompleteClient.send("chat_subscribe", "resume-pinned-incomplete", { sessionId: SESSION_ID, sinceSequence: 3, generation: 1, chatLogV2: true });
      const incompleteAck = await waitForEnvelope(incompleteClient.envelopes, "chat_subscribe", "resume-pinned-incomplete");
      expect((incompleteAck.payload as { pinnedEvents?: unknown }).pinnedEvents).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it("answers with an authoritative gap snapshot when the generation changed", async () => {
    const snapshotEvents = [envelopeRow(10), envelopeRow(11)];
    const harness = await startLogHost({ generation: 2, maxSequence: 11, history: { events: snapshotEvents } });
    fs.writeFileSync(harness.durablePath, snapshotEvents.map(line).join(""));
    try {
      const client = await harness.connect("phone-generation");
      client.send("chat_subscribe", "gen-1", { sessionId: SESSION_ID, sinceSequence: 3, generation: 1 });
      const ack = await waitForEnvelope(client.envelopes, "chat_subscribe", "gen-1");
      expect(ack.payload).toMatchObject({ gap: true, historyGeneration: 2, maxSequence: 11 });
      expect((ack.payload as { resumed?: boolean }).resumed).toBeUndefined();
      expect((ack.payload as { events: AgentChatEventEnvelope[] }).events.map((event) => event.sequence)).toEqual([10, 11]);
    } finally {
      await harness.dispose();
    }
  });

  it("answers with a gap snapshot when the missed span exceeds the resume cap", async () => {
    const harness = await startLogHost({ maxSequence: 30 });
    const rows = [line(envelopeRow(1))];
    for (let sequence = 2; sequence <= 30; sequence += 1) rows.push(line(envelopeRow(sequence, "y".repeat(100_000))));
    fs.writeFileSync(harness.durablePath, rows.join(""));
    try {
      const client = await harness.connect("phone-gap");
      client.send("chat_subscribe", "gap-1", { sessionId: SESSION_ID, sinceSequence: 1, generation: 1 });
      const ack = await waitForEnvelope(client.envelopes, "chat_subscribe", "gap-1");
      expect(ack.payload).toMatchObject({ gap: true, historyGeneration: 1 });
      expect(harness.agentChatService.getChatEventHistory).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  it("tails the durable transcript past the legacy 8 MB cap", async () => {
    // The legacy session-row file stopped at its cap; the durable file keeps
    // growing past it. The pump must follow the durable one.
    const harness = await startLogHost({
      legacyTranscript: `${line(envelopeRow(1))}[transcript truncated]\n`,
    });
    const padding = "z".repeat(1_000_000);
    const bigRows = Array.from({ length: 9 }, (_, index) => line(envelopeRow(index + 1, padding)));
    fs.writeFileSync(harness.durablePath, bigRows.join(""));
    expect(fs.statSync(harness.durablePath).size).toBeGreaterThan(8 * 1024 * 1024);
    try {
      const client = await harness.connect("phone-big");
      client.send("chat_subscribe", "big-1", { sessionId: SESSION_ID });
      await waitForEnvelope(client.envelopes, "chat_subscribe", "big-1");
      fs.appendFileSync(harness.durablePath, line(envelopeRow(10, "after the cap")));
      await waitForValue(() => (harness.chatEventSequences(client.envelopes).includes(10) ? true : null), "row past the cap");
    } finally {
      await harness.dispose();
    }
  });

  it("never skips pending-before-subscribe flushes or multi-chunk catch-up backlogs in the live fast path", async () => {
    let flushState: {
      range: { startOffset: number; endOffset: number } | null;
      queuedSeq: number;
      flushedSeq: number;
    } = { range: null, queuedSeq: 1, flushedSeq: 0 };
    let stateReadsWhilePending = 0;
    const harness = await startLogHost({
      generation: 1,
      maxSequence: 0,
      getKnownLiveTranscriptFlushState: () => {
        if (flushState.flushedSeq < flushState.queuedSeq) stateReadsWhilePending += 1;
        return flushState;
      },
    });
    try {
      const client = await harness.connect("phone-fastpath-guard");
      // Subscribe while event 1 is queued in memory (`queuedSeq: 1, flushedSeq: 0`)
      // and not yet on disk. The immediate post-subscribe poll sees an empty
      // file, so dirty MUST stay armed until `flushedSeq >= 1` is read to EOF.
      client.send("chat_subscribe", "sub-pending", { sessionId: SESSION_ID });
      await waitForEnvelope(client.envelopes, "chat_subscribe", "sub-pending");
      await waitForValue(() => (stateReadsWhilePending >= 2 ? true : null), "poll while flush still pending");

      // Now flush event 1 + a >128 KB multi-chunk backlog (events 2..4) marked
      // as live-broadcast. The first disk read hits the 128 KB delta cap
      // (`reachedEof: false`), so dirty must remain armed until event 4 lands.
      const chunk70k = "x".repeat(70_000);
      const batch = [
        line(envelopeRow(1, "queued-before-subscribe")),
        line(envelopeRow(2, chunk70k)),
        line(envelopeRow(3, chunk70k)),
        line(envelopeRow(4, "after-128k-delta-cap")),
      ].join("");
      fs.writeFileSync(harness.durablePath, batch, "utf8");
      const sizeAfterFlush = fs.statSync(harness.durablePath).size;
      flushState = {
        range: { startOffset: 0, endOffset: sizeAfterFlush },
        queuedSeq: 1,
        flushedSeq: 1,
      };

      await waitForValue(() => {
        const seqs = harness.chatEventSequences(client.envelopes);
        return [1, 2, 3, 4].every((n) => seqs.includes(n)) ? seqs : null;
      }, "all pending and multi-chunk backlog rows delivered");
      expect(harness.chatEventSequences(client.envelopes)).toEqual(expect.arrayContaining([1, 2, 3, 4]));
    } finally {
      await harness.dispose();
    }
  });
});

describe("syncRosterFanout focusProjectId scoping", () => {
  it("suppresses non-focused preview churn, still pushes turn-state/attention changes, and catches up in one delta on Hub return", async () => {
    vi.useFakeTimers();
    try {
      let tick = 0;
      let bgStatus: "running" | "idle" = "running";
      let bgAwaitingInput = false;
      const makeSnapshot = () => [
        {
          projectId: "proj-open",
          rootPath: "/work/open",
          displayName: "Open",
          repoOriginUrl: null,
          lastOpenedAt: "2026-12-12T10:00:00.000Z",
          booted: true,
          runningCount: 0,
          attentionCount: 0,
          lanes: [],
          chats: [{ id: "c-open", laneId: "l1", title: "Open", toolType: "agent_chat" as const, status: "idle" as const, lastActivityAt: "2026-12-12T10:00:00.000Z", preview: "steady" }],
        },
        {
          projectId: "proj-bg",
          rootPath: "/work/bg",
          displayName: "Background",
          repoOriginUrl: null,
          lastOpenedAt: "2026-12-12T10:00:00.000Z",
          booted: true,
          runningCount: bgStatus === "running" ? 1 : 0,
          attentionCount: bgAwaitingInput ? 1 : 0,
          lanes: [],
          chats: [{ id: "c-bg", laneId: "l2", title: "BG", toolType: "agent_chat" as const, status: bgStatus, awaitingInput: bgAwaitingInput, lastActivityAt: `2026-12-12T10:00:0${tick}.000Z`, preview: `step-${tick}` }],
        },
      ];
      type Peer = SyncRosterPeerState & { id: string };
      const peer: Peer = { ...createSyncRosterPeerState(), id: "phone-1" };
      const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const fanout = createSyncRosterFanout<Peer>({
        provider: { buildSnapshot: async () => makeSnapshot() },
        subscribers: () => (peer.rosterSubscribed ? [peer] : []),
        send: (_peer, type, payload) => {
          sent.push({ type, payload: payload as Record<string, unknown> });
          return true;
        },
        isDisposed: () => false,
        logger: { warn() {} },
        buildFailedLogEvent: "test",
        resumeIdentity: (p) => p.id,
        acceptsChatPatches: () => true,
        acceptsChatPages: () => true,
      });

      await fanout.subscribe(peer, null, null, "proj-open");
      expect(sent.map((m) => m.type)).toEqual(["roster_snapshot"]);
      sent.length = 0;

      // Preview & lastActivityAt churn on proj-bg while focused on proj-open: 0 deltas pushed.
      tick = 1;
      fanout.markDirty();
      await vi.advanceTimersByTimeAsync(300);
      tick = 2;
      fanout.markDirty();
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toHaveLength(0);

      // Turn-state / awaitingInput transition on proj-bg: DOES push immediately for Activity/widgets.
      const seqBeforeAttention = peer.rosterSeq;
      bgAwaitingInput = true;
      bgStatus = "idle";
      tick = 3;
      fanout.markDirty();
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.type).toBe("roster_delta");
      sent.length = 0;

      // Further preview churn after attention stays suppressed.
      tick = 4;
      fanout.markDirty();
      await vi.advanceTimersByTimeAsync(300);
      expect(sent).toHaveLength(0);

      // Phone returns to Hub (even with an in-flight sinceSeq 1 behind peer.rosterSeq): catches up in one delta, no snapshot.
      await fanout.subscribe(peer, null, seqBeforeAttention, null);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.type).toBe("roster_delta");
      const patched = (sent[0]!.payload.patched as Array<{ projectId: string }>) ?? [];
      expect(patched.map((p) => p.projectId)).toEqual(["proj-bg"]);
      fanout.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

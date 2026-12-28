import { reportBrainFailure } from "../../sentry/brainFailures";
import { WebSocket, type RawData } from "ws";
import {
  SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
  type SyncBrainStatusPayload,
  type SyncChangesetAckPayload,
  type SyncChangesetBatchPayload,
  type SyncClientStatus,
  type SyncCommandAckPayload,
  type SyncCommandResultPayload,
  type SyncDesktopConnectionDraft,
  type SyncEnvelope,
  type SyncHelloOkPayload,
  type SyncRemoteCommandAction,
  type SyncPeerMetadata,
  type SyncRunQuickCommandArgs,
} from "../../../../desktop/src/shared/types";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AdeDb } from "../../../../desktop/src/main/services/state/kvDb";
import { nowIso } from "../../../../desktop/src/main/services/shared/utils";
import type { DeviceRegistryService } from "./deviceRegistryService";
import {
  createSyncEnvelopeChunkAssembler,
  encodeSyncEnvelope,
  reassembleSyncEnvelopeFrame,
  resolveOutboundSyncCompression,
  SYNC_BINARY_ENVELOPES_CAPABILITY,
  SYNC_CHUNKED_ENVELOPES_CAPABILITY,
} from "./syncProtocol";
import {
  buildChangesetBatchPayload,
  DEFAULT_MAX_CHANGESET_BATCH_BYTES,
  DEFAULT_MAX_CHANGESET_BATCH_ROWS,
} from "./changesetPump";

type SyncPeerServiceArgs = {
  db: AdeDb;
  logger: Logger;
  deviceRegistryService: DeviceRegistryService;
  onStatusChange?: (status: SyncClientStatus) => void;
  onBrainStatus?: (payload: SyncBrainStatusPayload) => void;
  onRemoteChangesApplied?: () => void;
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type InternalStatus = SyncClientStatus;
type PendingChangesetBatch = {
  batchId: string;
  payload: SyncChangesetBatchPayload;
  sentAtMs: number;
  attemptCount: number;
  retryNotBeforeMs: number;
};

const CHANGESET_ACK_TIMEOUT_MS = 10_000;
// Keep role refresh inside its 10s activation budget; 5s leaves time for
// stale-host recovery and local listener startup after a dead TCP dial.
const VIEWER_CONNECT_TIMEOUT_MS = 5_000;
const MAX_CHANGESET_SEND_ATTEMPTS = 6;
const MAX_OUTBOUND_CHANGESET_BATCH_BYTES = DEFAULT_MAX_CHANGESET_BATCH_BYTES;
const MAX_OUTBOUND_CHANGESET_BATCH_ROWS = DEFAULT_MAX_CHANGESET_BATCH_ROWS;
const MIN_RECOVERY_CHANGESET_BATCH_BYTES = 16 * 1024;
const MIN_RECOVERY_CHANGESET_BATCH_ROWS = 16;
const MAX_CHANGESET_RECOVERY_LEVEL = 4;
const CHANGESET_RECOVERY_BACKOFF_BASE_MS = 250;
const CHANGESET_RECOVERY_BACKOFF_MAX_MS = 4_000;
// See syncHostService SYNC_EXPORT_VERSION_WINDOW.
const OUTBOUND_EXPORT_VERSION_WINDOW = 250_000;
const DEFAULT_PEER_HEARTBEAT_INTERVAL_MS = 60_000;

export function peerHeartbeatFallbackDelayMs(intervalMs: number): number {
  return Math.max(10_000, Math.max(5_000, Math.floor(intervalMs)) * 2);
}

export function createSyncPeerService(args: SyncPeerServiceArgs) {
  let ws: WebSocket | null = null;
  let disposed = false;
  let relayTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let heartbeatIntervalMs = DEFAULT_PEER_HEARTBEAT_INTERVAL_MS;
  let connectionDraft: SyncDesktopConnectionDraft | null = null;
  let latestBrainStatus: SyncBrainStatusPayload | null = null;
  // Persist the peer's outbound local db_version cursor in the local-only
  // (non-CRR) `sync_peer_changeset_watermarks` table so saving it never
  // advances `crsql_db_version` or emits a replicated changeset loop.
  const OUTBOUND_WATERMARK_PEER_ID = "__local_outbound__";
  const readPersistedOutboundLocalDbVersion = (): number | null => {
    try {
      const localSiteId = args.deviceRegistryService.getLocalSiteId();
      if (!localSiteId) return null;
      const row = args.db.get<{ db_version?: number }>(
        "select db_version from sync_peer_changeset_watermarks where peer_device_id = ? and host_site_id = ?",
        [OUTBOUND_WATERMARK_PEER_ID, localSiteId],
      );
      const version = Number(row?.db_version);
      if (Number.isFinite(version) && version >= 0) {
        return Math.min(Math.floor(version), args.db.sync.getDbVersion());
      }
    } catch {
      // Fall back to current db_version when the local-only watermark table is unavailable.
    }
    return null;
  };
  const persistOutboundLocalDbVersion = (version: number): void => {
    try {
      const localSiteId = args.deviceRegistryService.getLocalSiteId();
      if (!localSiteId) return;
      const normalized = Math.max(0, Math.floor(version));
      args.db.run(
        `insert into sync_peer_changeset_watermarks (peer_device_id, host_site_id, db_version, updated_at)
         values (?, ?, ?, ?)
         on conflict(peer_device_id, host_site_id) do update set
           db_version = excluded.db_version,
           updated_at = excluded.updated_at`,
        [OUTBOUND_WATERMARK_PEER_ID, localSiteId, normalized, nowIso()],
      );
    } catch {
      // Best-effort persistence; in-memory cursor stays accurate for this process.
    }
  };
  let outboundLocalDbVersion = readPersistedOutboundLocalDbVersion() ?? args.db.sync.getDbVersion();
  let latestRemoteDbVersion = 0;
  // Required by `SYNC_CHANGESET_ACK_WINDOW_CAPABILITY`: after a batch fails to
  // apply, reject subsequent pipelined batches past this cursor until the host
  // resends starting at or before it so CRDT holes cannot be skipped.
  let changesetApplyBlockedCursor: number | null = null;
  let pendingOutboundChangeset: PendingChangesetBatch | null = null;
  let outboundChangesetRecoveryLevel = 0;
  let outboundChangesetRecoveryNotBeforeMs = 0;
  let sendingLocalChanges = false;
  let flushLocalChangesAgain = false;
  let negotiatedOutboundCompression: "deflate" | null = null;
  const chunkAssembler = createSyncEnvelopeChunkAssembler();
  const pendingRequests = new Map<string, PendingRequest>();
  let pendingConnect: { resolve: () => void; reject: (error: Error) => void } | null = null;
  let pendingConnectSocket: WebSocket | null = null;
  let pendingConnectTimeout: ReturnType<typeof setTimeout> | null = null;

  const status: InternalStatus = {
    state: "disconnected",
    host: null,
    port: null,
    connectedAt: null,
    lastSeenAt: null,
    latencyMs: null,
    syncLag: null,
    lastRemoteDbVersion: 0,
    brainDeviceId: null,
    hostDeviceId: null,
    hostName: null,
    error: null,
    message: null,
    savedDraft: null,
  };

  const emitStatus = () => {
    status.lastRemoteDbVersion = latestRemoteDbVersion;
    status.savedDraft = connectionDraft
      ? {
          host: connectionDraft.host,
          port: connectionDraft.port,
          authKind: connectionDraft.authKind ?? "bootstrap",
          pairedDeviceId: connectionDraft.pairedDeviceId ?? null,
          lastRemoteDbVersion: connectionDraft.lastRemoteDbVersion ?? latestRemoteDbVersion,
        }
      : null;
    args.onStatusChange?.({ ...status });
  };

  const stopTimers = () => {
    if (relayTimer) {
      clearInterval(relayTimer);
      relayTimer = null;
    }
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const clearPendingRequests = (message: string) => {
    for (const [requestId, pending] of pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
      pendingRequests.delete(requestId);
    }
  };

  const applyDraft = (draft: SyncDesktopConnectionDraft | null) => {
    connectionDraft = draft
      ? {
          host: draft.host.trim(),
          port: Math.max(1, Math.floor(draft.port)),
          token: draft.token,
          authKind: draft.authKind ?? "bootstrap",
          pairedDeviceId: draft.pairedDeviceId ?? null,
          lastRemoteDbVersion: Math.max(0, Math.floor(draft.lastRemoteDbVersion ?? 0)),
        }
      : null;
    emitStatus();
  };

  const currentLocalPeerMetadata = (): SyncPeerMetadata => {
    const localDevice = args.deviceRegistryService.ensureLocalDevice();
    return {
      deviceId: localDevice.deviceId,
      deviceName: localDevice.name,
      platform: localDevice.platform,
      deviceType: localDevice.deviceType,
      siteId: localDevice.siteId,
      dbVersion: latestRemoteDbVersion,
      capabilities: [
        "changesetAck",
        SYNC_CHANGESET_ACK_WINDOW_CAPABILITY,
        SYNC_CHUNKED_ENVELOPES_CAPABILITY,
        SYNC_BINARY_ENVELOPES_CAPABILITY,
      ],
    };
  };

  const sendWireEnvelope = (
    socket: WebSocket,
    type: SyncEnvelope["type"],
    payload: unknown,
    requestId?: string | null,
  ): void => {
    socket.send(
      encodeSyncEnvelope({
        type,
        requestId,
        payload,
        ...resolveOutboundSyncCompression(socket.extensions, negotiatedOutboundCompression),
      }),
    );
  };

  const sendChangesetAck = (
    batch: SyncChangesetBatchPayload,
    ok: boolean,
    appliedDbVersion: number,
    appliedCount: number,
    error?: unknown,
  ) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const payload: SyncChangesetAckPayload = {
      batchId: batch.batchId,
      fromDbVersion: Number(batch.fromDbVersion ?? 0),
      toDbVersion: Number(batch.toDbVersion ?? 0),
      appliedDbVersion,
      appliedCount,
      ok,
      ...(error
        ? { error: { code: "changeset_apply_failed", message: error instanceof Error ? error.message : String(error) } }
        : {}),
    };
    sendWireEnvelope(ws, "changeset_ack", payload, batch.batchId);
  };

  const sendOutboundChangeset = (pending: PendingChangesetBatch) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      sendWireEnvelope(ws, "changeset_batch", pending.payload, pending.batchId);
      return true;
    } catch {
      return false;
    }
  };

  const changesetRecoveryBackoffMs = (level: number): number => {
    const boundedLevel = Math.max(1, Math.min(MAX_CHANGESET_RECOVERY_LEVEL, Math.floor(level)));
    return Math.min(
      CHANGESET_RECOVERY_BACKOFF_MAX_MS,
      CHANGESET_RECOVERY_BACKOFF_BASE_MS * (2 ** (boundedLevel - 1)),
    );
  };

  const outboundChangesetBatchLimits = (): { maxRows: number; maxBytes: number } => {
    const divisor = 2 ** Math.max(0, outboundChangesetRecoveryLevel);
    return {
      maxRows: Math.max(MIN_RECOVERY_CHANGESET_BATCH_ROWS, Math.floor(MAX_OUTBOUND_CHANGESET_BATCH_ROWS / divisor)),
      maxBytes: Math.max(MIN_RECOVERY_CHANGESET_BATCH_BYTES, Math.floor(MAX_OUTBOUND_CHANGESET_BATCH_BYTES / divisor)),
    };
  };

  const abandonPendingOutboundChangeset = (
    reason: "ack_timeout" | "ack_failed",
    nowMs: number,
    error: string | null = null,
  ): void => {
    const pending = pendingOutboundChangeset;
    if (!pending) return;
    pendingOutboundChangeset = null;
    outboundChangesetRecoveryLevel = Math.min(
      MAX_CHANGESET_RECOVERY_LEVEL,
      outboundChangesetRecoveryLevel + 1,
    );
    const backoffMs = changesetRecoveryBackoffMs(outboundChangesetRecoveryLevel);
    outboundChangesetRecoveryNotBeforeMs = nowMs + backoffMs;
    const limits = outboundChangesetBatchLimits();
    args.logger.warn("sync_peer.changeset_recovery_started", {
      abandonedBatchId: pending.batchId,
      fromDbVersion: pending.payload.fromDbVersion,
      toDbVersion: pending.payload.toDbVersion,
      attemptCount: pending.attemptCount,
      reason,
      error,
      recoveryLevel: outboundChangesetRecoveryLevel,
      backoffMs,
      maxRows: limits.maxRows,
      maxBytes: limits.maxBytes,
    });
  };

  const resendPendingOutboundChangeset = (pending: PendingChangesetBatch): boolean => {
    if (!sendOutboundChangeset(pending)) return false;
    pending.sentAtMs = Date.now();
    pending.attemptCount += 1;
    pending.retryNotBeforeMs = 0;
    return true;
  };

  const sendLocalChanges = async (): Promise<void> => {
    if (sendingLocalChanges) {
      flushLocalChangesAgain = true;
      return;
    }
    sendingLocalChanges = true;
    try {
      do {
        flushLocalChangesAgain = false;
        const activeSocket = ws;
        if (disposed || !activeSocket || activeSocket.readyState !== WebSocket.OPEN) return;
        const nowMs = Date.now();
        if (pendingOutboundChangeset) {
          const pending = pendingOutboundChangeset;
          const rejectedRetryDue = pending.retryNotBeforeMs > 0 && nowMs >= pending.retryNotBeforeMs;
          const ackTimedOut = pending.retryNotBeforeMs === 0
            && nowMs - pending.sentAtMs >= CHANGESET_ACK_TIMEOUT_MS;
          if (rejectedRetryDue || ackTimedOut) {
            if (pending.attemptCount >= MAX_CHANGESET_SEND_ATTEMPTS) {
              abandonPendingOutboundChangeset(ackTimedOut ? "ack_timeout" : "ack_failed", nowMs);
              return;
            }
            if (resendPendingOutboundChangeset(pending)) {
              args.logger.debug("sync_peer.changeset_ack_retry", {
                batchId: pending.batchId,
                attemptCount: pending.attemptCount,
                trigger: ackTimedOut ? "timeout" : "rejected",
              });
            }
          }
          return;
        }
        if (nowMs < outboundChangesetRecoveryNotBeforeMs) return;
        const currentDbVersion = args.db.sync.getDbVersion();
        if (currentDbVersion <= outboundLocalDbVersion) return;
        const localSiteId = args.deviceRegistryService.getLocalSiteId();
        const batchLimits = outboundChangesetBatchLimits();
        // Bounded export — scan a db_version window, not the whole backlog. An
        // open-ended scan of a deep backlog aborts under concurrent writes
        // (SQLITE_ABORT), permanently stalling the relay; empty windows advance
        // the cursor so sparse ranges are crossed in a few ticks. Run off-thread
        // when the database exposes `exportChangesSinceOffThread` so large CRDT
        // exports never stall the brain event loop.
        const exportFromVersion = outboundLocalDbVersion;
        const scanThroughDbVersion = Math.min(
          exportFromVersion + OUTBOUND_EXPORT_VERSION_WINDOW,
          currentDbVersion,
        );
        const exported = await (args.db.sync.exportChangesSinceOffThread ?? args.db.sync.exportChangesSince)(
          exportFromVersion,
          { maxRows: batchLimits.maxRows * 4, throughDbVersion: scanThroughDbVersion },
        );
        // Socket may have disconnected or cursor may have been reset while the
        // off-thread export ran.
        if (
          disposed
          || ws !== activeSocket
          || activeSocket.readyState !== WebSocket.OPEN
          || pendingOutboundChangeset
          || outboundLocalDbVersion !== exportFromVersion
        ) {
          return;
        }
        const exportedThroughDbVersion = exported.length > 0
          ? Number(exported[exported.length - 1].db_version)
          : scanThroughDbVersion;
        const changes = exported.filter((change) => change.site_id === localSiteId);
        const previousDbVersion = outboundLocalDbVersion;
        if (!changes.length) {
          outboundLocalDbVersion = exportedThroughDbVersion;
          continue;
        }
        const payload = buildChangesetBatchPayload({
          deviceId: currentLocalPeerMetadata().deviceId,
          reason: "relay",
          fromDbVersion: previousDbVersion,
          toDbVersion: exportedThroughDbVersion,
          changes,
          maxRows: batchLimits.maxRows,
          maxBytes: batchLimits.maxBytes,
        });
        if (!payload) return;
        const pending: PendingChangesetBatch = {
          batchId: payload.batchId,
          payload,
          sentAtMs: 0,
          attemptCount: 0,
          retryNotBeforeMs: 0,
        };
        if (!sendOutboundChangeset(pending)) return;
        pending.sentAtMs = Date.now();
        pending.attemptCount = 1;
        outboundChangesetRecoveryNotBeforeMs = 0;
        pendingOutboundChangeset = pending;
      } while (flushLocalChangesAgain && !pendingOutboundChangeset);
    } finally {
      sendingLocalChanges = false;
    }
  };

  const triggerSendLocalChanges = (): void => {
    void sendLocalChanges().catch((error) => {
      args.logger.warn("sync_peer.relay_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const startRelay = () => {
    stopTimers();
    relayTimer = setInterval(() => {
      triggerSendLocalChanges();
    }, 400);
  };

  const scheduleHeartbeatFallback = (nextIntervalMs = heartbeatIntervalMs) => {
    heartbeatIntervalMs = Math.max(5_000, Math.floor(nextIntervalMs));
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      sendWireEnvelope(ws, "heartbeat", {
        kind: "ping",
        sentAt: nowIso(),
        dbVersion: latestRemoteDbVersion,
      });
      scheduleHeartbeatFallback();
    }, peerHeartbeatFallbackDelayMs(heartbeatIntervalMs));
    heartbeatTimer.unref?.();
  };

  const disconnectInternal = (state: SyncClientStatus["state"], message: string | null, error: string | null) => {
    stopTimers();
    chunkAssembler.reset();
    negotiatedOutboundCompression = null;
    changesetApplyBlockedCursor = null;
    flushLocalChangesAgain = false;
    if (pendingConnectTimeout) clearTimeout(pendingConnectTimeout);
    pendingConnectTimeout = null;
    pendingConnectSocket = null;
    if (pendingConnect) {
      pendingConnect.reject(new Error(error ?? message ?? "Sync peer disconnected."));
      pendingConnect = null;
    }
    if (ws) {
      try {
        ws.removeAllListeners();
        if (ws.readyState === WebSocket.CONNECTING) {
          // ws emits an error when terminate() aborts a pre-open connection.
          // Keep a listener while teardown runs so that expected abort cannot
          // escape as an uncaught exception.
          ws.once("error", () => {});
          ws.terminate();
        }
        else ws.close();
      } catch {
        // ignore
      }
    }
    ws = null;
    pendingOutboundChangeset = null;
    outboundChangesetRecoveryLevel = 0;
    outboundChangesetRecoveryNotBeforeMs = 0;
    latestBrainStatus = null;
    status.state = state;
    status.connectedAt = null;
    status.lastSeenAt = null;
    status.latencyMs = null;
    status.syncLag = null;
    status.brainDeviceId = null;
    status.hostDeviceId = null;
    status.hostName = null;
    status.message = message;
    status.error = error;
    clearPendingRequests(error ?? message ?? "Sync peer disconnected.");
    emitStatus();
  };

  const handleMessage = (raw: RawData) => {
    const envelope = reassembleSyncEnvelopeFrame(raw, chunkAssembler);
    if (!envelope) return;
    status.lastSeenAt = nowIso();
    if (status.state === "connected") scheduleHeartbeatFallback();
    switch (envelope.type) {
      case "hello_ok": {
        const payload = envelope.payload as SyncHelloOkPayload & { host?: SyncPeerMetadata };
        const host = payload.host ?? payload.brain;
        negotiatedOutboundCompression = payload.compression?.codec === "deflate" ? "deflate" : null;
        changesetApplyBlockedCursor = null;
        // Do NOT advance `latestRemoteDbVersion` to `payload.serverDbVersion`
        // before catch-up `changeset_batch` frames are actually applied, and do
        // NOT clamp `outboundLocalDbVersion` to `getDbVersion()` (which would
        // silently drop local edits made while disconnected).
        status.state = "connected";
        status.connectedAt = nowIso();
        status.message = `Connected to host ${host.deviceName}.`;
        status.error = null;
        status.brainDeviceId = payload.brain.deviceId;
        status.hostDeviceId = host.deviceId;
        status.hostName = host.deviceName;
        emitStatus();
        startRelay();
        scheduleHeartbeatFallback(payload.heartbeatIntervalMs);
        pendingConnect?.resolve();
        if (pendingConnectTimeout) clearTimeout(pendingConnectTimeout);
        pendingConnectTimeout = null;
        pendingConnectSocket = null;
        pendingConnect = null;
        break;
      }
      case "hello_error": {
        const payload = envelope.payload as { message?: string };
        pendingConnect?.reject(new Error(payload?.message ?? "Sync peer authentication failed."));
        if (pendingConnectTimeout) clearTimeout(pendingConnectTimeout);
        pendingConnectTimeout = null;
        pendingConnectSocket = null;
        pendingConnect = null;
        disconnectInternal("error", null, payload?.message ?? "Sync peer authentication failed.");
        break;
      }
      case "changeset_batch": {
        const payload = (envelope.payload ?? {}) as SyncChangesetBatchPayload;
        const fromDbVersion = Math.max(0, Math.floor(payload.fromDbVersion ?? 0));
        if (changesetApplyBlockedCursor !== null && fromDbVersion > changesetApplyBlockedCursor) {
          sendChangesetAck(
            payload,
            false,
            args.db.sync.getDbVersion(),
            0,
            new Error("Blocked after prior changeset apply failure; awaiting resend from applied cursor."),
          );
          break;
        }
        const changes = Array.isArray(payload.changes) ? payload.changes : [];
        try {
          let appliedCount = 0;
          if (changes.length) {
            try {
              appliedCount = args.db.sync.applyChanges(changes).appliedCount;
            } catch (error) {
              reportBrainFailure("peer_apply", error);
              throw error;
            }
            args.onRemoteChangesApplied?.();
          }
          changesetApplyBlockedCursor = null;
          latestRemoteDbVersion = Math.max(latestRemoteDbVersion, Math.floor(payload.toDbVersion ?? latestRemoteDbVersion));
          if (connectionDraft) connectionDraft.lastRemoteDbVersion = latestRemoteDbVersion;
          sendChangesetAck(payload, true, args.db.sync.getDbVersion(), appliedCount);
          emitStatus();
        } catch (error) {
          // Block against the failed batch's starting cursor (not `latestRemoteDbVersion`,
          // which `hello_ok` or outbound acks may already have advanced to the host head)
          // so later pipelined catch-up batches cannot bypass the guard and skip failed rows.
          changesetApplyBlockedCursor = changesetApplyBlockedCursor === null
            ? fromDbVersion
            : Math.min(changesetApplyBlockedCursor, fromDbVersion);
          sendChangesetAck(payload, false, args.db.sync.getDbVersion(), 0, error);
          throw error;
        }
        break;
      }
      case "changeset_ack": {
        const payload = envelope.payload as SyncChangesetAckPayload;
        if (!pendingOutboundChangeset || payload.batchId !== pendingOutboundChangeset.batchId) break;
        if (!payload.ok) {
          const nowMs = Date.now();
          const message = payload.error?.message ?? "Changeset apply failed.";
          if (pendingOutboundChangeset.attemptCount >= MAX_CHANGESET_SEND_ATTEMPTS) {
            abandonPendingOutboundChangeset("ack_failed", nowMs, message);
            break;
          }
          const retryInMs = changesetRecoveryBackoffMs(pendingOutboundChangeset.attemptCount);
          pendingOutboundChangeset.retryNotBeforeMs = nowMs + retryInMs;
          args.logger.warn("sync_peer.changeset_ack_failed", {
            batchId: pendingOutboundChangeset.batchId,
            attemptCount: pendingOutboundChangeset.attemptCount,
            retryInMs,
            error: message,
          });
          break;
        }
        if (payload.toDbVersion < pendingOutboundChangeset.payload.toDbVersion) break;
        const recoveryLevel = outboundChangesetRecoveryLevel;
        // `payload.toDbVersion` echoes this peer's LOCAL db_version, never the
        // host's remote db_version — keep the two clocks strictly separate so
        // outbound ACKs never corrupt `latestRemoteDbVersion`.
        outboundLocalDbVersion = Math.max(outboundLocalDbVersion, pendingOutboundChangeset.payload.toDbVersion);
        persistOutboundLocalDbVersion(outboundLocalDbVersion);
        pendingOutboundChangeset = null;
        outboundChangesetRecoveryLevel = 0;
        outboundChangesetRecoveryNotBeforeMs = 0;
        if (recoveryLevel > 0) {
          args.logger.debug("sync_peer.changeset_recovery_reset", {
            previousRecoveryLevel: recoveryLevel,
          });
        }
        emitStatus();
        break;
      }
      case "brain_status": {
        const payload = envelope.payload as SyncBrainStatusPayload;
        const host = payload.host ?? payload.brain;
        latestBrainStatus = payload;
        status.brainDeviceId = payload.brain.deviceId;
        status.hostDeviceId = host.deviceId;
        status.hostName = host.deviceName;
        const localDeviceId = args.deviceRegistryService.getLocalDeviceId();
        const localPeer = payload.connectedPeers.find((peer) => peer.deviceId === localDeviceId) ?? null;
        status.latencyMs = localPeer?.latencyMs ?? null;
        status.syncLag = localPeer?.syncLag ?? 0;
        args.onBrainStatus?.(payload);
        emitStatus();
        break;
      }
      case "heartbeat": {
        const payload = envelope.payload as { kind?: string; sentAt?: string };
        if (payload?.kind === "ping" && ws && ws.readyState === WebSocket.OPEN) {
          sendWireEnvelope(
            ws,
            "heartbeat",
            {
              kind: "pong",
              sentAt: payload.sentAt ?? nowIso(),
              dbVersion: latestRemoteDbVersion,
            },
            envelope.requestId ?? null,
          );
        }
        break;
      }
      case "command_ack":
      case "command_result": {
        const requestId = envelope.requestId ?? null;
        if (!requestId) break;
        const pending = pendingRequests.get(requestId);
        if (!pending) break;
        if (envelope.type === "command_result") {
          clearTimeout(pending.timer);
          pendingRequests.delete(requestId);
          const payload = envelope.payload as SyncCommandResultPayload;
          if (payload.ok) {
            pending.resolve(payload.result ?? null);
          } else {
            pending.reject(new Error(payload.error?.message ?? "Remote command failed."));
          }
        } else {
          const payload = envelope.payload as SyncCommandAckPayload;
          if (!payload.accepted) {
            clearTimeout(pending.timer);
            pendingRequests.delete(requestId);
            pending.reject(new Error(payload.message ?? "Remote command rejected."));
          }
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    setSavedDraft(draft: SyncDesktopConnectionDraft | null): void {
      applyDraft(draft);
    },

    async connect(draft: SyncDesktopConnectionDraft): Promise<void> {
      if (disposed) {
        throw new Error("Sync peer service is disposed.");
      }
      this.disconnect({ preserveDraft: true });
      applyDraft(draft);
      latestRemoteDbVersion = Math.max(0, Math.floor(draft.lastRemoteDbVersion ?? 0));
      status.state = "connecting";
      status.host = draft.host.trim();
      status.port = Math.max(1, Math.floor(draft.port));
      status.message = `Connecting to ${status.host}:${String(status.port)}...`;
      status.error = null;
      emitStatus();

      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(`ws://${status.host}:${String(status.port)}`);
        ws = socket;
        pendingConnect = { resolve, reject };
        pendingConnectSocket = socket;
        pendingConnectTimeout = setTimeout(() => {
          if (pendingConnectSocket !== socket || !pendingConnect) return;
          const error = Object.assign(
            new Error(`Connection to ${status.host}:${String(status.port)} timed out after ${VIEWER_CONNECT_TIMEOUT_MS}ms.`),
            { code: "ETIMEDOUT" },
          );
          pendingConnect?.reject(error);
          pendingConnect = null;
          pendingConnectSocket = null;
          pendingConnectTimeout = null;
          disconnectInternal("error", null, error.message);
        }, VIEWER_CONNECT_TIMEOUT_MS);

        const cleanup = () => {
          socket.removeListener("open", onOpen);
          socket.removeListener("error", onError);
        };

        const onOpen = () => {
          cleanup();
          const peer = currentLocalPeerMetadata();
          const auth = draft.authKind === "paired" && draft.pairedDeviceId
            ? {
                kind: "paired" as const,
                deviceId: draft.pairedDeviceId,
                secret: draft.token,
              }
            : {
                kind: "bootstrap" as const,
                token: draft.token,
              };
          sendWireEnvelope(
            socket,
            "hello",
            {
              peer,
              compression: ["deflate"],
              auth,
            },
            "hello",
          );
        };

        const onError = (error: Error) => {
          cleanup();
          pendingConnect?.reject(error);
          if (pendingConnectSocket === socket) {
            if (pendingConnectTimeout) clearTimeout(pendingConnectTimeout);
            pendingConnectTimeout = null;
            pendingConnectSocket = null;
          }
          pendingConnect = null;
          disconnectInternal("error", null, error.message);
        };

        socket.once("open", onOpen);
        socket.once("error", onError);
        socket.on("message", (raw) => {
          try {
            handleMessage(raw);
          } catch (error) {
            args.logger.warn("sync_peer.message_failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
        socket.on("close", () => {
          if (disposed) return;
          if (pendingConnectSocket === socket) {
            if (pendingConnectTimeout) clearTimeout(pendingConnectTimeout);
            pendingConnectTimeout = null;
            pendingConnectSocket = null;
          }
          if (pendingConnect) {
            pendingConnect.reject(new Error("Connection closed before authentication completed."));
            pendingConnect = null;
          }
          disconnectInternal("disconnected", "Disconnected from host.", null);
        });
      });
    },

    disconnect(options: { preserveDraft?: boolean } = {}): void {
      const nextDraft = options.preserveDraft ? connectionDraft : null;
      disconnectInternal("disconnected", connectionDraft ? "Disconnected from host." : null, null);
      if (!options.preserveDraft) {
        applyDraft(null);
      } else {
        applyDraft(nextDraft);
      }
    },

    getStatus(): SyncClientStatus {
      return { ...status };
    },

    getLatestBrainStatus(): SyncBrainStatusPayload | null {
      return latestBrainStatus ? { ...latestBrainStatus, connectedPeers: [...latestBrainStatus.connectedPeers] } : null;
    },

    getConnectionDraft(): SyncDesktopConnectionDraft | null {
      return connectionDraft ? { ...connectionDraft } : null;
    },

    isConnected(): boolean {
      return status.state === "connected" && Boolean(ws) && ws?.readyState === WebSocket.OPEN;
    },

    flushLocalChanges(): void {
      triggerSendLocalChanges();
    },

    acknowledgeLocalDbVersion(): void {
      pendingOutboundChangeset = null;
      outboundChangesetRecoveryLevel = 0;
      outboundChangesetRecoveryNotBeforeMs = 0;
      outboundLocalDbVersion = args.db.sync.getDbVersion();
      persistOutboundLocalDbVersion(outboundLocalDbVersion);
    },

    async executeRemoteCommand(action: SyncRemoteCommandAction | (string & {}), commandArgs: Record<string, unknown>): Promise<unknown> {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        throw new Error("Not connected to a host device.");
      }
      const requestId = `sync-command-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const promise = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(requestId);
          reject(new Error("Timed out waiting for remote command result."));
        }, 20_000);
        pendingRequests.set(requestId, { resolve, reject, timer });
      });
      sendWireEnvelope(
        ws,
        "command",
        {
          commandId: requestId,
          action,
          args: commandArgs,
        },
        requestId,
      );
      return await promise;
    },

    async runQuickCommand(argsIn: SyncRunQuickCommandArgs): Promise<unknown> {
      return await this.executeRemoteCommand("work.runQuickCommand", argsIn);
    },

    async dispose(): Promise<void> {
      disposed = true;
      this.disconnect();
    },
  };
}

export type SyncPeerService = ReturnType<typeof createSyncPeerService>;

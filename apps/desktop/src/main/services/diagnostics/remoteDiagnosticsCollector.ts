import { createHash } from "node:crypto";
import type { CloudInstance } from "../../../../../account-directory/src/cloud/contract";
import { isCloudInstanceId } from "../../../shared/adeCloud";
import { CLOUD_MACHINE_KEY_METADATA } from "../../../shared/cloudMachineOfInstance";
import {
  classifyDiagnosticRemoteError,
  normalizeDiagnosticRemoteRoute,
  normalizeDiagnosticRemoteState,
  REMOTE_REPORT_DEFAULT_MAX_BYTES,
  type DiagnosticRemoteDiagnostics,
  type DiagnosticRemoteLiveReport,
  type DiagnosticRemoteLiveStatus,
  type DiagnosticRemoteMachineDetail,
  type DiagnosticRemoteMachineKind,
  type DiagnosticRemoteTargetHint,
} from "../../../shared/remoteDiagnostics";
import type {
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeConnectionStatus,
} from "../../../shared/types/remoteRuntime";
import { isCloudMacId } from "../adeCloud/cloudComputerRules";
import { withDeadline, withTimeout } from "../shared/withTimeout";

/** Timeout for fetching a remote brain's live redacted report over an open link. */
const REMOTE_DIAGNOSTICS_RPC_TIMEOUT_MS = 7_500;
/** Timeout for a read-only cloud instance status lookup (never wakes a sleeping box). */
const CLOUD_INSTANCE_READ_TIMEOUT_MS = 3_000;
/** Maximum configured/cloud machines listed in the structured remote context section. */
const MAX_REMOTE_MACHINE_DETAILS = 20;

export type RemoteDiagnosticsTargetHint = DiagnosticRemoteTargetHint & {
  surface: string;
};

export type RemoteDiagnosticsCollectorDeps = {
  getSnapshot: () => RemoteRuntimeConnectionSnapshot | null;
  /** Cached cloud instances already in memory (zero network, never wakes a box). */
  getCachedCloudInstances?: () => readonly CloudInstance[] | null;
  /** Synchronous in-memory check that a machine key belongs to a known DAEX Cloud computer. */
  isKnownCloudMachineKey?: (machineKey: string) => boolean;
  /** Read-only `GET /cloud/instances/:id` for a confirmed primary cloud box when not cached (never wakes). */
  readCloudInstance?: (instanceId: string) => Promise<CloudInstance | null>;
  /** Calls `machine.diagnostics` ONLY over an already-connected link (never dials or wakes). */
  callConnectedMachine: (
    targetId: string,
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs?: number },
  ) => Promise<{ connected: true; value: unknown } | { connected: false }>;
  /** Link round-trip time in ms, when measured. */
  getLinkRoundTripMs?: (targetId: string) => number | null;
  logger?: { warn?: (event: string, fields?: Record<string, unknown>) => void };
  rpcTimeoutMs?: number;
  cloudReadTimeoutMs?: number;
};

function hashMachineId(raw: string): string {
  return `machine#${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}

function isoOrNull(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function nonEmptySingleLine(value: unknown, maxChars = 64): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, maxChars) : null;
}

function machineKeyOf(conn: RemoteRuntimeConnectionStatus): string | null {
  return conn.target.pairedMachine?.machineKey?.trim() || null;
}

function confirmedCloudInstanceId(
  conn: RemoteRuntimeConnectionStatus,
  isKnownCloudMachineKey?: (machineKey: string) => boolean,
): string | null {
  const host = conn.target.hostname?.trim() || "";
  if (!host || !isCloudInstanceId(host)) return null;
  if (isCloudMacId(host)) return host;
  if (conn.cloudResting === true) return host;
  const key = machineKeyOf(conn);
  if (conn.target.transport === "paired" && key && isKnownCloudMachineKey?.(key)) return host;
  return null;
}

function matchCloudInstance(
  conn: RemoteRuntimeConnectionStatus,
  byMachineKey: ReadonlyMap<string, CloudInstance>,
  byInstanceId: ReadonlyMap<string, CloudInstance>,
): CloudInstance | null {
  const key = machineKeyOf(conn);
  if (key) {
    const byKey = byMachineKey.get(key);
    if (byKey) return byKey;
  }
  const host = conn.target.hostname?.trim() || "";
  return host && isCloudInstanceId(host) ? byInstanceId.get(host) ?? null : null;
}

function kindOf(
  conn: RemoteRuntimeConnectionStatus,
  cloud: CloudInstance | null,
  isKnownCloudMachineKey?: (machineKey: string) => boolean,
): DiagnosticRemoteMachineKind {
  const instanceId = cloud?.id ?? confirmedCloudInstanceId(conn, isKnownCloudMachineKey);
  if (instanceId) return isCloudMacId(instanceId) ? "cloud_mac" : "cloud_linux";
  if (conn.cloudResting === true) return "cloud_linux";
  return conn.target.transport === "paired" ? "paired" : "ssh";
}

function cloudFactsOf(cloud: CloudInstance | null): DiagnosticRemoteMachineDetail["cloud"] {
  if (!cloud) return null;
  return {
    status: cloud.status,
    type: cloud.type ?? null,
    region: cloud.region ?? null,
    cpu: cloud.resources?.cpu ?? null,
    memoryGb: cloud.resources?.memory ?? null,
    diskGb: cloud.resources?.disk ?? null,
    autoSleep: typeof cloud.autoSleep === "boolean" ? cloud.autoSleep : null,
    idleTimeoutSeconds: cloud.idleTimeoutSeconds ?? null,
    channel: cloud.channel ?? null,
    templateVersion: cloud.templateVersion ?? null,
    targetTemplate: cloud.targetTemplate ?? null,
    updateState: cloud.updateState ?? null,
    statusReasonCode: nonEmptySingleLine(cloud.statusReason?.code, 64),
    pastDue: cloud.pastDue ? true : null,
    createdAt: isoOrNull(cloud.created != null ? (cloud.created > 1e12 ? cloud.created : cloud.created * 1_000) : null),
    updatedAt: isoOrNull(cloud.updatedAt),
  };
}

function targetHashOfConnection(conn: RemoteRuntimeConnectionStatus, cloud: CloudInstance | null): string {
  const identity = machineKeyOf(conn) ?? cloud?.id ?? conn.target.id;
  return hashMachineId(identity);
}

function pickPrimaryConnection(
  connections: readonly RemoteRuntimeConnectionStatus[],
  hint: RemoteDiagnosticsTargetHint,
): { connection: RemoteRuntimeConnectionStatus | null; explicitRequested: boolean } {
  const requestedId = hint.remoteTargetId?.trim() || null;
  const requestedKey = hint.remoteMachineKey?.trim() || null;
  if (requestedId || requestedKey) {
    // When a caller explicitly named a target (e.g. a notice captured before a
    // machine was removed or re-paired), never substitute another machine's logs.
    if (requestedId) {
      const exact = connections.find((conn) => conn.target.id === requestedId) ?? null;
      if (exact) return { connection: exact, explicitRequested: true };
    }
    if (requestedKey) {
      const byKey = connections.find((conn) => machineKeyOf(conn) === requestedKey) ?? null;
      if (byKey) return { connection: byKey, explicitRequested: true };
    }
    return { connection: null, explicitRequested: true };
  }
  if (connections.length === 0) return { connection: null, explicitRequested: false };
  // No explicit target (e.g. Settings → Send a report while not viewing a remote
  // workspace): prefer a connected machine (most recently connected first), else
  // a machine in error state, else the most recently connected configured machine.
  const connected = connections
    .filter((conn) => conn.state === "connected")
    .sort((a, b) => (b.connectedAt ?? b.target.lastConnectedAt ?? 0) - (a.connectedAt ?? a.target.lastConnectedAt ?? 0));
  if (connected[0]) return { connection: connected[0], explicitRequested: false };
  const errored = connections
    .filter((conn) => conn.state === "error")
    .sort((a, b) => (b.lastAttemptedAt ?? 0) - (a.lastAttemptedAt ?? 0));
  if (errored[0]) return { connection: errored[0], explicitRequested: false };
  const recent = [...connections]
    .sort((a, b) => (b.target.lastConnectedAt ?? b.lastAttemptedAt ?? 0) - (a.target.lastConnectedAt ?? a.lastAttemptedAt ?? 0));
  return { connection: recent[0] ?? null, explicitRequested: false };
}

function classifyRpcFailure(error: unknown): DiagnosticRemoteLiveStatus {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : null;
  if (code === -32601 || /method not found|unknown method|not supported/i.test(msg)) {
    return "unsupported_brain_version";
  }
  if (/timed? ?out|abort/i.test(msg)) return "timed_out";
  return "failed";
}

function isCloudStatusAsleep(status: string | null | undefined): boolean {
  if (!status) return false;
  const s = status.toLowerCase();
  return s === "sleeping" || s === "stopped" || s === "stopping" || s === "suspended" || s === "paused";
}

function parseLiveReport(
  targetHash: string,
  value: unknown,
): DiagnosticRemoteLiveReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.report !== "string" || !record.report.trim()) return null;
  return {
    targetHash,
    machineId: nonEmptySingleLine(record.machineId),
    appVersion: nonEmptySingleLine(record.appVersion),
    platform: nonEmptySingleLine(record.platform),
    arch: nonEmptySingleLine(record.arch),
    generatedAt: nonEmptySingleLine(record.generatedAt),
    truncated: record.truncated === true,
    report: record.report,
  };
}

/**
 * Collects privacy-safe remote/cloud machine context and, when the primary
 * target is already connected, pulls its redacted `machine.diagnostics` bundle.
 *
 * Guarantees:
 * - Never dials a disconnected target and never wakes a sleeping cloud box.
 * - Never sends private local/SSH hostnames to cloud endpoints.
 * - Never emits raw machine names, hostnames, IPs, or remote paths.
 * - Bounded by strict timeouts so it can never stall the Report dialog.
 */
export async function collectRemoteDiagnostics(
  deps: RemoteDiagnosticsCollectorDeps,
  hint: RemoteDiagnosticsTargetHint,
): Promise<DiagnosticRemoteDiagnostics | null> {
  if (hint.localOnly === true) return null;
  const snapshot = deps.getSnapshot();
  const connections = snapshot?.connections ?? [];
  const cachedInstances = (deps.getCachedCloudInstances?.() ?? []).filter((inst) => inst.status !== "deleted");

  if (connections.length === 0 && cachedInstances.length === 0) return null;

  const byMachineKey = new Map<string, CloudInstance>();
  const byInstanceId = new Map<string, CloudInstance>();
  for (const inst of cachedInstances) {
    byInstanceId.set(inst.id, inst);
    const key = inst.metadata?.[CLOUD_MACHINE_KEY_METADATA]?.trim();
    if (key) byMachineKey.set(key, inst);
  }

  const { connection: primary, explicitRequested } = pickPrimaryConnection(connections, hint);
  const rpcTimeoutMs = deps.rpcTimeoutMs ?? REMOTE_DIAGNOSTICS_RPC_TIMEOUT_MS;

  // Run the optional read-only cloud status lookup and the live remote RPC in
  // parallel so their timeouts never stack past the outer collection budget.
  const cachedPrimaryCloud = primary ? matchCloudInstance(primary, byMachineKey, byInstanceId) : null;
  const cloudLookupPromise = (() => {
    if (!primary || cachedPrimaryCloud || !deps.readCloudInstance) return Promise.resolve(null);
    const instanceId = confirmedCloudInstanceId(primary, deps.isKnownCloudMachineKey);
    if (!instanceId) return Promise.resolve(null);
    return withTimeout(
      deps.readCloudInstance(instanceId),
      deps.cloudReadTimeoutMs ?? CLOUD_INSTANCE_READ_TIMEOUT_MS,
    );
  })();

  // When the live connection is already open (`state === "connected"`) and not
  // marked resting or going away, trust the live link over a potentially stale
  // cached cloud status (which can still say `sleeping` right after a wake).
  const primaryConnectedAndAwake = primary != null
    && primary.state === "connected"
    && primary.cloudResting !== true
    && primary.hostGoingAway == null;
  const liveRpcPromise = (async (): Promise<
    | { status: DiagnosticRemoteLiveStatus; value: unknown }
    | null
  > => {
    if (!primary || !primaryConnectedAndAwake) return null;
    const rpcParams: Record<string, unknown> = {
      surface: hint.surface,
      maxBytes: REMOTE_REPORT_DEFAULT_MAX_BYTES,
      ...(hint.remoteProjectId?.trim() ? { projectId: hint.remoteProjectId.trim() } : {}),
    };
    try {
      const result = await withDeadline(
        deps.callConnectedMachine(
          primary.target.id,
          "machine.diagnostics",
          rpcParams,
          { timeoutMs: rpcTimeoutMs },
        ),
        rpcTimeoutMs,
        () => new Error("Remote diagnostics RPC timed out."),
      );
      if (!result.connected) return { status: "not_connected", value: null };
      return { status: "collected", value: result.value };
    } catch (error) {
      const status = classifyRpcFailure(error);
      deps.logger?.warn?.("diagnostics.remote_live_report_failed", {
        status,
        error: error instanceof Error ? error.message : String(error),
      });
      return { status, value: null };
    }
  })();

  const [freshCloud, liveRpcOutcome] = await Promise.all([cloudLookupPromise, liveRpcPromise]);
  if (freshCloud && freshCloud.status !== "deleted") {
    byInstanceId.set(freshCloud.id, freshCloud);
    const key = freshCloud.metadata?.[CLOUD_MACHINE_KEY_METADATA]?.trim();
    if (key) byMachineKey.set(key, freshCloud);
  }

  const seenCloudIds = new Set<string>();
  const details: DiagnosticRemoteMachineDetail[] = [];

  const toConnectionDetail = (conn: RemoteRuntimeConnectionStatus): DiagnosticRemoteMachineDetail => {
    const cloud = matchCloudInstance(conn, byMachineKey, byInstanceId);
    if (cloud) seenCloudIds.add(cloud.id);
    const error = classifyDiagnosticRemoteError(conn.lastErrorInfo, conn.lastError);
    const errorCode = conn.lastErrorInfo?.failure ?? conn.lastErrorInfo?.kind ?? null;
    const latency = conn.route?.latencyMs ?? deps.getLinkRoundTripMs?.(conn.target.id) ?? null;
    return {
      targetHash: targetHashOfConnection(conn, cloud),
      isPrimary: primary?.target.id === conn.target.id,
      kind: kindOf(conn, cloud, deps.isKnownCloudMachineKey),
      connectionState: normalizeDiagnosticRemoteState(conn.state),
      route: normalizeDiagnosticRemoteRoute(conn.route?.kind) ?? "none",
      runtimeVersion: conn.appVersion ?? conn.version ?? conn.target.runtimeBinaryVersion ?? null,
      arch: conn.arch ?? conn.target.lastSeenArch ?? null,
      lastConnectedAt: isoOrNull(conn.connectedAt ?? conn.target.lastConnectedAt),
      latencyMs: typeof latency === "number" && Number.isFinite(latency) ? latency : null,
      projectCount: Array.isArray(conn.projects) ? conn.projects.length : null,
      error,
      errorCode,
      cloud: cloudFactsOf(cloud),
    };
  };

  const requestedKey = hint.remoteMachineKey?.trim() || null;
  const requestedCloud = !primary && requestedKey ? byMachineKey.get(requestedKey) ?? null : null;

  // Always reserve the first slot for the primary connection or explicitly
  // requested cloud box so it is never truncated behind 20+ other targets.
  if (primary) {
    details.push(toConnectionDetail(primary));
  } else if (requestedCloud) {
    seenCloudIds.add(requestedCloud.id);
    details.push({
      targetHash: hashMachineId(requestedKey ?? requestedCloud.id),
      isPrimary: true,
      kind: isCloudMacId(requestedCloud.id) ? "cloud_mac" : "cloud_linux",
      connectionState: "not_configured",
      route: "none",
      cloud: cloudFactsOf(requestedCloud),
    });
  }

  for (const conn of connections) {
    if (details.length >= MAX_REMOTE_MACHINE_DETAILS) break;
    if (primary && conn.target.id === primary.target.id) continue;
    details.push(toConnectionDetail(conn));
  }

  // Also include cached cloud computers that don't currently have a saved target
  // entry (for example a newly launching or sleeping cloud box not yet paired here).
  for (const inst of cachedInstances) {
    if (details.length >= MAX_REMOTE_MACHINE_DETAILS) break;
    if (seenCloudIds.has(inst.id)) continue;
    const key = inst.metadata?.[CLOUD_MACHINE_KEY_METADATA]?.trim() || null;
    details.push({
      targetHash: hashMachineId(key ?? inst.id),
      isPrimary: !explicitRequested && !primary && details.length === 0,
      kind: isCloudMacId(inst.id) ? "cloud_mac" : "cloud_linux",
      connectionState: "not_configured",
      route: "none",
      cloud: cloudFactsOf(inst),
    });
  }

  const primaryCloud = primary ? matchCloudInstance(primary, byMachineKey, byInstanceId) : requestedCloud;
  const primaryHash = primary
    ? targetHashOfConnection(primary, primaryCloud)
    : requestedCloud
      ? hashMachineId(requestedKey ?? requestedCloud.id)
      : explicitRequested
        ? hashMachineId(hint.remoteMachineKey?.trim() || hint.remoteTargetId?.trim() || "missing")
        : details[0]?.targetHash ?? null;

  let liveStatus: DiagnosticRemoteLiveStatus | null = null;
  let liveReport: DiagnosticRemoteLiveReport | null = null;

  if (primary && primaryHash) {
    if (primary.cloudResting === true || primary.hostGoingAway != null) {
      liveStatus = "asleep";
    } else if (primary.state !== "connected") {
      liveStatus = isCloudStatusAsleep(primaryCloud?.status) ? "asleep" : "not_connected";
    } else if (liveRpcOutcome) {
      if (liveRpcOutcome.status === "collected") {
        const parsed = parseLiveReport(primaryHash, liveRpcOutcome.value);
        if (parsed) {
          liveReport = parsed;
          liveStatus = "collected";
        } else {
          liveStatus = "failed";
        }
      } else {
        liveStatus = liveRpcOutcome.status;
      }
    } else {
      liveStatus = "not_connected";
    }
  } else if (requestedCloud) {
    liveStatus = isCloudStatusAsleep(requestedCloud.status) ? "asleep" : "not_connected";
  } else if (explicitRequested) {
    liveStatus = "not_connected";
  } else if (details[0]?.cloud) {
    liveStatus = isCloudStatusAsleep(details[0].cloud.status) ? "asleep" : "not_connected";
  }

  return {
    primaryTargetHash: primaryHash,
    liveStatus,
    machines: details,
    liveReport,
  };
}

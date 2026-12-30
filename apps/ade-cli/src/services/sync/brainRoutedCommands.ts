import type { WebSocket } from "ws";
import { reportBrainFailure } from "../../sentry/brainFailures";
import type {
  SyncCommandAckPayload,
  SyncCommandPayload,
  SyncCommandResultPayload,
  SyncEnvelope,
  SyncFileRequest,
  SyncFileResponsePayload,
  SyncPeerMetadata,
  SyncRemoteCommandDescriptor,
} from "../../../../desktop/src/shared/types";
import type { SyncPairingRecord } from "./syncPairingStore";
import { isSyncArtifactReadRequest } from "./syncFileRequests";
import {
  commandErrorResult,
  controllerCommandContext,
  evaluateRemoteCommandPolicy,
  isInteractiveControllerPeer,
  isLiveSessionCommand,
  ShowConnection,
  remoteCommandArgsFingerprint,
  type SyncRemoteCommandExecutionContext,
} from "./syncRemoteCommandService";
import { ROSTER_DIRTYING_COMMAND_ACTIONS } from "./syncRosterFanout";
import { invalidateLaneExistsCache } from "./rosterBuilder";
import { mobileCommandMayRunAgain, persistedMobileCommandResult } from "./mobileCommandLedger";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { safeJsonParse, writeTextAtomic } from "../../../../desktop/src/main/services/shared/utils";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import fs from "node:fs";

/**
 * Routes a `command` that names a registered project to that project's scope,
 * the brain-side twin of the project host's `remoteCommandExecutor`. Getting a
 * descriptor or executing may boot the project's runtime (never its sync
 * host), exactly as a routed command on a project host does.
 */
export type BrainProjectCommandRouter = {
  /** The registered project a command targets, or null when none matches. */
  resolveProjectId(target: { projectId?: string | null; projectRootPath?: string | null }): string | null;
  /**
   * Descriptors of the project actions a project runtime registers, to
   * advertise. Must not boot a project.
   */
  listDescriptors(): Promise<SyncRemoteCommandDescriptor[]>;
  getDescriptor(projectId: string, action: string): Promise<SyncRemoteCommandDescriptor | null>;
  execute(
    payload: SyncCommandPayload & { projectId: string },
    context: Pick<SyncRemoteCommandExecutionContext, "signal" | "controller" | "cliOrigin" | "attachmentOwner" | "showSink">,
  ): Promise<unknown>;
  /**
   * Runs a jailed proof read (`readArtifact` / `readArtifactRange`) in the
   * resolved registered project without opening it. Other file requests
   * are never routed here.
   */
  executeArtifactFileRequest?(
    projectId: string,
    payload: Extract<SyncFileRequest, { action: "readArtifact" | "readArtifactRange" }>,
    context: { isMobile: boolean },
  ): Promise<unknown>;
};

/** What routing needs from the handler's peer record. */
export type BrainRoutedCommandPeer = {
  ws: WebSocket;
  authKind?: "bootstrap" | "paired" | null;
  metadata: SyncPeerMetadata | null;
  pairingRecord: SyncPairingRecord | null;
  laneShareGuest?: object | null;
};

type SendEnvelope = (
  ws: WebSocket,
  type: SyncEnvelope["type"],
  payload: unknown,
  requestId?: string | null,
) => boolean;

// Routed project commands this ingress cannot serve: live streams need a
// per-socket sink only a project host wires, and analytics consent is a
// project-host peer setting.
// The machine's own desktop (`machineDesktop.*`) is the brain's, never a project's.
const UNROUTABLE_PROJECT_COMMAND_PREFIXES = ["macDesktop.", "machineDesktop.", "appControl.", "analytics."];
const BRAIN_COMMAND_RESULT_CACHE_TTL_MS = 30 * 60 * 1000;
const BRAIN_COMMAND_RESULT_CACHE_MAX_ENTRIES = 256;
/** Same visibility policy as `computerUse.listArtifacts` (non-guest project reads). */
const ARTIFACT_FILE_READ_DESCRIPTOR: Pick<SyncRemoteCommandDescriptor, "scope" | "policy"> = {
  scope: "project",
  policy: { viewerAllowed: true, controllerAllowed: true, readOnly: true },
};

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isMobileRoutedPeer(peer: BrainRoutedCommandPeer): boolean {
  if (peer.authKind === "paired" || peer.pairingRecord != null) {
    return peer.pairingRecord?.peerPlatform === "iOS" || peer.pairingRecord?.peerDeviceType === "phone";
  }
  return peer.metadata?.platform === "iOS" || peer.metadata?.deviceType === "phone";
}

/** Whether a command says which project it is for. */
export function namesProject(payload: Pick<SyncCommandPayload, "projectId" | "projectRootPath"> | null, envelopeProjectId: string | null): boolean {
  return Boolean(optionalString(payload?.projectId) || envelopeProjectId || optionalString(payload?.projectRootPath));
}

type BrainCommandRecord<P extends BrainRoutedCommandPeer> = {
  action: string;
  argsFingerprint: string;
  ack: SyncCommandAckPayload;
  result: SyncCommandResultPayload | null;
  waiters: Array<{ peer: P; requestId: string | null | undefined }>;
  createdAtMs: number;
};

/** One kept answer on disk (`persistedMobileCommandResult` decides which). */
type PersistedBrainCommand = {
  key: string;
  action: string;
  argsFingerprint: string;
  ack: SyncCommandAckPayload;
  result: SyncCommandResultPayload;
  createdAtMs: number;
};

/**
 * `command` envelopes that name a registered project, for the brain's
 * projectless ingress: the project host's policy gate, args identity and error
 * mapping (`syncRemoteCommandService`), executed in that project's scope.
 */
export function createBrainRoutedCommandHandler<P extends BrainRoutedCommandPeer>(args: {
  router: BrainProjectCommandRouter | undefined;
  send: SendEnvelope;
  /** A successful command added or removed a roster-visible row. */
  onRosterDirty: () => void;
  /** A command saved a file, as `syncHostService` tells it for a project it hosts. */
  onRemoteFileWrite?: () => void;
  /** Where kept answers live across a restart; none keeps them in memory only. */
  ledgerPath?: string | null;
  logger?: Pick<Logger, "warn">;
}) {
  const { router, send } = args;
  const connections = new WeakMap<P, ShowConnection>();
  // Idempotency for routed commands, keyed like the project host's ledger:
  // a phone retrying a command id after a reconnect gets the first answer
  // instead of running `chat.send` twice. The kept actions' answers are on
  // disk too, so a retry after the brain restarted gets them as well.
  const records = new Map<string, BrainCommandRecord<P>>();
  const ledgerPath = args.ledgerPath ?? null;
  const writeLedger = (): void => {
    if (!ledgerPath) return;
    const cutoff = Date.now() - BRAIN_COMMAND_RESULT_CACHE_TTL_MS;
    const commands: PersistedBrainCommand[] = [];
    for (const [key, record] of records) {
      if (!record.result || record.createdAtMs < cutoff) continue;
      const result = persistedMobileCommandResult(record.action, record.result);
      if (!result) continue;
      commands.push({ key, action: record.action, argsFingerprint: record.argsFingerprint, ack: record.ack, result, createdAtMs: record.createdAtMs });
    }
    try {
      writeTextAtomic(ledgerPath, `${JSON.stringify({ commands })}\n`);
    } catch (error) {
      args.logger?.warn("sync_brain.command_ledger_write_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const loadLedger = (): void => {
    if (!ledgerPath) return;
    let commands: PersistedBrainCommand[] = [];
    try {
      if (!fs.existsSync(ledgerPath)) return;
      const parsed = safeJsonParse<{ commands?: PersistedBrainCommand[] }>(fs.readFileSync(ledgerPath, "utf8"), { commands: [] });
      commands = Array.isArray(parsed.commands) ? parsed.commands : [];
    } catch (error) {
      args.logger?.warn("sync_brain.command_ledger_read_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const cutoff = Date.now() - BRAIN_COMMAND_RESULT_CACHE_TTL_MS;
    for (const command of commands) {
      if (typeof command?.key !== "string" || typeof command.argsFingerprint !== "string") continue;
      if (typeof command.createdAtMs !== "number" || command.createdAtMs < cutoff) continue;
      const result = command.result ? persistedMobileCommandResult(command.action, command.result) : null;
      if (!result || !command.ack) continue;
      records.set(command.key, {
        action: command.action,
        argsFingerprint: command.argsFingerprint,
        ack: command.ack,
        result,
        waiters: [],
        createdAtMs: command.createdAtMs,
      });
    }
  };
  loadLedger();
  const pruneRecords = (): void => {
    const cutoff = Date.now() - BRAIN_COMMAND_RESULT_CACHE_TTL_MS;
    for (const [key, record] of records) {
      if (record.result && record.createdAtMs < cutoff) records.delete(key);
    }
    for (const [key, record] of records) {
      if (records.size <= BRAIN_COMMAND_RESULT_CACHE_MAX_ENTRIES) break;
      if (record.result) records.delete(key);
    }
  };

  return {
    releasePeer(peer: P): void {
      connections.get(peer)?.dispose();
      connections.delete(peer);
    },

    /** Routable project descriptors to advertise to a roster socket. */
    async advertisedDescriptors(): Promise<SyncRemoteCommandDescriptor[]> {
      if (!router) return [];
      const seen = new Set<string>();
      const descriptors = await router.listDescriptors().catch(() => [] as SyncRemoteCommandDescriptor[]);
      return descriptors.filter((descriptor) => {
        const action = descriptor.action;
        if (seen.has(action)) return false;
        seen.add(action);
        // `machine.*` (`machineUpdateRemoteCommands`) and `machine_stats.*`
        // (`machineStatsRemoteCommands`) are owned directly by the ingress.
        return !action.startsWith("personalChats.")
          && !action.startsWith("machine.")
          && !action.startsWith("machine_stats.")
          && !action.startsWith("lanes.presence.")
          && !UNROUTABLE_PROJECT_COMMAND_PREFIXES.some((prefix) => action.startsWith(prefix))
          && !descriptor.policy.localOnly
          && !descriptor.policy.requiresApproval;
      });
    },

    /** True when a command names a project this handler should route. */
    wantsCommand(payload: SyncCommandPayload | null, envelopeProjectId: string | null): boolean {
      return Boolean(router) && namesProject(payload, envelopeProjectId);
    },

    /**
     * Runs a `command` that names a registered project in that project, with
     * the project host's policy gate. Returns false when the command names no
     * project (the caller keeps its "no project host" answer).
     */
    async handle(
      peer: P,
      requestId: string | null | undefined,
      payload: SyncCommandPayload,
      envelopeProjectId: string | null,
      isCurrent: () => boolean,
    ): Promise<boolean> {
      if (!router) return false;
      const targetProjectId = optionalString(payload.projectId) ?? envelopeProjectId;
      const targetRootPath = optionalString(payload.projectRootPath);
      if (!targetProjectId && !targetRootPath) return false;
      const commandId = optionalString(payload.commandId) ?? optionalString(requestId) ?? `cmd-${Date.now()}`;
      const action = typeof payload.action === "string" ? payload.action : "";
      const reject = (message: string, code: string, ackCode?: string): void => {
        send(peer.ws, "command_ack", {
          commandId,
          accepted: false,
          status: "rejected",
          message,
          ...(ackCode ? { code: ackCode } : {}),
        } satisfies SyncCommandAckPayload, requestId);
        send(peer.ws, "command_result", {
          commandId,
          ok: false,
          error: { code, message },
        } satisfies SyncCommandResultPayload, requestId);
      };
      const projectId = router.resolveProjectId({ projectId: targetProjectId, projectRootPath: targetRootPath });
      if (!projectId) {
        reject(`This project is not on this ${BRAND.NAME} machine. Select the project again and retry.`, "project_not_open");
        return true;
      }
      pruneRecords();
      const cacheKey = `${projectId}\u0000${peer.metadata?.deviceId ?? ""}\u0000${commandId}`;
      const argsFingerprint = remoteCommandArgsFingerprint(payload.args ?? {});
      const live = isLiveSessionCommand(action, payload.args);
      const answeredByFirst = (): boolean => {
        const existing = live ? undefined : records.get(cacheKey);
        if (!existing) return false;
        if (existing.action !== action || existing.argsFingerprint !== argsFingerprint) {
          reject("A command with this id already exists for a different action or payload.", "duplicate_command_mismatch");
          return true;
        }
        send(peer.ws, "command_ack", existing.ack, requestId);
        if (existing.result) send(peer.ws, "command_result", existing.result, requestId);
        else existing.waiters.push({ peer, requestId });
        return true;
      };
      if (answeredByFirst()) return true;
      if (action === "lanes.presence.announce" || action === "lanes.presence.release") {
        reject("Lane presence is not available for a project that is not open in this phone sync host.", "project_not_open");
        return true;
      }
      if (UNROUTABLE_PROJECT_COMMAND_PREFIXES.some((prefix) => action.startsWith(prefix))) {
        reject(`Remote command ${action} needs this machine to host the project. Open the project and retry.`, "project_not_open");
        return true;
      }
      let descriptor: SyncRemoteCommandDescriptor | null;
      try {
        descriptor = await router.getDescriptor(projectId, action);
      } catch (error) {
        if (!isCurrent()) return true;
        // Opening the project can fail here (its drive is gone): keep that
        // code, on the ack too, which is where the web client stops listening.
        const { code, message } = commandErrorResult(commandId, error).error ?? { code: "command_failed", message: String(error) };
        reject(message, code, code === "command_failed" ? undefined : code);
        return true;
      }
      if (!isCurrent()) return true;
      // The project host's gate. This ingress hosts no project of its own: the
      // one it resolved is its "host" project, and a project-scoped command
      // must still name it by id.
      const rejection = evaluateRemoteCommandPolicy({
        action,
        descriptor,
        peer,
        requestedProjectId: targetProjectId,
        hostProjectId: projectId,
      });
      if (rejection) {
        reject(rejection.message, rejection.code);
        return true;
      }
      // A repeat can start while the project opens above, before this is recorded.
      if (answeredByFirst()) return true;
      const record: BrainCommandRecord<P> = {
        action,
        argsFingerprint,
        ack: { commandId, accepted: true, status: "accepted", message: `Executing ${action}.` },
        result: null,
        waiters: [{ peer, requestId }],
        createdAtMs: Date.now(),
      };
      if (!live) records.set(cacheKey, record);
      send(peer.ws, "command_ack", record.ack, requestId);
      let result: SyncCommandResultPayload;
      try {
        // The pairing decides, as the policy gate above did; never the wire.
        const context = controllerCommandContext(peer, action);
        const { controller } = context;
        let connection = connections.get(peer);
        if (!connection && controller && action.startsWith("workTools.")) {
          connection = new ShowConnection();
          connections.set(peer, connection);
        }
        const created = await router.execute(
          { ...payload, action, projectId },
          {
            ...context,
            attachmentOwner: JSON.stringify([projectId, peer.metadata?.deviceId, peer.pairingRecord?.accountOwnerUserId]),
            ...(controller && connection ? { showSink: {
              projectId, connection,
              send: (event) => isCurrent() && isInteractiveControllerPeer(peer) && send(peer.ws, "work_tool_show_request", event),
            } } : {}),
          },
        );
        result = { commandId, ok: true, result: created };
        if (action === "files.writeTextAtomic") args.onRemoteFileWrite?.();
        if (ROSTER_DIRTYING_COMMAND_ACTIONS.has(action)) {
          if (action.startsWith("lanes.")) invalidateLaneExistsCache();
          args.onRosterDirty();
        }
      } catch (error) {
        result = commandErrorResult(commandId, error);
      }
      record.result = result;
      for (const waiter of record.waiters.splice(0)) {
        send(waiter.peer.ws, "command_result", result, waiter.requestId);
      }
      // Repeats that came while it ran got this answer above; a later one runs.
      if (mobileCommandMayRunAgain(action, result) && records.get(cacheKey) === record) records.delete(cacheKey);
      if (persistedMobileCommandResult(action, result)) writeLedger();
      return true;
    },

    /**
     * Runs a `file_request` on the brain's projectless ingress. Only jailed
     * proof reads (`readArtifact` / `readArtifactRange`) that explicitly name
     * a registered project are routed; arbitrary file requests and projectless
     * requests are refused without booting anything.
     */
    async handleFileRequest(
      peer: P,
      requestId: string | null | undefined,
      payload: Partial<SyncFileRequest> | null,
      envelopeProjectId: string | null,
      isCurrent: () => boolean,
    ): Promise<void> {
      const action = optionalString(payload?.action) ?? "unknown";
      const respond = (response: SyncFileResponsePayload): void => {
        if (!isCurrent()) return;
        send(peer.ws, "file_response", response, requestId);
      };
      const reject = (code: string, message: string): void => {
        respond({
          ok: false,
          action: action as SyncFileRequest["action"],
          error: { code, message },
        });
      };

      if (peer.laneShareGuest) {
        reject("forbidden_command", "This is not available on a shared lane.");
        return;
      }

      if (!isSyncArtifactReadRequest(payload)) {
        reject("project_not_open", `This ${BRAND.NAME} machine does not have a project open for phone sync.`);
        return;
      }

      const targetProjectId = optionalString(envelopeProjectId);
      if (!targetProjectId) {
        reject(
          "missing_project",
          `Artifact request ${payload.action} requires projectId. Select the project again and retry.`,
        );
        return;
      }

      if (!router?.executeArtifactFileRequest) {
        reject("project_not_open", `This ${BRAND.NAME} machine does not have a project open for phone sync.`);
        return;
      }

      const projectId = router.resolveProjectId({ projectId: targetProjectId });
      if (!projectId) {
        reject(
          "project_not_open",
          `This project is not on this ${BRAND.NAME} machine. Select the project again and retry.`,
        );
        return;
      }

      const rejection = evaluateRemoteCommandPolicy({
        action: `files.${payload.action}`,
        descriptor: ARTIFACT_FILE_READ_DESCRIPTOR,
        peer,
        requestedProjectId: targetProjectId,
        hostProjectId: projectId,
      });
      if (rejection) {
        reject(rejection.code, rejection.message);
        return;
      }

      try {
        const result = await router.executeArtifactFileRequest(projectId, payload, {
          isMobile: isMobileRoutedPeer(peer),
        });
        respond({
          ok: true,
          action: payload.action,
          result: result as SyncFileResponsePayload["result"],
        });
      } catch (error) {
        reportBrainFailure("file_request", error);
        const rawCode = error instanceof Error ? (error as { code?: unknown }).code : null;
        const code = typeof rawCode === "string" && rawCode.length > 0 ? rawCode : "file_request_failed";
        reject(code, error instanceof Error ? error.message : String(error));
      }
    },
  };
}

import { BATCH_SOURCE_CHECK_TIMEOUT_MS } from "../../../shared/readTimeoutPolicy";
import { assertConnectionRouteSupport, connectionRoutesEnabled } from "../../../shared/connectionRouteCapability";
import { isWorkToolShowSurface } from "../../../shared/types/workToolShow";
import type { SyncWorkToolShowPayload } from "../../../shared/types/sync";
import type {
  SyncBrainStatusPayload,
  SyncChatEventPayload,
  SyncChatSubscribePayload,
  SyncChatSubscribeSnapshotPayload,
  SyncCommandAckPayload,
  SyncCommandResultPayload,
  SyncEnvelope,
  SyncFileRequest,
  SyncFileResponsePayload,
  SyncHelloOkPayload,
  SyncAppControlStreamEndedPayload,
  SyncAppControlStreamFramePayload,
  SyncMacDesktopStreamEndedPayload,
  SyncMacDesktopStreamRecordPayload,
  SyncMobileProjectSummary,
  SyncProjectCatalogPayload,
  SyncProjectHostChangedPayload,
  SyncProjectSwitchResultPayload,
  SyncProjectActionResultPayload,
  SyncProjectCloneRequestEnvelope,
  SyncProjectDefaultParentDirPayload,
  SyncProjectDefaultParentDirRequestEnvelope,
  SyncRemoteCommandDescriptor,
  SyncRemoteCommandAction,
  SyncTerminalDataPayload,
  SyncTerminalHistoryRequestPayload,
  SyncTerminalHistoryResponsePayload,
  SyncTerminalInputAckPayload,
  SyncTerminalSnapshotPayload,
} from "../../../shared/types/sync";
import { hostStallFromHello, hostStorageWaitFromHealth } from "../../../shared/connectionDiagnosis";
import { hostUpdatingChangeKey, hostUpdatingFromHealth } from "../../../shared/machineUpdating";
import { sameUpdateBlock, updateBlockFromWire } from "../../../shared/updateBlock";
import { describeHostGoingAway, hostGoingAwayChangeKey, hostGoingAwayFromHealth } from "../../../shared/hostGoingAway";
import type { RemoteRuntimeHostGoingAway, RemoteRuntimeHostUpdating, RemoteRuntimeUpdateBlock } from "../../../shared/types/remoteRuntime";
import { announceHostStall, announceHostStorageWait } from "../../lib/hostStallToast";
import type { AdeAccountMachine } from "../../../shared/types/account";
import type { ChatLaunchEvent } from "../../../shared/types/chatLaunch";
import { isBotId, type BotEvent } from "../../../shared/types/bots";
import type { CloneProjectInput } from "../../../shared/types";
import { GIT_PULL_ACTION_TIMEOUT_MS, LANE_GIT_WRITE_ACTION_TIMEOUT_MS } from "../../../main/services/git/gitTimeouts";
import {
  ARCHIVE_DELETE_TIMEOUT_MS,
  ARCHIVE_RESTORE_TIMEOUT_MS,
  CHAT_CANCEL_LAUNCH_TIMEOUT_MS,
  LANE_ENV_SETUP_TIMEOUT_MS,
} from "../../../main/services/lanes/laneActionTimeouts";
import {
  accountMachineDisplayName,
  accountMachinePairedSyncEndpoints,
  accountMachineSecureSyncEndpoints,
} from "../../../shared/accountDirectory";
import { isTailnetHostname } from "../../../shared/tailnet";
import { exportPublicKeyX963Base64, generateDpopKeyPair, signDpopProof } from "./dpop";
import { utf8ByteLength } from "./wireProtocol";
import { deriveBrowserSyncEndpoints } from "./endpoints";
import {
  filterEnvironmentEndpoints,
  requireDialableAuthorizedEndpoint,
  SIGNED_OUT_RELAY_ACCESS,
  WebRelayAuthRequiredError,
  type WebRelayAccess,
} from "./relayPolicy";
import {
  normalizeCommandRoutingFeatures,
  platformFromNavigator,
  SyncConnection,
  SyncConnectionError,
  type SyncConnectionStatus,
  type WebSocketFactory,
} from "./connection";
import {
  sharedDefaultIndexedDbStorage,
  WebClientEnvStore,
  type WebClientEnvironmentRecord,
  type WebClientPairing,
  type WebClientEnvironmentPruneResult,
  type WebClientStorage,
} from "./envStore";
import { randomHex, uuid } from "./ids";
import { carryExpected, markExpected } from "../../../shared/expectedError";
import { captureError } from "../../../shared/sentry/capture";
import { forwardSignalToSentry } from "../../../shared/sentry/logBridge";
import { decodeChatLaunchEventPayload } from "./chatLaunchEvents";
import {
  applyProjectHostHello,
  bindProjectHostRecoverySend,
  noteProjectHostDisconnected,
  releaseProjectHostRecoveryClient,
} from "./projectHostRecoveryStore";
import { BRAND } from "../../../shared/brand";

/**
 * The runtime commands whose answer is the same from every project of a
 * computer. Runtime scope alone does not say so: a terminal, a Cloud card and
 * the GitHub activity are the asked project's own.
 */
const COMPUTER_OWNED_COMMAND = /^(?:ai\.|providerLogins\.|usage\.(?:get|refresh|note)Quota)/;

export class AdeSyncError extends Error {
  constructor(message: string, readonly code: string, readonly details?: unknown) {
    super(message);
  }
}

/** Only locally detected transport losses. Host command errors retain their own classification. */
function connectionLost(message: string, code: "disconnected" | "connection_lost_outcome_unknown" | "not_connected", details?: unknown): AdeSyncError {
  return markExpected(new AdeSyncError(message, code, details), "network");
}

export type AdeSyncClientStatus = SyncConnectionStatus & {
  activeProjectId: string | null;
  selectedEnvId: string | null;
  /** Application readiness, which intentionally lags the transport hello. */
  readiness: "disconnected" | "restoring" | "ready" | "failed";
};

export type AdeSyncActiveProjectChange = Readonly<{
  previousProjectId: string | null;
  project: SyncMobileProjectSummary;
  catalog: SyncProjectCatalogPayload;
}>;

export type AdeSyncTablesChangedMeta = Readonly<{
  source: "in_place_project_switch";
  projectId: string;
  sameProject: boolean;
}>;

export type WebAccountSessionLease = Readonly<{
  userId: string;
  generation: number;
}>;

export type SendCommandOptions = {
  projectId?: string | null;
  timeoutMs?: number;
  /**
   * Resends a command whose answer was lost, once the first send has settled:
   * for the same id, action and args the machine joins the running command or
   * replays its answer (kept 30 minutes), so it does not run twice. A new id
   * when omitted; one that is still waiting is refused.
   */
  commandId?: string;
  /** Called once when the machine accepts the command (its `command_ack`). */
  onAccepted?: () => void;
};

export type FileRequestOptions = {
  projectId?: string | null;
  timeoutMs?: number;
};

export type SupportedFileAction = Exclude<SyncFileRequest["action"], "watchChanges" | "stopWatching">;
export type FileArgsFor<TAction extends SupportedFileAction> =
  Extract<SyncFileRequest, { action: TAction }> extends { args?: infer TArgs } ? TArgs : never;

export type ChatHandlers = {
  snapshot?: (payload: SyncChatSubscribeSnapshotPayload) => void;
  event?: (payload: SyncChatEventPayload) => void;
  error?: (error: Error) => void;
};

export type TerminalHandlers = {
  snapshot?: (payload: SyncTerminalSnapshotPayload) => void;
  data?: (payload: SyncTerminalDataPayload) => void;
  exit?: (payload: unknown) => void;
  error?: (error: Error) => void;
};

type PendingRequest<T> = {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  generation: number;
};

type PendingCommand = PendingRequest<unknown> & {
  commandId: string;
  acked: boolean;
  onAccepted?: () => void;
};

type ChatSubscription = {
  payload: SyncChatSubscribePayload;
  handlers: ChatHandlers;
  sinceSeq: number | null;
  bindsActiveProject: boolean;
};

type TerminalSubscription = {
  sessionId: string;
  maxBytes?: number;
  handlers: TerminalHandlers;
  sinceOffset: number | null;
  recoveryInFlight: boolean;
};

type TerminalInputOperation = {
  inputId: string;
  sessionId: string;
  data: string;
  byteLength: number;
  attempts: number;
  attemptGeneration: number;
  firstSentAtMs: number | null;
  retryWindowMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  resolve: () => void;
  reject: (error: Error) => void;
};

type ClientEvents = {
  status: AdeSyncClientStatus;
  brainStatus: SyncBrainStatusPayload;
  chatEvent: SyncChatEventPayload;
  macDesktopStreamRecord: SyncMacDesktopStreamRecordPayload;
  macDesktopStreamEnded: SyncMacDesktopStreamEndedPayload;
  appControlStreamFrame: SyncAppControlStreamFramePayload;
  appControlStreamEnded: SyncAppControlStreamEndedPayload;
  chatLaunchEvent: ChatLaunchEvent;
  botsEvent: BotEvent;
  providerLoginsChanged: null;
  accountProjectsChanged: null;
  projectCatalog: SyncProjectCatalogPayload;
  activeProjectChanged: AdeSyncActiveProjectChange;
  foregroundResumed: { hiddenMs: number; online: boolean };
};

type ListenerMap = {
  [K in keyof ClientEvents]: Set<(payload: ClientEvents[K]) => void>;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 65_000;
/**
 * Commands that run long on the machine, with the budget the desktop app gives
 * the same action. On the 65 s default, a lane delete that removed a large
 * checkout, or a lane made from a slow fetch, reported a failure while it was
 * still running there. A machine that stops answering still fails sooner: the
 * connection closes after 75 s of silence and fails every pending command.
 */
const LONG_RUNNING_COMMAND_TIMEOUT_MS: ReadonlyMap<string, number> = new Map([
  ...[
    "lanes.create",
    "lanes.importBranch",
    "lanes.restoreDeleted",
    "lanes.deleteGithubBranch",
    "lanes.unarchive",
    "lanes.archiveAndReclaim",
    "lanes.delete",
    "prs.createLaneFromPrBranch",
    "git.checkoutBranch",
  ].map((action) => [action, LANE_GIT_WRITE_ACTION_TIMEOUT_MS] as const),
  ["git.pull", GIT_PULL_ACTION_TIMEOUT_MS],
  // The machine gives the setup its full budget. Wait a minute past it, so
  // its own result (its timeout included) arrives before this gives up.
  ["lanes.initEnv", LANE_ENV_SETUP_TIMEOUT_MS + 60_000],
  ["lanes.applyTemplate", LANE_ENV_SETUP_TIMEOUT_MS + 60_000],
  ["chat.cancelLaunch", CHAT_CANCEL_LAUNCH_TIMEOUT_MS],
  ["archive.restore", ARCHIVE_RESTORE_TIMEOUT_MS],
  ["archive.delete", ARCHIVE_DELETE_TIMEOUT_MS],
  // A `needsTools` branch variable runs a read-only agent task (3 min on the machine).
  ["chat.resolveBranchVars", 200_000],
  ["chat.crossMachineBatchSourceChanged", BATCH_SOURCE_CHECK_TIMEOUT_MS],
  // An issue with pictures runs `gh issue create --attach` (up to 120s) + PATCH + sub-issue link.
  ["github.createIssue", 180_000],
  // A model call, a provider fork, a lane archive, a cloud VM boot, or a merge that polls GitHub.
  ...[
    "lanes.archive",
    "chat.handoff",
    "chat.generateAutoLaneIdentity",
    "chat.prepareCrossMachineHandoff",
    "chat.startSideChat",
    "work.importExternalSession",
    "prs.land",
  ].map((action) => [action, 120_000] as const),
]);
/**
 * `apple.invoke` methods that walk tens of GB on the Mac (Settings' disk
 * sizes and cleanups). The brain gives them 15 minutes; wait a minute past it.
 */
const LONG_RUNNING_APPLE_INVOKE_METHODS: ReadonlySet<string> = new Set(["derivedDataList", "derivedDataDelete", "deviceList", "deviceCleanup", "runtimePrune", "runtimeDelete"]);
const LONG_RUNNING_APPLE_INVOKE_TIMEOUT_MS = 16 * 60_000;
/** Local/peer Mac release builds run up to 120 min on the brain; outlive the call by 1 min. */
const APPLE_RELEASE_INVOKE_TIMEOUT_MS = 121 * 60_000;

function longRunningCommandTimeout(action: string, args: Record<string, unknown>): number | undefined {
  if (action === "apple.invoke" && typeof args.method === "string") {
    if (args.method === "release") return APPLE_RELEASE_INVOKE_TIMEOUT_MS;
    if (LONG_RUNNING_APPLE_INVOKE_METHODS.has(args.method)) return LONG_RUNNING_APPLE_INVOKE_TIMEOUT_MS;
  }
  return LONG_RUNNING_COMMAND_TIMEOUT_MS.get(action);
}
const DEFAULT_RESTORATION_TIMEOUT_MS = 15_000;
const IN_PLACE_PROJECT_SWITCH_TIMEOUT_MS = 10_000;
const FULL_PROJECT_SWITCH_INVALIDATION_TABLES = [
  "lanes",
  "sessions",
  "agent_chats",
  "pull_requests",
  "files",
  "github",
  "rebase",
] as const;
const DEFAULT_TERMINAL_INPUT_ACK_TIMEOUT_MS = 2_000;
const DEFAULT_TERMINAL_INPUT_MAX_ATTEMPTS = 4;
const DEFAULT_TERMINAL_INPUT_RETRY_WINDOW_MS = 30_000;
const MAX_QUEUED_TERMINAL_INPUTS = 128;
const MAX_QUEUED_TERMINAL_INPUT_BYTES = 512 * 1024;
/**
 * The most keystrokes that ride one terminal_input frame. Input waits for each
 * frame's ACK, so without joining, every key typed while one frame is in
 * flight waits a full round trip of its own and typing falls behind.
 */
const MAX_COALESCED_TERMINAL_INPUT_BYTES = 16 * 1024;

function nowIso(): string {
  return new Date().toISOString();
}

const terminalTextEncoder = new TextEncoder();
const terminalTextDecoder = new TextDecoder();

function terminalUtf8Bytes(value: string): Uint8Array {
  return terminalTextEncoder.encode(value);
}

function trimTerminalUtf8Prefix(value: string, byteCount: number): { value: string; trimmedBytes: number } {
  if (byteCount <= 0) {
    return { value, trimmedBytes: 0 };
  }
  const bytes = terminalUtf8Bytes(value);
  let start = Math.max(0, Math.min(bytes.byteLength, Math.floor(byteCount)));
  while (start < bytes.byteLength && (bytes[start]! & 0b1100_0000) === 0b1000_0000) start += 1;
  return {
    value: terminalTextDecoder.decode(bytes.subarray(start)),
    trimmedBytes: start,
  };
}

function terminalPayloadRange(
  data: string,
  startOffset: number | null | undefined,
  endOffset: number | null | undefined,
): { startOffset: number; endOffset: number } | null {
  if (!Number.isSafeInteger(endOffset) || (endOffset as number) < 0) return null;
  const byteLength = utf8ByteLength(data);
  const inferredStart = (endOffset as number) - byteLength;
  if (inferredStart < 0) return null;
  if (Number.isSafeInteger(startOffset) && startOffset === inferredStart) {
    return { startOffset, endOffset: endOffset as number };
  }
  return { startOffset: inferredStart, endOffset: endOffset as number };
}

/** The shortest gap between two of this client's requests to host its own project again. */
const OWN_PROJECT_REASSERT_MIN_MS = 15_000;

type ReassertProgress = { stage: "switch_request" | "persist_environment" | "reconnect" };

function reassertFailureReason(error: unknown) {
  if (error instanceof WebRelayAuthRequiredError) return "auth";
  if (error instanceof SyncConnectionError) return "connection_failed";
  if (!(error instanceof AdeSyncError)) return "error";
  switch (error.code) {
    case "project_switch_failed": return "refused";
    case "project_changed": return "project_changed";
    case "timeout": return "timeout";
    case "restoration_missing": return "restoration_missing";
    case "not_connected":
    case "disconnected":
    case "connection_lost_outcome_unknown": return "disconnected";
    default: return "error";
  }
}

function openProjectFromCatalog(projects: SyncMobileProjectSummary[] | undefined): string | null {
  return projects?.find((project) => project.isOpen)?.id ?? projects?.[0]?.id ?? null;
}

function commandError(payload: SyncCommandResultPayload): AdeSyncError {
  const code = payload.error?.code ?? "command_failed";
  return new AdeSyncError(payload.error?.message ?? "Remote command failed.", code, payload.error ?? payload);
}

function mapRelayAuthError(error: unknown): never {
  if (error instanceof SyncConnectionError && error.code === "relay_account_required") {
    throw new WebRelayAuthRequiredError(error.message);
  }
  throw error;
}

function timeout<T>(pending: PendingRequest<T>, requests: Map<string, PendingRequest<T>>, requestId: string): void {
  requests.delete(requestId);
  pending.reject(new AdeSyncError(`Timed out waiting for ${BRAND.NAME} machine response.`, "timeout"));
}

/**
 * The project this page moved each environment to, until the saved environment
 * names it. Shared by the clients: a parked machine can come back on another one.
 */
const unsavedProjects = new Map<string, { projectId: string }>();

/**
 * One queue of environment writes per store. The clients of a page share the
 * store, and each write reads the record first, so two queues could undo each
 * other's change.
 */
const environmentWriteQueues = new WeakMap<object, { tail: Promise<void> }>();

function environmentWriteQueue(storage: object): { tail: Promise<void> } {
  let queue = environmentWriteQueues.get(storage);
  if (!queue) {
    queue = { tail: Promise.resolve() };
    environmentWriteQueues.set(storage, queue);
  }
  return queue;
}

export class AdeSyncClient {
  private readonly envStore: WebClientEnvStore;
  private readonly connection: SyncConnection;
  private selectedEnvId: string | null = null;
  private activeProjectId: string | null = null;
  /** When this client last asked the brain to host its own project again (`ensureHostOnOwnProject`). */
  private ownProjectReassertedAtMs = 0;
  /** A request that came inside the 15 s gap, run when the gap ends with the catalog of that time. */
  private ownProjectReassertTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * This connection's catalog showed this browser's project open after a
   * reassert. A move away on the same live connection is then another client
   * that wants the brain on its project, not a restart (a restart closes the
   * connection first and clears this).
   */
  private ownProjectHeldAfterReassert = false;
  /** The reassert in flight, if any: a person's switch waits for it (`switchProject`). */
  private ownProjectReassert: Promise<void> | null = null;
  private currentCatalog: SyncProjectCatalogPayload | null = null;
  private latestHello: SyncHelloOkPayload | null = null;
  private readiness: AdeSyncClientStatus["readiness"] = "disconnected";
  private readinessError: Error | null = null;
  private clientGeneration = 0;
  private restorationPromise: Promise<void> | null = null;
  private lastTransportState: SyncConnectionStatus["state"] = "idle";
  /** The host this connection reached, for naming it in a live `host_health` notice. */
  private hostIdentity: { deviceId?: string; deviceName?: string } | null = null;
  /**
   * The install the machine announced (the hello's `hostHealth.updating` or a
   * live `host_health`), kept through the drop it causes so the restart reads
   * "Updating…". Replaced by every hello; read through
   * `resolveMachineUpdatingState`, which bounds it by time.
   */
  private hostUpdating: RemoteRuntimeHostUpdating | null = null;
  /**
   * What last kept an update on the machine from installing, or why its app
   * stopped one this browser sent (`brain.lastUpdateBlock` in the hello and in
   * every `brain_status`). Live only: cleared with the connection.
   */
  private hostUpdateBlock: RemoteRuntimeUpdateBlock | null = null;
  /**
   * Notice that the host is deliberately going away (sleep, quit, drain, or
   * cloud rest), announced via `host_health.goingAway`. Cleared on hello /
   * disconnect / machine switch.
   */
  private hostGoingAway: RemoteRuntimeHostGoingAway | null = null;
  private relayAccess: WebRelayAccess = SIGNED_OUT_RELAY_ACCESS;
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly pendingFiles = new Map<string, PendingRequest<unknown>>();
  private readonly pendingTerminalHistory = new Map<string, PendingRequest<SyncTerminalHistoryResponsePayload>>();
  private readonly pendingProjectCatalog: PendingRequest<SyncProjectCatalogPayload>[] = [];
  private readonly pendingProjectSwitches = new Map<string, PendingRequest<SyncProjectSwitchResultPayload>>();
  private readonly chatSubscriptions = new Map<string, ChatSubscription>();
  private readonly terminalSubscriptions = new Map<string, TerminalSubscription>();
  private readonly terminalInputQueue: TerminalInputOperation[] = [];
  private terminalInputQueueBytes = 0;
  private streamSubscriptionsPaused = false;
  private disposed = false;
  private projectSwitchTail: Promise<void> = Promise.resolve();
  /** Switches sent over the live socket whose new project is not applied here yet. */
  private inPlaceProjectSwitchesInProgress = 0;
  private readonly inPlaceProjectSwitchWaiters = new Map<string, {
    resolve: (event: { payload: SyncProjectHostChangedPayload; requestId: string | null } | null) => void;
    requestId: string;
    targetProjectId: string;
    generation: number;
    envId: string | null;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly environmentWrites: { tail: Promise<void> };
  private readonly restorationTimeoutMs: number;
  private readonly terminalInputAckTimeoutMs: number;
  private readonly terminalInputMaxAttempts: number;
  private readonly showListeners = new Map<string, {
    projectId: string;
    receive: (request: SyncWorkToolShowPayload["request"]) => void;
  }>();

  onShowRequest(projectId: string, id: string, receive: (request: SyncWorkToolShowPayload["request"]) => void): () => void {
    this.showListeners.set(id, { projectId, receive });
    return () => { this.showListeners.delete(id); };
  }

  private readonly tablesChangedListeners = new Set<
    (tables: Set<string>, meta?: AdeSyncTablesChangedMeta) => void
  >();

  private readonly listeners: ListenerMap = {
    status: new Set(),
    brainStatus: new Set(),
    chatEvent: new Set(),
    macDesktopStreamRecord: new Set(),
    macDesktopStreamEnded: new Set(),
    appControlStreamFrame: new Set(),
    appControlStreamEnded: new Set(),
    chatLaunchEvent: new Set(),
    botsEvent: new Set(),
    providerLoginsChanged: new Set(),
    accountProjectsChanged: new Set(),
    projectCatalog: new Set(),
    activeProjectChanged: new Set(),
    foregroundResumed: new Set(),
  };

  constructor(options: {
    storage?: WebClientStorage;
    socketFactory?: WebSocketFactory;
    connection?: SyncConnection;
    transportOpenTimeoutMs?: number;
    authenticatedHelloTimeoutMs?: number;
    restorationTimeoutMs?: number;
    terminalInputAckTimeoutMs?: number;
    terminalInputMaxAttempts?: number;
    document?: Document | null;
  } = {}) {
    const storage = options.storage ?? sharedDefaultIndexedDbStorage();
    this.envStore = new WebClientEnvStore(storage);
    this.environmentWrites = environmentWriteQueue(storage);
    this.connection = options.connection ?? new SyncConnection({
      socketFactory: options.socketFactory,
      transportOpenTimeoutMs: options.transportOpenTimeoutMs,
      authenticatedHelloTimeoutMs: options.authenticatedHelloTimeoutMs,
      document: options.document,
    });
    this.restorationTimeoutMs = Math.max(
      250,
      Math.floor(options.restorationTimeoutMs ?? DEFAULT_RESTORATION_TIMEOUT_MS),
    );
    this.terminalInputAckTimeoutMs = Math.max(
      50,
      Math.floor(options.terminalInputAckTimeoutMs ?? DEFAULT_TERMINAL_INPUT_ACK_TIMEOUT_MS),
    );
    this.terminalInputMaxAttempts = Math.max(
      1,
      Math.floor(options.terminalInputMaxAttempts ?? DEFAULT_TERMINAL_INPUT_MAX_ATTEMPTS),
    );
    this.lastTransportState = this.connection.getStatus().state;
    this.connection.on("statusChanged", (transportStatus) => {
      if (transportStatus.state === "connected" && this.lastTransportState !== "connected") {
        // A successful WebSocket hello only makes the restoration protocol
        // available. Cached app state remains mounted, but commands are held
        // until the catalog and stream registrations are restored below.
        this.readiness = "restoring";
        this.readinessError = null;
      } else if (transportStatus.state !== "connected" && this.lastTransportState === "connected") {
        this.readiness = "disconnected";
        noteProjectHostDisconnected(this);
      }
      this.lastTransportState = transportStatus.state;
      this.emitStatus();
    });
    this.connection.on("envelope", (envelope) => this.handleEnvelope(envelope));
    this.connection.on("helloOk", (payload) => {
      this.hostIdentity = { deviceId: payload.brain?.deviceId, deviceName: payload.brain?.deviceName };
      // A brain that answers a hello is back: only an install it still reports stays.
      this.setHostUpdating(hostUpdatingFromHealth(payload.hostHealth, Date.now()));
      this.setHostUpdateBlock(updateBlockFromWire(payload.brain?.lastUpdateBlock, Date.now()));
      this.applyHostGoingAway(hostGoingAwayFromHealth(payload.hostHealth, Date.now()));
      applyProjectHostHello(payload.projectHost ?? null, this);
      const hostIdentity = {
        machineKey: payload.brain?.deviceId,
        targetId: this.selectedEnvId ?? payload.brain?.deviceId,
        hostname: payload.brain?.deviceName,
        machineName: payload.brain?.deviceName,
      };
      // The host froze just before this reconnect: say so, or the drop reads
      // as this browser's network.
      announceHostStall({
        stall: hostStallFromHello(payload, Date.now()),
        ...hostIdentity,
      });
      // A project folder there is waiting on a permission prompt: say where.
      announceHostStorageWait({
        wait: hostStorageWaitFromHealth(payload.hostHealth, Date.now()),
        ...hostIdentity,
      });
      this.beginRestoration(payload);
    });
    this.connection.on("pairingRejected", ({ envId, ...pairing }) => {
      void this.removeEnvironmentIfMatching(envId, pairing).catch((error: unknown) => {
        captureError(error, { fingerprint: ["web-sync", "remove-rejected-pairing"] });
      });
    });
    this.connection.on("close", ({ code, reason }) => {
      this.ownProjectHeldAfterReassert = false;
      this.cancelAllInPlaceProjectSwitchWaiters();
      this.invalidateGeneration(connectionLost(
        "Connection lost — outcome unknown. Check the current state before retrying.",
        "connection_lost_outcome_unknown",
        { closeCode: code, reason },
      ), { preserveTerminalInputs: true });
    });
    this.connection.on("projectHostChanged", (event) => {
      // With a request id the host only confirms that it did not change.
      if (event.requestId == null) this.handleProjectHostHandoff();
      for (const waiter of this.inPlaceProjectSwitchWaiters.values()) {
        if (
          waiter.generation === this.clientGeneration
          && waiter.envId === this.selectedEnvId
          && (event.requestId === waiter.requestId || event.payload.projectId === waiter.targetProjectId)
        ) {
          this.inPlaceProjectSwitchWaiters.delete(waiter.requestId);
          clearTimeout(waiter.timer);
          waiter.resolve(event);
          return;
        }
      }
      // Unsolicited in-place project host handoff (triggered by another client):
      // keep command descriptors & host metadata aligned with the new project host.
      if (this.latestHello) {
        this.latestHello = {
          ...this.latestHello,
          serverDbSiteId: event.payload.serverDbSiteId ?? this.latestHello.serverDbSiteId,
          serverDbVersion: event.payload.serverDbVersion ?? this.latestHello.serverDbVersion,
          features: normalizeCommandRoutingFeatures(
            event.payload.features,
            this.latestHello.features?.commandRouting?.actions,
          ),
        };
      }
    });
    this.connection.on("foregroundResumed", (info) => {
      if (this.readiness === "ready" && this.connection.isConnected()) {
        // Re-assert active chat subscriptions with their current sequence
        // cursor so any stream silently dropped during tab hibernation or host
        // handoff resumes immediately without duplicate transcript bytes.
        // Without a cursor the host answers with a whole snapshot, so such a
        // chat relies on `foregroundResumed` listeners to read its tail again.
        for (const subscription of this.chatSubscriptions.values()) {
          if (subscription.sinceSeq != null) this.sendChatSubscribe(subscription, false);
        }
        this.emit("foregroundResumed", info);
      }
    });
    this.connection.on("brainStatus", (payload) => {
      this.hostIdentity = { deviceId: payload.brain?.deviceId, deviceName: payload.brain?.deviceName };
      // Every few seconds: an update the machine stopped without a restart
      // reaches this browser while the link stays up.
      this.setHostUpdateBlock(updateBlockFromWire(payload.brain?.lastUpdateBlock, Date.now()));
      this.emit("brainStatus", payload);
    });
    // Live: a folder there stops answering while this browser stays connected.
    this.connection.on("hostHealth", (payload) => {
      // The machine announces an install in the last push before it stops; a
      // push from an older host, without the key, says nothing about it.
      if (payload && typeof payload === "object" && "updating" in payload) {
        this.setHostUpdating(hostUpdatingFromHealth(payload, Date.now()));
      }
      if (payload && typeof payload === "object" && "goingAway" in payload) {
        this.applyHostGoingAway(hostGoingAwayFromHealth(payload, Date.now()));
      }
      announceHostStorageWait({
        wait: hostStorageWaitFromHealth(payload, Date.now()),
        machineKey: this.hostIdentity?.deviceId,
        targetId: this.selectedEnvId ?? this.hostIdentity?.deviceId,
        hostname: this.hostIdentity?.deviceName,
        machineName: this.hostIdentity?.deviceName,
      });
    });
    this.connection.on("tablesChanged", (tables) => this.emitTablesChanged(tables));
    this.connection.on("projectCatalog", (payload) => {
      this.currentCatalog = payload;
      this.resolveProjectCatalog(payload, this.clientGeneration);
      this.emit("projectCatalog", payload);
      const openProject = payload.projects.find((project) => project.isOpen) ?? null;
      if (openProject && openProject.id === this.activeProjectId && this.ownProjectReassertedAtMs > 0) {
        this.ownProjectHeldAfterReassert = true;
      }
      // This browser's own in-place switch has not moved `activeProjectId` yet:
      // a catalog that already names the target is not another client's move.
      if (this.inPlaceProjectSwitchesInProgress > 0) return;
      // Moved away again after this browser asked for its project back, on the
      // same connection: another client wants this brain on its project. This
      // browser follows the brain, so the two do not keep moving it.
      const contested = openProject != null
        && this.activeProjectId != null
        && openProject.id !== this.activeProjectId
        && this.ownProjectHeldAfterReassert;
      if (contested) {
        this.ownProjectHeldAfterReassert = false;
        this.ownProjectReassertedAtMs = 0;
        if (this.ownProjectReassertTimer != null) {
          clearTimeout(this.ownProjectReassertTimer);
          this.ownProjectReassertTimer = null;
        }
        forwardSignalToSentry("web.sync_own_project_yielded", {}, "own_project_yielded", "info");
      }
      // Another client moved this brain to another project, or the brain
      // restarted on its default one. This browser keeps the project it shows
      // and asks the brain for it again.
      if (openProject && this.activeProjectId != null && openProject.id !== this.activeProjectId && !contested) {
        this.ensureHostOnOwnProject(payload);
      } else if (openProject && openProject.id !== this.activeProjectId) {
        const previousProjectId = this.activeProjectId;
        this.activeProjectId = openProject.id;
        if (this.readiness === "restoring") {
          this.rejectTerminalInputQueue(this.activeProjectChangedError());
        } else {
          this.advanceActiveProjectBoundary();
        }
        this.retireActiveProjectStreams();
        this.rebindForeignProjectStreams();
        this.publishActiveProjectBoundary(previousProjectId, openProject, payload);
      }
      if (this.readiness === "failed" && this.latestHello && this.connection.isConnected()) {
        this.beginRestoration({ ...this.latestHello, projects: payload.projects });
      }
    });
  }

  async pairWithAccountMachine(args: {
    machine: AdeAccountMachine;
    accessToken: string;
    accountSessionLease: WebAccountSessionLease;
    isAccountSessionLeaseCurrent: (lease: WebAccountSessionLease) => boolean;
    deviceName: string;
    relayBaseUrls?: readonly string[];
    getRelayAccountToken?: () => Promise<string>;
  }): Promise<WebClientEnvironmentRecord> {
    const accessToken = args.accessToken.trim();
    const accountOwnerUserId = args.accountSessionLease.userId.trim();
    this.relayAccess = {
      kind: "signed_in",
      userId: accountOwnerUserId,
      hostDeviceIds: args.machine.deviceId ? [args.machine.deviceId] : [],
      getAccessToken: args.getRelayAccountToken ?? (() => Promise.resolve(accessToken)),
    };
    const deviceName = args.deviceName.trim();
    const expectedHostDeviceId = args.machine.deviceId?.trim() ?? "";
    if (!accessToken) throw new AdeSyncError(`${BRAND.NAME} account sign-in is required.`, "account_signed_out");
    if (!accountOwnerUserId) throw new AdeSyncError("Sign in again to connect this machine.", "account_signed_out");
    if (!args.isAccountSessionLeaseCurrent(args.accountSessionLease)) {
      this.disconnect();
      throw new AdeSyncError(
        `Your ${BRAND.NAME} account changed while connecting. Sign in again.`,
        "account_session_changed",
      );
    }
    if (!expectedHostDeviceId) throw new AdeSyncError("That machine is missing a stable device id.", "invalid_machine");
    if (!deviceName) throw new AdeSyncError("Browser device name is required.", "invalid_device_name");

    // Clerk bearer credentials are allowed only on an exact WSS relay URL
    // supplied by the verified account directory. Direct/LAN routes are saved
    // below only after the host returns an ordinary paired secret.
    const accountRelayEndpoints = accountMachineSecureSyncEndpoints(
      args.machine,
      args.relayBaseUrls,
    );
    if (accountRelayEndpoints.length === 0) {
      throw new AdeSyncError(
        "That machine has no directory-verified secure relay route.",
        "secure_relay_unavailable",
      );
    }
    const savedCandidate = await this.envStore.findByHostDeviceId(expectedHostDeviceId);
    const existing = savedCandidate?.accountOwnerUserId == null
      || savedCandidate.accountOwnerUserId === accountOwnerUserId
      ? savedCandidate
      : null;
    const selectedEnvIdBeforePairing = this.selectedEnvId;
    const sameTarget = Boolean(existing && this.selectedEnvId === existing.envId)
      || (Boolean(expectedHostDeviceId) && this.hostIdentity?.deviceId === expectedHostDeviceId);
    if (!sameTarget) {
      this.setHostUpdating(null);
      this.setHostUpdateBlock(null);
    }
    const dpopKeys = existing?.dpopKeys ?? await generateDpopKeyPair();
    const dpopPublicKeyX963 = existing?.dpopPublicKeyX963
      ?? await exportPublicKeyX963Base64(dpopKeys.publicKey);
    const localDeviceId = existing?.localDeviceId ?? uuid();
    const siteId = existing?.siteId ?? randomHex(16);
    const peer = {
      deviceId: localDeviceId,
      deviceName,
      platform: platformFromNavigator(),
      deviceType: "browser" as const,
      siteId,
      dbVersion: 0,
      capabilities: [],
    };
    const pairedRoutes = accountMachinePairedSyncEndpoints(
      args.machine,
      args.relayBaseUrls,
    );
    const validatedDirectUrls = pairedRoutes.flatMap((candidate) => {
      try {
        const url = new URL(candidate);
        return url.protocol === "ws:" ? [url] : [];
      } catch {
        return [];
      }
    });
    const directPort = validatedDirectUrls[0]
      ? Number.parseInt(validatedDirectUrls[0].port || "80", 10)
      : 0;
    const addressCandidates = validatedDirectUrls
      .filter((url) => Number.parseInt(url.port || "80", 10) === directPort)
      .map((url) => ({
        host: url.hostname.replace(/^\[|\]$/g, ""),
        kind: isTailnetHostname(url.hostname) ? "tailscale" as const : "lan" as const,
      }));
    const paired = await this.connection.pairWithAccount({
      endpoints: accountRelayEndpoints.map((url) => ({
        url,
        kind: "relay" as const,
        dialable: true,
      })),
      peer,
      accountToken: accessToken,
      relayAccountTokenProvider: args.getRelayAccountToken,
      createDpop: async () => await signDpopProof({
        privateKey: dpopKeys.privateKey,
        publicKeyX963Base64: dpopPublicKeyX963,
        deviceId: localDeviceId,
        secret: accessToken,
      }),
      expectedHostDeviceId,
      existingPairing: existing
        ? { deviceId: existing.pairedDeviceId, secret: existing.secret }
        : null,
      buildEnvironment: (helloOk, endpoint, pairing) => {
        const explicitWssEndpoints = [...new Set([
          ...pairedRoutes.filter((candidate) => candidate.startsWith("wss://")),
          endpoint,
          ...(helloOk.cloudRelayWssUrl?.startsWith("wss://") ? [helloOk.cloudRelayWssUrl] : []),
        ])];
        return {
          envId: existing?.envId ?? uuid(),
          machineName: accountMachineDisplayName(args.machine) ?? helloOk.brain.deviceName,
          hostDeviceId: expectedHostDeviceId,
          accountOwnerUserId: existing?.accountOwnerUserId == null && existing
            ? null
            : accountOwnerUserId,
          relayUrl: helloOk.cloudRelayWssUrl ?? endpoint,
          machineKeyUrl: endpoint,
          addressCandidates,
          explicitWssEndpoints,
          port: directPort,
          pairedDeviceId: pairing.deviceId,
          secret: pairing.secret,
          dpopKeys,
          dpopPublicKeyX963,
          siteId,
          localDeviceId,
          localDeviceName: deviceName,
          createdAt: existing?.createdAt ?? nowIso(),
          lastConnectedAt: nowIso(),
          lastGoodEndpoint: endpoint,
          activeProjectId: existing?.activeProjectId ?? null,
          hostIdentity: {
            deviceId: helloOk.brain.deviceId,
            siteId: helloOk.brain.siteId,
            name: helloOk.brain.deviceName,
            platform: helloOk.brain.platform,
            deviceType: helloOk.brain.deviceType,
          },
        };
      },
    });
    const accountSessionChangedError = () => new AdeSyncError(
      `Your ${BRAND.NAME} account changed while connecting. Sign in again.`,
      "account_session_changed",
    );
    const accountSessionIsCurrent = () => args.isAccountSessionLeaseCurrent(
      args.accountSessionLease,
    );
    const rollbackSavedEnvironment = async () => {
      if (existing?.accountOwnerUserId == null && existing) {
        await this.envStore.saveEnvironment(existing);
        await this.envStore.setSelectedEnvId(
          selectedEnvIdBeforePairing === existing.envId ? existing.envId : null,
        );
        return;
      }
      await this.envStore.removeEnvironment(paired.environment.envId);
    };
    if (!accountSessionIsCurrent()) {
      this.disconnect();
      throw accountSessionChangedError();
    }
    // A computer paired again keeps the project this browser had there; only
    // a first pairing takes the brain's open project.
    paired.environment.activeProjectId = paired.environment.activeProjectId
      ?? openProjectFromCatalog(paired.helloOk.projects)
      ?? null;
    if (!accountSessionIsCurrent()) {
      this.disconnect();
      throw accountSessionChangedError();
    }
    await this.envStore.saveEnvironment(paired.environment);
    if (!accountSessionIsCurrent()) {
      this.disconnect();
      await rollbackSavedEnvironment();
      throw accountSessionChangedError();
    }
    await this.envStore.setSelectedEnvId(paired.environment.envId);
    if (!accountSessionIsCurrent()) {
      this.disconnect();
      await rollbackSavedEnvironment();
      throw accountSessionChangedError();
    }
    this.selectedEnvId = paired.environment.envId;
    this.activeProjectId = paired.environment.activeProjectId ?? null;
    await this.awaitCurrentRestoration();
    if (this.currentCatalog) this.ensureHostOnOwnProject(this.currentCatalog);
    this.emitStatus();
    return paired.environment;
  }

  /**
   * Keeps each saved computer's Tailscale HTTPS routes in step with the
   * account directory. A browser learns a computer's routes when it pairs, so
   * one paired before the computer published `wss://<name>.ts.net:<port>`
   * would otherwise go through ADE Relay forever. Only routes the verified
   * directory lists, only for computers this browser already paired with.
   */
  async adoptDirectoryTailnetRoutes(
    machines: readonly AdeAccountMachine[],
    ownerUserId: string | null,
    relayBaseUrls: readonly string[] = [],
  ): Promise<void> {
    if (machines.length === 0) return;
    const isTailnetWss = (url: string) => {
      try {
        const parsed = new URL(url);
        return parsed.protocol === "wss:" && isTailnetHostname(parsed.hostname);
      } catch {
        return false;
      }
    };
    const environments = await this.envStore.listEnvironments();
    const byHostDeviceId = new Map<string, WebClientEnvironmentRecord>();
    for (const environment of environments) {
      if (environment.hostDeviceId && !byHostDeviceId.has(environment.hostDeviceId)) {
        byHostDeviceId.set(environment.hostDeviceId, environment);
      }
    }
    const computeNextRoutes = (
      current: WebClientEnvironmentRecord,
      directoryRoutes: readonly string[],
    ): string[] | null => {
      const saved = current.explicitWssEndpoints ?? [];
      const next = [...saved.filter((url) => !isTailnetWss(url)), ...directoryRoutes];
      const unchanged = next.length === saved.length && next.every((url, index) => url === saved[index]);
      return unchanged ? null : next;
    };
    for (const machine of machines) {
      const hostDeviceId = machine.deviceId?.trim();
      if (!hostDeviceId) continue;
      const environment = byHostDeviceId.get(hostDeviceId);
      // Same rule as account pairing: never touch another account's computer.
      if (!environment) continue;
      if (environment.accountOwnerUserId != null && environment.accountOwnerUserId !== ownerUserId) continue;
      const directoryRoutes = accountMachinePairedSyncEndpoints(machine, relayBaseUrls).filter(isTailnetWss);
      if (computeNextRoutes(environment, directoryRoutes) === null) continue;
      // Through the persistence queue, reading the record inside it, so a
      // connect saving a new secret or last-good route at the same time wins.
      await this.persistCurrentEnvironment((current) => {
        const next = computeNextRoutes(current, directoryRoutes);
        return next === null ? current : { ...current, explicitWssEndpoints: next };
      }, environment.envId);
    }
  }

  async removeAccountOwnedEnvironments(ownerUserId: string): Promise<string[]> {
    await this.drainEnvironmentPersistence();
    const removedIds = await this.envStore.removeAccountOwnedEnvironments(ownerUserId);
    return await this.finishAccountEnvironmentRemoval(removedIds);
  }

  async pruneAccountOwnedEnvironments(
    currentOwnerUserId: string | null,
  ): Promise<WebClientEnvironmentPruneResult> {
    await this.drainEnvironmentPersistence();
    const result = await this.envStore.pruneAccountOwnedEnvironments(
      currentOwnerUserId,
    );
    await this.finishAccountEnvironmentRemoval(result.removedIds);
    return result;
  }

  private async finishAccountEnvironmentRemoval(
    removedIds: string[],
  ): Promise<string[]> {
    if (!this.selectedEnvId || !removedIds.includes(this.selectedEnvId)) {
      return removedIds;
    }
    this.disconnect();
    this.selectedEnvId = null;
    this.activeProjectId = null;
    await this.envStore.setSelectedEnvId(null);
    this.emitStatus();
    return removedIds;
  }

  /**
   * `firstEndpoint` is a route to dial before the others, for this dial only:
   * the one a connection that was just closed on purpose was using. The usual
   * order tries a direct route before ADE Relay, which is right for a new
   * connection and costs up to 20 seconds per dead route on a re-dial.
   */
  async connect(
    envId: string,
    relayAccess: WebRelayAccess = SIGNED_OUT_RELAY_ACCESS,
    firstEndpoint: string | null = null,
    options: { preserveTerminalInputs?: boolean } = {},
  ): Promise<void> {
    const environment = await this.envStore.getEnvironment(envId);
    if (!environment) throw new AdeSyncError(`Unknown ${BRAND.NAME} web-client environment: ${envId}`, "unknown_environment");
    const originalEndpoints = deriveBrowserSyncEndpoints({ environment });
    const authorizedEndpoints = filterEnvironmentEndpoints(environment, originalEndpoints, relayAccess);
    requireDialableAuthorizedEndpoint(originalEndpoints, authorizedEndpoints);
    const endpoints = firstEndpoint
      ? [
          ...authorizedEndpoints.filter((candidate) => candidate.url === firstEndpoint),
          ...authorizedEndpoints.filter((candidate) => candidate.url !== firstEndpoint),
        ]
      : authorizedEndpoints;
    const previousEnvId = this.selectedEnvId;
    this.relayAccess = relayAccess;
    this.selectedEnvId = envId;
    // The saved environment can still name the project left a moment ago.
    this.activeProjectId = unsavedProjects.get(envId)?.projectId
      ?? environment.activeProjectId
      ?? null;
    this.currentCatalog = null;
    if (previousEnvId !== envId) {
      this.setHostUpdating(null);
      this.setHostUpdateBlock(null);
      this.setHostGoingAway(null);
    }
    this.cancelAllInPlaceProjectSwitchWaiters();
    this.invalidateGeneration(connectionLost("Connection replaced.", "disconnected"), options);
    await this.envStore.setSelectedEnvId(envId);
    await this.connection.connect(
      environment,
      endpoints,
      relayAccess.kind === "signed_in" ? relayAccess.getAccessToken : undefined,
    ).catch(mapRelayAuthError);
    await this.awaitCurrentRestoration();
  }

  disconnect(): void {
    this.cancelAllInPlaceProjectSwitchWaiters();
    this.connection.disconnect({ reconnect: false });
    this.relayAccess = SIGNED_OUT_RELAY_ACCESS;
    this.currentCatalog = null;
    this.latestHello = null;
    this.hostUpdating = null;
    this.hostUpdateBlock = null;
    this.hostGoingAway = null;
    this.invalidateGeneration(connectionLost(`Disconnected from ${BRAND.NAME} machine.`, "disconnected"));
    this.emitStatus();
  }

  async switchEnvironment(
    envId: string,
    relayAccess: WebRelayAccess = SIGNED_OUT_RELAY_ACCESS,
  ): Promise<void> {
    this.disconnect();
    await this.connect(envId, relayAccess);
  }

  async listEnvironments(): Promise<WebClientEnvironmentRecord[]> {
    return await this.envStore.listEnvironments();
  }

  async removeEnvironmentIfMatching(envId: string, expected: WebClientPairing) {
    const generation = this.clientGeneration;
    await this.drainEnvironmentPersistence();
    const result = await this.envStore.removeEnvironmentIfMatching(envId, expected);
    // The manager can reuse a released client while storage is busy.
    if (result !== "changed" && generation === this.clientGeneration && this.selectedEnvId === envId) {
      this.disconnect();
      this.selectedEnvId = null;
      this.activeProjectId = null;
      this.emitStatus();
    }
    return result;
  }

  async removeEnvironment(envId: string): Promise<void> {
    if (this.selectedEnvId === envId) {
      this.disconnect();
      this.selectedEnvId = null;
      this.activeProjectId = null;
    }
    await this.drainEnvironmentPersistence();
    await this.envStore.removeEnvironment(envId);
    this.emitStatus();
  }

  getStatus(): AdeSyncClientStatus {
    const transportStatus = this.connection.getStatus();
    const state = transportStatus.state === "connected"
      ? this.readiness === "ready"
        ? "connected"
        : this.readiness === "failed"
          ? "error"
          : "restoring"
      : transportStatus.state;
    return {
      ...transportStatus,
      state,
      error: this.readiness === "failed"
        ? this.readinessError?.message ?? "Can't reach this computer."
        : transportStatus.error,
      activeProjectId: this.activeProjectId,
      selectedEnvId: this.selectedEnvId,
      readiness: this.readiness,
    };
  }

  /**
   * True while the transport reads "error" only because one dial round failed
   * on every route, and it will dial again on its own. A refusal (a host or
   * relay that turned this browser down) stops the dialing, so it reads false.
   */
  isRetryingDial(): boolean {
    return this.connection.getStatus().state === "error" && this.connection.willReconnect();
  }

  /** Whether a dropped link comes back by itself. False after a refusal, a disconnect, or a cloud computer going to rest. */
  willReconnect(): boolean {
    return this.connection.willReconnect();
  }

  /**
   * Changes when someone disconnects, replaces or moves this connection, and
   * stays the same while a dropped link dials again on its own. Work that may
   * outlive a drop, but not a disconnect, compares it.
   */
  getLinkEpoch(): number {
    return this.connection.getOperationGeneration();
  }

  subscribe(listener: (status: AdeSyncClientStatus) => void): () => void {
    return this.on("status", listener);
  }

  async sendCommand(
    action: SyncRemoteCommandAction | (string & {}),
    args: Record<string, unknown>,
    opts: SendCommandOptions = {},
  ): Promise<unknown> {
    const generation = this.requireReadyGeneration();
    // A saved draft can reconnect to a different host version before Send.
    assertConnectionRouteSupport(this.supportsConnectionRoutes(), action, args);
    const commandId = opts.commandId ?? uuid();
    // Taking over a waiting entry would leave its caller without an answer.
    if (this.pendingCommands.has(commandId)) {
      throw new AdeSyncError("This command is already waiting for its answer.", "duplicate_command_id");
    }
    const projectId = opts.projectId ?? this.projectForCommand(action);
    const promise = new Promise<unknown>((resolve, reject) => {
      const pending: PendingCommand = {
        commandId,
        acked: false,
        onAccepted: opts.onAccepted,
        resolve,
        reject,
        generation,
        timer: setTimeout(() => {
          this.pendingCommands.delete(commandId);
          reject(new AdeSyncError("Timed out waiting for remote command result.", "timeout"));
        }, opts.timeoutMs ?? longRunningCommandTimeout(action, args) ?? DEFAULT_REQUEST_TIMEOUT_MS),
      };
      this.pendingCommands.set(commandId, pending);
    });
    try {
      this.connection.send({
        type: "command",
        requestId: commandId,
        projectId,
        payload: {
          commandId,
          projectId,
          action,
          args,
        },
      });
    } catch (error) {
      this.rejectPending(this.pendingCommands, commandId, this.connectionError(error));
    }
    return await promise;
  }

  /**
   * The project a command is sent with when its caller names none.
   *
   * A restored client keeps its last project even when this computer no
   * longer has it (or it came from another computer), or its folder is gone.
   * The computer then refuses everything sent with it, unless that project is
   * the open one, which answers without its folder. A command for the
   * computer's own accounts, keys or limits takes one of the computer's projects
   * instead: the open one, which its sync host serves. Every other command keeps
   * the lost id, so it is refused and never runs in another project.
   */
  private projectForCommand(action: string): string | null {
    const active = this.activeProjectId;
    const projects = this.currentCatalog?.projects;
    const listed = projects?.find((project) => project.id === active);
    if (!active || !projects || listed?.isOpen || (listed && listed.isAvailable !== false)) return active;
    if (!COMPUTER_OWNED_COMMAND.test(action)
      || this.getCommandDescriptors().find((entry) => entry.action === action)?.scope !== "runtime") return active;
    return (projects.find((project) => project.isOpen) ?? projects.find((project) => project.isAvailable))?.id
      // With no other project to ask, the computer's own refusal says what is wrong with this one.
      ?? (listed ? active : null);
  }

  async requestFile<TAction extends SupportedFileAction>(
    action: TAction,
    args: FileArgsFor<TAction>,
    opts: FileRequestOptions = {},
  ): Promise<unknown> {
    const generation = this.requireReadyGeneration();
    const requestId = uuid();
    const promise = new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest<unknown> = {
        resolve,
        reject,
        generation,
        timer: setTimeout(() => timeout(pending, this.pendingFiles, requestId), opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      };
      this.pendingFiles.set(requestId, pending);
    });
    try {
      this.connection.send({
        type: "file_request",
        requestId,
        projectId: opts.projectId ?? this.activeProjectId,
        payload: { action, args } as SyncFileRequest,
      });
    } catch (error) {
      this.rejectPending(this.pendingFiles, requestId, this.connectionError(error));
    }
    return await promise;
  }

  /**
   * `firstMaxBytes`: the size of the snapshot this call asks for, when a history read right after it brings the rows.
   * A subscribe that goes out later (after a reconnect) has no such read, so it asks for `maxBytes`.
   * `fromStart`: ask for a snapshot, and do not continue after the last row that came in.
   */
  subscribeChat(
    sessionId: string,
    opts: Omit<SyncChatSubscribePayload, "sessionId" | "sinceSeq"> & { firstMaxBytes?: number; fromStart?: boolean } = {},
    handlers: ChatHandlers = {},
  ): () => void {
    const existing = this.chatSubscriptions.get(sessionId);
    const { firstMaxBytes, fromStart, ...payload } = opts;
    const subscription: ChatSubscription = {
      payload: { ...payload, sessionId },
      handlers,
      sinceSeq: fromStart ? null : existing?.sinceSeq ?? null,
      bindsActiveProject: opts.projectId == null && opts.chatScope !== "personal" && opts.chatScope !== "bot",
    };
    this.chatSubscriptions.set(sessionId, subscription);
    if (!this.streamSubscriptionsPaused) this.sendChatSubscribe(subscription, false, firstMaxBytes);
    return () => this.unsubscribeChat(sessionId);
  }

  unsubscribeChat(sessionId: string): void {
    const subscription = this.chatSubscriptions.get(sessionId);
    this.chatSubscriptions.delete(sessionId);
    if (!subscription || !this.connection.isConnected()) return;
    this.connection.send({
      type: "chat_unsubscribe",
      projectId: subscription.bindsActiveProject
        ? this.activeProjectId
        : subscription.payload.projectId ?? null,
      payload: {
        sessionId,
        projectId: subscription.payload.projectId,
        projectRootPath: subscription.payload.projectRootPath,
        // A scout's chat is named by its scout, as its subscribe was.
        ...(subscription.payload.chatScope === "bot" ? { chatScope: "bot" as const, botId: subscription.payload.botId } : {}),
      },
    });
  }

  subscribeTerminal(sessionId: string, opts: { maxBytes?: number } = {}, handlers: TerminalHandlers = {}): () => void {
    const existing = this.terminalSubscriptions.get(sessionId);
    const subscription: TerminalSubscription = {
      sessionId,
      maxBytes: opts.maxBytes,
      handlers,
      sinceOffset: existing?.sinceOffset ?? null,
      recoveryInFlight: existing?.recoveryInFlight ?? false,
    };
    this.terminalSubscriptions.set(sessionId, subscription);
    if (!this.streamSubscriptionsPaused) this.sendTerminalSubscribe(subscription);
    return () => this.unsubscribeTerminal(sessionId);
  }

  unsubscribeTerminal(sessionId: string): void {
    this.terminalSubscriptions.delete(sessionId);
    if (!this.connection.isConnected()) return;
    this.connection.send({
      type: "terminal_unsubscribe",
      projectId: this.activeProjectId,
      payload: { sessionId },
    });
  }

  async sendTerminalInput(sessionId: string, data: string): Promise<void> {
    const generation = this.requireReadyGeneration();
    if (!this.terminalInputAcksSupported()) {
      // Older hosts do not expose a dedupe/ACK contract. Preserve their
      // original best-effort payload exactly, including the absence of an id.
      this.connection.send({
        type: "terminal_input",
        projectId: this.activeProjectId,
        payload: { sessionId, data },
      });
      return;
    }

    const byteLength = terminalUtf8Bytes(data).byteLength;
    if (
      this.terminalInputQueue.length >= MAX_QUEUED_TERMINAL_INPUTS
      || this.terminalInputQueueBytes + byteLength > MAX_QUEUED_TERMINAL_INPUT_BYTES
    ) {
      throw new AdeSyncError(
        "Terminal input is waiting for this computer to catch up. Try again in a moment.",
        "terminal_input_queue_full",
      );
    }

    const promise = new Promise<void>((resolve, reject) => {
      this.terminalInputQueue.push({
        inputId: uuid(),
        sessionId,
        data,
        byteLength,
        attempts: 0,
        attemptGeneration: generation,
        firstSentAtMs: null,
        retryWindowMs: this.terminalInputRetryWindowMs(),
        timer: null,
        deadlineTimer: null,
        resolve,
        reject,
      });
      this.terminalInputQueueBytes += byteLength;
    });
    this.pumpTerminalInputQueue();
    return promise;
  }

  sendTerminalResize(sessionId: string, cols: number, rows: number): void {
    this.requireReadyGeneration();
    this.connection.send({
      type: "terminal_resize",
      projectId: this.activeProjectId,
      payload: { sessionId, cols, rows },
    });
  }

  async requestTerminalHistory(payload: SyncTerminalHistoryRequestPayload, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<SyncTerminalHistoryResponsePayload> {
    const generation = this.requireReadyGeneration();
    const requestId = uuid();
    const promise = new Promise<SyncTerminalHistoryResponsePayload>((resolve, reject) => {
      const pending: PendingRequest<SyncTerminalHistoryResponsePayload> = {
        resolve,
        reject,
        generation,
        timer: setTimeout(() => timeout(pending, this.pendingTerminalHistory, requestId), timeoutMs),
      };
      this.pendingTerminalHistory.set(requestId, pending);
    });
    try {
      this.connection.send({
        type: "terminal_history",
        requestId,
        projectId: this.activeProjectId,
        payload,
      });
    } catch (error) {
      this.rejectPending(this.pendingTerminalHistory, requestId, this.connectionError(error));
    }
    return await promise;
  }

  async getProjectCatalog(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<SyncProjectCatalogPayload> {
    if (this.currentCatalog) return this.currentCatalog;
    this.requireReadyGeneration();
    return await this.requestProjectCatalog(timeoutMs);
  }

  /** The host's projects as they are now, for a project it made since its last catalog. */
  async refreshProjectCatalog(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<SyncProjectCatalogPayload> {
    this.requireReadyGeneration();
    return await this.requestProjectCatalog(timeoutMs);
  }

  private async requestProjectCatalog(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<SyncProjectCatalogPayload> {
    const generation = this.clientGeneration;
    const shouldSendRequest = this.pendingProjectCatalog.length === 0;
    const promise = new Promise<SyncProjectCatalogPayload>((resolve, reject) => {
      const pending: PendingRequest<SyncProjectCatalogPayload> = {
        resolve,
        reject,
        generation,
        timer: setTimeout(() => {
          const index = this.pendingProjectCatalog.indexOf(pending);
          if (index >= 0) this.pendingProjectCatalog.splice(index, 1);
          reject(new AdeSyncError("Timed out waiting for project catalog.", "timeout"));
        }, timeoutMs),
      };
      this.pendingProjectCatalog.push(pending);
    });
    if (shouldSendRequest) {
      try {
        this.connection.send({
          type: "project_catalog_request",
          requestId: uuid(),
          payload: {},
        });
      } catch (error) {
        this.rejectPendingProjectCatalog(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return await promise;
  }

  private readonly pendingProjectClones = new Map<string, PendingRequest<SyncProjectActionResultPayload>>();
  private readonly pendingDefaultParentDirs = new Map<string, PendingRequest<SyncProjectDefaultParentDirPayload>>();

  /** Clones a repository on this machine (`project_clone_request`, as the phone sends it). Waits up to 10 minutes. */
  async requestProjectClone(input: CloneProjectInput): Promise<SyncProjectActionResultPayload> {
    return await this.sendProjectAction(this.pendingProjectClones, { type: "project_clone_request", payload: input }, 10 * 60_000);
  }

  /** The folder this machine clones into by default (`project_default_parent_dir_request`). */
  async requestDefaultParentDir(): Promise<SyncProjectDefaultParentDirPayload> {
    return await this.sendProjectAction(this.pendingDefaultParentDirs, { type: "project_default_parent_dir_request", payload: {} }, DEFAULT_REQUEST_TIMEOUT_MS);
  }

  private async sendProjectAction<T>(
    requests: Map<string, PendingRequest<T>>,
    envelope: Pick<SyncProjectCloneRequestEnvelope, "type" | "payload"> | Pick<SyncProjectDefaultParentDirRequestEnvelope, "type" | "payload">,
    timeoutMs: number,
  ): Promise<T> {
    const generation = this.requireReadyGeneration();
    const requestId = uuid();
    const promise = new Promise<T>((resolve, reject) => {
      const pending: PendingRequest<T> = {
        resolve,
        reject,
        generation,
        timer: setTimeout(() => timeout(pending, requests, requestId), timeoutMs),
      };
      requests.set(requestId, pending);
    });
    try {
      this.connection.send({ ...envelope, requestId });
    } catch (error) {
      this.rejectPending(requests, requestId, this.connectionError(error));
    }
    return await promise;
  }

  private resolveProjectAction<T>(requests: Map<string, PendingRequest<T>>, requestId: string | null, payload: T): void {
    if (!requestId) return;
    // Machine-wide, not the open project's: a project change keeps it, and a
    // lost connection rejects it (its request id is never answered twice).
    const pending = requests.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    requests.delete(requestId);
    pending.resolve(payload);
  }

  /**
   * `rootPath` is optional and additive: the host resolver already accepts
   * either identity, and an Activity item carries the owning machine's local
   * project uuid, which the host's registry cannot match by id alone.
   */
  async switchProject(
    projectId: string,
    rootPath: string | null = null,
  ): Promise<SyncProjectSwitchResultPayload> {
    // Serialize overlapping project switches so rapid tab clicks never overwrite
    // each other's in-place handoff waiter or trigger spurious legacy re-dials.
    const previous = this.projectSwitchTail;
    let release!: () => void;
    this.projectSwitchTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const reassert = this.ownProjectReassert;
      if (reassert) await reassert;
      return await this.sendProjectSwitch(projectId, rootPath);
    } finally {
      release();
    }
  }

  private cancelAllInPlaceProjectSwitchWaiters(): void {
    for (const waiter of [...this.inPlaceProjectSwitchWaiters.values()]) {
      this.inPlaceProjectSwitchWaiters.delete(waiter.requestId);
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  private async sendProjectSwitch(
    projectId: string,
    rootPath: string | null = null,
    progress?: ReassertProgress,
  ): Promise<SyncProjectSwitchResultPayload> {
    let inPlace = this.supportsProjectSwitchInPlace();
    if (inPlace) this.inPlaceProjectSwitchesInProgress += 1;
    const endInPlace = () => {
      if (!inPlace) return;
      inPlace = false;
      this.inPlaceProjectSwitchesInProgress -= 1;
    };
    try {
      return await this.runProjectSwitch(projectId, rootPath, progress, inPlace, endInPlace);
    } finally {
      endInPlace();
    }
  }

  private async runProjectSwitch(
    projectId: string,
    rootPath: string | null,
    progress: ReassertProgress | undefined,
    canSwitchInPlace: boolean,
    endInPlace: () => void,
  ): Promise<SyncProjectSwitchResultPayload> {
    const generation = this.requireReadyGeneration();
    const startEnvId = this.selectedEnvId;
    const requestId = uuid();
    const isSwitchStillOwned = () => !this.disposed
      && this.clientGeneration === generation
      && this.selectedEnvId === startEnvId;
    let inPlaceWaiterPromise: Promise<{ payload: SyncProjectHostChangedPayload; requestId: string | null } | null> | null = null;
    const clearInPlaceWaiter = () => {
      const waiter = this.inPlaceProjectSwitchWaiters.get(requestId);
      if (!waiter) return;
      this.inPlaceProjectSwitchWaiters.delete(requestId);
      clearTimeout(waiter.timer);
    };
    if (canSwitchInPlace) {
      inPlaceWaiterPromise = new Promise((resolve) => {
        const settle = (event: { payload: SyncProjectHostChangedPayload; requestId: string | null } | null) => {
          clearInPlaceWaiter();
          resolve(event);
        };
        const timer = setTimeout(() => settle(null), IN_PLACE_PROJECT_SWITCH_TIMEOUT_MS);
        this.inPlaceProjectSwitchWaiters.set(requestId, {
          requestId,
          targetProjectId: projectId,
          generation,
          envId: startEnvId,
          timer,
          resolve: settle,
        });
      });
    }
    const promise = new Promise<SyncProjectSwitchResultPayload>((resolve, reject) => {
      const pending: PendingRequest<SyncProjectSwitchResultPayload> = {
        resolve,
        reject,
        generation,
        timer: setTimeout(() => timeout(pending, this.pendingProjectSwitches, requestId), DEFAULT_REQUEST_TIMEOUT_MS),
      };
      this.pendingProjectSwitches.set(requestId, pending);
    });
    try {
      this.connection.send({
        type: "project_switch_request",
        requestId,
        payload: { projectId, ...(rootPath ? { rootPath } : {}) },
      });
    } catch (error) {
      clearInPlaceWaiter();
      this.rejectPending(this.pendingProjectSwitches, requestId, this.connectionError(error));
    }
    let result: SyncProjectSwitchResultPayload;
    try {
      result = await promise;
    } catch (error) {
      clearInPlaceWaiter();
      throw error;
    }
    if (!result.ok) {
      clearInPlaceWaiter();
      return result;
    }
    if (!isSwitchStillOwned()) {
      clearInPlaceWaiter();
      throw connectionLost("Connection changed before the project switch completed.", "disconnected");
    }

    const targetProjectId = result.project?.id ?? projectId;
    const activeWaiter = this.inPlaceProjectSwitchWaiters.get(requestId);
    if (activeWaiter) {
      activeWaiter.targetProjectId = targetProjectId;
    }
    const previousProjectId = this.activeProjectId;
    const sameProject = targetProjectId === previousProjectId;

    // Fast path: host advertised `projectSwitchInPlaceV1`, so the existing
    // WebSocket is handed directly to the target project's sync host with zero
    // disconnect, zero TLS/Relay handshake, and zero DPoP re-authentication.
    if (inPlaceWaiterPromise) {
      const hostChanged = await inPlaceWaiterPromise;
      if (!isSwitchStillOwned()) {
        throw connectionLost("Connection changed before the project switch completed.", "disconnected");
      }
      const confirmed = hostChanged != null
        && this.connection.isConnected()
        && (hostChanged.payload.projectId === targetProjectId
          || (hostChanged.payload.projectId == null && hostChanged.requestId === requestId));
      if (confirmed) {
        let updatedCatalog = this.currentCatalog;
        if (result.project && this.currentCatalog) {
          const switched = result.project;
          const merged = this.currentCatalog.projects.some((entry) => entry.id === switched.id)
            ? this.currentCatalog.projects.map((entry) => (entry.id === switched.id ? switched : entry))
            : [...this.currentCatalog.projects, switched];
          updatedCatalog = {
            projects: merged.map((entry) => (
              entry.id === switched.id || entry.isOpen !== true
                ? entry
                : { ...entry, isOpen: false }
            )),
          };
          this.currentCatalog = updatedCatalog;
        }
        if (this.latestHello) {
          this.latestHello = {
            ...this.latestHello,
            serverDbSiteId: hostChanged.payload.serverDbSiteId ?? this.latestHello.serverDbSiteId,
            serverDbVersion: hostChanged.payload.serverDbVersion ?? this.latestHello.serverDbVersion,
            ...(updatedCatalog ? { projects: updatedCatalog.projects } : {}),
            features: normalizeCommandRoutingFeatures(
              hostChanged.payload.features,
              this.latestHello.features?.commandRouting?.actions,
            ),
          };
        }
        this.activeProjectId = targetProjectId;
        if (!sameProject) {
          this.advanceActiveProjectBoundary();
          this.retireActiveProjectStreams();
        } else {
          this.resubscribeStreams();
        }
        // Not awaited: the switch is announced below in this same turn, before
        // a newer catalog or a lost connection can make it out of date.
        this.noteUnsavedProject(targetProjectId);
        void this.persistCurrentEnvironment((environment) => ({
          ...environment,
          port: result.connection?.port ?? environment.port,
          addressCandidates: result.connection?.addressCandidates ?? environment.addressCandidates,
          hostIdentity: result.connection?.hostIdentity ?? environment.hostIdentity,
          activeProjectId: targetProjectId,
        })).catch(() => undefined);
        if (updatedCatalog) {
          this.emit("projectCatalog", updatedCatalog);
          const nextProject = updatedCatalog.projects.find((entry) => entry.id === targetProjectId) ?? result.project ?? null;
          if (!sameProject && nextProject) {
            this.emit("activeProjectChanged", {
              previousProjectId,
              project: nextProject,
              catalog: updatedCatalog,
            });
          }
        }
        this.emitStatus();
        this.emitTablesChanged(new Set(FULL_PROJECT_SWITCH_INVALIDATION_TABLES), {
          source: "in_place_project_switch",
          projectId: targetProjectId,
          sameProject,
        });
        return result;
      }
    }

    endInPlace();
    // Legacy fallback (older host, projectless brain, or socket dropped during
    // handoff): tear down and re-dial starting with the last working endpoint.
    // Never dial again if the client was disconnected, disposed, or switched.
    if (!isSwitchStillOwned()) {
      throw connectionLost("Connection changed before the project switch completed.", "disconnected");
    }
    const envId = startEnvId;
    const liveEndpoint = this.connection.getStatus().endpoint ?? null;
    this.streamSubscriptionsPaused = true;
    try {
      this.activeProjectId = targetProjectId;
      this.noteUnsavedProject(targetProjectId);
      if (envId) {
        this.connection.disconnect({ reconnect: false, code: 1000, reason: "Project switch" });
        this.currentCatalog = null;
      }
      this.invalidateGeneration(
        connectionLost("Project connection changed.", "disconnected"),
        { preserveTerminalInputs: sameProject && envId != null },
      );
      if (!sameProject) this.retireActiveProjectStreams();
      if (progress) progress.stage = "persist_environment";
      // Read now: the save can wait behind another client's save, and this
      // client can be on another computer by then.
      const activeProjectId = this.activeProjectId;
      await this.persistCurrentEnvironment((environment) => ({
        ...environment,
        port: result.connection?.port ?? environment.port,
        addressCandidates: result.connection?.addressCandidates ?? environment.addressCandidates,
        hostIdentity: result.connection?.hostIdentity ?? environment.hostIdentity,
        activeProjectId,
      }));
      if (envId && !this.disposed && this.selectedEnvId === envId) {
        if (progress) progress.stage = "reconnect";
        await this.connect(envId, this.relayAccess, liveEndpoint, { preserveTerminalInputs: sameProject });
      }
    } finally {
      this.streamSubscriptionsPaused = false;
    }
    return result;
  }

  /** The install the machine last announced, or null (see `hostUpdating`). */
  getHostUpdating(): RemoteRuntimeHostUpdating | null {
    return this.hostUpdating;
  }

  /** Records a change of announcement (`hostUpdatingChangeKey`). */
  private setHostUpdating(next: RemoteRuntimeHostUpdating | null): void {
    if (hostUpdatingChangeKey(next) === hostUpdatingChangeKey(this.hostUpdating)) return;
    this.hostUpdating = next;
    this.emitStatus();
  }

  /** The machine's last update report, or null (see `hostUpdateBlock`). */
  getHostUpdateBlock(): RemoteRuntimeUpdateBlock | null {
    return this.hostUpdateBlock;
  }

  private setHostUpdateBlock(next: RemoteRuntimeUpdateBlock | null): void {
    if (sameUpdateBlock(next, this.hostUpdateBlock)) return;
    this.hostUpdateBlock = next;
    this.emitStatus();
  }

  /** The going-away notice the machine last announced, or null. */
  getHostGoingAway(): RemoteRuntimeHostGoingAway | null {
    return this.hostGoingAway;
  }

  /** Records a change in the host's going-away notice (`hostGoingAwayChangeKey`). */
  private setHostGoingAway(next: RemoteRuntimeHostGoingAway | null): void {
    if (hostGoingAwayChangeKey(next) === hostGoingAwayChangeKey(this.hostGoingAway)) return;
    this.hostGoingAway = next;
    this.emitStatus();
  }

  /** Applies a `goingAway` notice from `hello_ok` or `host_health`, tearing down immediately on sleep/rest. */
  private applyHostGoingAway(goingAway: RemoteRuntimeHostGoingAway | null): void {
    this.setHostGoingAway(goingAway);
    if (goingAway && (goingAway.reason === "sleep" || goingAway.reason === "cloud_rest")) {
      const summary = describeHostGoingAway(this.hostIdentity?.deviceName || "This computer", goingAway.reason);
      this.connection.dropForHostGoingAway(summary, { reconnect: goingAway.reason !== "cloud_rest" });
      this.invalidateGeneration(connectionLost(summary, "disconnected", { goingAway }));
      this.emitStatus();
    }
  }

  /** The ADE version the connected machine's brain reported in its hello; null before one. */
  getBrainAppVersion(): string | null {
    return this.latestHello?.brain.appVersion?.trim() || null;
  }

  getCommandDescriptors(): SyncRemoteCommandDescriptor[] {
    return this.latestHello?.features.commandRouting.actions ?? [];
  }

  supportsProjectSwitchInPlace(): boolean {
    return this.latestHello?.features?.projectSwitchInPlaceV1 === true && this.connection.isConnected();
  }

  supportsConnectionRoutes(): boolean {
    return this.readiness === "ready" && this.connection.isConnected()
      && connectionRoutesEnabled(this.latestHello?.features);
  }

  hasChatSubscription(sessionId: string): boolean {
    return this.chatSubscriptions.has(sessionId);
  }

  hasTerminalSubscription(sessionId: string): boolean {
    return this.terminalSubscriptions.has(sessionId);
  }

  probeOrReconnectNow(options?: { forceProbe?: boolean }): void {
    this.connection.probeOrReconnectNow(options);
  }

  onForegroundResumed(listener: (info: { hiddenMs: number; online: boolean }) => void): () => void {
    return this.on("foregroundResumed", listener);
  }

  setBackgroundReconnect(background: boolean): void {
    this.connection.setBackgroundReconnect(background);
  }

  onBrainStatus(listener: (payload: SyncBrainStatusPayload) => void): () => void {
    return this.on("brainStatus", listener);
  }

  onTablesChanged(
    listener: (tables: Set<string>, meta?: AdeSyncTablesChangedMeta) => void,
  ): () => void {
    this.tablesChangedListeners.add(listener);
    return () => this.tablesChangedListeners.delete(listener);
  }

  private emitTablesChanged(tables: Set<string>, meta?: AdeSyncTablesChangedMeta): void {
    for (const listener of this.tablesChangedListeners) listener(tables, meta);
  }

  onChatEvent(listener: (payload: SyncChatEventPayload) => void): () => void {
    return this.on("chatEvent", listener);
  }

  onMacDesktopStreamRecord(listener: (payload: SyncMacDesktopStreamRecordPayload) => void): () => void {
    return this.on("macDesktopStreamRecord", listener);
  }

  onMacDesktopStreamEnded(listener: (payload: SyncMacDesktopStreamEndedPayload) => void): () => void {
    return this.on("macDesktopStreamEnded", listener);
  }

  onAppControlStreamFrame(listener: (payload: SyncAppControlStreamFramePayload) => void): () => void {
    return this.on("appControlStreamFrame", listener);
  }

  onAppControlStreamEnded(listener: (payload: SyncAppControlStreamEndedPayload) => void): () => void {
    return this.on("appControlStreamEnded", listener);
  }

  /**
   * The host serves App Control live frames. There is no feature bit: the
   * command is registered only when the host built the frame fan-out.
   */
  supportsAppControlStream(): boolean {
    return (this.latestHello?.features.commandRouting?.actions ?? [])
      .some((descriptor) => descriptor.action === "appControl.streamSubscribe");
  }

  /**
   * Both halves of the live Mac Desktop contract: the hello feature bit and
   * the subscribe command the next call would invoke. Either one missing keeps
   * the still-image fallback, which is the safe direction.
   */
  supportsMacDesktopStream(): boolean {
    if (this.latestHello?.features.macDesktopStream !== true) return false;
    return (this.latestHello.features.commandRouting?.actions ?? [])
      .some((descriptor) => descriptor.action === "macDesktop.streamSubscribe");
  }

  /**
   * Both halves of web takeover: the hello feature bit and the takeControl
   * command the pane is about to invoke. Either one missing keeps the
   * watch-only pane and its "control from the desktop" line.
   */
  supportsMacDesktopControl(): boolean {
    if (this.latestHello?.features.macDesktopControl !== true) return false;
    return (this.latestHello.features.commandRouting?.actions ?? [])
      .some((descriptor) => descriptor.action === "macDesktop.takeControl");
  }

  /** New-lane launch updates the host pushes as `chat_launch_event` envelopes. */
  onChatLaunchEvent(listener: (payload: ChatLaunchEvent) => void): () => void {
    return this.on("chatLaunchEvent", listener);
  }

  /** A scout's change the host pushes as a `bots_event` envelope (DAEX Scouts). */
  onBotsEvent(listener: (event: BotEvent) => void): () => void {
    return this.on("botsEvent", listener);
  }

  /** The host's provider sign-ins changed (`provider_logins_changed`): read `providerLogins.status` again. */
  onProviderLoginsChanged(listener: () => void): () => void {
    return this.on("providerLoginsChanged", () => listener());
  }

  /** The host read a changed account project list (`account_projects_changed`): read the list again. */
  onAccountProjectsChanged(listener: () => void): () => void {
    return this.on("accountProjectsChanged", () => listener());
  }

  onProjectCatalog(listener: (payload: SyncProjectCatalogPayload) => void): () => void {
    return this.on("projectCatalog", listener);
  }

  onActiveProjectChanged(listener: (payload: AdeSyncActiveProjectChange) => void): () => void {
    return this.on("activeProjectChanged", listener);
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
    if (this.ownProjectReassertTimer != null) clearTimeout(this.ownProjectReassertTimer);
    this.ownProjectReassertTimer = null;
    this.showListeners.clear();
    this.connection.dispose();
    // A disposed client must not keep answering for the recovery store — but
    // only if it is the one bound. Disposing a background session must leave
    // the active machine's Fix and Retry armed.
    releaseProjectHostRecoveryClient(this);
    this.tablesChangedListeners.clear();
    for (const listeners of Object.values(this.listeners)) listeners.clear();
  }

  private beginRestoration(payload: SyncHelloOkPayload): void {
    this.rejectAllPending(connectionLost(
      "Connection changed before the request completed.",
      "connection_lost_outcome_unknown",
    ));
    const generation = ++this.clientGeneration;
    this.readiness = "restoring";
    this.readinessError = null;
    this.latestHello = payload;
    if (!this.terminalInputAcksSupported() && this.terminalInputQueue.length > 0) {
      this.rejectTerminalInputQueue(new AdeSyncError(
        "The reconnected computer cannot safely confirm pending terminal input.",
        "terminal_input_ack_unavailable",
      ));
    }
    const previousProjectId = this.activeProjectId;
    // A reconnect never moves this browser to another project: a restarted
    // brain hosts its own default (ADE_PROJECT_ROOT, or its newest project),
    // and a brain whose project host is not up yet has no open project at
    // all. Only a client with no project of its own takes a default.
    const restoredProject = previousProjectId != null
      ? payload.projects?.find((project) => project.id === previousProjectId) ?? null
      : payload.projects?.find((project) => project.isOpen) ?? payload.projects?.[0] ?? null;
    const crossedProjectBoundary = Boolean(
      restoredProject && restoredProject.id !== previousProjectId,
    );
    if (restoredProject && crossedProjectBoundary) {
      this.activeProjectId = restoredProject.id;
      this.retireActiveProjectStreams();
      this.rejectTerminalInputQueue(this.activeProjectChangedError());
    }

    const restoration = (async () => {
      if (payload.projects !== undefined) {
        const catalog = { projects: payload.projects } satisfies SyncProjectCatalogPayload;
        this.currentCatalog = catalog;
        this.resolveProjectCatalog(catalog, generation);
        if (restoredProject && crossedProjectBoundary) {
          this.publishActiveProjectBoundary(previousProjectId, restoredProject, catalog);
        }
      } else {
        await this.requestProjectCatalog(this.restorationTimeoutMs);
      }

      // Local persistence is useful bookkeeping, not a connectivity barrier.
      // IndexedDB may be slow or unavailable in private/embedded contexts, so
      // do not let it hold an otherwise healthy live connection in restoring.
      // Read the values now: the save can wait behind another client's save,
      // and this client can be on another computer by then.
      if (this.connectedToSelectedEnvironment()) {
        const { envId: restoredEnvId, endpoint: lastGoodEndpoint } = this.connection.getStatus();
        const activeProjectId = this.activeProjectId;
        const lastConnectedAt = nowIso();
        void this.persistCurrentEnvironment((environment) => ({
          ...environment,
          activeProjectId,
          lastConnectedAt,
          lastGoodEndpoint,
        }), restoredEnvId).catch(() => undefined);
      }

      if (generation !== this.clientGeneration || !this.connection.isConnected()) {
        throw connectionLost("Connection changed while restoring.", "disconnected");
      }
      // The host serializes inbound envelopes, so sending subscriptions before
      // marking the app ready guarantees a queued terminal_input cannot be
      // handled before its terminal_subscribe on this transport generation.
      this.resubscribeStreams();
      if (generation !== this.clientGeneration || !this.connection.isConnected()) {
        throw connectionLost("Connection changed while restoring.", "disconnected");
      }
      this.readiness = "ready";
      this.readinessError = null;
      this.pumpTerminalInputQueue();
      this.emitStatus();
      if (this.currentCatalog) this.ensureHostOnOwnProject(this.currentCatalog);
    })();
    this.restorationPromise = restoration;
    void restoration.catch((error) => {
      if (generation !== this.clientGeneration) return;
      this.readiness = "failed";
      this.readinessError = error instanceof Error ? error : new Error(String(error));
      this.emitStatus();
    });
    this.emitStatus();
  }

  private async awaitCurrentRestoration(): Promise<void> {
    const restoration = this.restorationPromise ?? (await this.nextRestoration())?.restoration;
    if (!restoration) {
      throw new AdeSyncError("The computer connected without restoring the workspace.", "restoration_missing");
    }
    await restoration;
  }

  /**
   * The restoration of the next hello, when the link dropped after its hello
   * and is dialing again on its own. A first pairing saves the new computer
   * between its hello and this wait; a socket that closed in that gap (a new
   * computer hands it to its project host as soon as that host is up) used
   * to fail a connect that was seconds from working ("connected without
   * restoring the workspace", then fine on a second try). Null when nothing
   * is dialing, the dial gives up, or no hello comes in time.
   *
   * The restoration comes back boxed: a promise resolved with a promise
   * takes on that promise's result, and the caller needs the promise itself.
   */
  private nextRestoration(): Promise<{ restoration: Promise<void> } | null> {
    const state = this.connection.getStatus().state;
    if (state !== "connecting" && state !== "reconnecting") return Promise.resolve(null);
    // A drop between two dials passes through "disconnected"; these end the wait.
    const gaveUp = (next: string) => next === "idle" || next === "auth_failed" || next === "error";
    return new Promise((resolve) => {
      let done = false;
      let off: (() => void) | null = null;
      const finish = (restoration: Promise<void> | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off?.();
        resolve(restoration ? { restoration } : null);
      };
      const timer = setTimeout(() => finish(this.restorationPromise), this.restorationTimeoutMs);
      off = this.on("status", () => {
        if (this.restorationPromise) {
          finish(this.restorationPromise);
          return;
        }
        if (!gaveUp(this.connection.getStatus().state)) return;
        // A failed dial reports "error" and then, in the same turn, schedules
        // the next one; give up only when nothing was scheduled.
        queueMicrotask(() => {
          if (this.restorationPromise) finish(this.restorationPromise);
          else if (gaveUp(this.connection.getStatus().state)) finish(null);
        });
      });
      if (done) off();
    });
  }

  private handleEnvelope(envelope: SyncEnvelope): void {
    switch (envelope.type) {
      case "terminal_input_ack":
        this.handleTerminalInputAck(envelope.payload as SyncTerminalInputAckPayload);
        break;
      case "work_tool_show_request": {
        const event = envelope.payload as SyncWorkToolShowPayload;
        const listener = this.showListeners.get(event?.subscriptionId);
        const req = event?.request;
        if (!listener || event.projectId !== listener.projectId
          || (envelope.projectId != null && envelope.projectId !== listener.projectId) || !req || req.byPerson !== undefined
          || !isWorkToolShowSurface(req.surface) || typeof req.auto !== "boolean"
          || typeof req.requestId !== "string" || !req.requestId.trim() || req.requestId.length > 128
          || typeof req.chatSessionId !== "string" || !req.chatSessionId.trim()
          || typeof req.requestedAt !== "string" || !Number.isFinite(Date.parse(req.requestedAt))
          || (req.laneId !== null && typeof req.laneId !== "string")
          || (req.targetClientId != null && typeof req.targetClientId !== "string")
          || (req.terminalId !== undefined && typeof req.terminalId !== "string")) break;
        listener.receive(req);
        break;
      }
      case "command_ack":
        this.handleCommandAck(envelope.payload as SyncCommandAckPayload);
        break;
      case "command_result":
        this.handleCommandResult(envelope.payload as SyncCommandResultPayload);
        break;
      case "file_response":
        this.handleFileResponse(envelope.requestId ?? null, envelope.payload as SyncFileResponsePayload);
        break;
      case "chat_subscribe":
        this.handleChatSnapshot(envelope.payload as SyncChatSubscribeSnapshotPayload);
        break;
      case "chat_event":
        this.handleChatEvent(envelope.payload as SyncChatEventPayload);
        break;
      case "macDesktop.streamRecord": {
        const record = envelope.payload as SyncMacDesktopStreamRecordPayload;
        if (typeof record.ackId === "number" && Number.isSafeInteger(record.ackId) && record.ackId > 0 && this.connection.isConnected()) {
          this.connection.send({
            type: "macDesktop.streamAck",
            projectId: envelope.projectId,
            payload: { subscriptionId: record.subscriptionId, ackId: record.ackId },
          });
        }
        this.emit("macDesktopStreamRecord", record);
        break;
      }
      case "macDesktop.streamEnded":
        this.emit("macDesktopStreamEnded", envelope.payload as SyncMacDesktopStreamEndedPayload);
        break;
      case "appControl.streamFrame": {
        const frame = envelope.payload as SyncAppControlStreamFramePayload;
        if (typeof frame.ackId === "number" && Number.isSafeInteger(frame.ackId) && frame.ackId > 0 && this.connection.isConnected()) {
          this.connection.send({
            type: "appControl.streamAck",
            projectId: envelope.projectId,
            payload: { subscriptionId: frame.subscriptionId, ackId: frame.ackId },
          });
        }
        this.emit("appControlStreamFrame", frame);
        break;
      }
      case "appControl.streamEnded":
        this.emit("appControlStreamEnded", envelope.payload as SyncAppControlStreamEndedPayload);
        break;
      case "terminal_snapshot":
        this.handleTerminalSnapshot(envelope.payload as SyncTerminalSnapshotPayload);
        break;
      case "terminal_data":
        this.handleTerminalData(envelope.payload as SyncTerminalDataPayload);
        break;
      case "terminal_exit": {
        const payload = envelope.payload as { sessionId?: string };
        if (payload.sessionId) this.terminalSubscriptions.get(payload.sessionId)?.handlers.exit?.(envelope.payload);
        break;
      }
      case "terminal_history":
        this.handleTerminalHistory(envelope.requestId ?? null, envelope.payload as SyncTerminalHistoryResponsePayload);
        break;
      case "project_switch_result":
        this.handleProjectSwitchResult(envelope.requestId ?? null, envelope.payload as SyncProjectSwitchResultPayload);
        break;
      case "project_clone_result":
        this.resolveProjectAction(this.pendingProjectClones, envelope.requestId ?? null, envelope.payload as SyncProjectActionResultPayload);
        break;
      case "project_default_parent_dir":
        this.resolveProjectAction(this.pendingDefaultParentDirs, envelope.requestId ?? null, envelope.payload as SyncProjectDefaultParentDirPayload);
        break;
      case "chat_launch_event": {
        // Typed, but still wire data from a host of any version: validate before fanning out.
        const event = decodeChatLaunchEventPayload(envelope.payload);
        if (event) this.emit("chatLaunchEvent", event);
        break;
      }
      case "bots_event": {
        // Wire data from a host of any version: only the two shapes this build reads.
        const event = decodeBotsEventPayload(envelope.payload);
        if (event) this.emit("botsEvent", event);
        break;
      }
      case "provider_logins_changed":
        // Only a signal: the payload is never read.
        this.emit("providerLoginsChanged", null);
        break;
      case "account_projects_changed":
        // Only a signal: the payload is never read.
        this.emit("accountProjectsChanged", null);
        break;
      default:
        break;
    }
  }

  private handleCommandAck(payload: SyncCommandAckPayload): void {
    const pending = this.pendingCommands.get(payload.commandId);
    if (!pending || pending.generation !== this.clientGeneration) return;
    if (!payload.accepted) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(payload.commandId);
      pending.reject(new AdeSyncError(payload.message ?? "Remote command rejected.", payload.code || "command_rejected", payload));
      return;
    }
    pending.acked = true;
    pending.onAccepted?.();
  }

  private handleCommandResult(payload: SyncCommandResultPayload): void {
    const pending = this.pendingCommands.get(payload.commandId);
    if (!pending || pending.generation !== this.clientGeneration) return;
    clearTimeout(pending.timer);
    this.pendingCommands.delete(payload.commandId);
    if (payload.ok) {
      pending.resolve(payload.result ?? null);
    } else {
      pending.reject(commandError(payload));
    }
  }

  private handleFileResponse(requestId: string | null, payload: SyncFileResponsePayload): void {
    if (!requestId) return;
    const pending = this.pendingFiles.get(requestId);
    if (!pending || pending.generation !== this.clientGeneration) return;
    clearTimeout(pending.timer);
    this.pendingFiles.delete(requestId);
    if (payload.ok) {
      pending.resolve(payload.result ?? null);
    } else {
      pending.reject(new AdeSyncError(payload.error?.message ?? "File request failed.", payload.error?.code ?? "file_request_failed", payload.error ?? payload));
    }
  }

  private handleChatSnapshot(payload: SyncChatSubscribeSnapshotPayload): void {
    const subscription = this.chatSubscriptions.get(payload.sessionId);
    if (!subscription) return;
    if (!payload.resumed) subscription.sinceSeq = null;
    for (const event of payload.events) {
      const seq = (event as SyncChatEventPayload).seq;
      if (typeof seq === "number") subscription.sinceSeq = Math.max(subscription.sinceSeq ?? 0, seq);
    }
    subscription.handlers.snapshot?.(payload);
  }

  private handleChatEvent(payload: SyncChatEventPayload): void {
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
    if (!sessionId) return;
    const subscription = this.chatSubscriptions.get(sessionId);
    // A project handoff retires the old project's subscription ownership
    // before rebinding the UI. A late poll result from that host must not leak
    // through the global adapter listener into the newly mounted project.
    if (!subscription) return;
    if (typeof payload.seq === "number") {
      subscription.sinceSeq = Math.max(subscription.sinceSeq ?? 0, payload.seq);
    }
    subscription.handlers.event?.(payload);
    // Scope `chatEvent` emissions by `chatScope` so personal/bot chat events
    // delivered through subscription handlers never leak into project
    // `agentChat` listeners.
    if ((subscription.payload.chatScope ?? "project") === "project") {
      this.emit("chatEvent", payload);
    }
  }

  private handleTerminalSnapshot(payload: SyncTerminalSnapshotPayload): void {
    const subscription = this.terminalSubscriptions.get(payload.sessionId);
    if (!subscription) return;
    subscription.recoveryInFlight = false;

    // A non-delta snapshot is authoritative even when its end offset equals
    // our watermark. The adapter uses it to replace xterm state after a host
    // restart or when the missed range fell outside the snapshot budget.
    if (payload.delta !== true) {
      subscription.sinceOffset = Number.isSafeInteger(payload.endOffset) && (payload.endOffset as number) >= 0
        ? payload.endOffset as number
        : null;
      subscription.handlers.snapshot?.(payload);
      return;
    }

    const range = terminalPayloadRange(payload.transcript, payload.startOffset, payload.endOffset);
    if (!range) {
      // Older hosts may omit offsets. Preserve their append-only behavior,
      // but do not invent a reconnect watermark that could skip later bytes.
      subscription.handlers.snapshot?.(payload);
      return;
    }

    const watermark = subscription.sinceOffset;
    if (watermark == null) {
      subscription.sinceOffset = range.endOffset;
      subscription.handlers.snapshot?.({
        ...payload,
        startOffset: range.startOffset,
        endOffset: range.endOffset,
      });
      return;
    }
    if (range.endOffset <= watermark) return;
    if (range.startOffset > watermark) {
      this.requestTerminalRecovery(subscription);
      return;
    }

    const trimmed = trimTerminalUtf8Prefix(payload.transcript, watermark - range.startOffset);
    subscription.sinceOffset = range.endOffset;
    if (!trimmed.value) return;
    subscription.handlers.snapshot?.({
      ...payload,
      transcript: trimmed.value,
      startOffset: range.startOffset + trimmed.trimmedBytes,
      endOffset: range.endOffset,
    });
  }

  private handleTerminalData(payload: SyncTerminalDataPayload): void {
    const subscription = this.terminalSubscriptions.get(payload.sessionId);
    if (!subscription) return;
    const range = terminalPayloadRange(payload.data, null, payload.offset);
    if (!range) {
      // Offsets are optional for legacy/untracked streams. Deliver those
      // chunks as before, without allowing them to corrupt a numeric watermark.
      subscription.handlers.data?.(payload);
      return;
    }

    const watermark = subscription.sinceOffset;
    if (watermark == null) {
      subscription.sinceOffset = range.endOffset;
      subscription.handlers.data?.(payload);
      return;
    }
    if (range.endOffset <= watermark) return;
    if (range.startOffset > watermark) {
      this.requestTerminalRecovery(subscription);
      return;
    }

    const overlap = watermark - range.startOffset;
    if (overlap <= 0) {
      subscription.sinceOffset = range.endOffset;
      if (!payload.data) return;
      subscription.handlers.data?.(payload);
      return;
    }

    const trimmed = trimTerminalUtf8Prefix(payload.data, overlap);
    subscription.sinceOffset = range.endOffset;
    if (!trimmed.value) return;
    subscription.handlers.data?.({
      ...payload,
      data: trimmed.value,
      offset: range.endOffset,
    });
  }

  private handleTerminalInputAck(payload: SyncTerminalInputAckPayload): void {
    const operation = this.terminalInputQueue[0];
    if (
      !operation
      || payload.inputId !== operation.inputId
      || (payload.sessionId != null && payload.sessionId !== operation.sessionId)
    ) {
      return;
    }
    if (operation.timer) clearTimeout(operation.timer);
    operation.timer = null;
    if (!payload.ok) {
      const rawError = (payload as { error?: unknown }).error;
      if (!rawError || typeof rawError !== "object") {
        this.failTerminalInput(operation, new AdeSyncError(
          "This computer returned an invalid terminal input response.",
          "terminal_input_invalid_ack",
        ));
        return;
      }
      const inputError = rawError as { code?: unknown; message?: unknown; retryable?: unknown };
      const code = typeof inputError.code === "string" ? inputError.code : "rejected";
      const retryable = inputError.retryable === true;
      const subscription = this.terminalSubscriptions.get(operation.sessionId);
      if (
        retryable
        && code === "not_subscribed"
        && subscription
        && operation.attempts < this.terminalInputMaxAttempts
      ) {
        // Retry only the protocol's explicit subscription race. Re-establish
        // the attachment first, then resend the same dedupe id. All other
        // terminal failures are definitive and advance the FIFO immediately.
        try {
          this.sendTerminalSubscribe(subscription, true);
          this.pumpTerminalInputQueue();
        } catch (error) {
          this.failTerminalInput(operation, this.connectionError(error));
        }
        return;
      }
      this.failTerminalInput(operation, new AdeSyncError(
        typeof inputError.message === "string" && inputError.message.trim()
          ? inputError.message
          : "This computer rejected terminal input.",
        `terminal_input_${code}`,
        { retryable },
      ));
      return;
    }
    this.terminalInputQueue.shift();
    this.terminalInputQueueBytes = Math.max(0, this.terminalInputQueueBytes - operation.byteLength);
    if (operation.deadlineTimer) clearTimeout(operation.deadlineTimer);
    operation.resolve();
    this.pumpTerminalInputQueue();
  }

  private handleTerminalHistory(requestId: string | null, payload: SyncTerminalHistoryResponsePayload): void {
    if (!requestId) return;
    const pending = this.pendingTerminalHistory.get(requestId);
    if (!pending || pending.generation !== this.clientGeneration) return;
    clearTimeout(pending.timer);
    this.pendingTerminalHistory.delete(requestId);
    pending.resolve(payload);
  }

  private handleProjectSwitchResult(requestId: string | null, payload: SyncProjectSwitchResultPayload): void {
    if (!requestId) return;
    const pending = this.pendingProjectSwitches.get(requestId);
    if (!pending || pending.generation !== this.clientGeneration) return;
    clearTimeout(pending.timer);
    this.pendingProjectSwitches.delete(requestId);
    if (payload.ok) pending.resolve(payload);
    else pending.reject(new AdeSyncError(payload.message ?? "Project switch failed.", "project_switch_failed", payload));
  }

  private sendChatSubscribe(subscription: ChatSubscription, throwOnFailure = false, maxBytes = subscription.payload.maxBytes): void {
    if (!this.connection.isConnected()) return;
    try {
      this.connection.send({
        type: "chat_subscribe",
        projectId: subscription.bindsActiveProject
          ? this.activeProjectId
          : subscription.payload.projectId ?? null,
        payload: {
          ...subscription.payload,
          ...(maxBytes != null ? { maxBytes } : {}),
          ...(subscription.sinceSeq != null ? { sinceSeq: subscription.sinceSeq } : {}),
        },
      });
    } catch (error) {
      const normalized = this.connectionError(error);
      subscription.handlers.error?.(normalized);
      if (throwOnFailure) throw normalized;
    }
  }

  private sendTerminalSubscribe(subscription: TerminalSubscription, throwOnFailure = false): void {
    if (!this.connection.isConnected()) return;
    try {
      this.connection.send({
        type: "terminal_subscribe",
        projectId: this.activeProjectId,
        payload: {
          sessionId: subscription.sessionId,
          ...(subscription.maxBytes ? { maxBytes: subscription.maxBytes } : {}),
          ...(subscription.sinceOffset != null ? { sinceOffset: subscription.sinceOffset } : {}),
        },
      });
    } catch (error) {
      const normalized = this.connectionError(error);
      subscription.handlers.error?.(normalized);
      if (throwOnFailure) throw normalized;
    }
  }

  private requestTerminalRecovery(subscription: TerminalSubscription): void {
    if (subscription.recoveryInFlight || !this.connection.isConnected()) return;
    subscription.recoveryInFlight = true;
    try {
      this.sendTerminalSubscribe(subscription, true);
    } catch {
      subscription.recoveryInFlight = false;
    }
  }

  private resubscribeStreams(): void {
    for (const subscription of this.chatSubscriptions.values()) this.sendChatSubscribe(subscription, true);
    for (const subscription of this.terminalSubscriptions.values()) {
      subscription.recoveryInFlight = false;
      this.sendTerminalSubscribe(subscription, true);
    }
  }

  private terminalInputAcksSupported(): boolean {
    return this.latestHello?.features.terminalInputAck?.enabled === true;
  }

  private terminalInputRetryWindowMs(): number {
    const advertised = this.latestHello?.features.terminalInputAck?.retryWindowMs;
    return typeof advertised === "number" && Number.isFinite(advertised) && advertised > 0
      ? Math.floor(advertised)
      : DEFAULT_TERMINAL_INPUT_RETRY_WINDOW_MS;
  }

  private pumpTerminalInputQueue(): void {
    const operation = this.terminalInputQueue[0];
    if (
      !operation
      || operation.timer
      || this.readiness !== "ready"
      || !this.connection.isConnected()
      || !this.terminalInputAcksSupported()
    ) {
      return;
    }
    if (operation.attemptGeneration !== this.clientGeneration) {
      operation.attemptGeneration = this.clientGeneration;
      operation.attempts = 0;
    }
    if (
      operation.firstSentAtMs != null
      && Date.now() - operation.firstSentAtMs >= operation.retryWindowMs
    ) {
      this.failTerminalInput(operation, new AdeSyncError(
        "Terminal input could not be safely retried after reconnecting. Check the terminal before retrying.",
        "terminal_input_retry_window_expired",
      ));
      return;
    }
    if (operation.attempts >= this.terminalInputMaxAttempts) {
      this.failTerminalInput(operation, new AdeSyncError(
        "This computer did not confirm terminal input. Check the terminal before retrying.",
        "terminal_input_ack_timeout",
        { attempts: operation.attempts },
      ));
      return;
    }

    if (operation.firstSentAtMs == null) this.coalesceUnsentTerminalInput(operation);
    operation.attempts += 1;
    if (operation.firstSentAtMs == null) {
      operation.firstSentAtMs = Date.now();
      operation.deadlineTimer = setTimeout(() => {
        operation.deadlineTimer = null;
        this.failTerminalInput(operation, new AdeSyncError(
          "Terminal input could not be safely retried after reconnecting. Check the terminal before retrying.",
          "terminal_input_retry_window_expired",
        ));
      }, operation.retryWindowMs);
    }
    const payload = {
      sessionId: operation.sessionId,
      data: operation.data,
      inputId: operation.inputId,
    };
    const retryDelayMs = Math.max(
      10,
      Math.min(
        this.terminalInputAckTimeoutMs,
        Math.floor(operation.retryWindowMs / Math.max(1, this.terminalInputMaxAttempts)),
      ),
    );
    operation.timer = setTimeout(() => {
      operation.timer = null;
      if (this.terminalInputQueue[0] !== operation) return;
      this.pumpTerminalInputQueue();
    }, retryDelayMs);
    try {
      this.connection.send({
        type: "terminal_input",
        requestId: operation.inputId,
        projectId: this.activeProjectId,
        payload,
      });
    } catch {
      // A concurrent close will pause the queue. If the socket has not emitted
      // close yet, the bounded ACK timer below retries with the same dedupe id.
    }
  }

  /**
   * Join the keys queued behind a frame that has never been sent into that
   * frame: same session, in order, none of them sent either. A sent frame is
   * never changed, because a retry must resend its id with the same bytes.
   * Every caller's promise settles with the joined frame's ACK.
   */
  private coalesceUnsentTerminalInput(head: TerminalInputOperation): void {
    let merged = 0;
    for (let index = 1; index < this.terminalInputQueue.length; index += 1) {
      const next = this.terminalInputQueue[index]!;
      if (
        next.sessionId !== head.sessionId
        || next.firstSentAtMs != null
        || head.byteLength + next.byteLength > MAX_COALESCED_TERMINAL_INPUT_BYTES
      ) {
        break;
      }
      head.data += next.data;
      head.byteLength += next.byteLength;
      const resolveHead = head.resolve;
      const rejectHead = head.reject;
      head.resolve = () => {
        resolveHead();
        next.resolve();
      };
      head.reject = (error) => {
        rejectHead(error);
        next.reject(error);
      };
      merged += 1;
    }
    // The joined keys' bytes stay counted, now on the head.
    if (merged > 0) this.terminalInputQueue.splice(1, merged);
  }

  private pauseTerminalInputQueue(): void {
    for (const operation of this.terminalInputQueue) {
      if (operation.timer) clearTimeout(operation.timer);
      operation.timer = null;
    }
  }

  private rejectTerminalInputQueue(error: Error): void {
    const pending = this.terminalInputQueue.splice(0);
    this.terminalInputQueueBytes = 0;
    for (const operation of pending) {
      if (operation.timer) clearTimeout(operation.timer);
      if (operation.deadlineTimer) clearTimeout(operation.deadlineTimer);
      operation.reject(error);
    }
  }

  private failTerminalInput(operation: TerminalInputOperation, error: Error): void {
    if (this.terminalInputQueue[0] !== operation) return;
    if (operation.timer) clearTimeout(operation.timer);
    if (operation.deadlineTimer) clearTimeout(operation.deadlineTimer);
    this.terminalInputQueue.shift();
    this.terminalInputQueueBytes = Math.max(0, this.terminalInputQueueBytes - operation.byteLength);
    operation.reject(error);
    this.pumpTerminalInputQueue();
  }

  private retireActiveProjectStreams(): void {
    for (const [sessionId, subscription] of [...this.chatSubscriptions]) {
      if (subscription.bindsActiveProject) this.unsubscribeChat(sessionId);
    }
    for (const sessionId of [...this.terminalSubscriptions.keys()]) {
      this.unsubscribeTerminal(sessionId);
    }
  }

  /**
   * This socket moved to another project's host. The host before it dropped
   * every request in flight and each chat stream of another project, and no
   * socket close reports that. Switch requests stay: the new host answers them.
   */
  private handleProjectHostHandoff(): void {
    const ownSwitchMovesAway = [...this.inPlaceProjectSwitchWaiters.values()]
      .some((waiter) => waiter.targetProjectId !== this.activeProjectId);
    this.rejectPendingProjectRequests(ownSwitchMovesAway
      ? this.activeProjectChangedError()
      : connectionLost(
          "The computer opened another project. Check the current state before retrying.",
          "connection_lost_outcome_unknown",
        ));
    this.rebindForeignProjectStreams();
  }

  private rejectPendingProjectRequests(error: Error): void {
    this.rejectPendingCommands(error);
    this.rejectAllIn(this.pendingFiles, error);
    this.rejectAllIn(this.pendingTerminalHistory, error);
  }

  private rebindForeignProjectStreams(): void {
    if (this.readiness !== "ready" || !this.connection.isConnected()) return;
    for (const subscription of this.chatSubscriptions.values()) {
      // A Scout chat names no project here, but its home is another project.
      const isForeignProject = !subscription.bindsActiveProject
        && subscription.payload.chatScope !== "personal"
        && (Boolean(subscription.payload.projectId) || subscription.payload.chatScope === "bot");
      if (!isForeignProject) continue;
      // The shared-listener handoff deliberately carries only the new active
      // project's stream state. Re-open explicit foreign-project quick looks
      // from a full snapshot; their prior cursor belongs to the old host.
      subscription.sinceSeq = null;
      this.sendChatSubscribe(subscription);
    }
  }

  private advanceActiveProjectBoundary(): void {
    const error = this.activeProjectChangedError();
    this.clientGeneration += 1;
    this.rejectPendingProjectRequests(error);
    this.rejectAllIn(this.pendingProjectSwitches, error);
    this.rejectTerminalInputQueue(error);
  }

  private activeProjectChangedError(): AdeSyncError {
    // Expected session/routing cancellation (including another client moving
    // the host's open project). Use `"environment"` — not `"user"` — so
    // outcome-unknown create guards (`isDraftCreateRefused`) stay intact while
    // handled captures drop to Sentry Logs and unhandled rejections still alert.
    return markExpected(
      new AdeSyncError(
        "The active project changed before the request completed.",
        "project_changed",
      ),
      "environment",
    );
  }

  /**
   * The brain hosts one project for every client, and this browser's project
   * is not it (a restart, or another client's switch): ask the brain to host
   * this browser's project again. The project in front never changes here.
   * At most once per `OWN_PROJECT_REASSERT_MIN_MS`. Two clients that show
   * different projects of one brain do not keep moving it: once the brain
   * moves away again after a reassert, this browser follows it (see the
   * `projectCatalog` handler).
   */
  private ensureHostOnOwnProject(catalog: SyncProjectCatalogPayload): void {
    const own = this.activeProjectId;
    if (!own || this.readiness !== "ready" || this.pendingProjectSwitches.size > 0) return;
    const open = catalog.projects.find((project) => project.isOpen) ?? null;
    if (open?.id === own) return;
    if (!catalog.projects.some((project) => project.id === own)) return;
    const now = Date.now();
    const waitMs = OWN_PROJECT_REASSERT_MIN_MS - (now - this.ownProjectReassertedAtMs);
    if (waitMs > 0) {
      // Not dropped: a quick second restart still needs the request. It runs
      // once the gap ends, against the latest catalog, and only if still due.
      forwardSignalToSentry("web.sync_own_project_reassert_skipped", {}, "own_project_reassert_skipped", "info");
      if (this.ownProjectReassertTimer == null) {
        this.ownProjectReassertTimer = setTimeout(() => {
          this.ownProjectReassertTimer = null;
          if (this.currentCatalog) this.ensureHostOnOwnProject(this.currentCatalog);
        }, waitMs);
      }
      return;
    }
    const env = this.selectedEnvId;
    const progress: ReassertProgress = { stage: "switch_request" };
    const report = (reason: ReturnType<typeof reassertFailureReason>) => {
      // A successful switch itself replaces the connection generation.
      // Only a change of target makes the answer stale.
      const stale = own !== this.activeProjectId || env !== this.selectedEnvId || reason === "project_changed";
      const retry = stale ? "none"
        : this.ownProjectReassertTimer != null ? "scheduled"
        : !this.connection.isConnected() && this.connection.willReconnect() ? "reconnecting" : "none";
      const outcome = stale ? "stale" : retry !== "none" ? "retrying"
        : this.hostGoingAway || reason === "disconnected" ? "interrupted" : "failed";
      forwardSignalToSentry("web.sync_own_project_reassert_failed", {
        stage: progress.stage, operation: "reassert_project", reason, outcome, retry,
      }, reason === "refused" ? "own_project_reassert_failed:refused" : "own_project_reassert_failed:error", "warn");
    };
    this.ownProjectReassertedAtMs = now;
    const reassert: Promise<void> = this.sendProjectSwitch(own, null, progress).then(
      (result) => {
        if (!result.ok) report("refused");
      },
      (error: unknown) => report(reassertFailureReason(error)),
    ).finally(() => {
      if (this.ownProjectReassert === reassert) this.ownProjectReassert = null;
    });
    this.ownProjectReassert = reassert;
  }

  private publishActiveProjectBoundary(
    previousProjectId: string | null,
    project: SyncMobileProjectSummary,
    catalog: SyncProjectCatalogPayload,
  ): void {
    this.emit("activeProjectChanged", {
      previousProjectId,
      project,
      catalog,
    });
    this.emitStatus();
    if (!this.connectedToSelectedEnvironment()) return;
    this.noteUnsavedProject(project.id);
    void this.persistCurrentEnvironment((environment) => ({
      ...environment,
      activeProjectId: project.id,
    })).catch(() => undefined);
  }

  private resolveProjectCatalog(payload: SyncProjectCatalogPayload, generation: number): void {
    const pending = this.pendingProjectCatalog.splice(0);
    for (const request of pending) {
      clearTimeout(request.timer);
      if (request.generation === generation) request.resolve(payload);
      else request.reject(connectionLost("Connection changed before the catalog arrived.", "disconnected"));
    }
  }

  private rejectPendingProjectCatalog(error: Error): void {
    const pending = this.pendingProjectCatalog.splice(0);
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  private rejectAllPending(error: Error): void {
    this.rejectPendingCommands(error);
    for (const [requestId, pending] of this.pendingFiles) {
      clearTimeout(pending.timer);
      this.pendingFiles.delete(requestId);
      pending.reject(error);
    }
    for (const [requestId, pending] of this.pendingTerminalHistory) {
      clearTimeout(pending.timer);
      this.pendingTerminalHistory.delete(requestId);
      pending.reject(error);
    }
    this.rejectAllIn(this.pendingProjectSwitches, error);
    this.rejectAllIn(this.pendingProjectClones, error);
    this.rejectAllIn(this.pendingDefaultParentDirs, error);
    this.rejectPendingProjectCatalog(error);
  }

  private rejectAllIn<T>(requests: Map<string, PendingRequest<T>>, error: Error): void {
    for (const [requestId, pending] of requests) {
      clearTimeout(pending.timer);
      requests.delete(requestId);
      pending.reject(error);
    }
  }

  private rejectPendingCommands(error: Error): void {
    for (const [requestId, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(requestId);
      pending.reject(error);
    }
  }

  private rejectPending<T>(requests: Map<string, PendingRequest<T>>, requestId: string, error: Error): void {
    const pending = requests.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    requests.delete(requestId);
    pending.reject(error);
  }

  private invalidateGeneration(
    error: Error,
    options: { preserveTerminalInputs?: boolean } = {},
  ): void {
    this.clientGeneration += 1;
    this.readiness = "disconnected";
    this.readinessError = null;
    this.restorationPromise = null;
    this.rejectAllPending(error);
    if (options.preserveTerminalInputs) this.pauseTerminalInputQueue();
    else this.rejectTerminalInputQueue(error);
  }

  private requireReadyGeneration(): number {
    if (this.readiness !== "ready" || !this.connection.isConnected()) {
      throw connectionLost("Reconnecting to this computer. Try again when connected.", "not_connected");
    }
    return this.clientGeneration;
  }

  private connectionError(error: unknown): Error {
    return error instanceof AdeSyncError
      ? error
      : carryExpected(error, new AdeSyncError(
          error instanceof Error ? error.message : "Connection to this computer was lost.",
          "not_connected",
          error,
        ));
  }

  /**
   * False while a pairing connects: the socket is on the new computer, and the
   * selected one and its project are still the previous. The pairing saves its
   * own environment, so nothing else may write one until then.
   */
  private connectedToSelectedEnvironment(): boolean {
    return this.connection.getStatus().envId === this.selectedEnvId;
  }

  private noteUnsavedProject(projectId: string): void {
    if (this.selectedEnvId) unsavedProjects.set(this.selectedEnvId, { projectId });
  }

  private async persistCurrentEnvironment(
    update: (environment: WebClientEnvironmentRecord) => WebClientEnvironmentRecord,
    envId = this.selectedEnvId,
  ): Promise<void> {
    if (!envId) return;
    const unsaved = unsavedProjects.get(envId);
    const persistence = this.environmentWrites.tail
      .catch(() => undefined)
      .then(async () => {
        const current = await this.envStore.getEnvironment(envId);
        if (!current) return;
        const next = update(current);
        if (next === current) return;
        await this.envStore.saveEnvironment(next);
        // Only this save's own choice: a later one has its own save on the way.
        if (unsaved && unsavedProjects.get(envId) === unsaved && next.activeProjectId === unsaved.projectId) {
          unsavedProjects.delete(envId);
        }
      });
    this.environmentWrites.tail = persistence;
    await persistence;
  }

  private async drainEnvironmentPersistence(): Promise<void> {
    await this.environmentWrites.tail.catch(() => undefined);
  }

  private emitStatus(): void {
    this.emit("status", this.getStatus());
  }

  private on<K extends keyof ClientEvents>(event: K, listener: (payload: ClientEvents[K]) => void): () => void {
    this.listeners[event].add(listener as never);
    return () => this.listeners[event].delete(listener as never);
  }

  private emit<K extends keyof ClientEvents>(event: K, payload: ClientEvents[K]): void {
    for (const listener of this.listeners[event]) listener(payload);
  }
}

/**
 * Point the project-host recovery UI at one client, or disarm it with `null`.
 *
 * The binding follows whichever machine session is active rather than whichever
 * client was built last: the repair this UI offers terminates a runtime process
 * on the host, so it must only ever reach the machine on screen.
 */
export function bindProjectHostRecoveryClient(client: AdeSyncClient | null): void {
  bindProjectHostRecoverySend(
    client
      ? (action, args) => client.sendCommand(action, args ?? {}, { projectId: null })
      : null,
    client,
  );
}

/** A `bots_event` payload this build can read, or null. */
function decodeBotsEventPayload(payload: unknown): BotEvent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (record.kind === "registry") return { kind: "registry" };
  if (record.kind !== "status" || !isBotId(record.botId)) return null;
  const status = record.status;
  if (!status || typeof status !== "object" || Array.isArray(status) || typeof (status as { updatedAt?: unknown }).updatedAt !== "string") return null;
  return { kind: "status", botId: record.botId, status: status as Extract<BotEvent, { kind: "status" }>["status"] };
}

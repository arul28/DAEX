import { readHostedProject } from "../../../shared/adeCloud/accountReader";
import { copyOperations } from "../../../shared/projectCopyPlan";
import { webSurveys } from "./surveys";
import { readAccountProjectList, sameRepositoryNow, subscribeAccountProjectList } from "../../state/accountProjectListStore";
import { canonicalAccountProjectOrigin, publishedOriginOf } from "../../state/publishedOrigin";
import type {
  AdeAccountMachine,
  AdeAccountMachinePairResult,
  FailedFrontSummary,
  OpenProjectBinding,
  PersonalChatCallArgs,
  PersonalChatMachineTarget,
  PersonalChatStreamEventsArgs,
  ProjectInfo,
  RecentProjectSummary,
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeDoctorResult,
  RemoteRuntimeProjectRecord,
  RemoteRuntimeUpdateAndRestartResult,
  SyncMobileProjectSummary,
  SyncRemoteCommandAction,
  UpdateImpact,
  CloneProjectInput,
  WebCreateGithubRepoInput,
} from "../../../shared/types";
import { expectedErrorKind, markExpected } from "../../../shared/expectedError";
import { parseRuntimeUpdateImpact, UNKNOWN_UPDATE_IMPACT } from "../../../shared/updateImpact";
import {
  sameMachineKey,
  type MachineAddress,
  type MachineConnectOptions,
  type MachineConnectResult,
} from "../../../shared/machineAddress";
import { isWebRuntimePinUnroutableError } from "./runtimePinGuard";
import { browserAccountIsSignedIn, type BrowserAccountClient } from "../account/client";
import { webAccountCloudApi } from "../account/cloudApi";
import { AdeSyncError, type AdeSyncClient } from "../sync";
import { WebMachineConnectSkipped, type WebMachineChoice, type WebMachineSessionManager } from "../workspace/WebMachineSessionManager";
import { createAdeWebAdapter, type AdeWebAdapter } from "./index";
import { createReconnectHold } from "./reconnectHold";
import { resolveMachinePresence } from "../../../shared/types/power";
import { wakeWebCloudMachine } from "../workspace/webCloudMachines";
import { adeCloudLaneIndexKnown, isAdeCloudComputer } from "../../state/adeCloudLaneIndex";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { accountProjectOrigins, type AccountProjectMetadata } from "../../../shared/accountProject";
import { ADE_CLOUD_NAME, adeCloudBinding, isAccountAnsweredPin, isAdeCloudBinding, isAdeCloudTargetId } from "../../../shared/adeCloud/binding";
import { createAdeCloudAccountReader, type AdeCloudReadScope } from "../../../shared/adeCloud/accountReader";
import { SAVED_CHATS_MACHINE_PREFIX, savedChatsMachineKey } from "../../../shared/cloudSavedChats";
import { runAdeCloudAccountCall, type AdeCloudAccountCallFn } from "../../../shared/adeCloud/accountCalls";
import { createAdeCloudSyncClient } from "./adeCloudSyncClient";
import type { AdeCloudBridge } from "../../../shared/adeCloud/chatQueue";
import { CLOUD_CHAT_MESSAGE_ID_PATTERN, droppedControlsAnswer, type CloudChatSendAnswer, type CloudChatSendRequest } from "../../../shared/adeCloudMachine";
import { cloudSizeIdOf, cloudSizeRequest } from "../../../shared/cloudTiers";
import { CloudApiError, bumpSharedCloudWriteEpoch, getSharedCloudWriteEpoch } from "../../../shared/cloudApiClient";
import { CLOUD_CHAT_MESSAGE_MAX_CHARS, cloudChatMessageSettingsOf, isCloudRefusalCode, type CloudInstance } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { WOKEN_MACHINE_STILL_STARTING, cloudComputerComingUp, wokenMachineConnectWaitMs } from "../../../shared/wokenMachine";
import { isCloudMacInstanceId } from "../../../shared/cloudMac";
import { AdeExpectedError } from "../../../shared/expectedError";
import { createAccountSettingsNamespace } from "./accountSettings";
import { createWebBots } from "./bots";
import { createCloudChatLaunches } from "./cloudChatLaunches";
import { cancelLinearSignIn } from "./linearSignIn";
import { captureCloudChatAutoOpened } from "../../components/home/homeAnalytics";
import { captureWebPreConnectStep } from "../preConnectAnalytics";
import { bytesToBase64 } from "../../../shared/base64";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import {
  getWebHostCapabilities,
  remotePinMachineName,
  takenFromBrowser,
  WEB_HOST_CAPABILITIES,
  type WebHostCapabilities,
} from "./hostCapabilities";

/** Between two dials of a cloud computer that is coming up. */
const WOKEN_CONNECT_RETRY_MS = 5_000;

type RemoteBinding = Extract<OpenProjectBinding, { kind: "remote" }>;

/**
 * Members whose answer is the same from every computer on the account: usage
 * totals with `scope: "account"`, the signed-in GitHub user's calendar, and
 * the usage update that tells their readers to read again. The update goes
 * with the reads: the adapter that serves the totals is the one that knows
 * when they finished filling in.
 */
const ACCOUNT_WIDE_MEMBERS: ReadonlySet<string> = new Set([
  "usage.getAdeStats",
  "usage.getGithubContributions",
  "usage.onUpdate",
]);
/**
 * Namespaces that only reach the account's ADE Cloud through whichever
 * computer answers: cloud access, the cloud computers, their sleep and wake,
 * and the account's always-allow rules (`webclient/adapter/cloud.ts`). The
 * Connections panel reads them, and its Wake must work while the displayed
 * computer is the one that dropped.
 */
const CLOUD_NAMESPACES: ReadonlySet<string> = new Set(["cloud", "cloudAccess"]);
/** The account's one App Store Connect key: any computer reads it, checks it and saves it. */
const APP_STORE_CONNECT = "appStoreConnect";

/** Namespaces that belong to the browser/account session, never to the displayed project adapter. */
const PROJECT_INDEPENDENT_NAMESPACES: ReadonlySet<string> = new Set([
  "account",
  "accountSettings",
  "accountProjects",
  "attention",
  "analytics",
  "diagnostics",
  "cloud",
  "cloudAccess",
  "cloudLaunches",
  "composioApps",
  "githubDirect",
  "laneShareGuest",
  "zoom",
  "layout",
  "tilingTree",
  "voice",
]);

function isProjectIndependentMember(path: readonly PropertyKey[]): boolean {
  return PROJECT_INDEPENDENT_NAMESPACES.has(String(path[0] ?? "")) || isAccountWideMember(path);
}

function isAccountWideMember(path: readonly PropertyKey[]): boolean {
  return CLOUD_NAMESPACES.has(String(path[0] ?? ""))
    || path[0] === APP_STORE_CONNECT
    || ACCOUNT_WIDE_MEMBERS.has(path.map(String).join("."));
}
/** How long an account-wide read waits for the first computer to connect. */
const ACCOUNT_WIDE_READ_WAIT_MS = 15_000;

/** Walk a dotted member path on an adapter's surface, keeping the receiver. */
function readPath(
  adapter: AdeWebAdapter,
  path: PropertyKey[],
): { parent: unknown; value: unknown } {
  let parent: unknown = adapter.ade;
  let value: unknown = adapter.ade;
  for (const key of path) {
    parent = value;
    value = (value as Record<PropertyKey, unknown> | null | undefined)?.[key];
  }
  return { parent, value };
}

type WebWorkspaceState = {
  version: 1;
  openBindings: RemoteBinding[];
  activeBindingKey: string | null;
  activeSurface: "hub" | "project" | "chats";
  selectedHubTargetId: string | null;
  selectedChatsTargetId: string | null;
};

const WORKSPACE_STORAGE_PREFIX = "ade-web:workspace:v1:";

// Only this tab may retry, once, on its next load. A different route on
// that load discards the retry. Background reconnects leave Home alone.
const RESTORE_RETRY_KEY = "ade-web:restore-retry:v1";
type RestoreRetry = { targetId: string; bindingKey: string | null };
type PendingOpen = RestoreRetry & {
  seq: number;
  restoring: boolean;
  replaced?: UnconfirmedFront | null;
};
type FailedFrontRecord = {
  binding: RemoteBinding;
  message: string;
};
type UnconfirmedFront = {
  binding: RemoteBinding;
  failed: FailedFrontRecord | null;
};
export type RestoreRetryPolicy = "home" | "chats" | "none";

function takeRestoreRetry(accountKey: string): RestoreRetry | null {
  try {
    const raw = sessionStorage.getItem(RESTORE_RETRY_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(RESTORE_RETRY_KEY);
    const retry = JSON.parse(raw);
    if (retry?.accountKey === accountKey && typeof retry.targetId === "string"
      && (retry.bindingKey === null || typeof retry.bindingKey === "string")) return retry;
  } catch {
    // Storage is optional.
  }
  return null;
}

function projectInfo(project: {
  id: string;
  rootPath: string | null;
  displayName: string;
  defaultBaseRef?: string | null;
} | {
  projectId: string;
  rootPath: string | null;
  displayName: string;
  defaultBaseRef?: string | null;
}): ProjectInfo {
  const projectId = "id" in project ? project.id : project.projectId;
  return {
    rootPath: project.rootPath || `remote:${projectId}`,
    displayName: project.displayName,
    baseRef: project.defaultBaseRef ?? "main",
  };
}

function bindingKey(targetId: string, projectId: string): string {
  return `remote:${targetId}:${projectId}`;
}

function gitOriginUrl(project: {
  repoOwner?: string | null;
  repoName?: string | null;
  repoScopeKey?: string | null;
}): string | null {
  if (project.repoOwner && project.repoName) {
    return `https://github.com/${project.repoOwner}/${project.repoName}`;
  }
  const scope = project.repoScopeKey?.trim();
  if (scope?.startsWith("repo:") && scope.length > "repo:".length) {
    return `https://${scope.slice("repo:".length)}`;
  }
  return null;
}

function emptyWorkspaceState(): WebWorkspaceState {
  return {
    version: 1,
    openBindings: [],
    activeBindingKey: null,
    activeSurface: "hub",
    selectedHubTargetId: null,
    selectedChatsTargetId: null,
  };
}

function readWorkspaceState(accountKey: string): WebWorkspaceState {
  try {
    const value = JSON.parse(localStorage.getItem(`${WORKSPACE_STORAGE_PREFIX}${accountKey}`) ?? "null") as Partial<WebWorkspaceState> | null;
    if (!value || value.version !== 1) return emptyWorkspaceState();
    return {
      version: 1,
      openBindings: Array.isArray(value.openBindings)
        ? value.openBindings.filter((entry): entry is RemoteBinding => (
            Boolean(entry)
            && entry.kind === "remote"
            && typeof entry.key === "string"
            && typeof entry.targetId === "string"
            && typeof entry.projectId === "string"
          ))
        : [],
      activeBindingKey: typeof value.activeBindingKey === "string" ? value.activeBindingKey : null,
      activeSurface:
        value.activeSurface === "hub"
        || value.activeSurface === "project"
        || value.activeSurface === "chats"
          ? value.activeSurface
          : typeof value.activeBindingKey === "string"
            ? "project"
            : "hub",
      selectedHubTargetId: typeof value.selectedHubTargetId === "string" ? value.selectedHubTargetId : null,
      selectedChatsTargetId: typeof value.selectedChatsTargetId === "string" ? value.selectedChatsTargetId : null,
    };
  } catch {
    return emptyWorkspaceState();
  }
}

const MACHINE_UPDATE_IMPACT_ACTION: SyncRemoteCommandAction = "machine.updateImpact";
const MACHINE_UPDATE_AND_RESTART_ACTION: SyncRemoteCommandAction = "machine.updateAndRestart";
/** The desktop's `REMOTE_MACHINE_UPDATE_TIMEOUT_MS`. */
const MACHINE_UPDATE_TIMEOUT_MS = 15 * 60_000;
const MACHINE_UPDATE_IMPACT_TIMEOUT_MS = 5_000;
/**
 * The machine accepted the update and its answer was lost: the link dropped or
 * timed out. Only the machine coming back can tell how it went. (`not_connected`
 * is refused before anything is sent.)
 */
const LOST_ANSWER_ERROR_CODES: ReadonlySet<string> = new Set(["disconnected", "connection_lost_outcome_unknown", "timeout"]);

/** Whether the machine's ADE advertises `action` to this tab. */
function clientSupportsAction(client: AdeSyncClient, action: string): boolean {
  return client.getCommandDescriptors().some((descriptor) => descriptor.action === action);
}

export type FederatedWebAdapter = {
  ade: Window["ade"];
  getOpenBindings(): RemoteBinding[];
  getActiveBinding(): RemoteBinding | null;
  getDisplayedTargetId(): string | null;
  getSelectedHubTargetId(): string | null;
  setSelectedHubTargetId(targetId: string | null): void;
  activateHub(options?: { passive?: boolean }): void;
  /** Check whether another open, cancellation or account change took over while awaiting a machine. */
  captureNavigation(): () => boolean;
  getSelectedChatsTargetId(): string | null;
  /** `adeCloud`: the binding of a tab bound to ADE Cloud, for `targetId` = `ADE_CLOUD_MACHINE_ID`. */
  openProject(
    targetId: string,
    projectId: string,
    adeCloud?: OpenProjectBinding | null,
    options?: { frontOnFailure?: OpenProjectBinding | null },
  ): Promise<RemoteBinding>;
  /**
   * Point the Chats surface at a machine: its target id, or the connect that
   * resolves it. Give that connect `choice`: it then moves nothing by itself,
   * so a replaced choice never becomes the active or remembered machine. The
   * choice counts from this call, so a newer one (another machine, a project,
   * Home) wins however late this machine answers. False when a newer choice or
   * a sign-out replaced this one; rejects only when this one failed.
   */
  activateChats(target: string | ((choice: WebMachineChoice) => Promise<string>)): Promise<boolean>;
  forgetEnvironment(targetId: string): Promise<void>;
  restore(retryPolicy?: RestoreRetryPolicy): Promise<"project" | "chats" | null>;
  /** Why the last restore could not reopen its project, once; null when it did or there was none. */
  takeRestoreFailure(): { projectName: string; message: string } | null;
  subscribeActiveAdapter(listener: () => void): () => void;
  dispose(): void;
};

export function createFederatedWebAdapter({
  manager,
  accountClient,
  accountKey,
  fallbackClient,
  openOwnedDeeplink,
}: {
  manager: WebMachineSessionManager;
  accountClient: BrowserAccountClient;
  accountKey: string;
  fallbackClient: AdeSyncClient;
  /** Open a link that names its machine and project on them; false when it names none. */
  openOwnedDeeplink?: (url: string) => Promise<boolean>;
}): FederatedWebAdapter {
  let workspace = readWorkspaceState(accountKey);
  let retry = takeRestoreRetry(accountKey);
  const setRestoreRetry = (next: RestoreRetry | null) => {
    if (retry === next) return;
    retry = next;
    try {
      if (next) sessionStorage.setItem(RESTORE_RETRY_KEY, JSON.stringify({ accountKey, ...next }));
      else sessionStorage.removeItem(RESTORE_RETRY_KEY);
    } catch {
      // A private browser may not keep anything across reloads.
    }
  };
  const fallbackAdapter = createAdeWebAdapter(fallbackClient, [], accountClient);
  const adaptersByBinding = new Map<string, {
    kind: "project" | "chats";
    targetId: string;
    client: AdeSyncClient;
    adapter: AdeWebAdapter;
    /** The account answers this binding (`isAccountAnsweredPin`): no machine client to follow. */
    accountAnswered?: boolean;
    /** What the account reader reads for this binding. Its origin follows a publish to GitHub. */
    readScope?: AdeCloudReadScope;
  }>();
  const adapters = new Set<AdeWebAdapter>([fallbackAdapter]);
  let currentAdapter = fallbackAdapter;
  let activeBinding: RemoteBinding | null =
    workspace.openBindings.find((entry) => entry.key === workspace.activeBindingKey) ?? null;
  const projectListeners = new Set<(project: ProjectInfo | null) => void>();
  const bindingListeners = new Set<(binding: OpenProjectBinding | null) => void>();
  const connectionListeners = new Set<(snapshot: RemoteRuntimeConnectionSnapshot) => void>();
  const activeAdapterListeners = new Set<() => void>();

  const persist = () => {
    if (workspace.activeSurface !== "hub") setRestoreRetry(null);
    try {
      localStorage.setItem(`${WORKSPACE_STORAGE_PREFIX}${accountKey}`, JSON.stringify(workspace));
    } catch {
      // Hardened/private browser contexts may reject local storage.
    }
  };

  const extraProjectsByTarget = (): Map<string, RemoteRuntimeProjectRecord[]> => {
    const result = new Map<string, RemoteRuntimeProjectRecord[]>();
    for (const binding of workspace.openBindings) {
      const entries = result.get(binding.targetId) ?? [];
      entries.push({
        projectId: binding.projectId,
        rootPath: binding.rootPath,
        displayName: binding.displayName,
        addedAt: 0,
        lastOpenedAt: 0,
        gitOriginUrl: binding.gitOriginUrl ?? null,
        catalogVisibility: "recent",
        registrationSource: "runtime-auto",
        icon: binding.iconDataUrl
          ? { dataUrl: binding.iconDataUrl, sourcePath: null, mimeType: null }
          : null,
      });
      result.set(binding.targetId, entries);
    }
    return result;
  };

  const reconnectHold = createReconnectHold(
    (targetId) => {
      const client = manager.getClient(targetId);
      if (!client) return null;
      // A dial round that failed on every route reads "error" but dials
      // again: that is the reconnect itself (a laptop whose network is not
      // back yet), not a refusal.
      return client.isRetryingDial() ? "reconnecting" : client.getStatus().state;
    },
    () => {
      const connectionSnapshot = getConnectionSnapshot();
      for (const listener of connectionListeners) listener(connectionSnapshot);
    },
  );
  // A pairing names its computer by host device id; the account names the
  // same computer by machine key. Each target carries that key, as on the
  // desktop, so every reader of `pairedMachine.machineKey` (the cloud
  // computer behind a chat, its wake, the copies lists) finds the computer.
  const readMachineKeyByDevice = (): ReadonlyMap<string, string> => new Map(
    accountClient.getSnapshot().machines.flatMap((machine) => (
      machine.deviceId?.trim() && machine.machineKey ? [[machine.deviceId.trim(), machine.machineKey] as const] : []
    )),
  );
  let machineKeyByDevice = readMachineKeyByDevice();
  const withAccountMachineKeys = (snapshot: RemoteRuntimeConnectionSnapshot): RemoteRuntimeConnectionSnapshot => {
    if (machineKeyByDevice.size === 0) return snapshot;
    let changed = false;
    const connections = snapshot.connections.map((connection) => {
      const paired = connection.target.pairedMachine;
      const machineKey = paired && !paired.machineKey ? machineKeyByDevice.get(paired.hostIdentity.trim()) : undefined;
      if (!paired || !machineKey) return connection;
      changed = true;
      return { ...connection, target: { ...connection.target, pairedMachine: { ...paired, machineKey } } };
    });
    return changed ? { ...snapshot, connections } : snapshot;
  };
  const getConnectionSnapshot = () =>
    withAccountMachineKeys(reconnectHold.apply(manager.getConnectionSnapshot(extraProjectsByTarget())));
  const accountMachinesDispose = accountClient.onMachinesChanged(() => {
    const next = readMachineKeyByDevice();
    if (next.size === machineKeyByDevice.size && [...next].every(([device, key]) => machineKeyByDevice.get(device) === key)) return;
    machineKeyByDevice = next;
    const connectionSnapshot = getConnectionSnapshot();
    for (const listener of connectionListeners) listener(connectionSnapshot);
  });

  let managerDispose = () => {};

  /**
   * An unpinned subscription means "events for whatever project is displayed".
   * The surface is a proxy over a per-binding adapter, so a listener registered
   * while tab A was in front would otherwise stay attached to A's adapter after
   * the user switches to B — still live, still delivering A's events. The web
   * shell used to paper over that by remounting the whole app on every swap.
   *
   * Instead every unpinned subscription handed out through the proxy is
   * recorded here and re-attached on swap: detach from the outgoing adapter,
   * attach to the incoming one, keeping the caller's own unsubscribe valid
   * throughout. That is exactly the semantic the caller asked for, and it makes
   * the remount unnecessary.
   *
   * INVARIANT: a subscription pinned to a binding (one carrying a binding in
   * its arguments) is never re-attached to another binding — it belongs to
   * that binding's machine for its whole life. It is kept in
   * `pinnedSubscriptions` instead, and follows only that machine's client. See
   * the `pinned` branch in `dynamicMember`.
   */
  type DurableSubscription = {
    path: PropertyKey[];
    args: unknown[];
    detach: (() => void) | null;
    /** The adapter it is attached to now. */
    adapter: AdeWebAdapter | null;
    /** True once this subscription was detached or swapped off a previous adapter. */
    needsResyncOnAttach?: boolean;
  };
  const durableSubscriptions = new Set<DurableSubscription>();

  /** Attach one recorded subscription to `adapter`, or leave it detached. */
  const attachDurableSubscription = (
    adapter: AdeWebAdapter,
    entry: Pick<DurableSubscription, "path" | "args">,
  ): (() => void) | null => {
    try {
      const { parent, value } = readPath(adapter, entry.path);
      if (typeof value !== "function") return null;
      const result = Reflect.apply(value, parent, entry.args);
      return typeof result === "function" ? (result as () => void) : null;
    } catch {
      // An adapter that cannot serve this subscription leaves it detached
      // rather than failing the tab switch; the next swap retries.
      return null;
    }
  };

  const detachDurableSubscription = (entry: DurableSubscription): void => {
    try {
      entry.detach?.();
    } catch {
      // A disposed adapter can throw on detach; the attachment dies with it.
    }
    if (entry.adapter !== null) entry.needsResyncOnAttach = true;
    entry.detach = null;
    entry.adapter = null;
  };

  /** Extract `onResync` callback strictly from `agentChat.onEvent` or `chatLaunch.onEvent` args. */
  const resyncCallbackFromArgs = (path: PropertyKey[], args: readonly unknown[]): (() => void) | null => {
    const ns = String(path[0] ?? "");
    const member = String(path[path.length - 1] ?? "");
    if (member !== "onEvent") return null;
    if (ns === "agentChat") {
      const options = args[2];
      if (options && typeof options === "object" && "onResync" in options) {
        const cb = (options as { onResync?: unknown }).onResync;
        if (typeof cb === "function") return cb as () => void;
      }
      return null;
    }
    if (ns === "chatLaunch") {
      const candidate = args[2];
      if (typeof candidate === "function") return candidate as () => void;
      if (candidate && typeof candidate === "object" && "onResync" in candidate) {
        const cb = (candidate as { onResync?: unknown }).onResync;
        if (typeof cb === "function") return cb as () => void;
      }
    }
    return null;
  };

  const clientIsReady = (client: AdeSyncClient | null): boolean => {
    if (!client || typeof client.getStatus !== "function") return false;
    const status = client.getStatus();
    return status.state === "connected" && status.readiness === "ready";
  };

  /**
   * Warm tab switch currently in flight: the renderer already brought `binding`
   * to the front without a veil while its machine switch/connect runs behind it.
   * Project-scoped unpinned calls and same-machine pinned calls wait on
   * `settled` so nothing leaks to the outgoing project or trips
   * `advanceActiveProjectBoundary()` mid-switch.
   */
  type PendingFront = {
    binding: RemoteBinding;
    seq: number;
    settled: Promise<void>;
    resolveSettled: () => void;
  };
  let pendingFront: PendingFront | null = null;
  let failedFront: FailedFrontRecord | null = null;
  let failedFrontView: FailedFrontSummary | null = null;
  const failedFrontListeners = new Set<(front: FailedFrontSummary | null) => void>();

  const setFailedFront = (next: FailedFrontRecord | null): void => {
    if (failedFront === next) return;
    if (failedFront && next && failedFront.binding.key === next.binding.key && failedFront.message === next.message) {
      return;
    }
    failedFront = next;
    failedFrontView = next ? { bindingKey: next.binding.key, message: next.message } : null;
    for (const listener of [...failedFrontListeners]) {
      try {
        listener(failedFrontView);
      } catch {
        // Isolate listener failures from workspace transitions.
      }
    }
  };

  const unconfirmedFront = (): UnconfirmedFront | null => {
    if (failedFront) return { binding: failedFront.binding, failed: failedFront };
    if (pendingFront) return { binding: pendingFront.binding, failed: null };
    if (pendingOpen != null && pendingOpen.seq === openSeq && pendingOpen.replaced != null) {
      return pendingOpen.replaced;
    }
    return null;
  };

  const finishPendingFront = (entry: PendingFront | null): void => {
    if (!entry) return;
    if (pendingFront === entry) pendingFront = null;
    entry.resolveSettled();
  };

  const clearPendingFront = (): void => {
    finishPendingFront(pendingFront);
  };

  const hasUnconfirmedReplacementInFlight = (): boolean =>
    pendingOpen != null && pendingOpen.seq === openSeq && pendingOpen.replaced != null;

  const supersededSwitchError = (): Error =>
    markExpected(new AdeSyncError("Project switch superseded.", "project_changed"), "user");

  /**
   * Latest desired PTY data subscription list per remote project binding.
   * Ensures rapid same-machine switches (A -> B -> A) never replay an older
   * hidden `[]` after a newer visible list, and retries after a failed warm
   * open immediately restore live terminal output once the open succeeds.
   */
  type DesiredPtyDataSubscription = {
    binding: RemoteBinding;
    ptyIds: string[];
    version: number;
    appliedVersion: number;
    appliedAdapter: AdeWebAdapter | null;
    appliedSeq: number;
  };
  const desiredPtyDataSubscriptions = new Map<string, DesiredPtyDataSubscription>();
  let ptyDataSubVersion = 0;

  const isPtySetDataSubscriptions = (path: readonly PropertyKey[]): boolean =>
    path.length === 2 && path[0] === "pty" && path[1] === "setDataSubscriptions";

  const extractPtyIds = (arg: unknown): string[] => {
    if (!arg || typeof arg !== "object") return [];
    const raw = (arg as { ptyIds?: unknown }).ptyIds;
    if (!Array.isArray(raw)) return [];
    return raw.map((entry) => String(entry));
  };

  const forgetDesiredPtyDataSubscriptionsForTarget = (targetId: string): void => {
    for (const [key, entry] of desiredPtyDataSubscriptions) {
      if (entry.binding.targetId === targetId) desiredPtyDataSubscriptions.delete(key);
    }
  };

  const replayDesiredPtyDataSubscriptions = (binding: RemoteBinding, adapter: AdeWebAdapter, seq: number): void => {
    const desired = desiredPtyDataSubscriptions.get(binding.key);
    if (!desired || desired.ptyIds.length === 0) return;
    if (desired.appliedVersion === desired.version && desired.appliedAdapter === adapter && desired.appliedSeq === seq) {
      return;
    }
    const setDataSubscriptions = (adapter.ade.pty as { setDataSubscriptions?: (args: { ptyIds: string[] }, pin: RemoteBinding) => Promise<void> } | undefined)?.setDataSubscriptions;
    if (typeof setDataSubscriptions !== "function") return;
    const version = desired.version;
    const ptyIds = [...desired.ptyIds];
    desired.appliedVersion = version;
    desired.appliedAdapter = adapter;
    desired.appliedSeq = seq;
    void Promise.resolve(setDataSubscriptions({ ptyIds }, binding)).catch(() => {
      const latest = desiredPtyDataSubscriptions.get(binding.key);
      if (latest && latest.version === version && latest.appliedAdapter === adapter && latest.appliedSeq === seq) {
        latest.appliedVersion = 0;
        latest.appliedAdapter = null;
        latest.appliedSeq = 0;
      }
    });
  };

  const detachProjectDurableSubscriptions = (): void => {
    for (const entry of durableSubscriptions) {
      if (!isProjectIndependentMember(entry.path)) detachDurableSubscription(entry);
    }
  };

  /**
   * Move one recorded subscription to the adapter that serves it now: the
   * displayed one, or for an account-wide member the computer that answers
   * those reads. Detach first: overlapping attachments would deliver both
   * adapters' events to the same listener.
   */
  const reattachDurableSubscription = (entry: DurableSubscription): void => {
    if (!isProjectIndependentMember(entry.path) && (pendingFront != null || failedFront != null || hasUnconfirmedReplacementInFlight())) {
      detachDurableSubscription(entry);
      return;
    }
    const adapter = adapterForUnpinnedCall(entry.path);
    if (entry.detach && entry.adapter === adapter) return;
    const shouldResync = entry.needsResyncOnAttach === true
      || (entry.adapter !== null && entry.adapter !== adapter);
    detachDurableSubscription(entry);
    entry.detach = attachDurableSubscription(adapter, entry);
    entry.adapter = entry.detach ? adapter : null;
    if (!entry.detach) {
      entry.needsResyncOnAttach = true;
      return;
    }
    entry.needsResyncOnAttach = false;
    // When moving back onto a real adapter after a reconnect/fallback park, the
    // new client may already be ready (so `whenReconnected` never sees a false->true
    // edge). Trigger `onResync` once so mounted threads catch up immediately.
    if (shouldResync && adapter !== fallbackAdapter) {
      const targetId = [...adaptersByBinding.values()].find((item) => item.adapter === adapter)?.targetId ?? null;
      const client = targetId ? manager.getClient(targetId) : null;
      if (clientIsReady(client)) {
        resyncCallbackFromArgs(entry.path, entry.args)?.();
      }
    }
  };

  /** Record a subscription and hand the caller an unsubscribe that outlives swaps. */
  const registerDurableSubscription = (entry: DurableSubscription): (() => void) => {
    durableSubscriptions.add(entry);
    return () => {
      if (!durableSubscriptions.delete(entry)) return;
      detachDurableSubscription(entry);
    };
  };

  /**
   * A subscription pinned to one binding: a chat pane's feed from the chat's
   * own computer. A computer's client is replaced on each reconnect (an ADE
   * Cloud computer starts a new brain on each wake), which disposes the
   * binding's adapter and the listeners on it. The subscription attaches
   * again to the same binding on the new client, and waits detached while the
   * computer is not connected, so the caller's one subscribe lasts.
   */
  type PinnedSubscription = {
    binding: RemoteBinding;
    path: PropertyKey[];
    args: unknown[];
    detach: (() => void) | null;
    /** The client it is attached through now. */
    client: unknown;
    /** The adapter instance it is attached through now. */
    adapter?: AdeWebAdapter | null;
    /** True once this subscription was ever detached or waited for a missing client. */
    needsResyncOnAttach?: boolean;
  };
  const pinnedSubscriptions = new Set<PinnedSubscription>();

  const detachPinnedSubscription = (entry: PinnedSubscription): void => {
    try {
      entry.detach?.();
    } catch {
      // A disposed adapter can throw on detach; the attachment dies with it.
    }
    if (entry.client !== null) entry.needsResyncOnAttach = true;
    entry.detach = null;
    entry.client = null;
    entry.adapter = null;
  };

  const followPinnedSubscription = (entry: PinnedSubscription): void => {
    const client = manager.getClient(entry.binding.targetId) ?? null;
    const currentAdapterForKey = adaptersByBinding.get(entry.binding.key)?.adapter ?? null;
    if (
      entry.detach
      && entry.client === client
      && (!currentAdapterForKey || entry.adapter === currentAdapterForKey)
    ) {
      return;
    }
    detachPinnedSubscription(entry);
    if (!client) {
      entry.needsResyncOnAttach = true;
      return;
    }
    let adapter: AdeWebAdapter;
    try {
      adapter = adapterForBinding(entry.binding);
    } catch {
      entry.needsResyncOnAttach = true;
      return;
    }
    const shouldResync = entry.needsResyncOnAttach === true;
    entry.detach = attachDurableSubscription(adapter, entry);
    entry.client = entry.detach ? client : null;
    entry.adapter = entry.detach ? adapter : null;
    if (entry.detach) {
      entry.needsResyncOnAttach = false;
      // A re-attached pinned subscription on a freshly reconnected client that is
      // ALREADY ready will not trigger `whenReconnected`'s false->true edge.
      // Fire `onResync` immediately so the open thread re-subscribes and catches
      // up instead of staying stuck until a full tab reload!
      if (shouldResync && clientIsReady(client)) {
        resyncCallbackFromArgs(entry.path, entry.args)?.();
      }
    }
  };

  const registerPinnedSubscription = (entry: PinnedSubscription): (() => void) => {
    pinnedSubscriptions.add(entry);
    followPinnedSubscription(entry);
    return () => {
      if (pinnedSubscriptions.delete(entry)) detachPinnedSubscription(entry);
    };
  };

  // A member that hands back an unsubscribe. `lanes.rebaseSubscribe` ends in
  // the word; a Promise from it would become an effect's cleanup and crash.
  const isSubscriptionMember = (path: PropertyKey[]): boolean => {
    const member = String(path[path.length - 1] ?? "");
    return /^on[A-Z]/.test(member) || /^subscribe/.test(member) || /Subscribe$/.test(member);
  };

  // A listener API (`onEvent`, `subscribe…`): calling it again on a new client
  // only attaches a listener. A command that ends in `Subscribe`
  // (`macDesktop.streamSubscribe`) starts work on the computer and returns a
  // Promise; it is never kept and called again.
  const isListenerMember = (path: PropertyKey[]): boolean => {
    const member = String(path[path.length - 1] ?? "");
    return /^on[A-Z]/.test(member) || /^subscribe/.test(member);
  };

  const setCurrentAdapter = (adapter: AdeWebAdapter) => {
    const changed = currentAdapter !== adapter;
    currentAdapter = adapter;
    for (const entry of durableSubscriptions) reattachDurableSubscription(entry);
    if (changed) {
      for (const listener of activeAdapterListeners) listener();
    }
  };

  // The account reader: what a tab bound to ADE Cloud, or a lane pin of a
  // resting cloud computer, reads with no computer awake. Its GitHub reads use
  // the fallback adapter's GitHub client, which follows the account's grant.
  const adeCloudReader = createAdeCloudAccountReader({
    hosted: async (input) => readHostedProject(input, await accountClient.readAccountProjects(),
      accountClient.getDirectoryBaseUrl(), await accountClient.getAccessToken()),
    cloud: () => webAccountCloudApi(accountClient),
    github: () => fallbackAdapter.ade.githubDirect?.request ?? null,
    accountCall: () => ((call) => runAdeCloudAccountCall(webAccountCloudApi(accountClient), call)) as AdeCloudAccountCallFn,
  });

  /** A binding's origin, or the GitHub one when its project was published since the binding was made. */
  const currentOriginOf = (binding: RemoteBinding): string | null => {
    const list = readAccountProjectList();
    return (list.state === "ready" ? publishedOriginOf(binding, list.projects) : null) ?? binding.gitOriginUrl ?? null;
  };

  /**
   * Publish to GitHub (here or on another device) changed a project's origin:
   * the open tabs and their readers leave the DAEX repository. The adapters
   * stay, so chats and subscriptions go on.
   */
  const followPublishedOrigins = (): void => {
    const list = readAccountProjectList();
    if (list.state !== "ready") return;
    for (const { readScope } of adaptersByBinding.values()) {
      const origin = readScope ? publishedOriginOf({ gitOriginUrl: readScope.origin }, list.projects) : null;
      if (readScope && origin) readScope.origin = origin;
    }
    const moved = (binding: RemoteBinding): RemoteBinding => {
      const origin = isAdeCloudBinding(binding) ? publishedOriginOf(binding, list.projects) : null;
      if (!origin) return binding;
      const readScope = adaptersByBinding.get(binding.key)?.readScope;
      if (readScope) readScope.origin = origin;
      return { ...binding, gitOriginUrl: origin };
    };
    const openBindings = workspace.openBindings.map(moved);
    if (activeBinding) activeBinding = moved(activeBinding);
    if (openBindings.every((entry, index) => entry === workspace.openBindings[index])) return;
    workspace = { ...workspace, openBindings };
    persist();
  };
  const stopFollowingPublishedOrigins = subscribeAccountProjectList(followPublishedOrigins);

  /** One adapter per binding the account answers, over a stand-in client that never dials. */
  const accountAnsweredAdapterFor = (
    binding: RemoteBinding,
    options?: { inheritActiveOrigin?: boolean },
  ): AdeWebAdapter => {
    const existing = adaptersByBinding.get(binding.key);
    if (existing?.accountAnswered) {
      // The project moved to GitHub, or its address is known now: read there from here.
      if (existing.readScope && binding.gitOriginUrl) existing.readScope.origin = currentOriginOf(binding);
      return existing.adapter;
    }
    const inheritActiveOrigin = options?.inheritActiveOrigin !== false;
    const readScope: AdeCloudReadScope = {
      // A lane pin with no repository address reads for the tab's repository (as the desktop preload does);
      // a top-level resting tab uses only its own origin so it never leaks the previous tab's files.
      origin: currentOriginOf(binding) ?? (inheritActiveOrigin ? activeBinding?.gitOriginUrl ?? null : null),
      machineKey: isAdeCloudBinding(binding) ? null : savedChatsMachineKey(binding.targetId),
    };
    const client = createAdeCloudSyncClient({ binding, reader: adeCloudReader, scope: readScope });
    const adapter = createAdeWebAdapter(client, [], accountClient);
    adapter.bindProject(projectInfo(binding), binding.projectId);
    adaptersByBinding.set(binding.key, { kind: "project", targetId: binding.targetId, client, adapter, accountAnswered: true, readScope });
    adapters.add(adapter);
    return adapter;
  };

  /**
   * Returns a connected client for `targetId` only while it is still bound to
   * that environment. During a machine switch or disconnect, `selectedEnvId`
   * can clear before the session entry is removed; handing that client to an
   * adapter would trip `assertWebRuntimePinRoutable` with a misleading
   * cross-machine error instead of the expected "not connected" answer.
   */
  const routableClientFor = (targetId: string): AdeSyncClient | null => {
    const client = manager.getClient(targetId);
    if (!client) return null;
    if (typeof client.getStatus !== "function") return client;
    const envId = client.getStatus()?.selectedEnvId;
    return envId === undefined || envId === targetId ? client : null;
  };

  const adapterForBinding = (binding: RemoteBinding): AdeWebAdapter => {
    if (isAccountAnsweredPin(binding)) return accountAnsweredAdapterFor(binding);
    const client = routableClientFor(binding.targetId);
    if (!client) throw markExpected(new Error("The machine is not connected."), "network");
    const existing = adaptersByBinding.get(binding.key);
    if (existing?.client === client) return existing.adapter;
    if (existing) {
      existing.adapter.dispose();
      adapters.delete(existing.adapter);
    }
    const adapter = createAdeWebAdapter(
      client,
      manager.getCatalog(binding.targetId),
      accountClient,
    );
    adapter.bindProject(projectInfo(binding), binding.projectId);
    adaptersByBinding.set(binding.key, {
      kind: "project",
      targetId: binding.targetId,
      client,
      adapter,
    });
    adapters.add(adapter);
    return adapter;
  };

  const adapterForChats = (targetId: string): AdeWebAdapter => {
    const client = routableClientFor(targetId);
    if (!client) throw markExpected(new Error("The machine is not connected."), "network");
    const key = `chats:${targetId}`;
    const existing = adaptersByBinding.get(key);
    if (existing?.client === client) return existing.adapter;
    if (existing) {
      existing.adapter.dispose();
      adapters.delete(existing.adapter);
    }
    const adapter = createAdeWebAdapter(client, manager.getCatalog(targetId), accountClient);
    adapter.bindProject(null);
    adaptersByBinding.set(key, { kind: "chats", targetId, client, adapter });
    adapters.add(adapter);
    return adapter;
  };

  /**
   * With no machine in front (Home with no project open) the display sits on
   * `fallbackAdapter`, whose client may not be connected, so an account-wide
   * read came back empty ("Activity history is unavailable here"). Any
   * connected computer answers these the same, so one of them does. The same
   * goes for a tab that the account answers because its own computers are off.
   */
  const connectedComputerId = (): string | null =>
    manager.getConnectionSnapshot().connections.find((entry) =>
      entry.state === "connected" && manager.getClient(entry.target.id) != null)?.target.id ?? null;
  const needsAnotherComputer = (path: PropertyKey[], args: readonly unknown[] = []): boolean => {
    if (!isAccountWideMember(path)) return false;
    if (currentAdapter === fallbackAdapter) return fallbackClient.getStatus().state !== "connected";
    // The cloud calls ask the account server from such a tab.
    if (CLOUD_NAMESPACES.has(String(path[0])) || !activeBinding || !isAccountAnsweredPin(activeBinding)) return false;
    // "This project" and "this computer" are not another computer's numbers.
    const scope = (args[0] as { scope?: unknown } | undefined)?.scope;
    return scope !== "project" && scope !== "machine"
      && adaptersByBinding.get(activeBinding.key)?.adapter === currentAdapter;
  };
  const adapterForUnpinnedCall = (path: PropertyKey[], args?: readonly unknown[]): AdeWebAdapter => {
    if (!needsAnotherComputer(path, args)) return currentAdapter;
    const targetId = connectedComputerId();
    if (!targetId) return currentAdapter;
    try {
      return adapterForChats(targetId);
    } catch {
      return currentAdapter;
    }
  };
  /** True while no computer can answer yet but one is on its way. */
  const accountWideReadWaitsForComputer = (path: PropertyKey[], args: readonly unknown[]): boolean =>
    needsAnotherComputer(path, args)
    && connectedComputerId() == null
    && manager.getConnectionSnapshot().connections.some((entry) => entry.state === "connecting");
  /** Resolves when a computer is connected, or after `timeoutMs`; never rejects. */
  const waitForConnectedComputer = (timeoutMs: number): Promise<void> => new Promise((resolve) => {
    let done = false;
    let dispose: (() => void) | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dispose?.();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    // The manager calls a new listener at once, before `subscribe` returns.
    dispose = manager.subscribe(() => {
      if (connectedComputerId()) finish();
    });
    if (done) dispose();
  });

  const disposeClosedProjectAdapters = (bindings: RemoteBinding[]) => {
    const referencedKeys = new Set(bindings.map((binding) => binding.key));
    for (const key of desiredPtyDataSubscriptions.keys()) {
      if (!referencedKeys.has(key)) desiredPtyDataSubscriptions.delete(key);
    }
    for (const [key, entry] of adaptersByBinding) {
      if (entry.kind !== "project" || referencedKeys.has(key)) continue;
      entry.adapter.dispose();
      adapters.delete(entry.adapter);
      adaptersByBinding.delete(key);
      if (currentAdapter === entry.adapter) setCurrentAdapter(fallbackAdapter);
    }
  };

  const rememberBinding = (binding: RemoteBinding) => {
    workspace = {
      ...workspace,
      openBindings: workspace.openBindings.some((entry) => entry.key === binding.key)
        ? workspace.openBindings.map((entry) => entry.key === binding.key ? binding : entry)
        : [...workspace.openBindings, binding],
      activeBindingKey: binding.key,
      activeSurface: "project",
    };
    activeBinding = binding;
    manager.setProtectedTargetId(isAccountAnsweredPin(binding) ? null : binding.targetId);
    persist();
  };

  // A user-initiated activation is authoritative for the whole time it is in
  // flight. Opening a project makes its host broadcast a catalog, and every
  // machine keeps broadcasting its own while we wait, so without this the
  // host-driven rebind below can fire against the binding the user is in the
  // middle of leaving and write it back over the one they asked for.
  let activationsInFlight = 0;
  /** Every open takes the next number; only the latest binds the window. */
  let openSeq = 0;
  /** Counts the ends of the account's session: a choice made before one never binds after it. */
  let accountSessions = 0;
  /** A press that opens something: it counts until a newer one, a Cancel or the end of the account's session. */
  const newChoice = (seq = ++openSeq): WebMachineChoice => {
    const session = accountSessions;
    return { isCurrent: () => seq === openSeq && session === accountSessions };
  };
  /** Why the last `restore` could not reopen its project (taken once by the shell). */
  let restoreFailure: { projectName: string; message: string } | null = null;
  let pendingOpen: PendingOpen | null = null;
  const endRestoreAtHome = () => {
    activeBinding = null;
    workspace = { ...workspace, activeBindingKey: null, activeSurface: "hub", selectedChatsTargetId: null };
    setCurrentAdapter(fallbackAdapter);
    manager.setProtectedTargetId(null);
    persist();
  };
  const preserveUnconfirmedFront = (binding: RemoteBinding, failed: FailedFrontRecord | null): void => {
    rememberBinding(binding);
    setFailedFront(failed);
    // Never leave `currentAdapter` pointed at an outgoing project while this
    // unconfirmed/failed tab remains visible on screen.
    setCurrentAdapter(fallbackAdapter);
    detachProjectDurableSubscriptions();
  };

  const restoreReplacedFront = (replaced: UnconfirmedFront): void => {
    const stillOpen = workspace.openBindings.some((entry) => entry.key === replaced.binding.key);
    if (!stillOpen) {
      setFailedFront(null);
      setCurrentAdapter(fallbackAdapter);
      return;
    }
    if (replaced.failed) {
      preserveUnconfirmedFront(replaced.binding, replaced.failed);
      return;
    }
    const tab = replaced.binding;
    preserveUnconfirmedFront(tab, null);
    void openProject(tab.targetId, tab.projectId, tab, { frontOnFailure: tab }).catch(() => undefined);
  };

  const cancelPendingOpen = (targetId?: string, options?: { preserveReplaced?: boolean }) => {
    const preserveReplaced = options?.preserveReplaced !== false;
    if (!targetId || retry?.targetId === targetId) setRestoreRetry(null);
    if (!targetId || failedFront?.binding.targetId === targetId) {
      setFailedFront(null);
    }
    // Clear any saved replacement belonging to a forgotten/disconnected target
    // EVEN when the currently active open targets a different machine, so a
    // later failure or cancel of that other open never revives or dials it.
    if (pendingOpen?.replaced && (targetId ? pendingOpen.replaced.binding.targetId === targetId : !preserveReplaced)) {
      pendingOpen.replaced = null;
    }
    const current = pendingOpen?.seq === openSeq ? pendingOpen : null;
    if (targetId && current?.targetId !== targetId && pendingFront?.binding.targetId !== targetId) return;
    const replaced = current?.replaced ?? null;
    if (current) {
      current.replaced = null;
      pendingOpen = null;
    }
    ++openSeq;
    clearPendingFront();
    if (preserveReplaced && replaced && (!targetId || replaced.binding.targetId !== targetId)) {
      restoreReplacedFront(replaced);
      return;
    }
    // Otherwise a later manager snapshot can rebind the saved foreground.
    if (current?.restoring) endRestoreAtHome();
  };

  /**
   * The machine key and server-known name when this target is an ADE Cloud
   * computer that the account server says is asleep or stopped and not connected
   * here; null otherwise. Asks only; never wakes it.
   */
  const sleepingCloudTarget = async (targetId: string): Promise<{ machineKey: string; name: string | null } | null> => {
    if (manager.getSnapshot().sessions.some((session) => session.targetId === targetId && session.state === "live")) return null;
    const deviceId = manager.listEnvironments().find((environment) => environment.envId === targetId)?.hostDeviceId;
    const machine = deviceId ? accountClient.getSnapshot().machines.find((entry) => entry.deviceId === deviceId) : null;
    if (!machine?.machineKey) return null;
    // A page that just loaded has read no ADE Cloud computer yet (ADE Web keeps
    // no copy), so a miss is no answer: the server says whether it sleeps.
    if (adeCloudLaneIndexKnown() && !isAdeCloudComputer({ machineKey: machine.machineKey })) return null;
    const computer = await sleepingServerComputer(machine.machineKey);
    if (!computer) return null;
    const name = typeof computer.name === "string" && computer.name.trim() ? computer.name.trim() : null;
    return { machineKey: machine.machineKey, name };
  };

  /**
   * The repository's ADE Cloud tab for a copy on a computer that rests: the
   * open ADE Cloud tab of that repository, else its account project, else the
   * repository's address. Null for a folder with no known repository (never
   * substitutes the computer's launch metadata, which may belong to another
   * project on that machine).
   */
  const restingCopyAdeCloudTab = async (
    targetId: string,
    projectId: string,
    given: OpenProjectBinding | null | undefined,
  ): Promise<RemoteBinding | null> => {
    const copy = (given?.kind === "remote" && given.targetId === targetId && given.projectId === projectId ? given : null)
      ?? workspace.openBindings.find((entry) => entry.key === bindingKey(targetId, projectId))
      ?? (() => {
        const project = manager.getSession(targetId)?.projects.find((entry) => entry.id === projectId);
        return project ? { displayName: project.displayName, gitOriginUrl: gitOriginUrl(project), iconDataUrl: project.iconDataUrl ?? null } : null;
      })();
    const origin = normalizeGitRemoteIdentity(copy?.gitOriginUrl ?? null);
    if (!origin) return null;
    const open = workspace.openBindings.find((entry) => isAdeCloudBinding(entry) && sameRepositoryNow(normalizeGitRemoteIdentity(entry.gitOriginUrl ?? null), origin));
    if (open) return open;
    const accountProjectId = `repo:${origin}`;
    try {
      const list = await accountClient.readAccountProjects();
      const project = list.state === "ready"
        ? list.projects.find((entry) => accountProjectOrigins(entry).includes(origin))
        : undefined;
      if (project) return adeCloudBinding({
        accountProjectId: project.id,
        displayName: project.displayName ?? project.name,
        gitOriginUrl: copy?.gitOriginUrl ?? null,
        iconDataUrl: project.iconSource ? project.iconDataUrl ?? null : copy?.iconDataUrl ?? null,
      });
    } catch (error) {
      // The repository's address names the tab until the account answers.
      console.warn("[ade-web] account projects read failed; the ADE Cloud tab is named by the repository address", error);
    }
    return adeCloudBinding({
      accountProjectId,
      displayName: copy?.displayName ?? projectId,
      gitOriginUrl: copy?.gitOriginUrl ?? null,
      iconDataUrl: copy?.iconDataUrl ?? null,
    });
  };

  /** Commits an account-answered resting binding (repository tab or machine-scoped resting folder) with no dial or wake. */
  const commitRestingBinding = (binding: RemoteBinding): RemoteBinding => {
    setFailedFront(null);
    const completedPending = pendingFront;
    pendingFront = null;
    setCurrentAdapter(accountAnsweredAdapterFor(binding, { inheritActiveOrigin: false }));
    rememberBinding(binding);
    completedPending?.resolveSettled();
    for (const listener of bindingListeners) listener(binding);
    for (const listener of projectListeners) listener(projectInfo(binding));
    return binding;
  };

  /**
   * A tab bound to ADE Cloud opens with no computer and no network: its
   * adapter reads from the account. The binding comes from the caller, or
   * from the tab already open.
   */
  const openAdeCloudProject = (projectId: string, given: OpenProjectBinding | null | undefined): RemoteBinding => {
    const known = isAdeCloudBinding(given) ? given : workspace.openBindings.find((entry) => isAdeCloudBinding(entry) && entry.projectId === projectId);
    const row = readAccountProjectList().projects.find((entry) => entry.id === projectId);
    const binding = adeCloudBinding({
      accountProjectId: projectId,
      displayName: row?.displayName ?? row?.name ?? known?.displayName ?? projectId,
      gitOriginUrl: (known ? currentOriginOf(known) : null) ?? (row ? canonicalAccountProjectOrigin(row) : null),
      iconDataUrl: row?.iconSource ? row.iconDataUrl ?? null : known?.iconDataUrl ?? null,
    });
    return commitRestingBinding(binding);
  };

  /**
   * Re-opens a resting machine-scoped binding (`cloud-saved:<machineKey>`) with
   * no dial or wake so a repo-less sleeping cloud folder keeps its computer and
   * project identity across tab switches and page reloads.
   */
  const openRestingSavedMachineProject = (
    targetId: string,
    projectId: string,
    given: OpenProjectBinding | null | undefined,
  ): RemoteBinding => {
    const known = (given?.kind === "remote" && given.targetId === targetId && given.projectId === projectId ? given : null)
      ?? workspace.openBindings.find((entry) => entry.key === bindingKey(targetId, projectId));
    const binding: RemoteBinding = known ?? {
      kind: "remote",
      key: bindingKey(targetId, projectId),
      targetId,
      runtimeName: ADE_CLOUD_NAME,
      transport: "paired",
      projectId,
      rootPath: `remote:${projectId}`,
      displayName: projectId,
      gitOriginUrl: null,
      iconDataUrl: null,
    };
    return commitRestingBinding(binding);
  };

  /** A connected computer's project, as the pin of every call to it. */
  const bindingOfProject = (targetId: string, project: SyncMobileProjectSummary): RemoteBinding => {
    const environment = manager.getSession(targetId)?.environment;
    const info = projectInfo(project);
    return {
      kind: "remote",
      key: bindingKey(targetId, project.id),
      targetId,
      runtimeName: environment?.machineName ?? "Machine",
      hostname: environment?.hostIdentity?.name,
      projectId: project.id,
      rootPath: info.rootPath,
      displayName: info.displayName,
      gitOriginUrl: gitOriginUrl(project),
      iconDataUrl: project.iconDataUrl ?? null,
    };
  };

  const openProject = async (
    targetId: string,
    projectId: string,
    adeCloud?: OpenProjectBinding | null,
    options?: { frontOnFailure?: OpenProjectBinding | null; restoreAttempt?: PendingOpen },
  ): Promise<RemoteBinding> => {
    const restoreAttempt = options?.restoreAttempt;
    const warmFront = options?.frontOnFailure?.kind === "remote"
      && options.frontOnFailure.targetId === targetId
      && options.frontOnFailure.projectId === projectId
      ? options.frontOnFailure
      : null;
    // Capture any unconfirmed warm/failed tab sitting on screen BEFORE this
    // press clears `failedFront` / `pendingFront`. If a cold first-open fails
    // or is cancelled, that tab is still on screen and must stay the active
    // binding (with its error or a fresh warm retry), never reverting to the
    // previous confirmed project.
    const replaced = restoreAttempt || warmFront ? null : unconfirmedFront();
    const attempt: PendingOpen = restoreAttempt ?? {
      targetId,
      bindingKey: bindingKey(targetId, projectId),
      seq: ++openSeq,
      restoring: false,
      replaced,
    };
    const { seq } = attempt;
    setFailedFront(null);
    if (isAdeCloudTargetId(targetId)) {
      pendingOpen = null;
      clearPendingFront();
      return openAdeCloudProject(projectId, adeCloud);
    }
    if (savedChatsMachineKey(targetId) != null) {
      pendingOpen = null;
      clearPendingFront();
      return openRestingSavedMachineProject(targetId, projectId, adeCloud);
    }
    // Fast path for cross-machine / already-active warm switches: when the
    // target machine is already live and ready on this exact project with no
    // connect or switch in flight, commit synchronously with zero network RTTs
    // and zero pending-front gating window.
    const liveProject = !restoreAttempt
      && typeof manager.isLiveProjectReady === "function"
      && routableClientFor(targetId) != null
      ? manager.isLiveProjectReady(targetId, projectId)
      : null;
    if (liveProject?.isAvailable && manager.activateLiveSession(targetId)) {
      pendingOpen = null;
      clearPendingFront();
      const binding = bindingOfProject(targetId, liveProject);
      const info = projectInfo(liveProject);
      const targetAdapter = adapterForBinding(binding);
      setCurrentAdapter(targetAdapter);
      rememberBinding(binding);
      replayDesiredPtyDataSubscriptions(binding, targetAdapter, seq);
      for (const listener of bindingListeners) listener(binding);
      for (const listener of projectListeners) listener(info);
      return binding;
    }
    // A switch to an existing tab can be cancelled by closing it, just like
    // a restore. A new project won't be in the strip until its first open.
    pendingOpen = attempt;
    const choice = newChoice(seq);
    clearPendingFront();
    let ownPendingFront: PendingFront | null = null;
    if (warmFront) {
      let resolveSettled = () => {};
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      ownPendingFront = { binding: warmFront, seq, settled, resolveSettled };
      pendingFront = ownPendingFront;
      // Record the displayed warm tab immediately so reload/status match the
      // visible surface and never fall back to the outgoing project.
      rememberBinding(warmFront);
      // Detach project-scoped durable subscriptions from the outgoing adapter
      // immediately so outgoing project events never leak into the incoming
      // warm surface while the host switch is in flight.
      detachProjectDurableSubscriptions();
    } else if (replaced) {
      // Cold open over an unconfirmed warm/failed tab: never let subscriptions
      // re-attach to an older confirmed project while this open runs.
      setCurrentAdapter(fallbackAdapter);
      detachProjectDurableSubscriptions();
    }
    activationsInFlight += 1;
    try {
      // Opening a project on a resting DAEX Cloud computer NEVER wakes it: open
      // its repository's account-answered resting tab when known, or a resting
      // machine-scoped tab (`cloud-saved:<machineKey>`) that preserves computer
      // and project identity so saved chats and Wake actions still work.
      const sleeping = await sleepingCloudTarget(targetId);
      // The manager would both dial and switch the host's active project.
      // A check only after openProject returns is too late to prevent either.
      if (seq !== openSeq) throw new AdeExpectedError("Project open cancelled.", "user");
      if (sleeping) {
        const resting = await restingCopyAdeCloudTab(targetId, projectId, adeCloud);
        if (resting) {
          if (!choice.isCurrent()) return resting;
          return openAdeCloudProject(resting.projectId, resting);
        }
        const knownProject = manager.getSession(targetId)?.projects.find((entry) => entry.id === projectId);
        const environment = manager.getSession(targetId)?.environment
          ?? manager.listEnvironments().find((entry) => entry.envId === targetId);
        const restingTargetId = `${SAVED_CHATS_MACHINE_PREFIX}${sleeping.machineKey}`;
        const fallback: RemoteBinding = {
          kind: "remote",
          key: bindingKey(restingTargetId, projectId),
          targetId: restingTargetId,
          runtimeName: environment?.machineName ?? sleeping.name ?? ADE_CLOUD_NAME,
          hostname: environment?.hostIdentity?.name ?? sleeping.name ?? undefined,
          transport: "paired",
          projectId,
          rootPath: knownProject?.rootPath ?? `remote:${projectId}`,
          displayName: adeCloud?.displayName ?? knownProject?.displayName ?? projectId,
          gitOriginUrl: (adeCloud?.kind === "remote" ? adeCloud.gitOriginUrl : null) ?? (knownProject ? gitOriginUrl(knownProject) : null),
          iconDataUrl: (adeCloud?.kind === "remote" ? adeCloud.iconDataUrl : null) ?? knownProject?.iconDataUrl ?? null,
        };
        if (!choice.isCurrent()) return fallback;
        return commitRestingBinding(fallback);
      }
      const { project } = await manager.openProject(targetId, projectId, { choice });
      const info = projectInfo(project);
      const binding = bindingOfProject(targetId, project);
      if (!choice.isCurrent()) return binding;
      // Clear pendingFront and pendingOpen before `setCurrentAdapter` so durable
      // subscriptions re-attach to the newly bound adapter cleanly, and resolve
      // waiters only after `currentAdapter` and `activeBinding` point at the
      // target project.
      if (pendingFront === ownPendingFront) pendingFront = null;
      if (!restoreAttempt && pendingOpen === attempt) pendingOpen = null;
      // The guard has to span the commit, not just the await: binding the new
      // adapter can drive the client and the manager synchronously, and until
      // `rememberBinding` runs `activeBinding` still names the tab being left.
      const targetAdapter = adapterForBinding(binding);
      setCurrentAdapter(targetAdapter);
      rememberBinding(binding);
      replayDesiredPtyDataSubscriptions(binding, targetAdapter, seq);
      ownPendingFront?.resolveSettled();
      for (const listener of bindingListeners) listener(binding);
      for (const listener of projectListeners) listener(info);
      return binding;
    } catch (error) {
      if (choice.isCurrent()) {
        const liveReplaced = attempt.replaced ?? null;
        attempt.replaced = null;
        if (pendingFront === ownPendingFront) pendingFront = null;
        if (!restoreAttempt && pendingOpen === attempt) pendingOpen = null;
        if (warmFront) {
          const message = error instanceof Error && error.message.trim()
            ? error.message
            : `Could not open ${warmFront.displayName}.`;
          preserveUnconfirmedFront(warmFront, { binding: warmFront, message });
        } else if (liveReplaced) {
          restoreReplacedFront(liveReplaced);
        }
      }
      throw error;
    } finally {
      finishPendingFront(ownPendingFront);
      if (!restoreAttempt && pendingOpen === attempt) pendingOpen = null;
      activationsInFlight -= 1;
      manager.endChoice(choice);
    }
  };

  const listRecent = async (): Promise<RecentProjectSummary[]> => {
    const rows = new Map<string, RecentProjectSummary>();
    for (const binding of workspace.openBindings) {
      rows.set(binding.key, {
        rootPath: binding.rootPath,
        displayName: binding.displayName,
        exists: true,
        lastOpenedAt: "",
        kind: "remote",
        gitOriginUrl: binding.gitOriginUrl ?? null,
        remote: {
          targetId: binding.targetId,
          projectId: binding.projectId,
          runtimeName: binding.runtimeName,
          hostname: binding.hostname ?? binding.runtimeName,
          gitOriginUrl: binding.gitOriginUrl ?? null,
          iconDataUrl: binding.iconDataUrl ?? null,
        },
      });
    }
    for (const session of manager.getSnapshot().sessions) {
      for (const project of session.projects) {
        const key = bindingKey(session.targetId, project.id);
        rows.set(key, {
          rootPath: project.rootPath ?? `remote:${project.id}`,
          displayName: project.displayName,
          exists: project.isAvailable,
          lastOpenedAt: project.lastOpenedAt ?? "",
          laneCount: project.laneCount,
          kind: "remote",
          gitOriginUrl: gitOriginUrl(project),
          remote: {
            targetId: session.targetId,
            projectId: project.id,
            runtimeName: session.environment.machineName,
            hostname: session.environment.hostIdentity?.name ?? session.environment.machineName,
            gitOriginUrl: gitOriginUrl(project),
            iconDataUrl: project.iconDataUrl ?? null,
          },
        });
      }
    }
    return [...rows.values()];
  };

  const appOverrides = {
    ...(openOwnedDeeplink ? { openOwnedDeeplink } : {}),
    async getProject() {
      return activeBinding
        ? {
            rootPath: activeBinding.rootPath,
            displayName: activeBinding.displayName,
            baseRef: "main",
          }
        : null;
    },
    async getWindowSession() {
      return {
        windowId: null,
        project: activeBinding
          ? {
              rootPath: activeBinding.rootPath,
              displayName: activeBinding.displayName,
              baseRef: "main",
            }
          : null,
        binding: activeBinding,
        openProjectTabs: [],
        openProjectBindings: workspace.openBindings,
      };
    },
    async setWindowProjectTabs() {
      return { openProjectTabs: [] };
    },
    async setWindowProjectBindings(bindings: OpenProjectBinding[]) {
      const remoteBindings = bindings.filter((entry): entry is RemoteBinding => entry.kind === "remote");
      const openingKey = pendingOpen?.bindingKey ?? retry?.bindingKey;
      if (openingKey && workspace.openBindings.some((entry) => entry.key === openingKey)
        && !remoteBindings.some((entry) => entry.key === openingKey)) cancelPendingOpen();
      if (failedFront && !remoteBindings.some((entry) => entry.key === failedFront?.binding.key)) {
        setFailedFront(null);
      }
      if (pendingOpen?.replaced && !remoteBindings.some((entry) => entry.key === pendingOpen?.replaced?.binding.key)) {
        pendingOpen.replaced = null;
      }
      workspace = {
        ...workspace,
        openBindings: remoteBindings,
        activeBindingKey:
          activeBinding && remoteBindings.some((entry) => entry.key === activeBinding?.key)
            ? activeBinding.key
            : null,
      };
      if (workspace.activeBindingKey == null) activeBinding = null;
      manager.setProtectedTargetId(activeBinding?.targetId ?? null);
      disposeClosedProjectAdapters(remoteBindings);
      persist();
      return { openProjectBindings: remoteBindings };
    },
    onProjectChanged(listener: (project: ProjectInfo | null) => void) {
      projectListeners.add(listener);
      return () => projectListeners.delete(listener);
    },
    onProjectBindingChanged(listener: (binding: OpenProjectBinding | null) => void) {
      bindingListeners.add(listener);
      return () => bindingListeners.delete(listener);
    },
  };

  const projectOverrides = {
    listRecent,
    // The account's projects come from the account directory (S14): the web
    // has no brain of its own to read them from. Not tied to a machine.
    async accountList() {
      return await accountClient.readAccountProjects();
    },
    // Add project on the web puts a GitHub repository on the account, with
    // this browser's own account token: no computer needed (S13).
    // The caller records the added row (`noteAccountProjectChange`).
    accountMetadata: (id: string, patch: AccountProjectMetadata) => accountClient.updateProjectMetadata(id, patch),
    async accountAdd(origin: string) {
      return await accountClient.addAccountProject(origin);
    },
    async accountRemove(projectId: string) {
      return await accountClient.removeAccountProject(projectId);
    },
    // A connected machine read a changed list from the account: read it too.
    onAccountListChanged(cb: () => void) {
      const stopHost = manager.subscribeAccountProjectsChanged(cb);
      const stopDirectory = accountClient.watchProjects?.(cb);
      return () => { stopHost(); stopDirectory?.(); };
    },
    async setRecentPinned() {
      return await listRecent();
    },
    async switchToPath(rootPath: string) {
      // A path is not a machine. The same checkout path routinely exists on
      // several machines, and sessions arrive most-recently-used first, so
      // resolving by path alone would hand an already-open tab to whichever
      // machine the user most recently touched — silently moving that tab off
      // its machine. Bindings we already hold win, and they carry the machine.
      const openBinding =
        (activeBinding?.rootPath === rootPath ? activeBinding : null)
        ?? workspace.openBindings.find((entry) => entry.rootPath === rootPath)
        ?? null;
      if (openBinding) {
        await openProject(openBinding.targetId, openBinding.projectId, openBinding);
        return {
          rootPath: openBinding.rootPath,
          displayName: openBinding.displayName,
          baseRef: "main",
        };
      }
      for (const session of manager.getSnapshot().sessions) {
        const project = session.projects.find((entry) => entry.rootPath === rootPath);
        if (!project) continue;
        await openProject(session.targetId, project.id);
        return projectInfo(project);
      }
      throw new Error("That project is no longer available.");
    },
  };

  const forgetEnvironment = async (targetId: string): Promise<void> => {
    await manager.forgetEnvironment(targetId);
    forgetBindings(targetId);
  };

  const forgetBindings = (targetId: string): void => {
    forgetDesiredPtyDataSubscriptionsForTarget(targetId);
    cancelPendingOpen(targetId, { preserveReplaced: false });
    const removesActiveBinding =
      activeBinding?.targetId === targetId
      || workspace.openBindings.some(
        (entry) => entry.key === workspace.activeBindingKey && entry.targetId === targetId,
      );
    const removesActiveChats =
      workspace.activeSurface === "chats"
      && workspace.selectedChatsTargetId === targetId;
    workspace = {
      ...workspace,
      openBindings: workspace.openBindings.filter((entry) => entry.targetId !== targetId),
      activeBindingKey: removesActiveBinding ? null : workspace.activeBindingKey,
      activeSurface: removesActiveBinding || removesActiveChats ? "hub" : workspace.activeSurface,
      selectedHubTargetId:
        workspace.selectedHubTargetId === targetId ? null : workspace.selectedHubTargetId,
      selectedChatsTargetId:
        workspace.selectedChatsTargetId === targetId ? null : workspace.selectedChatsTargetId,
    };
    if (removesActiveBinding) {
      activeBinding = null;
      for (const listener of bindingListeners) listener(null);
      for (const listener of projectListeners) listener(null);
    }
    if (removesActiveBinding || removesActiveChats) {
      manager.setProtectedTargetId(null);
    }
    disposeClosedProjectAdapters(workspace.openBindings);
    persist();
  };

  const remoteRuntimeOverrides = {
    // The cover's Cancel: the open on its way binds nothing when it lands.
    cancelOpen() {
      cancelPendingOpen();
    },
    async listTargets() {
      return getConnectionSnapshot().connections.map((entry) => entry.target);
    },
    async getConnectionSnapshot() {
      return getConnectionSnapshot();
    },
    onConnectionSnapshotChanged(listener: (snapshot: RemoteRuntimeConnectionSnapshot) => void) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    // A tab reaches a computer only through its own live connection, so
    // "Test connection" reports that connection instead of routes it cannot dial.
    async runDoctor(targetId: string): Promise<RemoteRuntimeDoctorResult> {
      const connection = getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId);
      const name = connection?.target.name?.trim() || connection?.target.hostname || "This computer";
      const route = connection?.state === "connected" ? connection.route : undefined;
      if (route) {
        return {
          checks: [{ route: route.kind, endpoint: route.endpoint, ok: true }],
          diagnosis: {
            tone: "success",
            title: `${name} is connected through ${route.kind === "relay" ? `${BRAND.NAME}'s relay` : "your local network"}.`,
          },
        };
      }
      return {
        checks: [],
        diagnosis: { tone: "warning", title: `${name} isn't connected to this tab.`, fix: "Connect it, then test again." },
      };
    },
    // A clone on one of the account's machines, over that machine's own
    // connection (the phone's `project_clone_request`). The target names the
    // machine; nothing goes to the tab's machine by default.
    async cloneProject(targetId: string, input: CloneProjectInput): Promise<RemoteRuntimeProjectRecord> {
      const client = manager.getClient(targetId);
      if (!client) throw new Error("The machine is not connected.");
      const answer = await client.requestProjectClone(input);
      const project = answer?.project ?? null;
      if (!answer?.ok || !project) throw new Error(answer?.message?.trim() || "The machine couldn't clone the repository.");
      const now = Date.now();
      return {
        projectId: project.id,
        rootPath: project.rootPath ?? "",
        displayName: project.displayName,
        addedAt: now,
        lastOpenedAt: now,
        gitOriginUrl: input.url,
      };
    },
    async getDefaultParentDir(targetId: string): Promise<string> {
      const client = manager.getClient(targetId);
      if (!client) return "";
      const answer = await client.requestDefaultParentDir();
      return answer?.ok ? answer.parentDir ?? "" : "";
    },
    // "Update & restart" on another machine, over that machine's own
    // connection: the same `machine.updateAndRestart` the phone sends, and the
    // same run the desktop's runtime RPC starts. A machine whose ADE predates
    // the command does not advertise it, and its Update button stays hidden.
    async updateAndRestart(targetId: string, targetVersion?: string | null): Promise<RemoteRuntimeUpdateAndRestartResult> {
      const client = manager.getClient(targetId);
      if (!client || !clientSupportsAction(client, MACHINE_UPDATE_AND_RESTART_ACTION)) {
        throw new Error(`That machine's ${BRAND.NAME} can't be updated from the web. Update it on the computer once.`);
      }
      const target = targetVersion?.trim() || null;
      let result: unknown;
      let accepted = false;
      try {
        result = await client.sendCommand(
          MACHINE_UPDATE_AND_RESTART_ACTION,
          { targetVersion: target, requestedBy: { machineName: `${BRAND.NAME} Web`, clientKind: "web" } },
          // Downloading and installing a build can take minutes.
          { timeoutMs: MACHINE_UPDATE_TIMEOUT_MS, onAccepted: () => { accepted = true; } },
        );
      } catch (error) {
        const lost = accepted && target && error instanceof AdeSyncError && LOST_ANSWER_ERROR_CODES.has(error.code);
        if (!lost) throw error;
        // Waits for the machine to come back on `target`, like a sent update.
        return {
          ok: true,
          updateApplied: true,
          currentVersion: null,
          targetVersion: target,
          pendingVersion: target,
          steps: [],
          message: "Lost touch with that machine while it updated — checking when it's back.",
        };
      }
      // A machine's answer crosses versions: check the one field every reader needs.
      if (!result || typeof result !== "object" || typeof (result as { ok?: unknown }).ok !== "boolean") {
        throw new Error("That machine's answer to Update couldn't be read.");
      }
      return result as RemoteRuntimeUpdateAndRestartResult;
    },
    // Never rejects: a machine that cannot answer is "unknown".
    async getUpdateImpact(targetId: string): Promise<UpdateImpact> {
      const client = manager.getClient(targetId);
      if (!client || !clientSupportsAction(client, MACHINE_UPDATE_IMPACT_ACTION)) return UNKNOWN_UPDATE_IMPACT;
      try {
        const impact = parseRuntimeUpdateImpact(
          await client.sendCommand(MACHINE_UPDATE_IMPACT_ACTION, {}, { timeoutMs: MACHINE_UPDATE_IMPACT_TIMEOUT_MS }),
        );
        return impact ? { ...impact, checked: true } : UNKNOWN_UPDATE_IMPACT;
      } catch {
        return UNKNOWN_UPDATE_IMPACT;
      }
    },
    // A web tab reaches a machine through the relay, never over SSH, so there
    // is no host key to confirm before Connect.
    async getSshHostKeyTrust(_targetId: string) {
      return { state: "trusted" as const };
    },
    async connect(targetId: string) {
      await manager.connectEnvironment(targetId);
      const connection = getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId);
      if (!connection) throw new Error("The machine connection disappeared.");
      return {
        target: connection.target,
        arch: "web",
        version: null,
        route: connection.route,
        capabilities: connection.capabilities,
        projects: connection.projects,
      };
    },
    async listProjects(targetId: string) {
      await manager.connectEnvironment(targetId);
      return getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId)?.projects ?? [];
    },
    openProject: (
      targetId: string,
      projectId: string,
      adeCloud?: OpenProjectBinding | null,
      options?: { frontOnFailure?: OpenProjectBinding | null },
    ) => openProject(targetId, projectId, adeCloud, options),
    failedFront: (): FailedFrontSummary | null => failedFrontView,
    onFailedFrontChanged(listener: (front: FailedFrontSummary | null) => void): () => void {
      failedFrontListeners.add(listener);
      return () => failedFrontListeners.delete(listener);
    },
    async disconnect(targetId: string) {
      // The person's Disconnect: a repository tab that opens later leaves it off.
      forgetDesiredPtyDataSubscriptionsForTarget(targetId);
      cancelPendingOpen(targetId);
      await manager.disconnectByUser(targetId);
      return { disconnected: true };
    },
    async removeTarget(targetId: string) {
      await forgetEnvironment(targetId);
      return { removed: true };
    },
  };

  /**
   * Members the federation answers itself rather than forwarding to a machine's
   * adapter, consulted by `dynamicMember` before it reads the adapter.
   *
   * Everything NOT listed here must still resolve against the adapter that is
   * actually displayed. An earlier version spread the fallback adapter into
   * these objects, which froze the rest onto `fallbackClient` — the manager's
   * primaryClient, handed to the first machine that connects — so every
   * non-overridden call (`project.openRepo`, which switches a project, among
   * them) executed against that machine no matter which tab was in front.
   */
  // A personal-chat call that names its machine goes to that machine's chats
  // adapter, so the Chats rail lists and acts on every connected machine at
  // once. One that does not follows the displayed surface.
  const personalChatsFor = (target: PersonalChatMachineTarget | null | undefined): Window["ade"]["personalChats"] => {
    const machineId = typeof target?.machineId === "string" ? target.machineId.trim() : "";
    return (machineId ? adapterForChats(machineId) : currentAdapter).ade.personalChats;
  };
  const personalChatsOverrides = {
    async call(request: PersonalChatCallArgs, target?: PersonalChatMachineTarget | null) {
      return await personalChatsFor(target).call(request);
    },
    async streamEvents(request?: PersonalChatStreamEventsArgs, target?: PersonalChatMachineTarget | null) {
      return await personalChatsFor(target).streamEvents(request);
    },
  };

  // Connect on an account machine in the Connections panel. The desktop pairs
  // through its brain; this tab pairs through its own session manager, the
  // same path a machine link or a project row takes. A machine this tab
  // already has a pairing for reconnects with it instead of pairing again.
  const accountOverrides = {
    async pairMachine(machineKey: string): Promise<AdeAccountMachinePairResult> {
      const machine = accountClient.getSnapshot().machines.find((entry) => entry.machineKey === machineKey);
      if (!machine) throw new Error("This machine is no longer on your account. Refresh the list, then try again.");
      const session = await manager.connectAccountMachine(machine);
      return {
        targetId: session.targetId,
        machineKey,
        deviceId: machine.deviceId ?? session.environment.hostDeviceId,
        name: machine.customName?.trim() || machine.name?.trim() || session.environment.machineName || "This machine",
      };
    },
  };

  // Contract C2 (`shared/machineAddress.ts`) for this tab: any machine of the
  // account by its key. A machine this tab never paired with is paired
  // through the account, the same path Connect takes. It never moves the
  // machine on screen; `background` (a repository tab opening) also skips a
  // machine the person disconnected and never parks another one for room.
  const SERVER_COMPUTERS_CACHE_TTL_MS = 5_000;
  let cachedServerComputers: {
    computers: CloudInstance[];
    fetchedAtMs: number;
    writeEpoch: number;
    userId: string | null;
  } | null = null;
  let inFlightServerComputers: {
    promise: Promise<CloudInstance[] | null>;
    writeEpoch: number;
    userId: string | null;
  } | null = null;
  let bootstrapSeedConsumedKey: string | null = null;
  const serverComputersEpoch = (): number =>
    (accountClient.cloudWriteEpochValue?.() ?? 0) + getSharedCloudWriteEpoch();
  const invalidateServerComputers = (): void => {
    cachedServerComputers = null;
    bumpSharedCloudWriteEpoch();
    accountClient.noteCloudWrite?.();
    bootstrapSeedConsumedKey = `${accountClient.getSnapshot().userId ?? ""}:${serverComputersEpoch()}`;
  };
  const listServerComputers = async (options?: { forceRefresh?: boolean }): Promise<CloudInstance[] | null> => {
    const userId = accountClient.getSnapshot().userId ?? null;
    const writeEpoch = serverComputersEpoch();
    const seedKey = `${userId ?? ""}:${writeEpoch}`;
    if (!options?.forceRefresh) {
      if (
        cachedServerComputers
        && cachedServerComputers.writeEpoch === writeEpoch
        && cachedServerComputers.userId === userId
        && Date.now() - cachedServerComputers.fetchedAtMs < SERVER_COMPUTERS_CACHE_TTL_MS
      ) {
        return cachedServerComputers.computers;
      }
      if (bootstrapSeedConsumedKey !== seedKey) {
        bootstrapSeedConsumedKey = seedKey;
        const seeded = accountClient.peekBootstrapCloudInstances?.() ?? null;
        if (seeded && Date.now() - seeded.atMs < SERVER_COMPUTERS_CACHE_TTL_MS) {
          cachedServerComputers = {
            computers: seeded.instances,
            fetchedAtMs: seeded.atMs,
            writeEpoch,
            userId,
          };
          return seeded.instances;
        }
      }
      if (
        inFlightServerComputers
        && inFlightServerComputers.writeEpoch === writeEpoch
        && inFlightServerComputers.userId === userId
      ) {
        return await inFlightServerComputers.promise;
      }
    }
    // Once a live server query starts (including `forceRefresh`), never fall
    // back to the startup bootstrap snapshot for this `(userId, writeEpoch)`.
    bootstrapSeedConsumedKey = seedKey;
    const api = webAccountCloudApi(accountClient);
    if (!api) return null;
    const request = api.listComputers().then((computers) => {
      if (
        serverComputersEpoch() === writeEpoch
        && (accountClient.getSnapshot().userId ?? null) === userId
      ) {
        cachedServerComputers = {
          computers,
          fetchedAtMs: Date.now(),
          writeEpoch,
          userId,
        };
      }
      return computers;
    }).catch((error: unknown) => {
      console.warn("[ade-web] cloud computers list failed", error);
      return null;
    });
    const flight = { promise: request, writeEpoch, userId };
    if (!options?.forceRefresh) inFlightServerComputers = flight;
    try {
      return await request;
    } finally {
      if (inFlightServerComputers === flight) inFlightServerComputers = null;
    }
  };
  /** The account server's ADE Cloud computer with this machine key, or null (none, or no answer). */
  const serverComputerOf = async (machineKey: string, options?: { forceRefresh?: boolean }) => {
    const computers = await listServerComputers(options);
    return computers?.find((entry) => sameMachineKey(entry.metadata?.ade_machine_key ?? "", machineKey)) ?? null;
  };
  const isSleepingServerComputer = (computer: { status: string }) => /^(sleeping|stopped|asleep)$/i.test(computer.status);
  /** That computer, when the server says it is asleep or stopped. */
  const sleepingServerComputer = async (machineKey: string) => {
    const computer = await serverComputerOf(machineKey);
    return computer && isSleepingServerComputer(computer) ? computer : null;
  };
  const accountMachineFor = (machineKey: string): AdeAccountMachine | null =>
    accountClient.getSnapshot().machines.find((entry) => sameMachineKey(entry.machineKey, machineKey)) ?? null;
  const machineDisplayName = (machine: AdeAccountMachine, fallback?: string | null): string =>
    machine.customName?.trim() || machine.name?.trim() || fallback?.trim() || "your computer";
  const machinesOverrides = {
    async connect(machineKey: string, options?: MachineConnectOptions): Promise<MachineConnectResult> {
      const key = typeof machineKey === "string" ? machineKey.trim() : "";
      if (!key) return { ok: false, reason: "invalid", machineKey: "", message: `${BRAND.NAME} needs to know which computer to reach.` };
      let listed = accountMachineFor(key);
      if (!listed) {
        await accountClient.loadMachines().catch(() => undefined);
        listed = accountMachineFor(key);
      }
      if (!listed) {
        return { ok: false, reason: "not_in_account", machineKey: key, message: `That computer is no longer on your ${BRAND.NAME} account.` };
      }
      const saved = manager.findAccountMachineEnvironment(listed);
      // A person's connect (a click, a send) while the saved connection is
      // down or coming back: the account list may not say yet that the
      // computer went to sleep, and then it would only be dialed. Read it once.
      const personConnect = options?.background !== true && options?.connect !== false;
      const forceWakeCheck = personConnect && options?.forceWakeCheck === true;
      if (personConnect && saved
        && (forceWakeCheck || manager.getClient(saved.envId)?.getStatus().state !== "connected")) {
        await accountClient.loadMachines().catch(() => undefined);
      }
      const machine = accountMachineFor(key) ?? listed;
      if (options?.connect === false) {
        // This tab saves a pairing only by connecting; a save-only call
        // answers with what it has.
        return saved
          ? { ok: true, address: { kind: "remote", machineKey: key, targetId: saved.envId, name: machineDisplayName(machine, saved.machineName) } }
          : { ok: false, reason: "unreachable", machineKey: key, message: `${machineDisplayName(machine)} is not connected to this browser yet.` };
      }
      const background = options?.background === true;
      // A person's connect to a resting ADE Cloud computer wakes it first,
      // through a connected computer (this browser has no cloud credential),
      // then dials until it answers. A background connect never wakes one.
      const presence = resolveMachinePresence({
        connected: false,
        online: machine.online,
        sleepState: machine.sleepState,
        sleepStateAt: machine.sleepStateAt,
        lastSeenAt: machine.lastSeenAt,
      });
      // A sleep announcement older than the window reads "offline", but an
      // ADE Cloud computer can sleep for days with no heartbeat: its last word
      // was that it went to sleep, so a person's connect still wakes it.
      // The provider's own idle sleep says nothing to the account: an ADE
      // Cloud computer that reads offline is asked about on the account server.
      // So is one that still reads online with no connection here: the account
      // keeps it "online" for minutes after it went to sleep, and a dial alone
      // would wait out its timeout. A person's connect asks too while this page
      // has read no ADE Cloud computer yet.
      const liveHere = saved != null && manager.getClient(saved.envId)?.getStatus().state === "connected";
      const askServer = forceWakeCheck || (machine.sleepState !== "asleep" && (
        (!background && presence === "offline")
        || (presence === "online" && !liveHere
          && (isAdeCloudComputer({ machineKey: key }) || (!background && !adeCloudLaneIndexKnown())))
      ));
      const askedComputer = askServer ? await serverComputerOf(key, { forceRefresh: forceWakeCheck }) : null;
      const serverComputer = askedComputer && isSleepingServerComputer(askedComputer) ? askedComputer : null;
      // A background connect never wakes one: it stops here instead of dialing.
      if (background && serverComputer) {
        return { ok: false, reason: "unreachable", machineKey: key, message: `${machineDisplayName(machine)} is asleep.` };
      }
      const asleep = !background && (
        presence === "asleep"
        || (presence === "offline" && machine.sleepState === "asleep")
        || serverComputer != null
        || (forceWakeCheck && askedComputer != null && askedComputer.status.toLowerCase() === "stopping")
      );
      // "Asleep" is also how an ordinary computer with a recent heartbeat
      // reads, and this browser cannot tell the two apart here: a wake that
      // fails still tries the saved connection once, and says why only when
      // that fails too.
      // One already on its way up (an earlier press, another device) is only waited for.
      let woke = !background && askedComputer != null && cloudComputerComingUp(askedComputer);
      let wakeFailure: string | null = null;
      // The click clears the person's earlier Disconnect now, not at the
      // first dial: a Disconnect pressed during the wake or the wait is then newer.
      if (saved && (asleep || woke)) manager.acceptUserConnect(saved.envId);
      if (asleep) {
        try {
          await wakeWebCloudMachine({
            snapshot: manager.getSnapshot(),
            getClient: (targetId) => manager.getClient(targetId),
            machineKey: key,
            wakeThroughServer: async (machineKey) => {
              const api = webAccountCloudApi(accountClient);
              const computer = serverComputer ?? await serverComputerOf(machineKey);
              if (!api || !computer) return false;
              await api.wake(computer.id);
              return true;
            },
          });
          invalidateServerComputers();
          woke = true;
        } catch (error) {
          // The start's answer can be lost while the computer comes up all the same.
          invalidateServerComputers();
          const after = await serverComputerOf(key, { forceRefresh: true });
          woke = after != null && cloudComputerComingUp(after);
          if (!woke) wakeFailure = error instanceof Error ? error.message : String(error);
        }
      }
      const connectOnce = () => manager.connectAccountMachine(machine, { activate: false, background });
      try {
        // A Disconnect pressed during the wake or the wait ends it: the next
        // dial would be a foreground connect, which clears that Disconnect.
        const disconnectedSince = () => {
          const environment = manager.findAccountMachineEnvironment(machine);
          return Boolean(environment && manager.getConnectionSnapshot().connections.some(
            (entry) => entry.target.id === environment.envId && entry.reconnectBlocked === "disconnected",
          ));
        };
        const isCloudMac = machine.platform === "darwin"
          || (askedComputer != null && isCloudMacInstanceId(askedComputer.id));
        // A failed wake still tries the saved connection once.
        const session = asleep || woke
          ? await dialWhileWaking(connectOnce, disconnectedSince, woke ? wokenMachineConnectWaitMs(isCloudMac) : 0)
          : await connectOnce();
        return {
          ok: true,
          address: {
            kind: "remote",
            machineKey: key,
            targetId: session.targetId,
            name: machineDisplayName(machine, session.environment.machineName),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Skipped on purpose (the person's Disconnect, or no room left in
        // this browser): nothing is wrong with the machine.
        if (error instanceof WebMachineConnectSkipped) {
          return { ok: false, reason: error.reason === "no_room" ? "no_room" : "declined", machineKey: key, message };
        }
        if (wakeFailure) {
          return { ok: false, reason: "unreachable", machineKey: key, message: `${BRAND.NAME} couldn't wake ${machineDisplayName(machine)}: ${wakeFailure}` };
        }
        return {
          ok: false,
          reason: "unreachable",
          machineKey: key,
          message: woke
            ? `${machineDisplayName(machine)} hasn't answered yet. ${WOKEN_MACHINE_STILL_STARTING}`
            : `${BRAND.NAME} couldn't reach ${machineDisplayName(machine)}: ${message}`,
        };
      }
    },
    async addressFor(machineKey: string): Promise<MachineAddress | null> {
      const key = typeof machineKey === "string" ? machineKey.trim() : "";
      const machine = key ? accountMachineFor(key) : null;
      const saved = machine ? manager.findAccountMachineEnvironment(machine) : null;
      return machine && saved
        ? { kind: "remote", machineKey: key, targetId: saved.envId, name: machineDisplayName(machine, saved.machineName) }
        : null;
    },
  };

  /**
   * A woken cloud computer answers within a minute or two: dial again for
   * `waitMs`, unless the person disconnected it (`cancelled`), which is
   * checked before every dial, the first one too.
   */
  const dialWhileWaking = async <T,>(attempt: () => Promise<T>, cancelled: () => boolean, waitMs: number): Promise<T> => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (cancelled()) throw new WebMachineConnectSkipped("user_disconnected");
      try {
        return await attempt();
      } catch (error) {
        if (error instanceof WebMachineConnectSkipped || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, WOKEN_CONNECT_RETRY_MS));
      }
    }
  };

  // ADE with no computer: the account's reads and the chat message queue, with
  // this browser's own account token. No computer is asked, and none wakes
  // except through the server's queue.
  const cloudApiOrThrow = () => {
    const api = webAccountCloudApi(accountClient);
    if (!api) throw markExpected(new Error(`Sign in to ${BRAND.NAME} to use ${BRAND.CLOUD_NAME}.`), "user");
    return api;
  };
  const adeCloudOverrides: AdeCloudBridge = {
    chatMessages: async ({ machineKey, chatId }) => await cloudApiOrThrow().chatMessages(machineKey, chatId),
    cancelChatMessage: async ({ machineKey, chatId, messageId }) => {
      try {
        return { ok: true, result: await cloudApiOrThrow().cancelChatMessage(machineKey, chatId, messageId) };
      } catch (error) {
        if (error instanceof CloudApiError) return { ok: false, code: error.code, status: error.status, message: error.message };
        throw error;
      }
    },
    projectOverview: async ({ origin }) => {
      const api = webAccountCloudApi(accountClient);
      return api ? await api.projectOverview(origin) : null;
    },
    savedSessions: async (args) => {
      const api = webAccountCloudApi(accountClient);
      return api ? await api.savedSessions(args) : null;
    },
    accountCall: ((call) => runAdeCloudAccountCall(webAccountCloudApi(accountClient), call)) as AdeCloudAccountCallFn,
  };
  // The desktop's `cloud.sendChatMessage` and `cloud.serverLaunchStatus`
  // (`registerCloudIpc.ts`), the same answers from this browser.
  const cloudQueueOverrides = {
    async sendChatMessage(request: CloudChatSendRequest): Promise<CloudChatSendAnswer> {
      // The same checks as the desktop's IPC handler.
      const field = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value : null);
      const machineKey = field(request?.machineKey, 256)?.trim() ?? null;
      const chatId = field(request?.chatId, 256)?.trim() ?? null;
      const messageId = typeof request?.messageId === "string" && CLOUD_CHAT_MESSAGE_ID_PATTERN.test(request.messageId) ? request.messageId : null;
      const text = field(request?.text, CLOUD_CHAT_MESSAGE_MAX_CHARS);
      if (!machineKey || !chatId || !messageId || !text) {
        throw markExpected(new Error("A message needs its chat and some text."), "user");
      }
      const provider = field(request.provider, 64);
      const modelId = field(request.modelId, 256);
      const settings = cloudChatMessageSettingsOf(request.settings);
      const size = cloudSizeIdOf(request.sizeId);
      try {
        const api = cloudApiOrThrow();
        const result = await api.sendChatMessage(machineKey, chatId, {
          messageId,
          text,
          ...(provider ? { provider } : {}),
          ...(modelId ? { modelId } : {}),
          ...(settings ? { settings } : {}),
          ...(size ? cloudSizeRequest(size) : {}),
        });
        const dropped = await droppedControlsAnswer(api, { machineKey, chatId, messageId, settings }, result, (event, meta) => console.warn(`[cloud] ${event}`, meta));
        if (dropped) return dropped;
        return { state: "sent", messageId: result.message.messageId, wake: { state: result.wake.state, launchId: result.wake.launchId ?? null } };
      } catch (error) {
        if (error instanceof CloudApiError) {
          // No queue on this server, or a computer that can't drain it: the caller wakes, then sends.
          if ((error.status === 404 && error.code === "not_found") || error.code === "update_needed") return { state: "unsupported" };
          if (isCloudRefusalCode(error.code) || error.status === 400 || error.status === 409 || error.status === 429) {
            return { state: "refused", code: error.code || null, message: error.message };
          }
        }
        throw error;
      }
    },
    async serverLaunchStatus(launchId: string) {
      const id = typeof launchId === "string" ? launchId.trim() : "";
      if (!id || id.length > 64) return null;
      try {
        return await cloudApiOrThrow().launchStatus(id);
      } catch (error) {
        if (error instanceof CloudApiError && error.status === 404) return null;
        throw error;
      }
    },
  };

  // DAEX Scouts: one registry for the whole tab (account data, not a machine's),
  // and every call to the machine its target names, through this tab's
  // connections, a cloud computer's wake, or the account's queue (`bots.ts`).
  const botTargetKey = (targetId: string): string | null =>
    getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId)?.target.pairedMachine?.machineKey ?? null;
  const botSavedTargetId = (machineId: string): string | null => {
    if (manager.listEnvironments().some((environment) => environment.envId === machineId)) return machineId;
    const machine = accountMachineFor(machineId)
      ?? accountClient.getSnapshot().machines.find((entry) => entry.deviceId?.trim() === machineId)
      ?? null;
    return machine ? manager.findAccountMachineEnvironment(machine)?.envId ?? null : null;
  };
  const connectedClient = (targetId: string): AdeSyncClient | null => {
    const client = manager.getClient(targetId);
    return client?.getStatus().state === "connected" ? client : null;
  };
  const webBots = createWebBots(
    {
      settings: createAccountSettingsNamespace(undefined, accountClient),
      signedIn: () => browserAccountIsSignedIn(accountClient.getSnapshot().state),
    },
    {
      savedTargetId: botSavedTargetId,
      targetName: (targetId) =>
        getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId)?.target.name?.trim() || null,
      isConnected: (targetId) => manager.getClient(targetId)?.getStatus().state === "connected",
      machineKeyOf: botTargetKey,
      // A cloud home only: a person's connect wakes it and dials until it answers.
      connect: async (targetId) => {
        const machineKey = botTargetKey(targetId);
        if (!machineKey) {
          await manager.connectEnvironment(targetId, { activate: false });
          return;
        }
        const result = await machinesOverrides.connect(machineKey);
        if (!result.ok) throw markExpected(new Error(result.message), "network");
      },
      callRemote: async (targetId, params, options) => {
        // A saved machine this tab has not dialed yet: a background dial, never
        // undoing the person's Disconnect. One that does not answer is off.
        if (manager.getClient(targetId)?.getStatus().state !== "connected") {
          await manager.connectEnvironment(targetId, { activate: false, background: true });
        }
        const client = manager.getClient(targetId);
        if (!client) throw markExpected(new Error("The machine is not connected."), "network");
        if (!clientSupportsAction(client, "bots.call")) {
          const name = getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId)?.target.name?.trim() || "that computer";
          throw new AdeExpectedError(`${BRAND.NAME} on ${name} is too old for ${BRAND.BOTS_NAME}. Update it, then try again.`, "environment");
        }
        return await client.sendCommand("bots.call", params, {
          projectId: null,
          ...(typeof options?.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {}),
        });
      },
      // `bots.adoptChat`: only a machine this tab already reaches (the chat is on it); an older one says so.
      callRemoteMethod: async (targetId, method, params, options) => {
        const client = manager.getClient(targetId);
        if (!client || client.getStatus().state !== "connected") throw markExpected(new Error("The machine is not connected."), "network");
        if (method !== "bots.adoptChat" || !clientSupportsAction(client, method)) {
          const name = getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId)?.target.name?.trim() || "that computer";
          throw new AdeExpectedError(`${BRAND.NAME} on ${name} is too old to make a chat a ${BRAND.BOT_NOUN}. Update it, then try again.`, "environment");
        }
        return await client.sendCommand(method, params, {
          projectId: null,
          ...(typeof options?.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {}),
        });
      },
      pairMachineKey: async (machineKey) => {
        const result = await machinesOverrides.connect(machineKey);
        return result.ok && result.address.kind === "remote" ? result.address.targetId : null;
      },
      queueCloudSend: (args) => cloudQueueOverrides.sendChatMessage(args),
    },
    {
      // The scout's home when this tab is connected to it and its DAEX serves scouts; never a dial.
      clientFor: (target) => {
        const machineId = typeof target?.machineId === "string" ? target.machineId.trim() : "";
        const targetId = machineId && machineId !== THIS_MACHINE_ID ? botSavedTargetId(machineId) : null;
        const client = targetId ? connectedClient(targetId) : null;
        return client && clientSupportsAction(client, "bots.call") ? client : null;
      },
      clients: () => getConnectionSnapshot().connections
        .map((entry) => connectedClient(entry.target.id))
        .filter((client): client is AdeSyncClient => client != null),
      onClientsChanged: (cb) => manager.subscribe(() => cb()),
    },
  );
  const botsOverrides = webBots.namespace;

  /** A member of the adapter a call is pinned to, past this file's own answer for it. */
  const machineMember = <T>(namespace: string, member: string): T => dynamicMember([namespace, member], { machine: true }) as T;
  const machineNamespace = <T extends object>(namespace: string): T => new Proxy({} as T, {
    get: (_target, member) => typeof member === "string" ? machineMember(namespace, member) : undefined,
  });
  const cloudChatLaunches = createCloudChatLaunches({
    cloud: () => (browserAccountIsSignedIn(accountClient.getSnapshot().state) ? webAccountCloudApi(accountClient) : null),
    computers: () => listServerComputers({ forceRefresh: true }),
    connect: async (machineKey, options) => {
      // A computer that just joined isn't in the list this page read yet.
      if (!accountMachineFor(machineKey)) await accountClient.loadMachines().catch(() => undefined);
      const result = await machinesOverrides.connect(machineKey, options);
      if (result.ok && result.address.kind === "remote") return result.address.targetId;
      if (!result.ok && !options.background) {
        throw markExpected(new Error(result.message), "network");
      }
      return null;
    },
    projectOn: async (targetId, projectOrigin) => {
      const accountProjects = readAccountProjectList().projects;
      const accountProjectMatchesOrigin = (accountProjectId: string | null | undefined): boolean => {
        if (!accountProjectId) return false;
        const entry = accountProjects.find((item) => item.id === accountProjectId);
        return entry ? accountProjectOrigins(entry).some((origin) => sameRepositoryNow(origin, projectOrigin)) : false;
      };
      const find = (projects: readonly SyncMobileProjectSummary[] | undefined) => {
        const available = (projects ?? []).filter((project) => project.isAvailable);
        const byOrigin = available.find((project) =>
          sameRepositoryNow(normalizeGitRemoteIdentity(gitOriginUrl(project)), projectOrigin));
        if (byOrigin) return byOrigin;
        const byAccountProject = available.find((project) => accountProjectMatchesOrigin(project.accountProjectId));
        if (byAccountProject) return byAccountProject;
        // Dedicated cloud computer with a single hosted/unindexed checkout:
        // match it only when its origin isn't known to conflict with `projectOrigin`.
        if (available.length === 1) {
          const only = available[0]!;
          const onlyOrigin = normalizeGitRemoteIdentity(gitOriginUrl(only));
          if (!onlyOrigin && !only.accountProjectId) return only;
        }
        return undefined;
      };
      const cached = find(manager.getSession(targetId)?.projects);
      if (cached) return bindingOfProject(targetId, cached);
      const client = routableClientFor(targetId);
      if (!client) {
        // Throw so `cloudChatLaunchHost.bind()` clears the stale `targetId` and
        // reconnects instead of silently stalling until the 10-minute timeout.
        throw markExpected(new Error("Cloud computer disconnected before project catalog refreshed."), "network");
      }
      const refreshed = find((await client.refreshProjectCatalog()).projects);
      return refreshed ? bindingOfProject(targetId, refreshed) : null;
    },
    brain: machineNamespace<Window["ade"]["chatLaunch"]>("chatLaunch"),
    readImage: (path, pin) => machineMember<Window["ade"]["agentChat"]["getImageDataUrl"]>("agentChat", "getImageDataUrl")(path, pin),
    stageFile: async ({ bytes, filename, contentType }, pin) => {
      const chat = machineNamespace<Window["ade"]["agentChat"]>("agentChat");
      const { mode } = await chat.getAttachmentStagingMode(pin);
      return mode === "chunked" && chat.stageBrowserAttachment
        ? await chat.stageBrowserAttachment({ file: new File([bytes], filename, { type: contentType }), filename }, pin)
        : await chat.saveTempAttachment({ data: bytesToBase64(bytes), filename }, pin);
    },
    onStarted: () => captureWebPreConnectStep("cloud_started", accountClient.getSnapshot().userId ?? null),
    onChatOpened: captureCloudChatAutoOpened,
    onComputersChanged: () => {
      invalidateServerComputers();
      void import("../../components/remoteTargets/useCloudMachines")
        .then((module) => module.refreshCloudMachines())
        .catch(() => undefined);
    },
  });
  const sessionClearDispose = accountClient.onSessionCleared?.(() => {
    desiredPtyDataSubscriptions.clear();
    cancelPendingOpen(undefined, { preserveReplaced: false });
    ++accountSessions;
    cloudChatLaunches.reset();
  });

  const OVERRIDES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    chatLaunch: cloudChatLaunches.chatLaunch as unknown as Readonly<Record<string, unknown>>,
    bots: botsOverrides as unknown as Readonly<Record<string, unknown>>,
    adeCloud: adeCloudOverrides,
    cloud: cloudQueueOverrides,
    account: accountOverrides,
    machines: machinesOverrides,
    app: appOverrides,
    // This browser ends it, also while the computer is away.
    cto: { cancelLinearOAuth: cancelLinearSignIn },
    personalChats: personalChatsOverrides,
    analytics: { surveys: webSurveys(accountClient) },
    githubDirect: {
      createProjectRepository: (input: WebCreateGithubRepoInput) => {
        const direct = fallbackAdapter.ade.githubDirect;
        if (typeof direct?.createProjectRepository !== "function") {
          return Promise.reject(new Error("Creating a GitHub repository requires updating DAEX."));
        }
        return direct.createProjectRepository(input);
      },
    },
    accountProjects: { list: () => accountClient.readAccountProjects() },
    projects: {
      ...copyOperations(async <T>(method: string, args: object, id?: string | null) => {
        const target = id || activeBinding?.targetId;
        const client = target && manager.getClient(target);
        if (!client) throw new Error("Connect to this computer and try again.");
        return await client.sendCommand(method, { ...args }, { projectId: null }) as T;
      }),
    },
    project: projectOverrides,
    remoteRuntime: remoteRuntimeOverrides,
  };

  const bindingFromArgs = (args: unknown[]): RemoteBinding | null => {
    for (let index = args.length - 1; index >= 0; index -= 1) {
      const candidate = args[index];
      if (!candidate || typeof candidate !== "object") continue;
      const binding = candidate as Partial<RemoteBinding>;
      if (
        binding.kind === "remote"
        && typeof binding.key === "string"
        && typeof binding.targetId === "string"
        && typeof binding.projectId === "string"
      ) {
        return binding as RemoteBinding;
      }
    }
    return null;
  };

  const namespaceProxyCache = new Map<string, unknown>();
  const dynamicMember = (path: PropertyKey[], options?: { machine?: boolean }): unknown => {
    // Overrides win over the displayed adapter, and are never cached as proxies
    // — they are already the final value.
    if (path.length === 2 && options?.machine !== true) {
      const overrides = OVERRIDES[String(path[0])];
      if (overrides && Object.prototype.hasOwnProperty.call(overrides, path[1] as string)) {
        return overrides[path[1] as string];
      }
    }
    const cacheKey = path.map(String).join(".");
    const cached = namespaceProxyCache.get(cacheKey);
    if (cached) return cached;
    // An override namespace must resolve to a namespace proxy even if the
    // displayed adapter happens not to expose it — that is how its overridden
    // members stay reachable.
    const isOverrideNamespace = path.length === 1 && OVERRIDES[String(path[0])] != null;
    const current = isOverrideNamespace ? {} : readPath(currentAdapter, path).value;
    if (typeof current === "function") {
      const callDynamic = (...args: unknown[]): unknown => {
        const pinned = bindingFromArgs(args);
        let pinnedAdapter: AdeWebAdapter | null = null;
        if (pinned) {
          if (!isAccountAnsweredPin(pinned) && isPtySetDataSubscriptions(path)) {
            const ptyIds = extractPtyIds(args[0]);
            const version = ++ptyDataSubVersion;
            const sessionAtStart = accountSessions;
            const desiredEntry: DesiredPtyDataSubscription = {
              binding: pinned,
              ptyIds,
              version,
              appliedVersion: 0,
              appliedAdapter: null,
              appliedSeq: 0,
            };
            desiredPtyDataSubscriptions.set(pinned.key, desiredEntry);
            const runLatestPtySubscription = async (): Promise<unknown> => {
              while (pendingFront != null && pinned.targetId === pendingFront.binding.targetId) {
                const pf = pendingFront;
                await pf.settled;
                if (accountSessions !== sessionAtStart) throw supersededSwitchError();
                const latest = desiredPtyDataSubscriptions.get(pinned.key);
                if (!latest || latest.version !== version) return undefined;
                if (pinned.key === pf.binding.key && pf.seq !== openSeq) throw supersededSwitchError();
                if (failedFront?.binding.key === pinned.key) {
                  throw markExpected(new Error(failedFront.message), "network");
                }
              }
              if (accountSessions !== sessionAtStart) throw supersededSwitchError();
              const latest = desiredPtyDataSubscriptions.get(pinned.key);
              if (!latest || latest.version !== version) return undefined;
              if (failedFront?.binding.key === pinned.key) {
                throw markExpected(new Error(failedFront.message), "network");
              }
              if (!routableClientFor(pinned.targetId)) {
                const notConnected = () => markExpected(new Error("The machine is not connected."), "network");
                try {
                  await manager.connectEnvironment(pinned.targetId, { activate: false, background: true });
                } catch (error) {
                  throw error instanceof WebMachineConnectSkipped ? notConnected() : error;
                }
                if (accountSessions !== sessionAtStart) throw supersededSwitchError();
                const afterConnect = desiredPtyDataSubscriptions.get(pinned.key);
                if (!afterConnect || afterConnect.version !== version) return undefined;
                if (!routableClientFor(pinned.targetId)) throw notConnected();
              }
              const targetAdapter = adapterForBinding(pinned);
              const currentDesired = desiredPtyDataSubscriptions.get(pinned.key);
              if (!currentDesired || currentDesired.version !== version) return undefined;
              if (
                currentDesired.appliedVersion === version
                && currentDesired.appliedAdapter === targetAdapter
                && currentDesired.appliedSeq === openSeq
              ) {
                return undefined;
              }
              const { parent, value } = readPath(targetAdapter, path);
              if (typeof value !== "function") return value;
              const nextArgs = args.length > 0 && args[0] && typeof args[0] === "object"
                ? [{ ...(args[0] as Record<string, unknown>), ptyIds: [...currentDesired.ptyIds] }, ...args.slice(1)]
                : [{ ptyIds: [...currentDesired.ptyIds] }, pinned];
              const appliedSeq = openSeq;
              currentDesired.appliedVersion = version;
              currentDesired.appliedAdapter = targetAdapter;
              currentDesired.appliedSeq = appliedSeq;
              try {
                const res = await Reflect.apply(value, parent, nextArgs);
                if (currentDesired.ptyIds.length === 0 && desiredPtyDataSubscriptions.get(pinned.key)?.version === version) {
                  desiredPtyDataSubscriptions.delete(pinned.key);
                }
                return res;
              } catch (error) {
                const afterErr = desiredPtyDataSubscriptions.get(pinned.key);
                if (afterErr && afterErr.version === version && afterErr.appliedAdapter === targetAdapter && afterErr.appliedSeq === appliedSeq) {
                  afterErr.appliedVersion = 0;
                  afterErr.appliedAdapter = null;
                  afterErr.appliedSeq = 0;
                }
                throw error;
              }
            };
            return runLatestPtySubscription();
          }
          if (!isAccountAnsweredPin(pinned) && !isSubscriptionMember(path) && !isProjectIndependentMember(path)) {
            if (pendingFront != null && pinned.targetId === pendingFront.binding.targetId) {
              // Wait for the in-flight warm switch on this machine so commands
              // (including mid-switch chat sends) neither race the host handoff
              // nor get aborted by `advanceActiveProjectBoundary()`.
              const pf = pendingFront;
              const sessionAtStart = accountSessions;
              return pf.settled.then(() => {
                if (accountSessions !== sessionAtStart) {
                  return Promise.reject(supersededSwitchError());
                }
                if (pinned.key === pf.binding.key) {
                  if (pf.seq !== openSeq) {
                    return Promise.reject(supersededSwitchError());
                  }
                  if (failedFront?.binding.key === pf.binding.key) {
                    return Promise.reject(markExpected(new Error(failedFront.message), "network"));
                  }
                }
                return callDynamic(...args);
              });
            }
            if (failedFront?.binding.key === pinned.key) {
              return Promise.reject(markExpected(new Error(failedFront.message), "network"));
            }
          }
          if (!isAccountAnsweredPin(pinned) && !routableClientFor(pinned.targetId)) {
            // A pin names the machine the call is for (S14): a machine that is
            // saved but not connected (parked at the session limit, or never
            // dialed in this tab) is connected first, then the call runs on
            // it. A subscription cannot wait, so it starts the connect and
            // stays off until the caller subscribes again.
            // The connect is a background one. Every tab reads every
            // computer's lanes through pinned calls, so a read in flight
            // when a computer drops would otherwise dial it again at once:
            // undoing the person's Disconnect and parking another computer
            // for room, which the next read dials back. Neither happens
            // here; the call fails as "not connected" instead.
            const notConnected = () => markExpected(new Error("The machine is not connected."), "network");
            const sessionAtStart = accountSessions;
            const connectPinned = () => manager.connectEnvironment(pinned.targetId, { activate: false, background: true });
            if (isListenerMember(path)) {
              // It attaches when the machine's client arrives (see `pinnedSubscriptions`).
              void connectPinned().catch(() => undefined);
              return registerPinnedSubscription({ binding: pinned, path, args, detach: null, client: null });
            }
            if (isSubscriptionMember(path)) {
              console.warn("[ade-web] subscription skipped: its machine is connecting", path.join("."));
              return () => {};
            }
            return connectPinned().then(
              (): unknown => {
                if (accountSessions !== sessionAtStart) return Promise.reject(supersededSwitchError());
                return routableClientFor(pinned.targetId) ? callDynamic(...args) : Promise.reject(notConnected());
              },
              (error: unknown) => Promise.reject(error instanceof WebMachineConnectSkipped ? notConnected() : error),
            );
          }
          if (isListenerMember(path)) {
            return registerPinnedSubscription({ binding: pinned, path, args, detach: null, client: null });
          }
          try {
            pinnedAdapter = adapterForBinding(pinned);
          } catch (error) {
            // The machine went away between the check and the bind. Fail the
            // way every other call does, so a caller's `.catch` sees it and an
            // effect that subscribes does not throw into the error boundary.
            if (!isSubscriptionMember(path)) return Promise.reject(error);
            console.warn("[ade-web] subscription skipped: its machine is not connected", path.join("."));
            return () => {};
          }
        }
        const noComputerForKey = () => path[0] === APP_STORE_CONNECT && needsAnotherComputer(path, args) && connectedComputerId() == null
          ? Promise.reject(markExpected(new Error("App Store Connect needs one of your computers online."), "network"))
          : null;
        if (!pinnedAdapter && !isProjectIndependentMember(path)) {
          if (isSubscriptionMember(path)) {
            if (pendingFront != null || failedFront != null || hasUnconfirmedReplacementInFlight()) {
              // Keep project-scoped unpinned subscriptions detached while a warm
              // switch is in flight or failed; they attach automatically once
              // `setCurrentAdapter` commits the settled target adapter.
              return registerDurableSubscription({
                path,
                args,
                detach: null,
                adapter: null,
                needsResyncOnAttach: true,
              });
            }
          } else if (pendingFront != null) {
            const pf = pendingFront;
            const sessionAtStart = accountSessions;
            return pf.settled.then(() => {
              if (pf.seq !== openSeq || accountSessions !== sessionAtStart) {
                return Promise.reject(supersededSwitchError());
              }
              if (failedFront?.binding.key === pf.binding.key) {
                return Promise.reject(markExpected(new Error(failedFront.message), "network"));
              }
              if (activeBinding?.key !== pf.binding.key) {
                return Promise.reject(supersededSwitchError());
              }
              return callDynamic(...args);
            });
          } else if (failedFront != null) {
            return Promise.reject(markExpected(new Error(failedFront.message), "network"));
          } else if (hasUnconfirmedReplacementInFlight()) {
            const replacedFront = pendingOpen?.replaced ?? null;
            if (replacedFront?.failed) {
              return Promise.reject(markExpected(new Error(replacedFront.failed.message), "network"));
            }
            return Promise.reject(supersededSwitchError());
          }
        }
        if (!pinnedAdapter && !isSubscriptionMember(path) && accountWideReadWaitsForComputer(path, args)) {
          // Home reads these once as the page opens, which is before the
          // first computer has connected.
          const sessionAtStart = accountSessions;
          return waitForConnectedComputer(ACCOUNT_WIDE_READ_WAIT_MS).then(() => {
            if (accountSessions !== sessionAtStart) return Promise.reject(supersededSwitchError());
            const refused = noComputerForKey();
            if (refused) return refused;
            const { parent, value } = readPath(adapterForUnpinnedCall(path, args), path);
            return typeof value === "function" ? Reflect.apply(value, parent, args) : value;
          });
        }
        const refused = pinnedAdapter ? null : noComputerForKey();
        if (refused) return refused;
        const servingAdapter = pinnedAdapter ?? adapterForUnpinnedCall(path, args);
        const { parent, value } = readPath(servingAdapter, path);
        if (typeof value !== "function") return value;
        // Some adapter functions are themselves proxies so nested missing APIs
        // can keep resolving. Reflect.apply invokes the callable directly
        // without reading its potentially proxied `.apply` property.
        let result: unknown;
        try {
          result = Reflect.apply(value, parent, args);
        } catch (error) {
          // A subscription for a machine the browser has no path to. An
          // effect that subscribes must not throw into the error boundary and
          // take the page down; there are no live updates from that machine.
          if (!isSubscriptionMember(path) || !isWebRuntimePinUnroutableError(error)) throw error;
          console.warn("[ade-web] subscription skipped: its machine is not reachable", path.join("."));
          return () => {};
        }
        // A pinned call belongs to its binding for life. An unpinned one that
        // handed back an unsubscribe is a subscription on the *displayed*
        // project, so it has to follow the display across tab switches.
        if (pinned || !isSubscriptionMember(path) || typeof result !== "function") {
          return result;
        }
        return registerDurableSubscription({
          path,
          args,
          detach: result as () => void,
          adapter: servingAdapter,
        });
      };
      const dynamicFunction = new Proxy(callDynamic, {
        get(_target, property) {
          return dynamicMember([...path, property]);
        },
      });
      namespaceProxyCache.set(cacheKey, dynamicFunction);
      return dynamicFunction;
    }
    if (current && typeof current === "object") {
      const dynamicNamespace = new Proxy({}, {
        get(_target, property) {
          return dynamicMember([...path, property]);
        },
      });
      namespaceProxyCache.set(cacheKey, dynamicNamespace);
      return dynamicNamespace;
    }
    return current;
  };

  const hostCapabilities: WebHostCapabilities = {
    checkAction: (action, pin) => {
      if (pin && isAccountAnsweredPin(pin)) {
        return { supported: null, machineName: remotePinMachineName(pin) };
      }
      if (pin?.kind === "remote") {
        const client = manager.getClient(pin.targetId);
        const machineName = remotePinMachineName(pin) || client?.getStatus().hostName?.trim() || null;
        if (!client) return { supported: null, machineName };
        const descriptors = client.getCommandDescriptors();
        if (descriptors.length === 0) return { supported: null, machineName };
        return { supported: takenFromBrowser(descriptors.find((descriptor) => descriptor.action === action)), machineName };
      }
      const activeCapabilities = getWebHostCapabilities(currentAdapter.ade);
      return activeCapabilities
        ? activeCapabilities.checkAction(action, pin)
        : { supported: null, machineName: null };
    },
  };

  const surface = new Proxy({} as Window["ade"], {
    get: (_target, property) => {
      if (property === WEB_HOST_CAPABILITIES) return hostCapabilities;
      return dynamicMember([property]);
    },
  });

  /**
   * Re-point `currentAdapter` at the surface the workspace says is displayed.
   *
   * A machine's client is replaced on every reconnect, which disposes its
   * adapters and parks the display on `fallbackAdapter`. Nothing else moved it
   * back: the host-driven rebind below only fires when the *project* changes,
   * so a plain reconnect left the tab wired to `fallbackClient` — the first
   * machine that ever connected — for the rest of the session, with every
   * durable subscription re-attached to that machine's socket.
   */
  const restoreCurrentAdapterForDisplayedSurface = (): void => {
    try {
      if (pendingFront != null || failedFront != null || hasUnconfirmedReplacementInFlight()) return;
      if (workspace.activeSurface === "chats") {
        const targetId = workspace.selectedChatsTargetId;
        if (targetId && manager.getClient(targetId)) setCurrentAdapter(adapterForChats(targetId));
        return;
      }
      if (workspace.activeSurface !== "project" || !activeBinding) return;
      if (!isAccountAnsweredPin(activeBinding) && !manager.getClient(activeBinding.targetId)) return;
      const targetAdapter = adapterForBinding(activeBinding);
      setCurrentAdapter(targetAdapter);
      replayDesiredPtyDataSubscriptions(activeBinding, targetAdapter, openSeq);
    } catch {
      // The machine went away between the lookup and the bind; the next
      // snapshot retries.
    }
  };

  manager.setProtectedTargetId(activeBinding?.targetId ?? null);
  const invalidationDispose = manager.subscribeEnvironmentInvalidation(
    async (invalidation) => {
      if (!(await manager.forgetInvalidatedEnvironment(invalidation))) return;
      // A new pairing can arrive between manager cleanup and this continuation.
      const { targetId } = invalidation;
      if (manager.listEnvironments().some((entry) => entry.envId === targetId)) return;
      forgetBindings(targetId);
    },
  );
  managerDispose = manager.subscribe((snapshot) => {
    for (const [key, entry] of adaptersByBinding) {
      if (entry.accountAnswered || manager.getClient(entry.targetId) === entry.client) continue;
      entry.adapter.dispose();
      adapters.delete(entry.adapter);
      adaptersByBinding.delete(key);
      const desired = desiredPtyDataSubscriptions.get(key);
      if (desired && desired.appliedAdapter === entry.adapter) {
        desired.appliedVersion = 0;
        desired.appliedAdapter = null;
        desired.appliedSeq = 0;
      }
      if (currentAdapter === entry.adapter) setCurrentAdapter(fallbackAdapter);
    }
    // Covers both the reconnect that just replaced a client above and a later
    // snapshot in which a machine we were parked off of comes back.
    if (currentAdapter === fallbackAdapter) restoreCurrentAdapterForDisplayedSurface();
    // Replay desired PTY subscriptions onto newly replaced clients so visible
    // terminals on reconnected machines recover output automatically once their
    // new adapter's registry fills.
    for (const desired of desiredPtyDataSubscriptions.values()) {
      if (desired.ptyIds.length === 0) continue;
      if (pendingFront != null && desired.binding.targetId === pendingFront.binding.targetId) continue;
      if (failedFront?.binding.key === desired.binding.key) continue;
      if (isAccountAnsweredPin(desired.binding) || !routableClientFor(desired.binding.targetId)) continue;
      try {
        const targetAdapter = adapterForBinding(desired.binding);
        if (desired.appliedAdapter !== targetAdapter) {
          replayDesiredPtyDataSubscriptions(desired.binding, targetAdapter, openSeq);
        }
      } catch {
        // Machine went away before replay; the next snapshot retries.
      }
    }
    // A pinned feed follows its own machine's client: off while it is gone,
    // on again through the new client after a reconnect.
    for (const entry of pinnedSubscriptions) followPinnedSubscription(entry);
    // An account-wide subscription follows the computer that answers its
    // reads: the first one to connect, or a new client after a reconnect.
    for (const entry of durableSubscriptions) {
      if (isAccountWideMember(entry.path)) reattachDurableSubscription(entry);
    }
    const connectionSnapshot = getConnectionSnapshot();
    for (const listener of connectionListeners) listener(connectionSnapshot);
    if (workspace.activeSurface !== "project" || !activeBinding) return;
    // Mid-activation or while holding an unconfirmed/failed warm front, do not
    // let host snapshots overwrite the displayed binding or re-attach outgoing
    // subscriptions.
    if (activationsInFlight > 0 || pendingFront != null || failedFront != null || hasUnconfirmedReplacementInFlight()) return;
    const displayedBinding = activeBinding;
    // Look up only the displayed machine's own session. A host reports its own
    // active project; following any other machine's report would move a tab off
    // the machine it is bound to, which no host event is allowed to do.
    const session = snapshot.sessions.find(
      (entry) => entry.targetId === displayedBinding.targetId,
    );
    const nextProjectId = session?.activeProjectId;
    if (!session || !nextProjectId || nextProjectId === displayedBinding.projectId) return;
    const project = session.projects.find((entry) => entry.id === nextProjectId);
    if (!project || !manager.getClient(session.targetId)) return;
    const info = projectInfo(project);
    const binding: RemoteBinding = {
      kind: "remote",
      key: bindingKey(session.targetId, project.id),
      targetId: session.targetId,
      runtimeName: session.environment.machineName,
      hostname: session.environment.hostIdentity?.name,
      projectId: project.id,
      rootPath: info.rootPath,
      displayName: info.displayName,
      gitOriginUrl: gitOriginUrl(project),
      iconDataUrl: project.iconDataUrl ?? null,
    };
    setCurrentAdapter(adapterForBinding(binding));
    rememberBinding(binding);
    for (const listener of bindingListeners) listener(binding);
    for (const listener of projectListeners) listener(info);
  });

  const getDisplayedTargetId = (): string | null => {
    if (workspace.activeSurface === "hub") return null;
    for (const entry of adaptersByBinding.values()) {
      if (entry.adapter === currentAdapter) return entry.targetId;
    }
    return null;
  };

  return {
    ade: surface,
    getOpenBindings: () => workspace.openBindings.slice(),
    getActiveBinding: () => activeBinding,
    getDisplayedTargetId,
    getSelectedHubTargetId: () => workspace.selectedHubTargetId,
    setSelectedHubTargetId(targetId) {
      workspace = { ...workspace, selectedHubTargetId: targetId };
      persist();
    },
    activateHub(options) {
      // Welcome also synchronizes on every machine snapshot while already home.
      if (options?.passive && workspace.activeSurface === "hub") return;
      // The hub replaces an open still on its way, as a press of a tab does.
      cancelPendingOpen(undefined, { preserveReplaced: false });
      if (workspace.activeSurface === "hub") return;
      setCurrentAdapter(fallbackAdapter);
      workspace = { ...workspace, activeSurface: "hub" };
      persist();
    },
    getSelectedChatsTargetId: () => workspace.selectedChatsTargetId,
    captureNavigation() {
      const seq = openSeq;
      return () => openSeq === seq;
    },
    async openProject(targetId, projectId, adeCloud, options) {
      return await openProject(targetId, projectId, adeCloud, options);
    },
    async activateChats(target) {
      const replaced = workspace.activeSurface === "project" ? unconfirmedFront() : null;
      setFailedFront(null);
      clearPendingFront();
      const seq = ++openSeq;
      const attempt: PendingOpen = {
        targetId: typeof target === "string" ? target : "",
        bindingKey: null,
        seq,
        restoring: false,
        replaced,
      };
      pendingOpen = attempt;
      if (replaced) {
        setCurrentAdapter(fallbackAdapter);
        detachProjectDurableSubscriptions();
      }
      const choice = newChoice(seq);
      activationsInFlight += 1;
      try {
        const targetId = typeof target === "string" ? target : await target(choice);
        if (!choice.isCurrent()) return false;
        if (!manager.activateLiveSession(targetId)) {
          await manager.connectEnvironment(targetId, { choice });
          if (!choice.isCurrent()) return false;
          manager.activateLiveSession(targetId);
        }
        if (pendingOpen === attempt) pendingOpen = null;
        setCurrentAdapter(adapterForChats(targetId));
        workspace = {
          ...workspace,
          selectedChatsTargetId: targetId,
          activeBindingKey: null,
          activeSurface: "chats",
        };
        manager.setProtectedTargetId(targetId);
        persist();
        activeBinding = null;
        for (const listener of bindingListeners) listener(null);
        for (const listener of projectListeners) listener(null);
        return true;
      } catch (error) {
        // The person has moved on: a replaced choice has no failure to show.
        if (!choice.isCurrent()) return false;
        const liveReplaced = attempt.replaced ?? null;
        attempt.replaced = null;
        if (pendingOpen === attempt) pendingOpen = null;
        if (liveReplaced && workspace.activeSurface === "project") {
          restoreReplacedFront(liveReplaced);
        }
        throw error;
      } finally {
        if (pendingOpen === attempt) pendingOpen = null;
        activationsInFlight -= 1;
        manager.endChoice(choice);
      }
    },
    forgetEnvironment,
    async restore(retryPolicy = "home") {
      restoreFailure = null;
      const pending = workspace.activeSurface === "hub" ? retry : null;
      setRestoreRetry(null);
      let binding = workspace.activeSurface === "project" ? activeBinding : null;
      let targetId = workspace.activeSurface === "chats" ? workspace.selectedChatsTargetId : binding?.targetId;
      if (pending) {
        if (retryPolicy === "none" || (retryPolicy === "chats" && pending.bindingKey !== null)) return null;
        targetId = pending.targetId;
        if (pending.bindingKey !== null) {
          binding = workspace.openBindings.find((entry) => entry.key === pending.bindingKey && entry.targetId === targetId) ?? null;
          if (!binding) return null;
        }
      }
      if (!targetId) return null;
      // A foreground connect clears Disconnect. Neither a reload nor its
      // one retry is permission to do that.
      const connection = manager.getConnectionSnapshot().connections.find((entry) => entry.target.id === targetId);
      if (pending && !connection) return null;
      if (connection?.reconnectBlocked === "disconnected") {
        endRestoreAtHome();
        return null;
      }
      const attempt = { targetId, bindingKey: binding?.key ?? null, seq: ++openSeq, restoring: true };
      pendingOpen = attempt;
      try {
        if (binding) {
          await openProject(targetId, binding.projectId, binding, { restoreAttempt: attempt });
          return attempt.seq === openSeq ? "project" : null;
        }
        const choice = newChoice(attempt.seq);
        try {
          await manager.connectEnvironment(targetId, { choice });
          if (!choice.isCurrent()) return null;
          manager.activateLiveSession(targetId);
        } finally {
          manager.endChoice(choice);
        }
        setCurrentAdapter(adapterForChats(targetId));
        activeBinding = null;
        workspace = { ...workspace, activeSurface: "chats", selectedChatsTargetId: targetId, activeBindingKey: null };
        manager.setProtectedTargetId(targetId);
        persist();
        return "chats";
      } catch (error) {
        if (attempt.seq !== openSeq) return null;
        if (binding) {
          restoreFailure = { projectName: binding.displayName, message: error instanceof Error ? error.message : String(error) };
        }
        const transient = expectedErrorKind(error) === "network"
          || (error instanceof AdeSyncError && error.code === "timeout" && error.details === undefined);
        if (!pending && transient && accountKey !== "signed-out"
          && manager.listEnvironments().some((entry) => entry.envId === targetId)) {
          setRestoreRetry({ targetId, bindingKey: attempt.bindingKey });
        }
        endRestoreAtHome();
        return null;
      } finally {
        if (pendingOpen === attempt) pendingOpen = null;
      }
    },
    takeRestoreFailure() {
      const failure = restoreFailure;
      restoreFailure = null;
      return failure;
    },
    subscribeActiveAdapter(listener) {
      activeAdapterListeners.add(listener);
      return () => activeAdapterListeners.delete(listener);
    },
    dispose() {
      // A connect still on its way belongs to the account that is leaving.
      ++openSeq;
      desiredPtyDataSubscriptions.clear();
      clearPendingFront();
      setFailedFront(null);
      failedFrontListeners.clear();
      stopFollowingPublishedOrigins();
      webBots.dispose();
      sessionClearDispose?.();
      cloudChatLaunches.dispose();
      invalidationDispose();
      managerDispose();
      accountMachinesDispose();
      reconnectHold.dispose();
      manager.setProtectedTargetId(null);
      for (const entry of durableSubscriptions) detachDurableSubscription(entry);
      durableSubscriptions.clear();
      for (const entry of pinnedSubscriptions) detachPinnedSubscription(entry);
      pinnedSubscriptions.clear();
      for (const adapter of adapters) adapter.dispose();
      projectListeners.clear();
      bindingListeners.clear();
      connectionListeners.clear();
      activeAdapterListeners.clear();
    },
  };
}

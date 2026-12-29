import { shallow } from "zustand/shallow";
import type { AdeAccountMachine } from "../../../shared/types/account";
import type {
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeConnectionStatus,
  RemoteRuntimeProjectRecord,
  RemoteRuntimeTarget,
} from "../../../shared/types";
import type { SyncMobileProjectSummary } from "../../../shared/types/sync";
import type { BrowserAccountClient } from "../account/client";
import { isMachineSlotHeld, machineSlotLastHeldAt } from "../../lib/machineSlotHolds";
import { machineCatalogKey } from "./machineIdentity";
import {
  AdeSyncClient,
  AdeSyncError,
  environmentPairing,
  sameEnvironmentPairing,
  bindProjectHostRecoveryClient,
  sharedWebDomainCache,
  type AdeSyncClientStatus,
  type WebClientEnvironmentRecord,
  type WebClientMachineCatalogRecord,
  type WebClientPairing,
  type WebRelayAccess,
} from "../sync";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";

/**
 * Live machine connections one browser tab holds at once (decision 10 of the
 * account-projects plan). A ninth machine parks the least recently used one.
 * An idle relay connection costs nothing; an active one is cheap.
 */
export const WEB_MACHINE_SESSION_LIMIT = 8;

/**
 * The slice of `WebClientEnvStore` this manager needs to keep recents paintable
 * across reloads. Injected so a manager without browser storage (tests, a
 * hardened browser) simply runs without the cache.
 */
export type WebMachineCatalogStore = {
  listMachineCatalogs(): Promise<WebClientMachineCatalogRecord[]>;
  saveMachineCatalog(record: WebClientMachineCatalogRecord): Promise<void>;
  removeMachineCatalog(machineKey: string): Promise<void>;
  getLastActiveMachineKey(): Promise<string | null>;
  setLastActiveMachineKey(machineKey: string | null): Promise<void>;
};


export type WebMachineSessionState =
  | "live"
  | "reconnecting"
  | "parked"
  | "offline";

export type WebMachineSessionSnapshot = {
  targetId: string;
  environment: WebClientEnvironmentRecord;
  status: AdeSyncClientStatus;
  state: WebMachineSessionState;
  projects: SyncMobileProjectSummary[];
  lastUsedAt: number;
  activeProjectId: string | null;
  error: string | null;
};

export type WebMachineWorkspaceSnapshot = {
  sessions: WebMachineSessionSnapshot[];
  environments: WebClientEnvironmentRecord[];
  activeTargetId: string | null;
  /** Last-seen project catalogs, keyed by `machineCatalogKey`. */
  catalogs: WebClientMachineCatalogRecord[];
  /** Machine this browser was last working on, restored from storage at boot. */
  lastActiveMachineKey: string | null;
  updatedAt: number;
};

export type WebMachineEnvironmentInvalidation = {
  targetId: string;
  reason: "auth_failed";
  pairing: WebClientPairing;
};

type SessionRecord = {
  targetId: string;
  environment: WebClientEnvironmentRecord;
  client: AdeSyncClient | null;
  lastStatus: AdeSyncClientStatus;
  lastProjectedSignature: string;
  projects: SyncMobileProjectSummary[];
  lastUsedAt: number;
  /** Picked while its projects were still being read: a failed read then keeps the connection. */
  picked: boolean;
  /** That read failed: the next connect reads the projects again. */
  catalogUnread: boolean;
  parked: boolean;
  /** A cloud computer that announced its rest; ends when it answers or a person connects it. */
  resting: boolean;
  /** The next look at a resting computer; null when none is left. */
  restTimer: ReturnType<typeof setTimeout> | null;
  /** When this session's current live connection was established; stable across tab switches. */
  connectedAt: number | null;
  /** When this session's last connection ended in this page; null while connected or never connected. */
  disconnectedAt: number | null;
  disposers: Array<() => void>;
};

/**
 * Saved machines the person disconnected in this browser (by `envId`), with
 * when they pressed Disconnect. A background connect leaves them alone until
 * the person connects them again, across reloads too. Per browser, like the
 * saved machines themselves.
 */
const USER_DISCONNECTED_STORAGE_KEY = "ade.web.userDisconnectedMachines.v1";

/** `envId` → when the person pressed Disconnect (null: stored before the time was kept). */
function readUserDisconnected(): Map<string, number | null> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(USER_DISCONNECTED_STORAGE_KEY) ?? "[]");
    // Older pages stored a bare list of ids.
    if (Array.isArray(parsed)) {
      return new Map(parsed.filter((entry): entry is string => typeof entry === "string").map((id) => [id, null]));
    }
    if (parsed && typeof parsed === "object") {
      return new Map(Object.entries(parsed as Record<string, unknown>).map(([id, at]) => [
        id,
        typeof at === "number" && Number.isFinite(at) ? at : null,
      ]));
    }
    return new Map();
  } catch {
    return new Map();
  }
}

function writeUserDisconnected(entries: ReadonlyMap<string, number | null>): void {
  try {
    globalThis.localStorage?.setItem(USER_DISCONNECTED_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage blocked or full: the choice holds until this page reloads.
  }
}

/**
 * A cloud computer that announced its rest is dialed again after each of these.
 * The server can still refuse the sleep, and the computer's link is then open
 * again within seconds: the first look comes before its tabs leave it
 * (`useWebTabsFollowComputers`). After the last one, a computer that woke is
 * found the way any unconnected one is: through the account, or by a person.
 */
const REST_LOOK_DELAYS_MS = [2_000, 15_000, 90_000] as const;
/** How long the page must be hidden before its return dials the machines that have no connection. */
const FOREGROUND_WAKE_MIN_HIDDEN_MS = 10_000;

/**
 * How a connect behaves.
 * - `activate` false: connect without moving the machine on screen.
 * - `background` true: nobody asked for this machine (a repository tab
 *   opened and every computer with a copy joins it). It never parks another
 *   machine to make room, and it skips a machine the person disconnected.
 * - `choice`: a pick that a newer one can replace (`WebMachineChoice`).
 */
export type WebMachineConnectOptions = { activate?: boolean; background?: boolean; choice?: WebMachineChoice };

/**
 * A pick that a newer one can replace while its machine connects. Its connect
 * never makes the machine active: `activateLiveSession` does, once the pick
 * still counts. Until `endChoice`, the repair prompt speaks for its machine.
 */
export type WebMachineChoice = { isCurrent(): boolean };

/** A computer pushes its catalog again with no change: every field of every project, in the same order. */
function sameProjectCatalog(
  previous: readonly SyncMobileProjectSummary[],
  next: readonly SyncMobileProjectSummary[],
): boolean {
  return previous.length === next.length && previous.every((project, index) => shallow(project, next[index]!));
}

/** A connect in flight, and whether nobody asked for it (it may be skipped). */
type ConnectFlight = { promise: Promise<WebMachineSessionSnapshot>; background: boolean };

/** Runs `next` now, or after `flight` ends (whatever its answer was). */
function afterFlight<T>(flight: ConnectFlight | undefined, next: () => Promise<T>): Promise<T> {
  return flight ? flight.promise.then(next, next) : next();
}

/** A connect that did not run, and why. Not a failure of the machine. */
export class WebMachineConnectSkipped extends Error {
  constructor(readonly reason: "user_disconnected" | "no_room" | "asleep" | "replaced") {
    super({
      user_disconnected: "You disconnected this computer. Connect it again to see its work here.",
      no_room: `This browser already holds ${WEB_MACHINE_SESSION_LIMIT} computer connections.`,
      asleep: "This computer is asleep.",
      replaced: "Something else was opened instead.",
    }[reason]);
    this.name = "WebMachineConnectSkipped";
  }
}

function connectionState(
  session: SessionRecord,
): WebMachineSessionState {
  if (session.parked) return "parked";
  // A session without a client is not dialing. Its last status may still say
  // "reconnecting" from the connect that failed, but nothing retries it until
  // a connect runs again (and a background one waits for a free slot).
  if (!session.client) return "offline";
  const state = session.client.getStatus().state;
  if (state === "connected") return "live";
  // Asleep until a dial proves otherwise: a look at it is not a reconnect.
  if (session.resting) return "offline";
  if (state === "connecting" || state === "reconnecting" || state === "restoring") {
    return "reconnecting";
  }
  return "offline";
}

function remoteTarget(
  environment: WebClientEnvironmentRecord,
  userDisconnectedAt: number | null | undefined,
): RemoteRuntimeTarget {
  return {
    id: environment.envId,
    name: environment.machineName,
    hostname:
      environment.hostIdentity?.name
      ?? environment.addressCandidates[0]?.host
      ?? environment.machineName,
    transport: "paired",
    pairedMachine: environment.hostDeviceId
      ? {
          hostIdentity: environment.hostDeviceId,
          machineKey: null,
        }
      : null,
    accountOwnerUserId: environment.accountOwnerUserId ?? null,
    sshUser: null,
    port: environment.port || null,
    sshKeyPath: null,
    routes: [],
    lastSeenArch: null,
    runtimeBinaryVersion: null,
    lastConnectedAt: environment.lastConnectedAt
      ? Date.parse(environment.lastConnectedAt)
      : null,
    // A repository tab connects every computer with a copy on its own, except
    // one the person disconnected here. Unknown when the time of an older
    // Disconnect was not kept, so the row does not invent a reason.
    autoConnect: userDisconnectedAt === undefined ? true : userDisconnectedAt === null ? undefined : false,
    ...(userDisconnectedAt != null ? { manuallyDisconnectedAt: userDisconnectedAt } : {}),
  };
}

function remoteProject(project: SyncMobileProjectSummary): RemoteRuntimeProjectRecord {
  const scope = project.repoScopeKey?.trim();
  const gitOriginUrl = project.repoOwner && project.repoName
    ? `https://github.com/${project.repoOwner}/${project.repoName}`
    : scope?.startsWith("repo:") && scope.length > "repo:".length
      ? `https://${scope.slice("repo:".length)}`
      : null;
  return {
    projectId: project.id,
    rootPath: project.rootPath ?? `remote:${project.id}`,
    displayName: project.displayName,
    addedAt: 0,
    lastOpenedAt: project.lastOpenedAt ? Date.parse(project.lastOpenedAt) || 0 : 0,
    gitOriginUrl,
    catalogVisibility: "recent",
    registrationSource: "runtime-auto",
    icon: project.iconDataUrl
      ? { dataUrl: project.iconDataUrl, sourcePath: null, mimeType: null }
      : null,
    // The account project joins copies on every client, origin or not: a
    // repository that is not on GitHub has no origin here, and without the
    // account id the web could not tell that two machines hold one project.
    ...(project.accountProjectId ? { accountProjectId: project.accountProjectId } : {}),
    ...(typeof project.githubRepoId === "number" ? { githubRepoId: project.githubRepoId } : {}),
    // A host that does not say the folder was deleted may still get it back with its drive.
    ...(project.exists === false ? { exists: false } : project.isAvailable === false ? { folderState: "driveMissing" as const } : {}),
    ...(project.isMain ? { isMain: true } : {}),
    ...(project.holdsCto ? { holdsCto: true } : {}),
  };
}

export class WebMachineSessionManager {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly userDisconnected = readUserDisconnected();
  /** Clients taken by account pairings that are not sessions yet. */
  private pairingClients = 0;
  private readonly environments = new Map<string, WebClientEnvironmentRecord>();
  private readonly listeners = new Set<(snapshot: WebMachineWorkspaceSnapshot) => void>();
  private readonly accountProjectsListeners = new Set<() => void>();
  private readonly invalidationListeners = new Set<(
    invalidation: WebMachineEnvironmentInvalidation,
  ) => void | Promise<void>>();
  private activeTargetId: string | null = null;
  private protectedTargetId: string | null = null;
  /** The newest pick on its way, and the client it waits for. */
  private pendingChoice: { choice: WebMachineChoice; client: AdeSyncClient } | null = null;
  /** Counts the picks of a connected machine: a connect asked for before the last one never replaces it. */
  private picks = 0;
  private relayAccess: WebRelayAccess = { kind: "signed_out" };
  private updatedAt = Date.now();
  private emitPending = false;
  private readonly allClients = new Set<AdeSyncClient>();
  private readonly availableClients: AdeSyncClient[] = [];
  private readonly authCleanupInFlight = new WeakSet<SessionRecord>();
  private readonly environmentConnects = new Map<string, ConnectFlight>();
  private readonly accountMachineConnects = new Map<string, ConnectFlight>();
  /** The project last asked for on each machine, while that switch is on its way. */
  private readonly projectSwitchTargets = new Map<string, { projectId: string }>();
  private admissionTail: Promise<void> = Promise.resolve();
  private readonly catalogs = new Map<string, WebClientMachineCatalogRecord>();
  private catalogStore: WebMachineCatalogStore | null = null;
  private catalogOwnerUserId: string | null = null;
  private lastActiveMachineKey: string | null = null;
  private lifecycleDisposers: Array<() => void> = [];

  constructor(
    private readonly primaryClient: AdeSyncClient,
    private readonly accountClient: BrowserAccountClient,
    private readonly clientFactory: () => AdeSyncClient = () => new AdeSyncClient(),
    catalogStore: WebMachineCatalogStore | null = null,
  ) {
    this.allClients.add(primaryClient);
    this.availableClients.push(primaryClient);
    this.catalogStore = catalogStore;
    if (typeof document !== "undefined") {
      let hiddenAtMs: number | null = null;
      const onVisibility = () => {
        if (document.visibilityState !== "visible") {
          hiddenAtMs ??= Date.now();
          return;
        }
        const hiddenMs = hiddenAtMs == null ? 0 : Date.now() - hiddenAtMs;
        hiddenAtMs = null;
        // A look at another tab for a moment starts no new dials.
        if (hiddenMs >= FOREGROUND_WAKE_MIN_HIDDEN_MS) this.wakeAllOnForeground();
      };
      document.addEventListener("visibilitychange", onVisibility);
      this.lifecycleDisposers.push(() => document.removeEventListener("visibilitychange", onVisibility));
    }
    if (typeof window !== "undefined") {
      const onOnline = () => this.wakeAllOnForeground();
      window.addEventListener("online", onOnline);
      this.lifecycleDisposers.push(() => window.removeEventListener("online", onOnline));
    }
  }

  /**
   * Recover eligible sessions that released their client after a failed dial
   * while the tab was hidden/offline. Sessions with an attached `SyncConnection`
   * already probe/reconnect via their own visibility/online listeners.
   */
  wakeAllOnForeground(): void {
    for (const session of this.sessions.values()) {
      if (session.parked || session.resting || this.userDisconnected.has(session.targetId)) continue;
      if (!session.client && !this.environmentConnects.has(session.targetId) && this.hasRoom()) {
        void this.connectAcceptedEnvironment(session.targetId, { background: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Load the persisted catalogs so recents can paint before the first dial.
   * Storage failures leave the manager running without the cache.
   */
  async hydrateCatalogs(ownerUserId: string | null): Promise<void> {
    this.catalogOwnerUserId = ownerUserId?.trim() || null;
    const store = this.catalogStore;
    if (!store) return;
    try {
      const [records, lastActiveMachineKey] = await Promise.all([
        store.listMachineCatalogs(),
        store.getLastActiveMachineKey(),
      ]);
      this.catalogs.clear();
      for (const record of records) this.catalogs.set(record.machineKey, record);
      this.lastActiveMachineKey = lastActiveMachineKey;
      this.emit();
    } catch {
      // A blocked or absent IndexedDB only costs the instant-paint optimization.
    }
  }

  listCatalogs(): WebClientMachineCatalogRecord[] {
    return [...this.catalogs.values()].sort((left, right) => right.savedAt - left.savedAt);
  }

  getLastActiveMachineKey(): string | null {
    return this.lastActiveMachineKey;
  }

  /** Remember which machine to auto-dial on the next load. */
  markMachineActive(targetId: string): void {
    const environment = this.environments.get(targetId) ?? this.sessions.get(targetId)?.environment;
    if (!environment) return;
    const key = machineCatalogKey(environment);
    if (this.lastActiveMachineKey === key) return;
    this.lastActiveMachineKey = key;
    void this.catalogStore?.setLastActiveMachineKey(key).catch(() => undefined);
    this.emit();
  }

  /** Computers whose last catalog did not reach the browser's storage. */
  private readonly unsavedCatalogs = new WeakSet<SessionRecord>();

  private rememberCatalog(session: SessionRecord): void {
    if (session.projects.length === 0) return;
    const record: WebClientMachineCatalogRecord = {
      machineKey: machineCatalogKey(session.environment),
      machineName: session.environment.machineName,
      hostDeviceId: session.environment.hostDeviceId || null,
      envId: session.environment.envId,
      ownerUserId: this.catalogOwnerUserId,
      projects: session.projects.slice(),
      savedAt: Date.now(),
    };
    this.catalogs.set(record.machineKey, record);
    this.unsavedCatalogs.delete(session);
    // A failed save is tried again with the next catalog push, also an equal one.
    void this.catalogStore?.saveMachineCatalog(record).catch(() => { this.unsavedCatalogs.add(session); });
  }

  setRelayAccess(relayAccess: WebRelayAccess): void {
    this.relayAccess = relayAccess;
  }

  getRelayAccess(): WebRelayAccess {
    return this.relayAccess;
  }

  async refreshEnvironments(): Promise<WebClientEnvironmentRecord[]> {
    return await this.primaryClient.listEnvironments();
  }

  replaceEnvironments(environments: WebClientEnvironmentRecord[]): void {
    this.environments.clear();
    for (const environment of environments) {
      this.environments.set(environment.envId, environment);
      const existing = this.sessions.get(environment.envId);
      if (!existing) continue;
      // A re-pair can reuse the ID. Detach the old socket before it can
      // publish a catalog or invalidate the new pairing through this session.
      if (sameEnvironmentPairing(environment, existing.environment)) existing.environment = environment;
      else this.disposeSession(environment.envId);
    }
    for (const targetId of [...this.sessions.keys()]) {
      if (!this.environments.has(targetId)) this.disposeSession(targetId);
    }
    this.emit();
  }

  listEnvironments(): WebClientEnvironmentRecord[] {
    return [...this.environments.values()];
  }

  getSession(targetId: string): WebMachineSessionSnapshot | null {
    const session = this.sessions.get(targetId);
    return session ? this.snapshotSession(session) : null;
  }

  getClient(targetId: string): AdeSyncClient | null {
    return this.sessions.get(targetId)?.client ?? null;
  }

  getCatalog(targetId: string): SyncMobileProjectSummary[] {
    return this.sessions.get(targetId)?.projects.slice() ?? [];
  }

  getActiveTargetId(): string | null {
    return this.activeTargetId;
  }

  setProtectedTargetId(targetId: string | null): void {
    this.protectedTargetId = targetId;
    this.syncBackgroundReconnectFlags();
  }

  subscribe(listener: (snapshot: WebMachineWorkspaceSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  /** Any connected machine read a changed account project list: the account's list is worth a read. */
  subscribeAccountProjectsChanged(listener: () => void): () => void {
    this.accountProjectsListeners.add(listener);
    return () => this.accountProjectsListeners.delete(listener);
  }

  subscribeEnvironmentInvalidation(
    listener: (invalidation: WebMachineEnvironmentInvalidation) => void | Promise<void>,
  ): () => void {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  }

  getSnapshot(): WebMachineWorkspaceSnapshot {
    return {
      sessions: [...this.sessions.values()]
        .map((session) => this.snapshotSession(session))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt),
      environments: this.listEnvironments(),
      activeTargetId: this.activeTargetId,
      catalogs: this.listCatalogs(),
      lastActiveMachineKey: this.lastActiveMachineKey,
      updatedAt: this.updatedAt,
    };
  }

  getConnectionSnapshot(
    extraProjectsByTarget: ReadonlyMap<string, RemoteRuntimeProjectRecord[]> = new Map(),
  ): RemoteRuntimeConnectionSnapshot {
    const hasRoom = this.hasRoom();
    const connections: RemoteRuntimeConnectionStatus[] = this.listEnvironments().map((environment) => {
      const session = this.sessions.get(environment.envId);
      const state = session ? connectionState(session) : "offline";
      // The status of a session that has no client is from a connection that
      // ended: its route and error ("Retrying…") are not true any more.
      const status = session?.client?.getStatus() ?? null;
      const userDisconnected = this.userDisconnected.has(environment.envId);
      const projects = session?.projects.map(remoteProject)
        ?? extraProjectsByTarget.get(environment.envId)
        ?? [];
      return {
        target: remoteTarget(environment, this.userDisconnected.get(environment.envId)),
        state:
          state === "live"
            ? "connected"
            : state === "reconnecting"
              ? "connecting"
              : state === "parked"
                ? "parked"
                : "idle",
        arch: null,
        // What the machine's brain said in its hello: "Update & restart"
        // compares it with the newest build on its track.
        version: state === "live" ? session?.client?.getBrainAppVersion() ?? null : null,
        // The install the machine announced, kept through the restart it causes.
        hostUpdating: session?.client?.getHostUpdating?.() ?? null,
        // Beside the live version only, as on desktop (`remoteConnectionService`).
        hostUpdateBlock: state === "live" ? session?.client?.getHostUpdateBlock?.() ?? null : null,
        hostGoingAway: session?.client?.getHostGoingAway?.() ?? null,
        route: status?.endpoint
          ? {
              kind: status.endpoint.startsWith("wss://") ? "relay" : "lan",
              endpoint: status.endpoint,
            }
          : undefined,
        capabilities: {
          projects: true,
          machineProjects: {},
          // An older brain does not offer the command; its Update stays hidden.
          // Read from the last hello, so a reconnect does not flip it.
          ...(session?.client && session.client.getCommandDescriptors().length > 0
            ? { remoteUpdate: session.client.getCommandDescriptors().some((entry) => entry.action === "machine.updateAndRestart") }
            : {}),
        },
        projects,
        lastError: status?.error ?? null,
        lastAttemptedAt: session?.lastUsedAt ?? null,
        connectedAt: state === "live" ? session?.connectedAt ?? null : null,
        // Same word as the desktop: the person disconnected it, so nothing
        // connects it again on its own.
        reconnectBlocked: userDisconnected ? "disconnected" : null,
        disconnectedAt: session?.disconnectedAt ?? null,
        // Not connected only because this tab holds its limit of connections:
        // the computer may well be online, and it connects when a slot frees.
        waitingForSlot: (state === "offline" || state === "parked") && !userDisconnected && !hasRoom,
      };
    });
    return {
      connections,
      connectedCount: connections.filter((entry) => entry.state === "connected").length,
      updatedAt: this.updatedAt,
    };
  }

  /**
   * Connect a saved machine. By default it becomes the active machine (the
   * one on screen). `activate: false` is for a call pinned to a machine that is
   * not on screen: it connects without moving the active machine, so the
   * project-host recovery stays on the machine the user sees.
   */
  async connectEnvironment(
    targetId: string,
    options: WebMachineConnectOptions = {},
  ): Promise<WebMachineSessionSnapshot> {
    // The person's connect clears their earlier Disconnect at the click.
    if (options.background !== true) this.acceptUserConnect(targetId);
    // Nobody asked, and nothing says it is awake (`connectAccountMachine` is
    // for a computer the account lists as running): a read does not dial it.
    else if (this.sessions.get(targetId)?.resting) throw new WebMachineConnectSkipped("asleep");
    return await this.connectAcceptedEnvironment(targetId, options);
  }

  /**
   * `connectEnvironment` after the click's Disconnect was cleared: a mark now is
   * a newer Disconnect, and it stops this connect too.
   */
  private async connectAcceptedEnvironment(
    targetId: string,
    options: WebMachineConnectOptions,
  ): Promise<WebMachineSessionSnapshot> {
    const { choice } = options;
    const background = options.background === true;
    const activate = options.activate !== false && !background && !choice;
    const picks = this.picks;
    if (background && this.userDisconnected.has(targetId)) {
      throw new WebMachineConnectSkipped("user_disconnected");
    }
    if (!background) this.endRest(this.sessions.get(targetId));
    const inFlight = this.environmentConnects.get(targetId);
    if (choice) this.followChoice(choice, this.sessions.get(targetId)?.client);
    if (inFlight && !(inFlight.background && !background)) {
      const snapshot = await inFlight.promise;
      // The connect in flight may be a background one; this caller wants it on screen.
      if (activate && picks === this.picks) this.activateSession(targetId);
      return snapshot;
    }
    // A connect someone asked for never takes a background flight's answer
    // (that one may be skipped for room): it runs its own once that one ends.
    // It is registered before the wait, so a second request joins it instead
    // of dialing the same client again (a second dial cancels the first).
    const connecting = afterFlight(inFlight, () => this.connectEnvironmentInternal(
      targetId,
      () => activate && picks === this.picks,
      background,
      choice,
    ));
    this.environmentConnects.set(targetId, { promise: connecting, background });
    try {
      return await connecting;
    } finally {
      if (this.environmentConnects.get(targetId)?.promise === connecting) {
        this.environmentConnects.delete(targetId);
      }
    }
  }

  /**
   * Returns the project summary synchronously when `targetId` already holds a
   * ready, live connection whose active project is `projectId` with no connect
   * or project switch in flight. Used by the federated web adapter to complete
   * warm cross-machine tab switches without extra async hops or network RTTs.
   */
  isLiveProjectReady(targetId: string, projectId: string): SyncMobileProjectSummary | null {
    const session = this.sessions.get(targetId);
    if (!session?.client || session.catalogUnread) return null;
    if (connectionState(session) !== "live") return null;
    if (this.environmentConnects.has(targetId) || this.projectSwitchTargets.has(targetId)) return null;
    const status = session.client.getStatus();
    if (status.state !== "connected" || status.readiness !== "ready" || status.activeProjectId !== projectId) {
      return null;
    }
    return session.projects.find((entry) => entry.id === projectId) ?? null;
  }

  /**
   * Makes a machine that is connected now the active one, with no wait: not for
   * a connect of it that still reads its project catalog, and not for admission.
   * False when it is not connected; the caller connects it then.
   */
  activateLiveSession(targetId: string): boolean {
    const session = this.sessions.get(targetId);
    if (!session?.client || connectionState(session) !== "live") return false;
    this.acceptUserConnect(targetId);
    this.touch(session);
    this.commitPick(session);
    return true;
  }

  private commitPick(session: SessionRecord): void {
    ++this.picks;
    session.picked = true;
    this.activateSession(session.targetId);
  }

  /** The pick is made or replaced: the repair prompt speaks for the active machine again. */
  endChoice(choice: WebMachineChoice): void {
    if (this.pendingChoice?.choice !== choice) return;
    this.pendingChoice = null;
    this.bindRecoveryToActiveSession();
  }

  private followChoice(choice: WebMachineChoice, client: AdeSyncClient | null | undefined): void {
    if (!client || !choice.isCurrent()) return;
    this.pendingChoice = { choice, client };
    this.bindRecoveryToActiveSession();
  }

  /**
   * The project read of a machine failed after someone picked it: its
   * connection still works and is on screen, so it stays. False when it ended.
   */
  private keepPickedSession(session: SessionRecord): boolean {
    const state = connectionState(session);
    if (!session.picked || (state !== "live" && state !== "reconnecting")) return false;
    session.catalogUnread = true;
    if (session.client) this.recordStatus(session, session.client.getStatus());
    this.emit();
    return true;
  }

  private activateSession(targetId: string): void {
    if (this.activeTargetId === targetId || !this.sessions.get(targetId)?.client) return;
    this.activeTargetId = targetId;
    this.bindRecoveryToActiveSession();
    this.markMachineActive(targetId);
    this.emit();
  }

  private async connectEnvironmentInternal(
    targetId: string,
    /** The machine becomes the active one, and no newer pick replaced that. */
    activates: () => boolean,
    background: boolean,
    choice?: WebMachineChoice,
  ): Promise<WebMachineSessionSnapshot> {
    const missingMachine = () => markExpected(new Error("That machine is no longer saved in this browser."), "environment");
    const requested = this.environments.get(targetId);
    if (!requested) throw missingMachine();
    // Directory refreshes can return fresh objects for the same browser pairing.
    const samePairing = (entry: WebClientEnvironmentRecord | undefined): entry is WebClientEnvironmentRecord =>
      sameEnvironmentPairing(entry, requested);

    const { session, sessionClient, environment, previousActive } = await this.withAdmission(async () => {
      // A queued open must not park a healthy machine for a target that disappeared.
      let environment = this.environments.get(targetId);
      if (!samePairing(environment)) throw missingMachine();
      let existing = this.sessions.get(targetId);
      if (!existing || connectionState(existing) !== "live") {
        // A Disconnect pressed while this waited for admission wins.
        if (this.userDisconnected.has(targetId)) throw new WebMachineConnectSkipped("user_disconnected");
        if (background && !existing?.client && !this.hasRoom()) throw new WebMachineConnectSkipped("no_room");
        if (!existing?.client) {
          await this.makeRoom(targetId);
          environment = this.environments.get(targetId);
          if (!samePairing(environment)) throw missingMachine();
          existing = this.sessions.get(targetId);
          if (this.userDisconnected.has(targetId)) throw new WebMachineConnectSkipped("user_disconnected");
        }
      }
      const previousActive = this.activeTargetId ? this.sessions.get(this.activeTargetId) : undefined;
      const admitted = existing ?? this.createSession(environment);
      if (!admitted.client) this.attachClient(admitted, this.takeClient());
      admitted.parked = false;
      this.touch(admitted);
      if (activates()) {
        this.activeTargetId = targetId;
        this.bindRecoveryToActiveSession();
      }
      if (choice) this.followChoice(choice, admitted.client);
      this.emit();
      return { session: admitted, sessionClient: admitted.client, environment, previousActive };
    });
    const ownsSession = () => this.sessions.get(targetId) === session && session.client === sessionClient;
    const requireCurrent = () => {
      if (!ownsSession() || !samePairing(this.environments.get(targetId))) {
        if (!this.environments.has(targetId)) throw missingMachine();
        throw markExpected(new Error("The machine session was closed."), "environment");
      }
    };
    let connecting = false;
    try {
      requireCurrent();
      const live = connectionState(session) === "live";
      if (live && !session.catalogUnread) return this.snapshotSession(session);
      if (!sessionClient) throw new Error("No browser machine session is available.");
      if (!live) {
        session.picked = false;
        connecting = true;
        await sessionClient.connect(environment.envId, this.relayAccess);
        connecting = false;
        requireCurrent();
      }
      const catalog = await sessionClient.getProjectCatalog();
      requireCurrent();
      session.projects = catalog.projects;
      session.catalogUnread = false;
      this.recordStatus(session, sessionClient.getStatus());
      this.rememberCatalog(session);
      if (activates() && this.activeTargetId === targetId) this.markMachineActive(targetId);
    } catch (error) {
      // Only connect's local storage miss is authoritative. A peer or a later
      // catalog failure cannot revoke browser trust, even with the same code.
      const missing = connecting && error instanceof AdeSyncError
        && error.code === "unknown_environment" && error.details === undefined;
      const restorePrevious = () => {
        if (previousActive && previousActive !== session
          && this.sessions.get(previousActive.targetId) === previousActive && connectionState(previousActive) === "live") {
          this.activeTargetId = previousActive.targetId;
        }
      };
      if (ownsSession()) {
        const current = this.environments.get(targetId);
        if (missing || !samePairing(current)) {
          if (missing && current === environment) this.environments.delete(targetId);
          if (this.activeTargetId === targetId) restorePrevious();
          this.disposeSession(targetId);
        } else if (connecting || !this.keepPickedSession(session)) {
          this.releaseClient(session);
          session.parked = false;
          if (this.activeTargetId === targetId) this.activeTargetId = null;
          this.bindRecoveryToActiveSession();
        }
        this.emit();
      } else if (activates() && this.activeTargetId === null && !this.sessions.has(targetId)
        && !this.userDisconnected.has(targetId)) {
        // A directory replacement may have disposed this dial before it settled.
        restorePrevious();
        this.bindRecoveryToActiveSession();
        this.emit();
      }
      throw missing ? missingMachine() : error;
    }
    this.touch(session);
    this.emit();
    return this.snapshotSession(session);
  }

  async connectAccountMachine(
    machine: AdeAccountMachine,
    options: WebMachineConnectOptions = {},
  ): Promise<WebMachineSessionSnapshot> {
    const background = options.background === true;
    const activate = options.activate !== false && !background && !options.choice;
    const picks = this.picks;
    // At the click, as in `connectEnvironment`: a Disconnect pressed while this
    // waits behind a background connect is newer, and it wins.
    const savedEnvironment = background ? null : this.findAccountMachineEnvironment(machine);
    if (savedEnvironment) this.acceptUserConnect(savedEnvironment.envId);
    const inFlight = this.accountMachineConnects.get(machine.machineKey);
    if (inFlight && !(inFlight.background && !background)) {
      const snapshot = await inFlight.promise;
      // The connect in flight may be a background one; this caller wants it on screen.
      if (activate && picks === this.picks) this.activateSession(snapshot.targetId);
      return snapshot;
    }
    // As in `connectEnvironment`: a person's connect runs its own after a
    // background flight, registered before the wait so later requests join it.
    const connecting = afterFlight(inFlight, () => this.connectAccountMachineInternal(
      machine,
      options,
      () => activate && picks === this.picks,
    ));
    this.accountMachineConnects.set(machine.machineKey, { promise: connecting, background });
    try {
      return await connecting;
    } finally {
      if (this.accountMachineConnects.get(machine.machineKey)?.promise === connecting) {
        this.accountMachineConnects.delete(machine.machineKey);
      }
    }
  }

  private async connectAccountMachineInternal(
    machine: AdeAccountMachine,
    options: WebMachineConnectOptions,
    activates: () => boolean,
  ): Promise<WebMachineSessionSnapshot> {
    const background = options.background === true;
    const existingEnvironment = this.findAccountMachineEnvironment(machine);
    if (existingEnvironment) return await this.connectAcceptedEnvironment(existingEnvironment.envId, options);

    const client = await this.withAdmission(async () => {
      if (background && !this.hasRoom()) throw new WebMachineConnectSkipped("no_room");
      await this.makeRoom(null);
      const taken = this.takeClient();
      // A pairing someone asked for is a foreground action: its hello is the
      // machine the user is waiting on, and it arrives before this session
      // exists to activate. A background pairing leaves the screen's machine
      // armed.
      if (activates()) bindProjectHostRecoveryClient(taken);
      if (options.choice) this.followChoice(options.choice, taken);
      // Held for this pairing until it becomes a session or fails, so a second
      // pairing meanwhile sees no room instead of failing to take a client.
      this.pairingClients += 1;
      return taken;
    });
    let reserved = true;
    const releaseReservation = () => {
      if (!reserved) return;
      reserved = false;
      this.pairingClients -= 1;
    };
    let pairedSession: SessionRecord | null = null;
    try {
      const accessToken = await this.accountClient.getAccessToken();
      const accountSessionLease = this.accountClient.captureSessionLease();
      if (!accountSessionLease) throw new Error("Sign in again to connect this machine.");
      const environment = await client.pairWithAccountMachine({
        machine,
        accessToken,
        accountSessionLease,
        isAccountSessionLeaseCurrent: (lease) => this.accountClient.isSessionLeaseCurrent(lease),
        deviceName: `${BRAND.NAME} Web on ${window.location.hostname || "browser"}`,
        relayBaseUrls: this.accountClient.getRelayBaseUrls(),
        getRelayAccountToken: () => this.accountClient.getAccessToken(),
      });
      this.environments.set(environment.envId, environment);
      const session = this.createSession(environment, client);
      releaseReservation();
      pairedSession = session;
      session.projects = (await client.getProjectCatalog()).projects;
      this.recordStatus(session, client.getStatus());
      const activate = activates();
      if (activate) this.activeTargetId = environment.envId;
      this.bindRecoveryToActiveSession();
      this.rememberCatalog(session);
      if (activate) this.markMachineActive(environment.envId);
      this.touch(session);
      this.emit();
      return this.snapshotSession(session);
    } catch (error) {
      if (pairedSession && this.sessions.get(pairedSession.targetId) === pairedSession && this.keepPickedSession(pairedSession)) {
        throw error;
      }
      if (pairedSession) {
        this.recordStatus(pairedSession, client.getStatus());
        this.releaseClient(pairedSession);
        pairedSession.parked = false;
        this.emit();
      } else {
        this.releaseUnusedClient(client);
      }
      this.bindRecoveryToActiveSession();
      throw error;
    } finally {
      releaseReservation();
    }
  }

  /**
   * With a `choice`, the machine becomes the active one only when the project is
   * open and the choice still counts. A replaced choice dials nothing, or asks
   * the connected host for no switch, and gets the project as it is known. A
   * switch already sent to the host ends there.
   */
  async openProject(
    targetId: string,
    projectId: string,
    { choice }: { choice?: WebMachineChoice } = {},
  ): Promise<{ session: WebMachineSessionSnapshot; project: SyncMobileProjectSummary }> {
    const picks = this.picks;
    if (choice && !choice.isCurrent()) {
      // Before the connect: that would end a Disconnect the person pressed.
      const known = this.getSession(targetId);
      const knownProject = known?.projects.find((entry) => entry.id === projectId);
      if (!known || !knownProject) throw new WebMachineConnectSkipped("replaced");
      return { session: known, project: knownProject };
    }
    let session = await this.connectEnvironment(targetId, { choice });
    let project = session.projects.find((entry) => entry.id === projectId) ?? null;
    if (!project) throw new Error("That project is no longer available on this machine.");
    if (choice && !choice.isCurrent()) return { session, project };
    const pendingSwitch = this.projectSwitchTargets.get(targetId)?.projectId;
    // Back to the open project while a switch away is on its way: ask for it
    // again, or that switch would win over the later choice.
    if (session.activeProjectId !== projectId || (pendingSwitch != null && pendingSwitch !== projectId)) {
      const record = this.sessions.get(targetId);
      const recordClient = record?.client;
      if (!record || !recordClient) throw new Error("The machine session was closed.");
      const asked = { projectId };
      this.projectSwitchTargets.set(targetId, asked);
      const result = await recordClient.switchProject(projectId).finally(() => {
        if (this.projectSwitchTargets.get(targetId) === asked) this.projectSwitchTargets.delete(targetId);
      });
      if (!result.ok) {
        throw new Error(result.message?.trim() || `Could not open ${project.displayName}.`);
      }
      // No catalog RPC here. Switching already costs a host scope boot and a
      // socket re-dial, and the reconnect that follows delivers a fresh
      // `projectCatalog` push that `attachClient` folds into `record.projects`
      // (and that every adapter's project state subscribes to). Awaiting one
      // more round-trip only delays the first paint; the switch result already
      // carries the authoritative summary for the project we asked for.
      if (result.project) {
        const switched = result.project;
        const merged = record.projects.some((entry) => entry.id === switched.id)
          ? record.projects.map((entry) => entry.id === switched.id ? switched : entry)
          : [...record.projects, switched];
        // A machine hosts one open project, so the outgoing one stops being
        // open the moment this one does. Leaving both flagged would make the
        // catalog read as two open projects until the push lands.
        record.projects = merged.map((entry) => (
          entry.id === switched.id || entry.isOpen !== true
            ? entry
            : { ...entry, isOpen: false }
        ));
      }
      this.recordStatus(record, recordClient.getStatus());
      this.rememberCatalog(record);
      project = record.projects.find((entry) => entry.id === projectId) ?? project;
      this.touch(record);
      if (!choice && picks === this.picks) this.activeTargetId = targetId;
      this.bindRecoveryToActiveSession();
      this.emit();
      session = this.snapshotSession(record);
    }
    const opened = this.sessions.get(targetId);
    if (opened && choice?.isCurrent()) this.commitPick(opened);
    return { session, project };
  }

  /** The saved connection of an account machine, by its device id. */
  findAccountMachineEnvironment(machine: Pick<AdeAccountMachine, "deviceId">): WebClientEnvironmentRecord | null {
    if (!machine.deviceId) return null;
    return this.listEnvironments().find((environment) => environment.hostDeviceId === machine.deviceId) ?? null;
  }

  /**
   * The person pressed Disconnect: park the machine and remember it, so a
   * repository tab that opens later does not connect it again on its own.
   */
  async disconnectByUser(targetId: string): Promise<void> {
    // Recorded first: a background connect waiting for admission sees it.
    this.setUserDisconnected(targetId, true);
    await this.park(targetId);
    this.emit();
  }

  /**
   * The person asked to connect this machine: their earlier Disconnect no
   * longer stands. A connect someone asked for does this itself; a caller
   * that waits before it dials (a cloud wake) does it at the click, so a
   * Disconnect pressed meanwhile is newer and wins.
   */
  acceptUserConnect(targetId: string): void {
    this.setUserDisconnected(targetId, false);
  }

  private setUserDisconnected(targetId: string, disconnected: boolean): void {
    if (this.userDisconnected.has(targetId) === disconnected) return;
    if (disconnected) this.userDisconnected.set(targetId, Date.now());
    else this.userDisconnected.delete(targetId);
    writeUserDisconnected(this.userDisconnected);
  }

  async park(targetId: string): Promise<void> {
    const session = this.sessions.get(targetId);
    if (!session || session.parked) return;
    this.endRest(session);
    this.releaseClient(session);
    session.parked = true;
    if (this.activeTargetId === targetId) this.activeTargetId = null;
    this.bindRecoveryToActiveSession();
    this.emit();
  }

  /**
   * The cloud computer announced its rest: its slot is free at once and it
   * reads as asleep, not as coming back. It stays the active machine until a
   * look fails, so a refused sleep leaves the screen's machine as it was.
   */
  private rest(session: SessionRecord): void {
    this.releaseClient(session);
    this.bindRecoveryToActiveSession();
    this.endRest(session);
    session.resting = true;
    this.scheduleRestLook(session, 0);
    this.emit();
  }

  private scheduleRestLook(session: SessionRecord, look: number): void {
    const delayMs = REST_LOOK_DELAYS_MS[look];
    if (delayMs === undefined) {
      session.restTimer = null;
      return;
    }
    const timer = setTimeout(() => {
      void this.connectAcceptedEnvironment(session.targetId, { background: true }).then(
        () => this.bindRecoveryToActiveSession(),
        () => undefined,
      ).finally(() => {
        // A connect, a Disconnect or a newer rest meanwhile ended this one.
        if (session.restTimer === timer) this.scheduleRestLook(session, look + 1);
      });
    }, delayMs);
    session.restTimer = timer;
  }

  private endRest(session: SessionRecord | undefined): void {
    if (!session) return;
    session.resting = false;
    if (session.restTimer) clearTimeout(session.restTimer);
    session.restTimer = null;
  }

  async forgetEnvironment(targetId: string): Promise<void> {
    const session = this.sessions.get(targetId);
    const environment = this.environments.get(targetId) ?? session?.environment ?? null;
    const client = session?.client ?? this.primaryClient;
    await client.removeEnvironment(targetId);
    this.finishForgetting(targetId, environment);
  }

  async forgetInvalidatedEnvironment({ targetId, pairing }: WebMachineEnvironmentInvalidation): Promise<boolean> {
    const session = this.sessions.get(targetId);
    const client = session?.client;
    if (!session || !client || !sameEnvironmentPairing(this.environments.get(targetId), pairing)) return false;
    const result = await client.removeEnvironmentIfMatching(targetId, pairing);
    // pairingRejected may already have deleted the same record. Only a different
    // pairing (in another tab or in this manager) supersedes this rejection.
    if (result === "changed" || this.sessions.get(targetId) !== session
      || (session.client && session.client !== client)
      || !sameEnvironmentPairing(this.environments.get(targetId), pairing)) return false;
    this.finishForgetting(targetId, session.environment);
    return true;
  }

  private finishForgetting(targetId: string, environment: WebClientEnvironmentRecord | null): void {
    this.environments.delete(targetId);
    this.disposeSession(targetId);
    this.setUserDisconnected(targetId, false);
    if (environment) this.forgetCatalog(machineCatalogKey(environment));
    sharedWebDomainCache().deleteMatching({ machineKey: targetId });
    this.emit();
  }

  /** Drop a machine's cached catalog so a forgotten machine leaves no recents. */
  forgetCatalog(machineKey: string): void {
    this.catalogs.delete(machineKey);
    void this.catalogStore?.removeMachineCatalog(machineKey).catch(() => undefined);
    if (this.lastActiveMachineKey === machineKey) {
      this.lastActiveMachineKey = null;
      void this.catalogStore?.setLastActiveMachineKey(null).catch(() => undefined);
    }
  }

  dispose(): void {
    for (const dispose of this.lifecycleDisposers.splice(0)) dispose();
    for (const targetId of [...this.sessions.keys()]) this.disposeSession(targetId);
    bindProjectHostRecoveryClient(null);
    for (const client of this.allClients) {
      // The primary client belongs to the shell. The others have no other
      // owner, and only `dispose` removes their page listeners.
      if (client === this.primaryClient) client.disconnect();
      else client.dispose();
    }
    this.availableClients.length = 0;
    this.allClients.clear();
    this.listeners.clear();
    this.invalidationListeners.clear();
    this.accountProjectsListeners.clear();
  }

  private createSession(
    environment: WebClientEnvironmentRecord,
    providedClient?: AdeSyncClient,
  ): SessionRecord {
    const client = providedClient ?? this.takeClient();
    const session: SessionRecord = {
      targetId: environment.envId,
      environment,
      client,
      lastStatus: client.getStatus(),
      lastProjectedSignature: "",
      projects: [],
      lastUsedAt: Date.now(),
      picked: false,
      catalogUnread: false,
      parked: false,
      resting: false,
      restTimer: null,
      connectedAt: null,
      disconnectedAt: null,
      disposers: [],
    };
    this.attachClient(session, client);
    this.sessions.set(environment.envId, session);
    return session;
  }

  private attachClient(session: SessionRecord, client: AdeSyncClient): void {
    session.client = client;
    this.recordStatus(session, client.getStatus());
    session.lastProjectedSignature = this.sessionProjectedSignature(session);
    this.syncBackgroundReconnectFlags();
    const pairing = environmentPairing(session.environment);
    const isAttached = () => this.sessions.get(session.targetId) === session && session.client === client
      && sameEnvironmentPairing(this.environments.get(session.targetId), pairing);
    session.disposers.push(
      client.subscribe(() => {
        if (!isAttached()) return;
        this.recordStatus(session, client.getStatus());
        if (session.lastStatus.state === "connected") this.endRest(session);
        // The client stopped dialing (`dropForHostGoingAway`); any other
        // computer that goes away dials again and reads as coming back.
        else if (session.lastStatus.state === "disconnected" && client.getHostGoingAway?.()?.reason === "cloud_rest") {
          this.rest(session);
          return;
        }
        this.touch(session, false);
        const nextSignature = this.sessionProjectedSignature(session);
        if (nextSignature !== session.lastProjectedSignature) {
          session.lastProjectedSignature = nextSignature;
          this.emit();
        }
        if (
          session.lastStatus.state === "auth_failed"
          && !this.authCleanupInFlight.has(session)
        ) {
          this.authCleanupInFlight.add(session);
          void this.invalidateEnvironment({
            targetId: session.targetId,
            reason: "auth_failed",
            pairing,
          })
            .catch(() => undefined)
            .finally(() => this.authCleanupInFlight.delete(session));
        }
      }),
      client.onProjectCatalog((payload) => {
        if (!isAttached()) return;
        session.catalogUnread = false;
        if (sameProjectCatalog(session.projects, payload.projects)) {
          if (this.unsavedCatalogs.has(session)) this.rememberCatalog(session);
          return;
        }
        session.projects = payload.projects;
        this.rememberCatalog(session);
        this.emit();
      }),
      client.onAccountProjectsChanged(() => {
        if (!isAttached()) return;
        for (const listener of [...this.accountProjectsListeners]) listener();
      }),
    );
  }

  private takeClient(): AdeSyncClient {
    const available = this.availableClients.pop();
    if (available) return available;
    if (this.allClients.size >= WEB_MACHINE_SESSION_LIMIT) {
      throw new Error(`All ${WEB_MACHINE_SESSION_LIMIT} browser machine sessions are currently active.`);
    }
    const client = this.clientFactory();
    this.allClients.add(client);
    return client;
  }

  /** A live connection can start without parking another one. A pairing in progress holds a client too. */
  private hasRoom(): boolean {
    let live = this.pairingClients;
    for (const session of this.sessions.values()) if (session.client !== null) live += 1;
    return live < WEB_MACHINE_SESSION_LIMIT;
  }

  private async makeRoom(nextTargetId: string | null): Promise<void> {
    const liveSessions = [...this.sessions.values()].filter(
      (session) => session.client !== null,
    );
    if (liveSessions.length + this.pairingClients < WEB_MACHINE_SESSION_LIMIT) return;
    // A computer under a visible chat or CLI pane is never parked: its chat,
    // draft and running turn stay on screen. The rest go least recently used
    // first, where a pane closing counts as use.
    const lastUsed = (session: SessionRecord) =>
      Math.max(session.lastUsedAt, machineSlotLastHeldAt(session.targetId));
    const candidate = liveSessions
      .filter((session) => (
        session.targetId !== this.activeTargetId
        && session.targetId !== this.protectedTargetId
        && !(session.client === this.pendingChoice?.client && this.pendingChoice?.choice.isCurrent())
        && session.targetId !== nextTargetId
        && !this.environmentConnects.has(session.targetId)
        && !isMachineSlotHeld(session.targetId)
      ))
      .sort((a, b) => lastUsed(a) - lastUsed(b))[0];
    if (!candidate) {
      throw new Error(
        `This tab already has ${WEB_MACHINE_SESSION_LIMIT} computers connected, and each one has an open chat or is in use. `
        + "Close a chat or disconnect a computer, then connect again.",
      );
    }
    await this.park(candidate.targetId);
  }

  private async withAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.admissionTail;
    let release!: () => void;
    this.admissionTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async invalidateEnvironment(
    invalidation: WebMachineEnvironmentInvalidation,
  ): Promise<void> {
    if (this.invalidationListeners.size === 0) {
      await this.forgetInvalidatedEnvironment(invalidation);
      return;
    }
    await Promise.all(
      [...this.invalidationListeners].map((listener) => listener(invalidation)),
    );
  }

  private snapshotSession(session: SessionRecord): WebMachineSessionSnapshot {
    const status = session.client?.getStatus() ?? session.lastStatus;
    return {
      targetId: session.targetId,
      environment: session.environment,
      status,
      state: connectionState(session),
      projects: session.projects.slice(),
      lastUsedAt: session.lastUsedAt,
      activeProjectId: status.activeProjectId,
      error: status.error,
    };
  }

  private touch(session: SessionRecord, updateTime = true): void {
    if (updateTime) session.lastUsedAt = Date.now();
  }

  private disposeSession(targetId: string): void {
    const session = this.sessions.get(targetId);
    if (!session) return;
    this.endRest(session);
    this.releaseClient(session);
    this.sessions.delete(targetId);
    if (this.activeTargetId === targetId) this.activeTargetId = null;
    this.bindRecoveryToActiveSession();
  }

  /**
   * Keep the project-host recovery UI pointed at the active session's client.
   * That repair terminates a runtime process, so it must only ever reach the
   * machine on screen — never whichever client happened to connect last. With
   * no active session there is nothing safe to act on, so the store is disarmed.
   */
  private bindRecoveryToActiveSession(): void {
    const client = this.activeTargetId
      ? this.sessions.get(this.activeTargetId)?.client ?? null
      : null;
    bindProjectHostRecoveryClient(this.pendingChoice?.choice.isCurrent() ? this.pendingChoice.client : client);
    this.syncBackgroundReconnectFlags();
  }

  /**
   * Active/displayed machines reconnect at 0 ms on `visibilitychange`, while
   * background machines stagger (0-250 ms) to avoid thundering-herd Relay dials.
   */
  private syncBackgroundReconnectFlags(): void {
    for (const session of this.sessions.values()) {
      const client = session.client;
      if (!client || typeof client.setBackgroundReconnect !== "function") continue;
      const isForeground = session.targetId === this.activeTargetId || session.targetId === this.protectedTargetId
        || client === this.pendingChoice?.client;
      client.setBackgroundReconnect(!isForeground);
    }
  }

  /**
   * Projected key of every field exposed by `snapshotSession` and
   * `getConnectionSnapshot`, ignoring high-frequency heartbeat fields such as
   * `lastSeenAt` so unchanged status pings never trigger full React cascades.
   */
  private sessionProjectedSignature(session: SessionRecord): string {
    const status = session.lastStatus;
    const client = session.client;
    const hostUpdating = client?.getHostUpdating?.() ?? null;
    const hostUpdateBlock = client?.getHostUpdateBlock?.() ?? null;
    const hostGoingAway = client?.getHostGoingAway?.() ?? null;
    const descriptors = client?.getCommandDescriptors?.() ?? [];
    const hasRemoteUpdate = descriptors.some((descriptor) => descriptor.action === "machine.updateAndRestart");
    return [
      connectionState(session),
      status.state,
      status.readiness,
      status.activeProjectId ?? "",
      status.endpoint ?? "",
      status.error ?? "",
      status.hostName ?? "",
      status.hostDeviceId ?? "",
      status.selectedEnvId ?? "",
      status.connectedAt ?? "",
      session.disconnectedAt ?? "",
      client?.getBrainAppVersion?.() ?? "",
      descriptors.length,
      hasRemoteUpdate ? "1" : "0",
      hostUpdating ? JSON.stringify(hostUpdating) : "",
      hostUpdateBlock ? JSON.stringify(hostUpdateBlock) : "",
      hostGoingAway ? JSON.stringify(hostGoingAway) : "",
    ].join("\u0000");
  }

  /** Takes a new status, and notes when a connection starts or ends. */
  private recordStatus(session: SessionRecord, status: AdeSyncClientStatus): void {
    if (status.state === "connected") {
      session.disconnectedAt = null;
      const parsedConnectedAt = status.connectedAt ? Date.parse(status.connectedAt) : Number.NaN;
      if (Number.isFinite(parsedConnectedAt)) {
        session.connectedAt = parsedConnectedAt;
      } else if (session.connectedAt == null || session.lastStatus.state !== "connected") {
        session.connectedAt = Date.now();
      }
    } else {
      session.connectedAt = null;
      if (session.lastStatus.state === "connected") session.disconnectedAt = Date.now();
    }
    session.lastStatus = status;
  }

  private releaseClient(session: SessionRecord): void {
    const client = session.client;
    if (!client) return;
    this.recordStatus(session, client.getStatus());
    // Parking a live connection ends it here, whatever the client says next.
    if (session.disconnectedAt == null && session.lastStatus.state === "connected") session.disconnectedAt = Date.now();
    for (const dispose of session.disposers.splice(0)) dispose();
    session.client = null;
    session.lastProjectedSignature = this.sessionProjectedSignature(session);
    this.releaseUnusedClient(client);
  }

  private releaseUnusedClient(client: AdeSyncClient): void {
    if (this.pendingChoice?.client === client) this.pendingChoice = null;
    client.disconnect();
    if (!this.availableClients.includes(client)) this.availableClients.push(client);
  }

  private emit(): void {
    this.updatedAt = Date.now();
    if (this.emitPending) return;
    this.emitPending = true;
    queueMicrotask(() => {
      this.emitPending = false;
      if (this.listeners.size === 0) return;
      const snapshot = this.getSnapshot();
      for (const listener of this.listeners) listener(snapshot);
    });
  }
}

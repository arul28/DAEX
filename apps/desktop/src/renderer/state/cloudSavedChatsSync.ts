/**
 * Puts a window's saved chats (see `cloudSavedChats.ts`) into the Work list: one
 * read of the account's list on a connection change or window focus, at most
 * every 30 s, never a poll. Transcripts are read only when a chat is opened.
 */

import { ADE_CLOUD_NAME } from "../../shared/adeCloudMachine";
import { reportPersistenceFailure } from "../lib/reportPersistenceFailure";
import { findMachineProject, remoteProjectBindingKey } from "../../shared/projectIdentity";
import type { CloudSavedChatRow, CloudSavedChatsListArgs } from "../../shared/cloudSavedChats";
import type { CloudLaneOverview, CloudProjectOverview } from "../../../../account-directory/src/cloud/contract";
import type { OpenProjectBinding } from "../../shared/types/core";
import type { LaneSummary } from "../../shared/types/lanes";
import type { TerminalSessionSummary } from "../../shared/types/sessions";
import type { RemoteRuntimeConnectionStatus } from "../../shared/types/remoteRuntime";
import type { AgentChatApi } from "../components/chat/agentChatApi";
import { isRuntimeTransportTimeoutError } from "../../shared/runtimeErrors";
import { sessionTurnLive } from "../../shared/sessionStatusPresentation";
import { wokenMachineConnectWaitMs } from "../../shared/wokenMachine";
import { isCloudMacInstanceId } from "../../shared/cloudMac";
import { projectStateKeyForBinding, rootAppStoreApi, surfaceStoresForProjectKey, type CrossMachineMachineLanes } from "./appStore";
import {
  adeCloudCloudComputersNow,
  adeCloudInstanceIdForMachine,
  adeCloudLaneComputerForMachine,
  adeCloudLaneComputersNow,
  adeCloudLaneIndexReadAtMs,
  cloudLaneIndexFresh,
} from "./adeCloudLaneIndex";
import { getChatLaunchEntry } from "./chatLaunchStore";
import { sameMachineKey } from "../../shared/machineAddress";
import { readWebAccountMachineKeys } from "./webAccountMachineKeys";
import { sameRepositoryNow } from "./accountProjectListStore";
import { projectPinOnMachine } from "../lib/machineConnect";
import { reconcileRowsByKey } from "../lib/stableIdentity";
import { MachineConnectError } from "../../shared/machineAddress";
import { adeCloudEnabled } from "./cloudAccess";
import { cloudBoxForMachine } from "../components/remoteTargets/cloudMachineModel";
import { watchedCloudMachines } from "../components/remoteTargets/useCloudMachines";
import { SAVED_CHATS_MACHINE_PREFIX, cloudLaneColorOf, isNativeSubagentCopy, savedChatsMachineKey } from "../../shared/cloudSavedChats";
import { isAdeAvailable } from "../lib/adeAvailability";
import {
  cloudConnectionMachineKey,
  goneSavedChatsMachineKey,
  isCloudPin,
  isSavedChatsMachineId,
  isSavedChatsPin,
  patchSavedChatLocations,
  rememberCloudConnectionTarget,
  replaceCloudConnectionTargets,
  registerSavedChatLocation,
  replaceSavedChatLocations,
  savedChatLane,
  savedChatLocation,
  savedChatSession,
  withSavedChatReads,
  SAVED_CHAT_COMPUTER_GONE_MESSAGE,
  type SavedChatLocation,
  type SavedChatReach,
} from "./cloudSavedChats";
import { sendThroughAdeCloudQueue } from "./adeCloudChatQueue";
import { startAdeCloudRestingReads } from "./adeCloudRestingReads";
import { isSavedTerminalSession, savedTerminalAddress, savedTerminalSession } from "./cloudSavedTerminals";
import { prRowKey, savedLanePrs } from "./savedPullRequests";
import { BRAND } from "../../shared/brand";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { scoutsByChatId } from "./botsStore";

/**
 * Slices holding a computer's saved chats that no live read has replaced yet.
 * A computer that wakes reads connected before its first list arrives: until
 * then its saved rows stay, or they would leave the list and come back. By
 * slice: when a read first found its computer awake, null while it rests.
 */
const slicesAwaitingLiveRead = new Map<string, number | null>();
/** A list that hasn't come by then won't: the computer no longer has this project, say. */
const LIVE_READ_WAIT_MS = 60_000;
/** Slices of cloud connections this window lost, kept until the saved chats read lists their rows again, each with the project it was lost in. */
const slicesAwaitingSavedRead = new Map<string, string | null>();

/** Keeps a lost cloud connection's rows listed until the next saved chats read. False: no such read can come. */
export function holdSliceUntilSavedRead(machineId: string): boolean {
  if (!window.ade?.cloud?.savedChats || !adeCloudEnabled()) return false;
  slicesAwaitingSavedRead.set(machineId, lastReadProjectKey);
  return true;
}

const isSliceOfMachineKey = (sliceId: string, machineKey: string | null | undefined): boolean =>
  sameMachineKey(savedChatsMachineKey(sliceId), machineKey);

/** The slice that shows this connected computer's rows from before it woke, until its own list is read. */
function sliceAwaitingLiveRead(targetId: string, machineKey: string): CrossMachineMachineLanes | null {
  const slices = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  for (const [id, awakeSinceMs] of slicesAwaitingLiveRead) {
    if (id !== targetId && !isSliceOfMachineKey(id, machineKey)) continue;
    const slice = slices[id];
    if (!slice) continue;
    if (awakeSinceMs == null) slicesAwaitingLiveRead.set(id, Date.now());
    else if (Date.now() - awakeSinceMs > LIVE_READ_WAIT_MS) continue;
    return slice;
  }
  return null;
}

/** A machine's own session list landed on its slice: its rows from before it woke go, in the same turn. */
export function noteLiveMachineRead(machineId: string, machineKey: string | null): void {
  slicesAwaitingLiveRead.delete(machineId);
  for (const id of [...slicesAwaitingLiveRead.keys()]) {
    if (!isSliceOfMachineKey(id, machineKey)) continue;
    slicesAwaitingLiveRead.delete(id);
    const store = rootAppStoreApi.getState();
    const slice = store.crossMachineLanesByMachineId[id];
    if (!slice) continue;
    // A saved chat opened from a link stays: the live list may not reach back to it.
    const hydrated = new Set([...hydratedSavedChatRows.values()].map((entry) => entry.sourceRow.chatId));
    const sessions = slice.sessions.filter((session) => hydrated.has(session.id));
    if (sessions.length === 0) store.dropCrossMachineLanes([id]);
    else store.mergeCrossMachineLanes({ machineId: id, machineName: slice.machineName, sessions });
  }
}

/** Every row the list shows of other machines, by session id, each with the account key of its machine. */
type ListedRows = ReadonlyMap<string, ReadonlyArray<{ session: TerminalSessionSummary; machineKey: string | null }>>;

function listedRowsNow(): ListedRows {
  const rows = new Map<string, Array<{ session: TerminalSessionSummary; machineKey: string | null }>>();
  for (const slice of Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId)) {
    const machineKey = sliceMachineKey(slice);
    for (const session of slice.sessions) {
      const same = rows.get(session.id);
      if (same) same.push({ session, machineKey });
      else rows.set(session.id, [{ session, machineKey }]);
    }
  }
  return rows;
}

const sliceMachineKey = (slice: Pick<CrossMachineMachineLanes, "machineId" | "accountMachineKey">): string | null =>
  savedChatsMachineKey(slice.machineId) ?? slice.accountMachineKey ?? cloudConnectionMachineKey(slice.machineId);

/**
 * A saved row with what the list showed for it until now and an older server
 * or computer leaves out: the start and the note (its last activity in place
 * of the start would move the row), and whether the person took a peer over
 * (without it the peer would leave its Lead).
 */
function withListedFacts(
  listed: ListedRows,
  session: TerminalSessionSummary,
  row: { machineKey: string; startedAt?: string | null },
  liveId = session.id,
): TerminalSessionSummary {
  const before = [...(listed.get(session.id) ?? []), ...(liveId !== session.id ? listed.get(liveId) ?? [] : [])];
  if (before.length === 0) return session;
  const first = before[0]!.session;
  const takenOver = session.spawnKind === "peer" && session.reportingTakenOver === undefined
    ? before.find(({ session: was, machineKey }) =>
        was.spawnKind === "peer" && was.reportingTakenOver !== undefined
        && was.orchestrationParentSessionId === session.orchestrationParentSessionId
        && sameMachineKey(machineKey, row.machineKey))?.session.reportingTakenOver
    : undefined;
  return {
    ...session,
    ...(row.startedAt ? {} : { startedAt: first.startedAt, ...(first.statusNote ? { statusNote: first.statusNote } : {}) }),
    ...(takenOver !== undefined ? { reportingTakenOver: takenOver } : {}),
  };
}

/** Computers a reach found off the account (contract C2 `not_in_account`): gone, whatever the lists say. */
const goneMachineKeys = new Set<string>();

/**
 * Latest live connectivity per connection target id from `remoteRuntime`
 * snapshots (`crossMachineLanes.ts`) and saved-chats refreshes. Used when a
 * target has no `crossMachineLanesByMachineId` slice — notably the active
 * remote tab's own `projectBinding`, which the foreign union excludes.
 */
let connectionOnlineByTargetId: ReadonlyMap<string, boolean> = new Map();
/** A snapshot named every target: one that is not in the map is not paired here any more. */
let connectionTargetsKnown = false;
/** Targets whose computer the account named deleted at the last read, whether their relay still reads connected or dropped. */
let deletedCloudTargetIds: ReadonlySet<string> = new Set();
export const isDeletedCloudTarget = (targetId: string): boolean => deletedCloudTargetIds.has(targetId);
/** Cloud targets the account named asleep, whether their relay still reads connected or dropped. */
let asleepCloudTargetIds: ReadonlySet<string> = new Set();
const connectionOnlineListeners = new Set<() => void>();

function replaceCloudConnectionOnline(next: ReadonlyMap<string, boolean>, targetsKnown: boolean): void {
  if (
    targetsKnown === connectionTargetsKnown
    && next.size === connectionOnlineByTargetId.size
    && [...next].every(([targetId, online]) => connectionOnlineByTargetId.get(targetId) === online)
  ) return;
  connectionOnlineByTargetId = next;
  connectionTargetsKnown = targetsKnown;
  for (const listener of connectionOnlineListeners) listener();
}

/**
 * Records live connection states from `remoteRuntime` snapshots for
 * `machineOnline`. A target that a snapshot does not name was removed, so the
 * open tab still bound to it reads as offline. `fromSnapshot: false`: no
 * snapshot came yet, so a missing target says nothing. `null` forgets every
 * target.
 */
export function noteCloudConnectionStates(
  connections: readonly RemoteRuntimeConnectionStatus[] | null,
  asleepTargetIds?: ReadonlySet<string>,
  fromSnapshot = true,
): void {
  asleepCloudTargetIds = asleepTargetIds ? new Set(asleepTargetIds) : new Set();
  const next = new Map<string, boolean>();
  for (const connection of connections ?? []) {
    const targetId = connection.target.id;
    next.set(targetId, connection.state === "connected" && !asleepCloudTargetIds.has(targetId));
  }
  replaceCloudConnectionOnline(next, connections != null && fromSnapshot);
}

function notifyCloudConnectionOnline(): void {
  for (const listener of connectionOnlineListeners) listener();
}

/** Calls the listener whenever a connection target's online state changes. */
export function subscribeCloudConnectionOnline(listener: () => void): () => void {
  connectionOnlineListeners.add(listener);
  return () => connectionOnlineListeners.delete(listener);
}

registerAccountOwnedCache("cloud: saved chats sync state", () => {
  goneMachineKeys.clear();
  deletedCloudTargetIds = new Set();
  asleepCloudTargetIds = new Set();
  replaceCloudConnectionOnline(new Map(), false);
  deletedSince.clear();
  patchedSince = [];
  deleteTick += 1;
  activeSavedReadTicks = new Map();
  hydratedAccountGeneration += 1;
  hydratedSavedChatRows.clear();
  wakeHolds.clear();
  slicesAwaitingLiveRead.clear();
  slicesAwaitingSavedRead.clear();
  lastReadAtMs = 0;
  lastReadProjectKey = null;
  savedIdsByScope.clear();
  forgetFailedReads();
});

const REFRESH_DEBOUNCE_MS = 500;
const MIN_REFRESH_INTERVAL_MS = 30_000;
/** After a failed read the next request waits only this long. */
const FAILED_READ_PAUSE_MS = 5_000;
const MAX_FAILED_READ_RETRIES = 3;

export type SavedChatsContext = {
  connections: readonly RemoteRuntimeConnectionStatus[];
  /** The tab's repo identity; null for a repo-less folder. */
  projectKey: string | null;
  /** Optional resting cloud computer key when `projectKey` is null (a repo-less sleeping cloud folder). */
  machineKey?: string | null;
  /** The tab's bound project id (used to scope repo-less folders and fallback-match rows without a `projectKey`). */
  projectId?: string | null;
  /** The connection the tab itself is open on, when it is one. */
  boundTargetId?: string | null;
  /** False once the window hid, or moved to another project or account: an answer for this read is then dropped. */
  isActive: () => boolean;
};

function savedChatsScopeKey(context: Pick<SavedChatsContext, "projectKey" | "machineKey" | "projectId">): string | null {
  if (context.projectKey) return context.projectKey;
  const key = context.machineKey?.trim();
  const projectId = context.projectId?.trim();
  return key && projectId ? `machine:${key.toLowerCase()}:${projectId}` : null;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let lastReadAtMs = 0;
/** The project that read was for: another project's tab reads at once. */
let lastReadProjectKey: string | null = null;
/** The saved rows each project's reads listed, by scope key: what a read that gets only a part may keep. */
const savedIdsByScope = new Map<string, Set<string>>();
let inFlight = false;
let failedReads = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** A forced read is waiting in the debounce. */
let forcePending = false;
/** A read asked for while one was running (a project switch); it runs next. */
let queuedContext: SavedChatsContext | null = null;

/**
 * Lanes and chats this window deleted, each with the tick of its delete. A
 * read that started before a delete still carries what it deleted and would
 * list it again: it leaves those out. A read that started after it is the
 * server's answer and decides; once one finishes, the mark goes.
 */
let deleteTick = 0;
const deletedSince = new Map<string, number>();
const deletedLaneKey = (laneId: string) => `lane\u0000${laneId}`;
const deletedChatKey = (chatId: string) => `chat\u0000${chatId}`;

/**
 * Saved chat rows explicitly hydrated via on-demand paginated deeplink lookup
 * (e.g. beyond the 10-page sidebar cap or belonging to a connected machine).
 * Retained across subsequent sidebar refreshes for the matching project scope
 * so refreshing page 1–10 never evicts an open hydrated saved chat or its read location.
 */
const MAX_HYDRATED_SAVED_CHATS = 50;
let hydratedAccountGeneration = 0;
const hydratedSavedChatRows = new Map<string, {
  /** Un-routed row as received from the account (with any local patches applied), re-routed on replay. */
  sourceRow: CloudSavedChatRow;
  /** When `sourceRow` was fetched from the account; stale `computer.state === "exists"` does not override newer cloud reads. */
  hydratedAtMs: number;
  computerGoneHint?: boolean;
  accountGeneration: number;
}>();

/** Current account generation for guarding async saved-chat hydration replies across account switches. */
export function currentSavedChatsAccountGeneration(): number {
  return hydratedAccountGeneration;
}

/** The server confirmed these deletes: a read that started before them can't list them again. */
export function noteCloudSavedChatsDeleted(deleted: { laneIds?: readonly string[]; chatIds?: Iterable<string> }): void {
  const tick = ++deleteTick;
  const deletedLanes = new Set(deleted.laneIds ?? []);
  const deletedChats = new Set(deleted.chatIds ?? []);
  for (const laneId of deletedLanes) deletedSince.set(deletedLaneKey(laneId), tick);
  for (const chatId of deletedChats) deletedSince.set(deletedChatKey(chatId), tick);
  for (const [key, entry] of hydratedSavedChatRows) {
    if (deletedChats.has(entry.sourceRow.chatId) || (entry.sourceRow.laneId && deletedLanes.has(entry.sourceRow.laneId))) {
      hydratedSavedChatRows.delete(key);
    }
  }
}

/** The delete clock now, for `forgetCloudSavedChatsDeleted`: take it before an undo is asked. */
export function savedChatsDeleteTick(): number {
  return deleteTick;
}

/** An undo brought these chats back: a read on its way may list them again. A delete made after `upTo` stands. */
export function forgetCloudSavedChatsDeleted(chatIds: Iterable<string>, upTo: number): void {
  for (const chatId of chatIds) {
    const key = deletedChatKey(chatId);
    if ((deletedSince.get(key) ?? Infinity) <= upTo) deletedSince.delete(key);
  }
}

/** What a client can change on a saved row, chat or CLI. */
export type SavedRowPatch = Partial<Pick<CloudSavedChatRow, "title" | "pinned" | "snoozedUntil" | "settledAt" | "workGroup">>;
/** Changes this window made, each with its tick on the delete clock: a read that started before one still answers with the older values. */
let patchedSince: Array<{ tick: number; sessionIds: ReadonlySet<string>; patch: SavedRowPatch }> = [];

/** `row` as a read that started at `startTick` returned it, with this window's later changes on it. */
function withLaterPatches<T extends SavedRowPatch>(startTick: number, sessionId: string, row: T): T {
  return patchedSince.reduce((shown, change) => (change.tick > startTick && change.sessionIds.has(sessionId) ? { ...shown, ...change.patch } : shown), row);
}

/** The account took a change to these saved sessions: every row this window holds of them shows it, and a read already on its way can't take it back. */
export function patchCloudSavedChatRows(chatIds: ReadonlySet<string>, patch: SavedRowPatch): void {
  patchedSince.push({ tick: ++deleteTick, sessionIds: new Set(chatIds), patch });
  patchSavedChatLocations(chatIds, patch);
  for (const entry of hydratedSavedChatRows.values()) {
    if (!chatIds.has(entry.sourceRow.chatId)) continue;
    entry.sourceRow = { ...entry.sourceRow, ...patch };
  }
}

/** Whether a read that started at `startTick` predates the delete of this lane or chat. */
function deletedAfter(startTick: number, laneId: string | null | undefined, chatId?: string | null): boolean {
  const lane = laneId ? deletedSince.get(deletedLaneKey(laneId)) : undefined;
  const chat = chatId ? deletedSince.get(deletedChatKey(chatId)) : undefined;
  return (lane != null && lane > startTick) || (chat != null && chat > startTick);
}

/** Active on-demand saved-chat lookup ticks: `forgetChangesBefore` keeps delete/patch records newer than the oldest active tick. */
let activeSavedReadTicks = new Map<number, number>();

/** Pin current delete/patch history for an in-flight on-demand saved-chat lookup; call `end()` in `finally`. */
export function beginSavedChatRead(): { tick: number; end: () => void } {
  const ticks = activeSavedReadTicks;
  const tick = deleteTick;
  ticks.set(tick, (ticks.get(tick) ?? 0) + 1);
  let ended = false;
  return {
    tick,
    end: () => {
      if (ended) return;
      ended = true;
      const count = ticks.get(tick) ?? 0;
      if (count <= 1) ticks.delete(tick);
      else ticks.set(tick, count - 1);
    },
  };
}

/** A read that started at `startTick` finished: the deletes and changes it saw are the server's now, unless an older on-demand lookup still needs them. */
function forgetChangesBefore(startTick: number): void {
  let retainFrom = startTick;
  for (const activeTick of activeSavedReadTicks.keys()) {
    if (activeTick < retainFrom) retainFrom = activeTick;
  }
  for (const [key, tick] of deletedSince) if (tick <= retainFrom) deletedSince.delete(key);
  patchedSince = patchedSince.filter((change) => change.tick > retainFrom);
}

/** Reads the list soon, unless it was read in the last 30 seconds. `force` skips that wait. */
export function scheduleCloudSavedChatsRefresh(context: () => SavedChatsContext, options?: { force?: boolean }): void {
  if (!window.ade?.cloud?.savedChats) return;
  if (timer) clearTimeout(timer);
  // A plain request that replaces a forced one inside the debounce keeps it forced.
  forcePending ||= options?.force === true;
  timer = setTimeout(() => {
    timer = null;
    const force = forcePending;
    forcePending = false;
    // Inside the debounce, so a window just opened has its access answer by now.
    if (!adeCloudEnabled()) return;
    const next = context();
    if (!force && savedChatsScopeKey(next) === lastReadProjectKey && Date.now() - lastReadAtMs < MIN_REFRESH_INTERVAL_MS) return;
    if (force) failedReads = 0;
    void refreshCloudSavedChats(next);
  }, REFRESH_DEBOUNCE_MS);
}

/**
 * The connection of the computer with this account key. ADE Web names its
 * connections by environment id and leaves `pairedMachine.machineKey` empty;
 * its key map says which account computer each one is.
 */
const connectionFor = (
  connections: readonly RemoteRuntimeConnectionStatus[],
  machineKey: string,
  instanceId: string | null,
): RemoteRuntimeConnectionStatus | null =>
  connections.find((connection) => sameMachineKey(connection.target.pairedMachine?.machineKey, machineKey))
  ?? connections.find((connection) => sameMachineKey(readWebAccountMachineKeys().get(connection.target.id), machineKey))
  ?? (instanceId
    ? connections.find((connection) => connection.target.hostname?.trim().toLowerCase() === instanceId.toLowerCase())
    : undefined)
  ?? null;

/**
 * The project's name for a binding made from saved data: the folder's name,
 * else the repository's name from its origin. Never the computer's name: a
 * row's line names the project (rule A), and the binding's `displayName` is
 * the project's.
 */
function savedProjectName(rootPath: string | null | undefined, origin: string | null | undefined): string {
  const last = (value: string | null | undefined) =>
    (value ?? "").trim().replace(/[\\/]+$/, "").split(/[\\/:]/).pop()?.replace(/\.git$/i, "") ?? "";
  return last(rootPath) || last(origin) || "Project";
}

const savedBinding = (machineId: string, row: CloudSavedChatRow, runtimeName: string): OpenProjectBinding => ({
  kind: "remote",
  key: `${machineId}:${row.projectKey ?? ""}`,
  targetId: machineId,
  runtimeName,
  transport: "paired",
  // The computer's ADE Cloud id: the chat's chip names the lane, not the computer.
  ...(row.instanceId ? { hostname: row.instanceId } : {}),
  projectId: row.projectId ?? row.projectKey ?? row.machineKey,
  rootPath: row.projectRoot ?? "",
  displayName: savedProjectName(row.projectRoot, row.projectKey),
  // The repository address: an account read of this pin (files, History) needs it.
  ...(row.projectKey ? { gitOriginUrl: row.projectKey } : {}),
});

const realBinding = (
  connection: RemoteRuntimeConnectionStatus,
  row: CloudSavedChatRow,
): OpenProjectBinding | null => {
  // By id, then by folder (older rows carry the project's database id, not the
  // id the machine routes by), then the machine's only project. Never a guess
  // among several: the row's own id goes, and the machine answers for it.
  const projects = connection.projects ?? [];
  const project = findMachineProject(projects, { projectId: row.projectId, rootPath: row.projectRoot })
    ?? (projects.length === 1 ? projects[0] : undefined);
  const projectId = project?.projectId ?? row.projectId;
  if (!projectId) return null;
  return {
    kind: "remote",
    key: remoteProjectBindingKey(connection.target.id, projectId),
    targetId: connection.target.id,
    runtimeName: connection.target.name,
    transport: "paired",
    ...(connection.target.hostname ? { hostname: connection.target.hostname } : {}),
    projectId,
    rootPath: project?.rootPath ?? row.projectRoot ?? "",
    displayName: project?.displayName ?? savedProjectName(row.projectRoot, row.projectKey),
  };
};

/** A saved chat row, listed under the machine its lane is on now (`savedOnMachineKey`: where its copy was saved). */
type RoutedSavedChatRow = CloudSavedChatRow & { savedOnMachineKey?: string; sourceRow?: CloudSavedChatRow };

/**
 * Contract C3 for saved chats: a chat whose lane moved to a new computer is
 * listed under that computer, from the old computer's saved copy until the new
 * one saves its own. One row per chat and machine: the newest copy.
 */
function routeSavedChatsToLaneComputers(rows: readonly CloudSavedChatRow[]): RoutedSavedChatRow[] {
  const lanes = adeCloudLaneComputersNow();
  const kept = new Map<string, RoutedSavedChatRow>();
  for (const row of rows) {
    const lane = row.laneId ? lanes.find((computer) => computer.laneId === row.laneId) : undefined;
    // Only a copy from a computer that is no longer any lane's moves.
    const movedTo = lane?.machineKey && !sameMachineKey(lane.machineKey, row.machineKey)
      && !lanes.some((computer) => sameMachineKey(computer.machineKey, row.machineKey))
      ? { machineKey: lane.machineKey, instanceId: lane.instanceId }
      : null;
    const routed: RoutedSavedChatRow = movedTo
      ? { ...row, machineKey: movedTo.machineKey, instanceId: movedTo.instanceId, savedOnMachineKey: row.machineKey, sourceRow: row }
      : row;
    const key = `${routed.machineKey.toLowerCase()}\u0000${routed.chatId}`;
    const current = kept.get(key);
    if (!current || routed.updatedAt > current.updatedAt) kept.set(key, routed);
  }
  return [...kept.values()];
}

/** Chats the server answers per page (its most), and how many pages one read takes. */
const SAVED_CHATS_PAGE = 500;
const SAVED_CHATS_MAX_PAGES = 10;

/**
 * Follow remaining saved-chat pages from an initial page (`overview.chats` or
 * `bridge.list`), deduplicating by `(machineKey, chatId)` keeping the newer
 * copy. A page that fails after the first keeps what the earlier pages read
 * (`pageFailed`). `partMissing`: the last page was not reached, for that reason
 * or because there are more pages than one read takes.
 */
async function paginateSavedChats(
  bridge: NonNullable<NonNullable<Window["ade"]["cloud"]>["savedChats"]>,
  context: SavedChatsContext,
  initialChats: readonly CloudSavedChatRow[],
  initialCursor: string | null,
  maxContinuationPages: number,
): Promise<{ chats: CloudSavedChatRow[]; partMissing: boolean; pageFailed: boolean }> {
  let cursor: string | null = initialCursor;
  if (!cursor) {
    return { chats: [...initialChats], partMissing: false, pageFailed: false };
  }
  let pageFailed = false;
  const merged = new Map<string, CloudSavedChatRow>();
  const recordRow = (row: CloudSavedChatRow): void => {
    const key = `${row.machineKey.toLowerCase()}\u0000${row.chatId}`;
    const existing = merged.get(key);
    if (!existing || row.updatedAt > existing.updatedAt) merged.set(key, row);
  };
  for (const row of initialChats) recordRow(row);
  for (let page = 0; cursor && page < maxContinuationPages && context.isActive(); page += 1) {
    const query: CloudSavedChatsListArgs = context.projectKey
      ? { projectKey: context.projectKey, limit: SAVED_CHATS_PAGE, cursor }
      : { machineKey: context.machineKey ?? null, limit: SAVED_CHATS_PAGE, cursor };
    const next: { chats: CloudSavedChatRow[]; nextCursor: string | null } | null = await bridge.list(query).catch((error: unknown) => {
      console.warn("[cloud] a later saved chats page failed; the list keeps the pages read", error instanceof Error ? error.message : String(error));
      return null;
    });
    if (!next) {
      pageFailed = true;
      break;
    }
    for (const row of next.chats) recordRow(row);
    cursor = next.nextCursor;
  }
  return { chats: [...merged.values()], partMissing: Boolean(cursor), pageFailed };
}

/** The account machine key a saved row routes to under lane-move rules (`routeSavedChatsToLaneComputers`), or null. */
export function routedSavedChatMachineKey(row: CloudSavedChatRow): string | null {
  return routeSavedChatsToLaneComputers([row])[0]?.machineKey?.trim() || null;
}

/**
 * Checks whether a machine is known in the live DAEX Cloud index — covering both
 * lane computers (`state.computers`) and bare/personal/scout DAEX Cloud computers
 * (`state.cloudComputers`) — and returns its last known runtime state when present.
 */
function cloudIndexPresenceForMachine(
  machineKey: string,
  hostname: string | null | undefined,
  laneComputer: ReturnType<typeof adeCloudLaneComputerForMachine>,
): { inCloudIndex: boolean; cloudComputerState: string | null } {
  if (laneComputer) {
    return { inCloudIndex: true, cloudComputerState: laneComputer.state };
  }
  const instanceId = adeCloudInstanceIdForMachine({ machineKey, hostname });
  if (!instanceId) {
    return { inCloudIndex: false, cloudComputerState: null };
  }
  const cloudComputer = adeCloudCloudComputersNow().find((entry) => entry.instanceId === instanceId) ?? null;
  return { inCloudIndex: true, cloudComputerState: cloudComputer?.facts?.state ?? null };
}

/**
 * Shared non-cloud row guard: rows the server says no DAEX Cloud computer ever
 * saved (`computer: null`) belong to one of the user's own machines and must
 * never hydrate or list as deleted DAEX Cloud computers.
 */
function isNonCloudSavedRow(
  row: RoutedSavedChatRow,
  box: ReturnType<typeof cloudBoxForMachine>,
  laneComputer: ReturnType<typeof adeCloudLaneComputerForMachine>,
  inCloudIndex: boolean,
): boolean {
  return !box && !laneComputer && !inCloudIndex && !row.savedOnMachineKey && row.computer === null;
}

/**
 * Finds an already-live session owned by this computer — either in a foreign
 * connected machine's cross-machine slice or in the active remote tab's own
 * surface/root session cache (scoped strictly to the active binding's state key).
 */
function findLiveSessionForMachine(
  store: ReturnType<typeof rootAppStoreApi.getState>,
  machineKey: string,
  targetId: string | null,
  chatId: string,
): TerminalSessionSummary | null {
  for (const slice of Object.values(store.crossMachineLanesByMachineId)) {
    if (isSavedChatsMachineId(slice.machineId) || slice.online !== true) continue;
    const matchesMachine = (targetId != null && slice.machineId === targetId)
      || sameMachineKey(slice.accountMachineKey ?? cloudConnectionMachineKey(slice.machineId), machineKey);
    if (!matchesMachine) continue;
    const live = slice.sessions.find((entry) => entry.id === chatId && !entry.cloudSavedCopy);
    if (live) return live;
  }
  const activeBinding = store.projectBinding;
  if (activeBinding?.kind === "remote") {
    const activeMatches = (targetId != null && activeBinding.targetId === targetId)
      || sameMachineKey(cloudConnectionMachineKey(activeBinding.targetId), machineKey);
    if (activeMatches && machineOnline(activeBinding.targetId)) {
      const stateKey = projectStateKeyForBinding(activeBinding);
      if (stateKey) {
        for (const surface of surfaceStoresForProjectKey(stateKey)) {
          const hit = surface.getState().sessionsCacheByProject[stateKey]?.find((entry) => entry.id === chatId && !entry.cloudSavedCopy);
          if (hit) return hit;
        }
        const rootHit = store.sessionsCacheByProject[stateKey]?.find((entry) => entry.id === chatId && !entry.cloudSavedCopy);
        if (rootHit) return rootHit;
      }
    }
  }
  return null;
}

type SavedMachineFacts = {
  connection: RemoteRuntimeConnectionStatus | null;
  gone: boolean;
  resting: boolean;
  name: string | null;
  laneComputer: boolean;
};

/**
 * Resolves `{ computerGone, resting }` consistently across `hydrateSavedChatRowInUnion`
 * and `refreshCloudSavedChats` replay so on-demand hydration and refreshes never drift.
 */
function resolveSavedChatComputerState(args: {
  machineKey: string;
  routed: RoutedSavedChatRow;
  box: ReturnType<typeof cloudBoxForMachine>;
  laneComputer: ReturnType<typeof adeCloudLaneComputerForMachine>;
  inCloudIndex: boolean;
  cloudComputerState: string | null;
  cloudBoxes: readonly NonNullable<ReturnType<typeof watchedCloudMachines>>["machines"][number][] | null;
  hasConnection: boolean;
  facts?: SavedMachineFacts | null;
  computerGoneHint?: boolean;
  previousComputerGone?: boolean;
  /** False when replaying a row older than the latest live cloud-computers read. */
  allowToldExists: boolean;
}): { computerGone: boolean; resting: boolean } {
  const {
    machineKey,
    routed,
    box,
    laneComputer,
    inCloudIndex,
    cloudComputerState,
    cloudBoxes,
    hasConnection,
    facts,
    computerGoneHint,
    previousComputerGone,
    allowToldExists,
  } = args;
  const told = !routed.savedOnMachineKey ? (routed.computer ?? null) : null;
  // When replaying a hydrated row older than the latest live cloud-computers
  // read, discard its stale `exists` answer across EVERY branch so `cloudBoxes`
  // and `cloudLaneIndexFresh()` can still detect that the computer was deleted.
  const answer = told?.state === "exists" && !allowToldExists ? null : told;
  const existsNow = answer?.state === "exists"
    || box != null
    || (answer?.state !== "deleted" && (laneComputer != null || inCloudIndex));
  const computerGone = facts
    ? facts.gone
    : (
        goneMachineKeys.has(machineKey.toLowerCase())
        || (!existsNow && (
          (!routed.savedOnMachineKey && computerGoneHint === true)
          || previousComputerGone === true
          || answer?.state === "deleted"
          || (cloudBoxes != null ? true : !answer && !hasConnection && cloudLaneIndexFresh())
        ))
      );
  const knownState = box?.state ?? laneComputer?.state ?? cloudComputerState ?? null;
  const resting = facts
    ? facts.resting
    : (computerGone || (knownState != null && knownState !== "running"));
  return { computerGone, resting };
}

function resolveSavedMachineName(args: {
  laneComputer: ReturnType<typeof adeCloudLaneComputerForMachine>;
  connection: RemoteRuntimeConnectionStatus | null;
  box: ReturnType<typeof cloudBoxForMachine>;
  computerGone: boolean;
  previousName?: string | null;
}): string {
  const { laneComputer, connection, box, computerGone, previousName } = args;
  return (laneComputer ? ADE_CLOUD_NAME : null)
    ?? connection?.target.name
    ?? box?.name
    ?? (computerGone ? null : previousName)
    ?? ADE_CLOUD_NAME;
}

/**
 * Hydrate a single saved chat row discovered via on-demand paginated lookup
 * into the cross-machine union under its resting paired slice or synthetic
 * `cloud-saved:<machineKey>` slice, and register its saved-copy read location
 * so Work opens it cleanly even if it sat past the sidebar's 10-page sync cap
 * or belongs to an already-connected machine whose live list does not include
 * that archived session.
 */
export function hydrateSavedChatRowInUnion(
  row: CloudSavedChatRow,
  options?: { accountGeneration?: number; startDeleteTick?: number; computerGone?: boolean },
): TerminalSessionSummary | null {
  if (options?.accountGeneration !== undefined && options.accountGeneration !== hydratedAccountGeneration) {
    return null;
  }
  if (isNativeSubagentCopy(row)) return null;
  if (options?.startDeleteTick !== undefined && deletedAfter(options.startDeleteTick, row.laneId, row.chatId)) {
    return null;
  }
  const sourceRow: CloudSavedChatRow = options?.startDeleteTick !== undefined
    ? withLaterPatches(options.startDeleteTick, row.chatId, row)
    : row;
  const routed = routeSavedChatsToLaneComputers([sourceRow])[0];
  const machineKey = routed?.machineKey?.trim();
  if (!routed || !machineKey) return null;
  const cloud = watchedCloudMachines();
  const cloudBoxes = cloud?.state === "ok" && !cloud.computersUnread ? cloud.machines : null;
  const box = cloudBoxes ? cloudBoxForMachine(cloudBoxes, { machineKey, hostname: routed.instanceId }) : null;
  const laneComputer = adeCloudLaneComputerForMachine({ machineKey, hostname: routed.instanceId });
  const { inCloudIndex, cloudComputerState } = cloudIndexPresenceForMachine(machineKey, routed.instanceId, laneComputer);
  if (isNonCloudSavedRow(routed, box, laneComputer, inCloudIndex)) {
    return null;
  }
  const store = rootAppStoreApi.getState();
  const existingLiveSession = findLiveSessionForMachine(store, machineKey, null, routed.chatId);
  if (existingLiveSession) {
    return existingLiveSession;
  }
  const pairedRestingSlice = Object.values(store.crossMachineLanesByMachineId).find((slice) =>
    !isSavedChatsMachineId(slice.machineId)
    && slice.online === false
    && sameMachineKey(slice.accountMachineKey ?? cloudConnectionMachineKey(slice.machineId), machineKey),
  ) ?? null;
  const machineId = pairedRestingSlice?.machineId ?? `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
  const previous = pairedRestingSlice ?? store.crossMachineLanesByMachineId[machineId] ?? null;
  const { computerGone, resting } = resolveSavedChatComputerState({
    machineKey,
    routed,
    box,
    laneComputer,
    inCloudIndex,
    cloudComputerState,
    cloudBoxes,
    hasConnection: pairedRestingSlice != null,
    computerGoneHint: options?.computerGone,
    previousComputerGone: previous?.computerGone === true,
    allowToldExists: options?.computerGone !== true,
  });
  const machineName = resolveSavedMachineName({
    laneComputer,
    connection: null,
    box,
    computerGone,
    previousName: previous?.machineName,
  });
  const binding = previous?.binding ?? savedBinding(machineId, routed, machineName);
  const session = savedChatSession(routed, computerGone, resting);
  const lane = savedChatLane(routed);
  const existingLanes = previous?.lanes ?? [];
  const nextLanes = existingLanes.some((entry) => entry.id === lane.id)
    ? existingLanes
    : [...existingLanes, lane];
  const nextSessions = [
    ...(previous?.sessions ?? []).filter((entry) => entry.id !== session.id),
    session,
  ];
  const location: SavedChatLocation = {
    machineKey,
    readMachineKey: routed.savedOnMachineKey ?? machineKey,
    chatId: routed.chatId,
    machineId,
    computerGone,
    row: routed,
    sourceRow,
  };
  const hydratedKey = `${sourceRow.machineKey.toLowerCase()}\u0000${routed.chatId}`;
  // Drop any older hydrated entry for the same chat that routes onto this same
  // machine (e.g. hydrated from old box A, then later hydrated from new box B)
  // so replay never emits duplicate sessions or prefers the older copy.
  for (const [existingKey, existingEntry] of hydratedSavedChatRows) {
    if (existingKey === hydratedKey || existingEntry.sourceRow.chatId !== routed.chatId) continue;
    const existingRouted = routeSavedChatsToLaneComputers([existingEntry.sourceRow])[0];
    if (existingRouted && sameMachineKey(existingRouted.machineKey, machineKey)) {
      if (existingEntry.sourceRow.updatedAt <= sourceRow.updatedAt) {
        hydratedSavedChatRows.delete(existingKey);
      }
    }
  }
  hydratedSavedChatRows.delete(hydratedKey);
  hydratedSavedChatRows.set(hydratedKey, {
    sourceRow,
    hydratedAtMs: Date.now(),
    ...(options?.computerGone === true ? { computerGoneHint: true } : {}),
    accountGeneration: hydratedAccountGeneration,
  });
  while (hydratedSavedChatRows.size > MAX_HYDRATED_SAVED_CHATS) {
    const oldestKey = hydratedSavedChatRows.keys().next().value;
    if (oldestKey === undefined) break;
    hydratedSavedChatRows.delete(oldestKey);
  }
  registerSavedChatLocation(binding.key, location);
  store.mergeCrossMachineLanes({
    machineId,
    machineName,
    targetId: pairedRestingSlice ? (pairedRestingSlice.targetId ?? pairedRestingSlice.machineId) : null,
    accountMachineKey: machineKey,
    projectId: binding.kind === "remote" ? binding.projectId : null,
    binding,
    online: false,
    computerGone,
    lanes: nextLanes,
    sessions: nextSessions,
    error: null,
  });
  return session;
}

/**
 * Whether the read of `context` may go on. One that stops here (the window hid,
 * the project changed) wrote nothing, so it is no read: the next request goes at
 * once, not after the 30 s wait. A forced one would be lost otherwise, and the
 * chat of a computer that fell asleep then would keep reading as working.
 */
function stillWanted(context: SavedChatsContext): boolean {
  if (context.isActive()) return true;
  lastReadAtMs = 0;
  return false;
}

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function forgetFailedReads(): void {
  failedReads = 0;
  cancelRetry();
}

/** Nobody shows the list now: a read that still waits could run at the next attach before its first connection snapshot, with the old connections. That snapshot reads at once instead. */
export function dropWaitingCloudSavedChatsRead(): void {
  if (!retryTimer && !timer) return;
  if (timer) clearTimeout(timer);
  timer = null;
  forcePending = false;
  cancelRetry();
  lastReadAtMs = 0;
}

/**
 * A read that failed, or a part of it, does not use up the 30 s wait. A
 * computer that went away asks only once, and the person may only look at the
 * window: a few tries follow by themselves. After them the wait counts again,
 * so a part that always fails is not read at every focus.
 */
function readFailed(context: SavedChatsContext, applyingRows = false): void {
  if (!stillWanted(context)) return;
  failedReads += 1;
  cancelRetry();
  if (failedReads > MAX_FAILED_READ_RETRIES) {
    if (applyingRows && !queuedContext) reportPersistenceFailure("saved_chats_sync", "apply_failed");
    return;
  }
  lastReadAtMs = Date.now() - (MIN_REFRESH_INTERVAL_MS - FAILED_READ_PAUSE_MS);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    // A newer request is on its way already.
    if (timer || inFlight || !context.isActive() || !adeCloudEnabled()) return;
    void refreshCloudSavedChats(context);
  }, FAILED_READ_PAUSE_MS * failedReads);
}

export async function refreshCloudSavedChats(context: SavedChatsContext): Promise<void> {
  const bridge = window.ade?.cloud?.savedChats;
  if (inFlight) {
    queuedContext = context;
    return;
  }
  startAdeCloudRestingReads();
  const scopeKey = savedChatsScopeKey(context);
  if (!bridge || !scopeKey) return;
  if (!stillWanted(context)) return;
  inFlight = true;
  lastReadAtMs = Date.now();
  // Each project gets its own tries after a failed read.
  if (scopeKey !== lastReadProjectKey) failedReads = 0;
  lastReadProjectKey = scopeKey;
  // Deletes confirmed after this tick are newer than this read's answer.
  const startTick = deleteTick;
  let applyingRows = false;
  try {
    // Read the project's DAEX Cloud overview first when keyed by repository: it
    // already includes the first page of saved chats alongside lanes, sessions,
    // and Git summaries. For a repo-less resting cloud folder, list by machineKey.
    let overviewFailed = false;
    const answer = await readProjectOverview(context.projectKey).catch((error: unknown) => {
      console.warn("[cloud] the project overview read failed", error instanceof Error ? error.message : String(error));
      overviewFailed = true;
      return null;
    });
    if (!stillWanted(context)) return;
    // An archived lane and its chats are in Settings › Deleted & Archived, and in no list here.
    const archivedLaneIds = new Set((answer?.lanes ?? []).flatMap((lane) => (lane.archivedAt != null ? [lane.laneId] : [])));
    const overview = answer && archivedLaneIds.size
      ? { ...answer, lanes: answer.lanes.filter((lane) => !archivedLaneIds.has(lane.laneId)), sessions: answer.sessions?.filter((row) => !row.laneId || !archivedLaneIds.has(row.laneId)) }
      : answer;
    let list: Awaited<ReturnType<typeof paginateSavedChats>> | null;
    if (overview && Array.isArray(overview.chats)) {
      // Overview carries a smaller first page (50 rows vs 500), so allow a full
      // `SAVED_CHATS_MAX_PAGES` continuation budget to preserve 5,000+ chat coverage.
      list = await paginateSavedChats(bridge, context, overview.chats as CloudSavedChatRow[], overview.nextChatCursor ?? null, SAVED_CHATS_MAX_PAGES);
    } else {
      const firstQuery: CloudSavedChatsListArgs = context.projectKey
        ? { projectKey: context.projectKey, limit: SAVED_CHATS_PAGE }
        : { machineKey: context.machineKey ?? null, limit: SAVED_CHATS_PAGE };
      const first = await bridge.list(firstQuery);
      list = first ? await paginateSavedChats(bridge, context, first.chats, first.nextCursor, SAVED_CHATS_MAX_PAGES - 1) : null;
    }
    if (!list) return readFailed(context);
    if (!stillWanted(context)) return;
    // A CTO or scout whose home is a DAEX Cloud computer has its chat saved with
    // the others, and a saved row does not say whose it is; its scout does. It
    // is read on the scout's own page, so it lists nowhere here.
    const scoutChats = list.chats.length || hydratedSavedChatRows.size ? await scoutsByChatId() : new Map<string, string>();
    if (!stillWanted(context)) return;
    // All bridge reads have settled. Only the renderer applies the rows.
    applyingRows = true;
    const store = rootAppStoreApi.getState();
    // Live here: connected, not named asleep by the account, and its rows not
    // dimmed. A connection can stay up after its computer stopped answering
    // (ADE Web's relay holds it), and the list hides a dimmed live slice: its
    // saved copies show instead.
    const liveHere = (connection: RemoteRuntimeConnectionStatus | null) =>
      connection?.state === "connected"
      && !asleepCloudTargetIds.has(connection.target.id)
      && store.crossMachineLanesByMachineId[connection.target.id]?.online !== false;
    const byMachine = new Map<string, RoutedSavedChatRow[]>();
    // Only this project's chats, as the server filters them: a row that names
    // another project never lists in this tab. A repository renamed on GitHub
    // keeps its chats under each address it had (a computer cloned after the
    // rename saves under the new one), and the server answers every address of
    // it, so the check joins addresses the same way.
    const projectChats = list.chats.filter((row) =>
      (context.projectKey
        ? (!row.projectKey || sameRepositoryNow(row.projectKey, context.projectKey))
        : (context.projectId != null && row.projectId === context.projectId))
      && !scoutChats.has(row.chatId)
      && !isNativeSubagentCopy(row)
      && !(row.laneId && archivedLaneIds.has(row.laneId))
      && !deletedAfter(startTick, row.laneId, row.chatId),
    ).map((row) => withLaterPatches(startTick, row.chatId, row));
    for (const row of routeSavedChatsToLaneComputers(projectChats)) {
      const rows = byMachine.get(row.machineKey);
      if (rows) rows.push(row);
      else byMachine.set(row.machineKey, [row]);
    }
    const nextLocations: Array<{ pinKey: string; location: SavedChatLocation }> = [];
    const keptSyntheticIds = new Set<string>();
    // Slices that hold a lane computer of this project: they stay for their lane.
    const laneSliceIds = new Set<string>();
    // Slices this read put this project's saved copies on.
    const savedSliceIds = new Set<string>();
    // Slices this read put saved chats on (distinguished from terminal-only slices).
    const chatSliceIds = new Set<string>();
    // The account's cloud computers, when a surface keeps that list current.
    // A computer missing from it was deleted, even while this desktop still
    // holds a saved connection to it (a move made on another desktop).
    const cloud = watchedCloudMachines();
    // A list whose computers the server did not give (`computersUnread`) says nothing about them.
    const cloudBoxes = cloud?.state === "ok" && !cloud.computersUnread ? cloud.machines : null;
    const machineFacts = new Map<string, SavedMachineFacts>();
    // Machines whose copies moved there with their lane (lowercase keys): no
    // ADE Cloud computer, so their saved CLI copies list nowhere either.
    const notCloudMachineKeys = new Set<string>();
    for (const [machineKey, rows] of byMachine) {
      const lowerKey = machineKey.toLowerCase();
      const connection = connectionFor(context.connections, machineKey, rows[0]!.instanceId);
      const box = cloudBoxes ? cloudBoxForMachine(cloudBoxes, { machineKey, hostname: rows[0]!.instanceId }) : null;
      const laneComputer = adeCloudLaneComputerForMachine({ machineKey, hostname: rows[0]!.instanceId });
      const { inCloudIndex, cloudComputerState } = cloudIndexPresenceForMachine(machineKey, rows[0]!.instanceId, laneComputer);
      // Copies the server says no ADE Cloud computer ever saved (`computer:
      // null`): they moved to one of the person's own machines with its lane.
      // That machine lists its own chats, and one removed from the account is
      // not a deleted ADE Cloud computer, so they list nowhere. An older
      // server sends no field (undefined) and decides nothing here.
      if (rows.every((row) => isNonCloudSavedRow(row, box, laneComputer, inCloudIndex))) {
        byMachine.delete(machineKey);
        notCloudMachineKeys.add(lowerKey);
        continue;
      }
      // Gone only when the account says so: the list's own answer for the
      // computer that saved the chats (a row moved to its lane's new computer
      // speaks for the old one, so it doesn't count), the live computer list,
      // the fresh lane index, or a reach that found it off the account.
      const answers = rows.flatMap((row) => (!row.savedOnMachineKey && row.computer ? [row.computer] : []));
      const told = answers.find((answer) => answer.state === "exists") ?? answers[0] ?? null;
      const existsInCloud = box != null || laneComputer != null || inCloudIndex;
      // A row that says the computer exists outweighs a computer list that lacks it: one short or
      // kept list read must never send a stopped computer's next message to a new computer.
      // Conversely, a fresh server `deleted` answer must not be overridden by a stale
      // `adeCloudLaneIndex` snapshot that has not refreshed since before the deletion.
      const gone = goneMachineKeys.has(lowerKey)
        || (told?.state === "deleted" && box == null)
        || (told?.state !== "exists" && (cloudBoxes != null ? !existsInCloud : !told && !connection && cloudLaneIndexFresh() && !existsInCloud));
      const knownState = box?.state ?? laneComputer?.state ?? cloudComputerState ?? null;
      const resting = gone || knownState === "asleep" || knownState === "stopped" || knownState === "stopping";
      // A lane's own computer reads as ADE Cloud, asleep or awake, as the live
      // list names it; its connection keeps the lane name it was made with.
      machineFacts.set(lowerKey, { connection, gone, resting, name: laneComputer ? ADE_CLOUD_NAME : box?.name ?? null, laneComputer: laneComputer != null });
    }
    const cloudTargets = new Map<string, string>();
    const deletedTargetIds = new Set<string>();
    for (const [machineKey] of byMachine) {
      const facts = machineFacts.get(machineKey.toLowerCase())!;
      if (!facts.connection) continue;
      if (facts.gone) deletedTargetIds.add(facts.connection.target.id);
      else cloudTargets.set(facts.connection.target.id, machineKey);
    }
    deletedCloudTargetIds = deletedTargetIds;
    // A cloud computer with no saved chat of this project yet (its first chat
    // runs now) is a cloud connection too: its sleep shows, and a send wakes it.
    const knownCloudComputers: Array<{ machineKey: string | null; instanceId: string | null }> = [
      ...(cloudBoxes ?? []),
      ...adeCloudLaneComputersNow(),
      ...adeCloudCloudComputersNow(),
    ];
    for (const computer of knownCloudComputers) {
      const machineKey = computer.machineKey;
      if (!machineKey || machineFacts.has(machineKey.toLowerCase()) || goneMachineKeys.has(machineKey.toLowerCase())) continue;
      const connection = connectionFor(context.connections, machineKey, computer.instanceId);
      if (connection && !cloudTargets.has(connection.target.id)) cloudTargets.set(connection.target.id, machineKey);
    }
    replaceCloudConnectionTargets(cloudTargets);
    // One computer shows each chat. After a move, the new computer saves the
    // same chats (same ids) as the old one. A computer that still exists wins
    // over a deleted one; between two that exist, a connected one, then the
    // newer copy. Object order never decides.
    const ownerByChatId = new Map<string, { machineKey: string; connected: boolean; updatedAt: number }>();
    for (const [machineKey, rows] of byMachine) {
      const facts = machineFacts.get(machineKey.toLowerCase())!;
      if (facts.gone) continue;
      const connected = liveHere(facts.connection);
      for (const row of rows) {
        const current = ownerByChatId.get(row.chatId);
        if (
          !current
          || (connected && !current.connected)
          || (connected === current.connected && row.updatedAt > current.updatedAt)
        ) ownerByChatId.set(row.chatId, { machineKey, connected, updatedAt: row.updatedAt });
      }
    }
    const listedBefore = listedRowsNow();
    // A read that got only a part is no proof that a row is gone: what it didn't
    // name stays as listed, until a whole read or the computer's own list says
    // so. Never another project's rows (a tab switch), nor a row this read
    // shows on another computer, nor one deleted here.
    const terminalsMissing = overviewFailed || overview?.nextSessionCursor != null;
    const partial = overviewFailed || list.partMissing || terminalsMissing;
    const listedIds = partial ? savedIdsByScope.get(scopeKey) : undefined;
    const namedChatIds = new Set(list.chats.map((row) => row.chatId));
    const namedTerminalIds = new Set((overview?.sessions ?? []).map((row) => row.sessionId));
    const stillHeld = (session: TerminalSessionSummary): boolean =>
      session.cloudSavedCopy === true
      && listedIds?.has(session.id) === true
      && (isSavedTerminalSession(session)
        ? terminalsMissing && !namedTerminalIds.has(savedTerminalAddress(session.id)!.sessionId)
        : list.partMissing && !namedChatIds.has(session.id))
      && !deletedAfter(-1, session.laneId, session.id);
    /** Its computer is live here and its own list came (or lists in the tab itself): nothing saved shows for it. */
    const ownListRead = (slice: CrossMachineMachineLanes): boolean => {
      const machineKey = sliceMachineKey(slice);
      const connection = context.connections.find((entry) => entry.target.id === slice.machineId)
        ?? (machineKey ? connectionFor(context.connections, machineKey, null) : null);
      if (!connection || !liveHere(connection)) return false;
      return connection.target.id === context.boundTargetId || !machineKey || !sliceAwaitingLiveRead(connection.target.id, machineKey);
    };
    // Machines whose own saved chats show (the lane fallback below is for the rest).
    const showsSavedChats = new Set<string>();
    // Each slice's lane colors from its saved chats, for the terminal pass below.
    const chatLaneColorsByMachineId = new Map<string, Map<string, SavedLaneColor>>();
    // Chats written by the fresh server list (`byMachine`), keyed by `lowerMachineKey\0chatId`,
    // so hydrated replay refreshes its cached sourceRow instead of overwriting newer data.
    const listedByMachineAndChat = new Map<string, { machineId: string; row: RoutedSavedChatRow }>();
    /** This read lists `row` on that slice: a hydrated copy never replaces it, and a click finds its saved copy. */
    const noteListed = (machineId: string, pinKey: string | null, machineKey: string, row: RoutedSavedChatRow, computerGone: boolean): void => {
      listedByMachineAndChat.set(`${machineKey.toLowerCase()}\u0000${row.chatId}`, { machineId, row });
      if (!pinKey) return;
      nextLocations.push({
        pinKey,
        location: {
          machineKey,
          readMachineKey: row.savedOnMachineKey ?? row.machineKey,
          chatId: row.chatId,
          machineId,
          computerGone,
          row,
          sourceRow: row.sourceRow ?? row,
        },
      });
    };
    for (const [machineKey, machineRows] of byMachine) {
      const { connection, gone, resting, name, laneComputer } = machineFacts.get(machineKey.toLowerCase())!;
      const rows = machineRows.filter((row) => {
        const owner = ownerByChatId.get(row.chatId);
        return owner ? owner.machineKey === machineKey : gone;
      });
      if (rows.length === 0) {
        // Every chat it saved shows from another computer now: drop the saved
        // copies an earlier read put on its connection's slice.
        const stale = connection && !liveHere(connection)
          ? store.crossMachineLanesByMachineId[connection.target.id] ?? null
          : null;
        if (stale?.sessions.some((session) => session.cloudSavedCopy && !stillHeld(session))) {
          store.mergeCrossMachineLanes({
            machineId: stale.machineId,
            machineName: stale.machineName,
            targetId: stale.targetId,
            projectId: stale.projectId,
            binding: stale.binding,
            online: stale.online,
            lanes: stale.lanes,
            sessions: stale.sessions.filter((session) => !session.cloudSavedCopy || stillHeld(session)),
            error: stale.error ?? null,
          });
        }
        continue;
      }
      showsSavedChats.add(machineKey);
      const first = rows[0]!;
      // Live: the live list owns this machine, and nothing saved shows once it is read.
      if (connection && liveHere(connection)) {
        // The tab's own computer is read into the tab's own list, never into a slice.
        const held = connection.target.id === context.boundTargetId ? null : sliceAwaitingLiveRead(connection.target.id, machineKey);
        if (!held) continue;
        if (isSavedChatsMachineId(held.machineId)) keptSyntheticIds.add(held.machineId);
        savedSliceIds.add(held.machineId);
        // Only what this read still lists: a tab switch must not carry another project's rows.
        const listed = new Set([
          ...rows.map((row) => row.chatId),
          ...(overview?.sessions ?? []).filter((row) => sameMachineKey(row.machineKey, machineKey)).map((row) => savedTerminalSession(row).id),
        ]);
        const kept = held.sessions.filter((session) => !session.cloudSavedCopy || listed.has(session.id) || stillHeld(session));
        if (kept.length !== held.sessions.length) {
          store.mergeCrossMachineLanes({ machineId: held.machineId, machineName: held.machineName, sessions: kept });
        }
        for (const row of rows) noteListed(held.machineId, held.binding?.key ?? null, machineKey, row, gone);
        continue;
      }
      const machineId = connection?.target.id ?? `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
      const previous = store.crossMachineLanesByMachineId[machineId] ?? null;
      if (!connection) keptSyntheticIds.add(machineId);
      const machineName = (laneComputer ? name : null) ?? connection?.target.name ?? name ?? (gone ? null : previous?.machineName) ?? ADE_CLOUD_NAME;
      const binding = previous?.binding
        ?? (connection ? realBinding(connection, first) : null)
        ?? savedBinding(machineId, first, machineName);
      // A chat saves its lane's name as it was when the chat started. A lane
      // renamed since (the launch names it first, the person later) shows by
      // the name the account's lane index has now.
      const laneNow = new Map(adeCloudLaneComputersNow().map((computer) => [computer.laneId, computer.laneName] as const));
      const current = (row: RoutedSavedChatRow): RoutedSavedChatRow => {
        const name = row.laneId ? laneNow.get(row.laneId)?.trim() : null;
        return name && name !== row.laneName ? { ...row, laneName: name } : row;
      };
      const sessions = rows.map((row) => withListedFacts(listedBefore, savedChatSession(current(row), gone, resting), row));
      const shownChatIds = new Set(rows.map((row) => row.chatId));
      const retained = (previous?.sessions ?? []).filter((session) => !shownChatIds.has(session.id) && (!session.cloudSavedCopy || stillHeld(session)));
      // A deleted computer's lanes are only its chats: a lane none of them is on
      // any more (its chats were deleted) leaves, instead of staying for good.
      const listedLaneIds = gone
        ? new Set([...rows.map((row) => row.laneId ?? "unknown"), ...retained.map((session) => session.laneId)])
        : null;
      const kept = (previous?.lanes ?? []).filter((lane) => !listedLaneIds || listedLaneIds.has(lane.id));
      const known = new Set(kept.map((lane) => lane.id));
      // A lane listed before its rows carried a color (or before a recolor) takes the newest saved one.
      const savedColor = savedLaneColors(rows);
      chatLaneColorsByMachineId.set(machineId, savedColor);
      const lanes = kept.map((lane) => {
        const name = laneNow.get(lane.id)?.trim();
        const color = savedColor.get(lane.id)?.color;
        const renamed = name && name !== lane.name ? { ...lane, name } : lane;
        return color && color !== renamed.color ? { ...renamed, color } : renamed;
      });
      for (const row of rows.map(current)) {
        const lane = savedChatLane(row);
        if (!known.has(lane.id)) {
          known.add(lane.id);
          // The lane's color from any of its rows, not only this first one.
          const color = savedColor.get(lane.id)?.color;
          lanes.push(color && color !== lane.color ? { ...lane, color } : lane);
        }
      }
      savedSliceIds.add(machineId);
      chatSliceIds.add(machineId);
      slicesAwaitingLiveRead.set(machineId, null);
      store.mergeCrossMachineLanes({
        machineId,
        machineName,
        targetId: connection?.target.id ?? null,
        accountMachineKey: machineKey,
        projectId: binding.kind === "remote" ? binding.projectId : null,
        binding,
        online: false,
        computerGone: gone,
        lanes,
        sessions: [...retained, ...sessions],
        error: null,
      });
      for (const row of rows) noteListed(machineId, binding.key, machineKey, row, gone);
    }
    // A lane computer of this project that is asleep or not connected here,
    // with no saved chat: its lane still belongs in the list, as a normal row.
    // Opening it reaches the computer by its key, which wakes it.
    for (const computer of adeCloudLaneComputersNow()) {
      const machineKey = computer.machineKey;
      // A machine whose every saved chat now shows from another computer
      // still gets its lane row here.
      if (!machineKey || archivedLaneIds.has(computer.laneId) || showsSavedChats.has(machineKey) || goneMachineKeys.has(machineKey.toLowerCase())) continue;
      if (!computer.projectOrigin || !sameRepositoryNow(computer.projectOrigin, context.projectKey)) continue;
      const connection = connectionFor(context.connections, machineKey, computer.instanceId);
      if (liveHere(connection)) continue;
      const machineId = connection?.target.id ?? `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
      const previous = store.crossMachineLanesByMachineId[machineId] ?? null;
      laneSliceIds.add(machineId);
      const held = (previous?.sessions ?? []).filter((session) => !session.cloudSavedCopy || stillHeld(session));
      const heldLaneIds = new Set(held.map((session) => session.laneId));
      // A connection's slice from its live reads keeps its own lanes.
      if (previous && previous.lanes.length > 0 && !isSavedChatsMachineId(machineId)) continue;
      if (!connection) keptSyntheticIds.add(machineId);
      const machineName = connection?.target.name ?? computer.laneName;
      const binding: OpenProjectBinding = previous?.binding ?? {
        kind: "remote",
        key: `${machineId}:${computer.projectOrigin}`,
        targetId: machineId,
        runtimeName: machineName,
        transport: "paired",
        hostname: computer.instanceId,
        projectId: computer.projectOrigin,
        rootPath: "",
        displayName: savedProjectName(null, computer.projectOrigin),
        gitOriginUrl: computer.projectOrigin,
      };
      store.mergeCrossMachineLanes({
        machineId,
        machineName,
        targetId: connection?.target.id ?? null,
        accountMachineKey: machineKey,
        projectId: binding.kind === "remote" ? binding.projectId : null,
        binding,
        online: false,
        lanes: [laneComputerLane(
          { ...computer, laneColor: overview?.lanes.find((lane) => lane.laneId === computer.laneId)?.laneColor ?? null },
          previous?.lanes.find((lane) => lane.id === computer.laneId),
        ), ...(previous?.lanes ?? []).filter((lane) => lane.id !== computer.laneId && heldLaneIds.has(lane.id))],
        // This computer shows no saved chat of its own (they moved to another
        // computer, or there were none): saved copies an earlier read left on
        // its slice are stale and would show as duplicates.
        sessions: held,
        error: null,
      });
    }
    // The project's lane computers the account knows that no slice lists yet
    // (no chat, and the lane index has not named them): each lists once, on
    // its computer's slice. A lane kept without a computer lists through
    // `useCloudLanesWithoutComputerRows` (Work and Lanes), never here.
    for (const lane of overview?.lanes ?? []) {
      if (deletedAfter(startTick, lane.laneId)) continue;
      const machineKey = lane.machineKey;
      if (!machineKey || !lane.computer || goneMachineKeys.has(machineKey.toLowerCase())) continue;
      const connection = connectionFor(context.connections, machineKey, lane.computer.instanceId);
      if (liveHere(connection)) continue;
      const machineId = connection?.target.id ?? `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
      const previous = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId] ?? null;
      if (previous?.lanes.some((entry) => entry.id === lane.laneId)) {
        if (savedSliceIds.has(machineId) || laneSliceIds.has(machineId)) continue;
      }
      // A connection's slice from its live reads keeps its own lanes.
      if (previous && previous.lanes.length > 0 && connection && !isSavedChatsMachineId(machineId) && !savedSliceIds.has(machineId)) continue;
      if (!connection) keptSyntheticIds.add(machineId);
      laneSliceIds.add(machineId);
      const machineName = connection?.target.name ?? previous?.machineName ?? BRAND.CLOUD_NAME;
      const binding: OpenProjectBinding = previous?.binding ?? {
        kind: "remote",
        key: `${machineId}:${context.projectKey}`,
        targetId: machineId,
        runtimeName: machineName,
        transport: "paired",
        hostname: lane.computer.instanceId,
        projectId: context.projectKey!,
        rootPath: "",
        displayName: savedProjectName(null, context.projectKey!),
        gitOriginUrl: context.projectKey,
      };
      const others = (previous?.lanes ?? []).filter((entry) => entry.id !== lane.laneId);
      const row = laneComputerLane({ laneId: lane.laneId, laneName: lane.laneName ?? lane.laneId, laneColor: lane.laneColor }, previous?.lanes.find((entry) => entry.id === lane.laneId));
      store.mergeCrossMachineLanes({
        machineId,
        machineName,
        targetId: connection?.target.id ?? null,
        accountMachineKey: machineKey,
        projectId: binding.kind === "remote" ? binding.projectId : null,
        binding,
        online: false,
        lanes: [...others, { ...row, branchRef: lane.branch ? `refs/heads/${lane.branch}` : row.branchRef }],
        sessions: savedSliceIds.has(machineId) ? previous?.sessions ?? [] : (previous?.sessions ?? []).filter((session) => !session.cloudSavedCopy || stillHeld(session)),
        error: null,
      });
    }
    // Saved CLI and shell copies (the overview's `sessions`; none from an
    // older server): read-only rows on their computer's slice, next to its
    // saved chats. A computer that is live here shows its live terminals.
    const overviewLiveMachineKeys = new Set<string>();
    const overviewKeptMachineKeys = new Set<string>();
    const overviewKeptLaneIds = new Set<string>();
    for (const lane of overview?.lanes ?? []) {
      if (lane.computer) {
        if (lane.machineKey) overviewLiveMachineKeys.add(lane.machineKey.toLowerCase());
      } else {
        overviewKeptLaneIds.add(lane.laneId);
        if (lane.machineKey) overviewKeptMachineKeys.add(lane.machineKey.toLowerCase());
      }
    }
    const terminalsByMachine = new Map<string, NonNullable<CloudProjectOverview["sessions"]>>();
    for (const row of overview?.sessions ?? []) {
      if (!row.machineKey || deletedAfter(startTick, row.laneId, row.sessionId)) continue;
      // A copy that moved with its lane has no instance id; an ADE Cloud computer's copy always has one.
      if (!row.instanceId && notCloudMachineKeys.has(row.machineKey.toLowerCase())) continue;
      const shown = withLaterPatches(startTick, row.sessionId, row);
      const rows = terminalsByMachine.get(row.machineKey);
      if (rows) rows.push(shown);
      else terminalsByMachine.set(row.machineKey, [shown]);
    }
    for (const [machineKey, rows] of terminalsByMachine) {
      const lowerKey = machineKey.toLowerCase();
      if (goneMachineKeys.has(lowerKey) || machineFacts.get(lowerKey)?.gone) continue;
      const instanceId = rows[0]!.instanceId;
      const connection = connectionFor(context.connections, machineKey, instanceId);
      if (liveHere(connection)) continue;
      const box = cloudBoxes ? cloudBoxForMachine(cloudBoxes, { machineKey, hostname: instanceId }) : null;
      const isLiveLaneComputer = overviewLiveMachineKeys.has(lowerKey)
        || adeCloudLaneComputerForMachine({ machineKey, hostname: instanceId }) != null;
      const isKeptWithoutComputer = overviewKeptMachineKeys.has(lowerKey)
        || rows.some((row) => row.laneId != null && overviewKeptLaneIds.has(row.laneId));
      const isCloudComputer = rows.some((row) => row.instanceId != null);
      // Skip orphaned terminal copies left behind by a deleted, unkept cloud computer with no saved chats.
      if (
        isCloudComputer
        && !box
        && !isLiveLaneComputer
        && !isKeptWithoutComputer
        && !showsSavedChats.has(machineKey)
        && (cloudBoxes != null || (!connection && cloudLaneIndexFresh()))
      ) {
        continue;
      }
      const machineId = connection?.target.id ?? `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
      const previous = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId] ?? null;
      if (!connection) keptSyntheticIds.add(machineId);
      savedSliceIds.add(machineId);
      const machineName = connection?.target.name ?? previous?.machineName ?? BRAND.CLOUD_NAME;
      const binding: OpenProjectBinding = previous?.binding ?? {
        kind: "remote",
        key: `${machineId}:${context.projectKey}`,
        targetId: machineId,
        runtimeName: machineName,
        transport: "paired",
        ...(instanceId ? { hostname: instanceId } : {}),
        projectId: context.projectKey!,
        rootPath: "",
        displayName: savedProjectName(null, context.projectKey!),
        gitOriginUrl: context.projectKey,
      };
      // A listed lane takes the color its newest copy saved (a recolor too), chats on this
      // machine included, so an older terminal copy never undoes a chat's newer color.
      // With none saved it keeps its own.
      const savedColor = savedLaneColors(rows, chatLaneColorsByMachineId.get(machineId));
      const lanes = (previous?.lanes ?? []).map((lane) => {
        const color = savedColor.get(lane.id)?.color;
        return color && color !== lane.color ? { ...lane, color } : lane;
      });
      const known = new Set(lanes.map((lane) => lane.id));
      for (const row of rows) {
        if (!row.laneId || known.has(row.laneId)) continue;
        known.add(row.laneId);
        lanes.push(laneComputerLane({ laneId: row.laneId, laneName: row.laneName ?? row.laneId, laneColor: savedColor.get(row.laneId)?.color ?? null }, undefined));
      }
      const terminalComputerGone = (!box && !isLiveLaneComputer && isKeptWithoutComputer) || previous?.computerGone === true;
      // The same CLI, as its computer last listed it itself: the saved copy takes its place.
      const savedHere = new Set(rows.map((row) => row.sessionId));
      const priorSessions = (previous?.sessions ?? []).filter((session) => {
        if (savedHere.has(session.id)) return false;
        if (isSavedTerminalSession(session)) return stillHeld(session);
        if (!chatSliceIds.has(machineId) && session.cloudSavedCopy) return stillHeld(session);
        return true;
      });
      store.mergeCrossMachineLanes({
        machineId,
        machineName,
        targetId: connection?.target.id ?? null,
        accountMachineKey: machineKey,
        projectId: binding.kind === "remote" ? binding.projectId : null,
        binding,
        online: false,
        ...(terminalComputerGone ? { computerGone: true } : {}),
        lanes,
        sessions: [...priorSessions, ...rows.map((row) => withListedFacts(listedBefore, savedTerminalSession(row), row, row.sessionId))],
        error: null,
      });
    }
    // Group surviving hydrated saved-chat entries by target slice and dedupe by
    // chatId (keeping the newest copy) so replay never emits duplicates, never
    // overwrites fresher rows from this refresh's list, and removes stale copies
    // from prior slices when routing or live ownership changes.
    type ReplayedHydratedItem = {
      machineKey: string;
      connection: RemoteRuntimeConnectionStatus | null;
      box: ReturnType<typeof cloudBoxForMachine>;
      laneComputer: ReturnType<typeof adeCloudLaneComputerForMachine>;
      routed: RoutedSavedChatRow;
      sourceRow: CloudSavedChatRow;
      computerGone: boolean;
      resting: boolean;
    };
    const bestReplayedByChatId = new Map<string, { targetMachineId: string; item: ReplayedHydratedItem }>();
    const OWNED_ELSEWHERE = Symbol("owned-elsewhere");
    const lockedOwnerByChatId = new Map<string, string | symbol>();
    const latestCloudReadAtMs = adeCloudLaneIndexReadAtMs() ?? 0;
    const storeBeforeReplay = rootAppStoreApi.getState();
    for (const [hydratedKey, entry] of hydratedSavedChatRows) {
      if (
        entry.accountGeneration !== hydratedAccountGeneration
        || scoutChats.has(entry.sourceRow.chatId)
        || deletedAfter(startTick, entry.sourceRow.laneId, entry.sourceRow.chatId)
      ) {
        hydratedSavedChatRows.delete(hydratedKey);
        continue;
      }
      const routed = routeSavedChatsToLaneComputers([entry.sourceRow])[0];
      const machineKey = routed?.machineKey?.trim();
      if (!routed || !machineKey) continue;
      // Scope repo-less `laneId` fallbacks to the matching `machineKey` because
      // lane ids are unique only per machine.
      const matchesContext = context.projectKey
        ? (routed.projectKey
            ? sameRepositoryNow(routed.projectKey, context.projectKey)
            : Boolean(
                (context.projectId != null && routed.projectId === context.projectId)
                || (routed.laneId != null && (
                  overview?.lanes.some((lane) =>
                    lane.laneId === routed.laneId
                    && lane.machineKey != null
                    && sameMachineKey(lane.machineKey, machineKey),
                  )
                  || adeCloudLaneComputersNow().some((computer) =>
                    computer.laneId === routed.laneId
                    && computer.machineKey != null
                    && sameMachineKey(computer.machineKey, machineKey)
                    && computer.projectOrigin != null
                    && sameRepositoryNow(computer.projectOrigin, context.projectKey),
                  )
                )),
              ))
        : Boolean(
            context.projectId != null
            && routed.projectId === context.projectId
            && (!context.machineKey || sameMachineKey(context.machineKey, machineKey)),
          );
      if (!matchesContext) continue;
      const connection = connectionFor(context.connections, machineKey, routed.instanceId);
      const box = cloudBoxes ? cloudBoxForMachine(cloudBoxes, { machineKey, hostname: routed.instanceId }) : null;
      const laneComputer = adeCloudLaneComputerForMachine({ machineKey, hostname: routed.instanceId });
      const { inCloudIndex, cloudComputerState } = cloudIndexPresenceForMachine(machineKey, routed.instanceId, laneComputer);
      if (isNonCloudSavedRow(routed, box, laneComputer, inCloudIndex)) {
        hydratedSavedChatRows.delete(hydratedKey);
        continue;
      }
      const owner = ownerByChatId.get(routed.chatId);
      if (owner && !sameMachineKey(owner.machineKey, machineKey)) {
        const ownerListed = listedByMachineAndChat.get(`${owner.machineKey.toLowerCase()}\u0000${routed.chatId}`);
        lockedOwnerByChatId.set(routed.chatId, ownerListed?.machineId ?? OWNED_ELSEWHERE);
        continue;
      }
      const connectionLive = liveHere(connection);
      // Only skip replay when a live machine actually lists this session right
      // now — never on `owner?.connected` alone, which would drop archived chats
      // whose live machine no longer lists them.
      const liveOwnsSession = findLiveSessionForMachine(
        storeBeforeReplay,
        machineKey,
        connectionLive ? (connection?.target.id ?? null) : null,
        routed.chatId,
      ) != null;
      if (liveOwnsSession) {
        lockedOwnerByChatId.set(routed.chatId, OWNED_ELSEWHERE);
        continue;
      }
      const facts = machineFacts.get(machineKey.toLowerCase()) ?? null;
      // If this refresh's fresh list already wrote this chat on this machine,
      // refresh the cached entry from the newer listed row and skip overwriting
      // the freshly merged slice with stale hydrated fields.
      const listed = listedByMachineAndChat.get(`${machineKey.toLowerCase()}\u0000${routed.chatId}`);
      if (listed && listed.row.updatedAt >= routed.updatedAt) {
        entry.sourceRow = listed.row.sourceRow ?? listed.row;
        entry.hydratedAtMs = Date.now();
        if (!facts?.gone) {
          lockedOwnerByChatId.set(routed.chatId, listed.machineId);
        }
        continue;
      }
      const targetMachineId = connection && !connectionLive
        ? connection.target.id
        : `${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`;
      const { computerGone, resting } = resolveSavedChatComputerState({
        machineKey,
        routed,
        box,
        laneComputer,
        inCloudIndex,
        cloudComputerState,
        cloudBoxes,
        hasConnection: connection != null,
        facts,
        computerGoneHint: entry.computerGoneHint,
        allowToldExists: entry.hydratedAtMs >= latestCloudReadAtMs,
      });
      const item: ReplayedHydratedItem = {
        machineKey,
        connection,
        box,
        laneComputer,
        routed,
        sourceRow: entry.sourceRow,
        computerGone,
        resting,
      };
      // One computer shows each hydrated chat across slices (matching
      // `ownerByChatId`): an existing computer beats a deleted one, then newer
      // `updatedAt`, then a native row over a routed copy.
      const prevBest = bestReplayedByChatId.get(routed.chatId);
      const itemWins = !prevBest
        || (prevBest.item.computerGone && !computerGone)
        || (prevBest.item.computerGone === computerGone && (
          routed.updatedAt > prevBest.item.routed.updatedAt
          || (routed.updatedAt === prevBest.item.routed.updatedAt && !routed.savedOnMachineKey && Boolean(prevBest.item.routed.savedOnMachineKey))
        ));
      if (itemWins) {
        bestReplayedByChatId.set(routed.chatId, { targetMachineId, item });
      }
    }
    const replayedBySlice = new Map<string, ReplayedHydratedItem[]>();
    const replayedOwnerByChatId = new Map<string, string | symbol>(lockedOwnerByChatId);
    for (const [chatId, { targetMachineId, item }] of bestReplayedByChatId) {
      if (lockedOwnerByChatId.has(chatId)) continue;
      replayedOwnerByChatId.set(chatId, targetMachineId);
      const list = replayedBySlice.get(targetMachineId);
      if (list) list.push(item);
      else replayedBySlice.set(targetMachineId, [item]);
    }
    for (const [targetMachineId, items] of replayedBySlice) {
      const primary = items[0]!;
      const latestStore = rootAppStoreApi.getState();
      const existingSlice = latestStore.crossMachineLanesByMachineId[targetMachineId] ?? null;
      const computerGone = items.every((item) => item.computerGone);
      const resting = items.every((item) => item.resting);
      const machineName = resolveSavedMachineName({
        laneComputer: primary.laneComputer,
        connection: primary.connection,
        box: primary.box,
        computerGone,
        previousName: existingSlice?.machineName,
      });
      const binding = existingSlice?.binding
        ?? (primary.connection && !isSavedChatsMachineId(targetMachineId) ? realBinding(primary.connection, primary.routed) : null)
        ?? savedBinding(targetMachineId, primary.routed, machineName);
      const effectivePinKey = binding.key;
      if (isSavedChatsMachineId(targetMachineId)) keptSyntheticIds.add(targetMachineId);
      savedSliceIds.add(targetMachineId);
      const replayedIds = new Set(items.map((item) => item.routed.chatId));
      const movedAwayFromThisSlice = (candidate: TerminalSessionSummary): boolean =>
        candidate.cloudSavedCopy === true
        && replayedOwnerByChatId.has(candidate.id)
        && replayedOwnerByChatId.get(candidate.id) !== targetMachineId;
      const nextLanes = [...(existingSlice?.lanes ?? [])];
      const knownLaneIds = new Set(nextLanes.map((lane) => lane.id));
      const replayedSessions: TerminalSessionSummary[] = [];
      let needsMerge = !existingSlice
        || (existingSlice.computerGone === true) !== computerGone
        || existingSlice.sessions.some(movedAwayFromThisSlice);
      for (const item of items) {
        const nextLocation: SavedChatLocation = {
          machineKey: item.machineKey,
          readMachineKey: item.routed.savedOnMachineKey ?? item.machineKey,
          chatId: item.routed.chatId,
          machineId: targetMachineId,
          computerGone,
          row: item.routed,
          sourceRow: item.sourceRow,
        };
        const alreadyLocated = nextLocations.some(
          (candidate) => candidate.pinKey === effectivePinKey && candidate.location.chatId === nextLocation.chatId,
        );
        if (!alreadyLocated) {
          nextLocations.push({ pinKey: effectivePinKey, location: nextLocation });
        }
        const lane = savedChatLane(item.routed);
        if (!knownLaneIds.has(lane.id)) {
          knownLaneIds.add(lane.id);
          nextLanes.push(lane);
          needsMerge = true;
        }
        const session = withListedFacts(listedBefore, savedChatSession(item.routed, computerGone, resting), item.routed);
        replayedSessions.push(session);
        const priorSession = existingSlice?.sessions.find((s) => s.id === session.id);
        if (!priorSession || priorSession.status !== session.status) {
          needsMerge = true;
        }
      }
      if (needsMerge) {
        const keptSessions = (existingSlice?.sessions ?? []).filter(
          (candidate) => !replayedIds.has(candidate.id) && !movedAwayFromThisSlice(candidate),
        );
        latestStore.mergeCrossMachineLanes({
          machineId: targetMachineId,
          machineName,
          targetId: isSavedChatsMachineId(targetMachineId) ? null : (primary.connection?.target.id ?? existingSlice?.targetId ?? null),
          accountMachineKey: primary.machineKey,
          projectId: binding.kind === "remote" ? binding.projectId : null,
          binding,
          online: false,
          computerGone,
          lanes: nextLanes,
          sessions: [...keptSessions, ...replayedSessions],
          error: existingSlice?.error ?? null,
        });
      }
    }
    // Prune stale saved copies left behind on another kept slice after a
    // hydrated chat moved to a different machine or transitioned to live.
    if (replayedOwnerByChatId.size > 0) {
      const latestAfterReplay = rootAppStoreApi.getState();
      for (const [sliceMachineId, slice] of Object.entries(latestAfterReplay.crossMachineLanesByMachineId)) {
        if (replayedBySlice.has(sliceMachineId)) continue;
        const filtered = slice.sessions.filter(
          (candidate) =>
            !(candidate.cloudSavedCopy && replayedOwnerByChatId.has(candidate.id) && replayedOwnerByChatId.get(candidate.id) !== sliceMachineId),
        );
        if (filtered.length !== slice.sessions.length) {
          if (isSavedChatsMachineId(sliceMachineId) && filtered.length === 0) {
            keptSyntheticIds.delete(sliceMachineId);
          } else {
            latestAfterReplay.mergeCrossMachineLanes({
              machineId: slice.machineId,
              machineName: slice.machineName,
              targetId: slice.targetId,
              projectId: slice.projectId,
              binding: slice.binding,
              online: slice.online,
              lanes: slice.lanes,
              sessions: filtered,
              error: slice.error ?? null,
            });
          }
        }
      }
    }
    // Last, over every slice above: the branch and the pull requests the
    // account knows of each resting lane. A computer that is live here has its own.
    const restingLanesByMachineId = new Map<string, CloudLaneOverview[]>();
    for (const lane of overview?.lanes ?? []) {
      const machineKey = lane.machineKey;
      if (!machineKey || deletedAfter(startTick, lane.laneId)) continue;
      const connection = connectionFor(context.connections, machineKey, lane.computer?.instanceId ?? lane.withoutComputer?.formerInstanceId ?? null);
      if (liveHere(connection)) continue;
      for (const machineId of [`${SAVED_CHATS_MACHINE_PREFIX}${machineKey}`, ...(connection ? [connection.target.id] : [])]) {
        const lanes = restingLanesByMachineId.get(machineId);
        if (lanes) lanes.push(lane);
        else restingLanesByMachineId.set(machineId, [lane]);
      }
    }
    for (const [machineId, lanes] of restingLanesByMachineId) addRestingLaneFacts(machineId, lanes, overview?.git ?? []);
    const dedupedLocations = replayedOwnerByChatId.size > 0
      ? nextLocations.filter((entry) => {
          const owner = replayedOwnerByChatId.get(entry.location.chatId);
          return owner === undefined || owner === entry.location.machineId;
        })
      : nextLocations;
    const staleSynthetic: string[] = [];
    for (const [machineId, slice] of Object.entries(rootAppStoreApi.getState().crossMachineLanesByMachineId)) {
      if (!isSavedChatsMachineId(machineId) || keptSyntheticIds.has(machineId)) continue;
      const ownList = ownListRead(slice);
      const held = ownList ? [] : slice.sessions.filter(stillHeld);
      // A computer's lane with no chat: only the overview names it.
      const laneHeld = overviewFailed && !ownList && slice.sessions.length === 0 && slice.binding?.kind === "remote"
        && context.projectKey != null && sameRepositoryNow(slice.binding.gitOriginUrl, context.projectKey);
      if (laneHeld) continue;
      if (held.length === 0) staleSynthetic.push(machineId);
      else if (held.length !== slice.sessions.length) store.mergeCrossMachineLanes({ machineId, machineName: slice.machineName, sessions: held });
    }
    if (staleSynthetic.length) store.dropCrossMachineLanes(staleSynthetic);
    // Saved copies this read did not return belong to another project (a tab
    // switch from atlas to orbit keeps the computer's slice) or were removed:
    // they leave. A slice that held only them, with its computer away, leaves too,
    // unless it holds a lane computer of this project: its lane stays listed.
    const current = rootAppStoreApi.getState().crossMachineLanesByMachineId;
    const emptied: string[] = [];
    for (const [machineId, slice] of Object.entries(current)) {
      if (savedSliceIds.has(machineId) || isSavedChatsMachineId(machineId)) continue;
      if (!slice.sessions.some((session) => session.cloudSavedCopy)) continue;
      const heldHere = !ownListRead(slice);
      const live = slice.sessions.filter((session) => !session.cloudSavedCopy || (heldHere && stillHeld(session)));
      if (live.length === slice.sessions.length) continue;
      if (live.length === 0 && slice.online === false && !laneSliceIds.has(machineId)) {
        emptied.push(machineId);
        continue;
      }
      store.mergeCrossMachineLanes({
        machineId: slice.machineId,
        machineName: slice.machineName,
        targetId: slice.targetId,
        projectId: slice.projectId,
        binding: slice.binding,
        online: slice.online,
        lanes: slice.lanes,
        sessions: live,
        error: slice.error ?? null,
      });
    }
    // Rows of a connection this window lost, held until now: this read listed them again, or they are gone.
    // After a part, only the ones it listed leave.
    const listedNow = partial ? listedRowsNow() : null;
    // A saved CLI's row id is not its session's: these are the sessions they stand for, each with its computer.
    const savedTerminalsNow = [...(listedNow?.keys() ?? [])].flatMap((id) => savedTerminalAddress(id) ?? []);
    for (const [machineId, lostInScope] of slicesAwaitingSavedRead) {
      const slice = current[machineId];
      if (slice && !context.connections.some((connection) => connection.target.id === machineId)) {
        const machineKey = sliceMachineKey(slice);
        const showsSavedTerminal = (session: TerminalSessionSummary): boolean => savedTerminalsNow.some((saved) =>
          saved.sessionId === session.id && (machineKey == null || sameMachineKey(saved.machineKey, machineKey)));
        const left = listedNow && (lostInScope == null || lostInScope === scopeKey)
          ? slice.sessions.filter((session) => !namedChatIds.has(session.id) && (listedNow.get(session.id)?.length ?? 0) < 2 && !showsSavedTerminal(session) && !deletedAfter(-1, session.laneId, session.id))
          : [];
        if (left.length > 0) {
          if (left.length !== slice.sessions.length) store.mergeCrossMachineLanes({ machineId, machineName: slice.machineName, sessions: left });
          continue;
        }
        emptied.push(machineId);
      }
      slicesAwaitingSavedRead.delete(machineId);
    }
    if (emptied.length) store.dropCrossMachineLanes(emptied);
    // A row that stayed listed opens from its saved copy, as before.
    const shownNow = partial ? listedRowsNow() : null;
    replaceSavedChatLocations(dedupedLocations, (location) =>
      shownNow?.get(location.chatId)?.some(({ session }) => session.cloudSavedCopy && stillHeld(session)) ?? false);
    savedIdsByScope.set(scopeKey, new Set([
      ...(listedIds ?? []),
      ...projectChats.map((row) => row.chatId),
      ...[...terminalsByMachine.values()].flat().map((row) => savedTerminalSession(row).id),
    ]));
    if (!partial) forgetChangesBefore(startTick);
    // The list shows what could be read. The rest (older chats, or the project's lanes) comes with the next try.
    // More pages than one read takes is no failure: the next try would stop at the same page.
    if (overviewFailed || list.pageFailed) readFailed(context);
    else forgetFailedReads();
  } catch (error) {
    // Keep what the list last showed.
    console.warn("[cloud] saved chats list failed", error instanceof Error ? error.message : String(error));
    readFailed(context, applyingRows);
  } finally {
    inFlight = false;
    const next = queuedContext;
    queuedContext = null;
    if (next) {
      // The read that just failed took none of this one's tries.
      forgetFailedReads();
      void refreshCloudSavedChats(next);
    }
  }
}

/**
 * Puts the account's facts of these resting lanes on their computer's slice: the
 * branch of each lane row made from saved data (a saved chat names none, and a
 * pull request matches its lane by branch), and the lanes' pull requests. One
 * pass and at most one merge per computer, and none when nothing changed.
 */
function addRestingLaneFacts(machineId: string, lanes: readonly CloudLaneOverview[], git: CloudProjectOverview["git"]): void {
  const store = rootAppStoreApi.getState();
  const slice = store.crossMachineLanesByMachineId[machineId];
  if (!slice) return;
  const listed = new Set(slice.lanes.map((lane) => lane.id));
  const factsByLaneId = new Map(lanes.filter((lane) => listed.has(lane.laneId)).map((lane) => [lane.laneId, lane] as const));
  if (factsByLaneId.size === 0) return;
  const nextLanes = slice.lanes.map((lane) => {
    const branch = factsByLaneId.get(lane.id)?.branch;
    // A row its computer sent has a worktree, and its own branch.
    if (!branch || lane.worktreePath) return lane;
    const branchRef = `refs/heads/${branch}`;
    return lane.branchRef === branchRef ? lane : { ...lane, branchRef };
  });
  const projectId = slice.projectId ?? (slice.binding?.kind === "remote" ? slice.binding.projectId : "");
  const nextPrs = reconcileRowsByKey(slice.prs, [
    ...slice.prs.filter((pr) => !factsByLaneId.has(pr.laneId)),
    ...[...factsByLaneId.values()].flatMap((lane) => {
      const saved = git.find((row) => row.laneId === lane.laneId && sameMachineKey(row.machineKey, lane.machineKey));
      return savedLanePrs(lane, slice.prs, { projectId, savedAt: saved ? new Date(saved.checkedAt).toISOString() : null });
    }),
  ], prRowKey);
  const lanesChanged = nextLanes.some((lane, index) => lane !== slice.lanes[index]);
  if (!lanesChanged && nextPrs === slice.prs) return;
  store.mergeCrossMachineLanes({
    machineId,
    machineName: slice.machineName,
    ...(lanesChanged ? { lanes: nextLanes } : {}),
    ...(nextPrs !== slice.prs ? { prs: nextPrs } : {}),
  });
}

/** The project's ADE Cloud overview from the account, or null (an older server or ADE). A failed read throws. */
async function readProjectOverview(projectKey: string | null): Promise<CloudProjectOverview | null> {
  const read = window.ade?.adeCloud?.projectOverview;
  return read && projectKey ? await read({ origin: projectKey }) : null;
}

type SavedLaneColor = { color: string; at: number };

/**
 * Each lane's color as its saved rows carry it: the newest valid one per lane,
 * also against `newerThan` (the machine's saved chats, for its terminal copies).
 */
function savedLaneColors(
  rows: readonly { laneId?: string | null; laneColor?: string | null; updatedAt: number }[],
  newerThan?: ReadonlyMap<string, SavedLaneColor>,
): Map<string, SavedLaneColor> {
  const colors = new Map<string, SavedLaneColor>(newerThan ?? []);
  for (const row of rows) {
    const color = cloudLaneColorOf(row.laneColor);
    if (!row.laneId || !color) continue;
    const kept = colors.get(row.laneId);
    if (!kept || row.updatedAt > kept.at) colors.set(row.laneId, { color, at: row.updatedAt });
  }
  return colors;
}

/**
 * The one lane an ADE Cloud lane computer holds, as a row while the computer
 * can't answer. Keeps the row's branch, and its first-seen time so the list
 * does not reorder.
 */
function laneComputerLane(computer: { laneId: string; laneName: string; laneColor?: string | null }, previous: LaneSummary | undefined): LaneSummary {
  return {
    id: computer.laneId,
    name: computer.laneName,
    laneType: "worktree",
    baseRef: "",
    branchRef: previous?.branchRef ?? "",
    worktreePath: "",
    isEditProtected: false,
    status: { dirty: false, ahead: 0, behind: 0, remoteBehind: -1, rebaseInProgress: false },
    // The color its saved rows carry, else the one this list last showed.
    color: cloudLaneColorOf(computer.laneColor) ?? previous?.color ?? null,
    icon: null,
    tags: [],
    createdAt: previous?.createdAt ?? new Date().toISOString(),
  };
}

export const machineOnline = (machineId: string): boolean => {
  if (isSavedChatsMachineId(machineId)) return false;
  const state = rootAppStoreApi.getState();
  const slice = state.crossMachineLanesByMachineId[machineId];
  if (slice !== undefined) return slice.online === true;
  if (goneSavedChatsMachineKey(machineId) != null) return false;
  const cloudKey = cloudConnectionMachineKey(machineId);
  if (cloudKey && goneMachineKeys.has(cloudKey.toLowerCase())) return false;
  const known = connectionOnlineByTargetId.get(machineId);
  if (known !== undefined) return known;
  if (connectionTargetsKnown) return false;
  // The active remote tab's own binding is intentionally excluded from
  // `crossMachineLanesByMachineId` (`crossMachineLanes.ts`); before a
  // connection snapshot arrives (or without one), treat it as online while
  // bound, matching `buildAllMachineLanes` in `laneMachineRouting.ts`.
  return state.projectBinding?.kind === "remote" && state.projectBinding.targetId === machineId;
};

/** Whether the chat API answers this chat from its saved copy: its computer is not live in this window. */
export function chatReadsSavedCopy(pin: OpenProjectBinding | null, sessionId: string): boolean {
  return savedChatLocation(pin, sessionId, machineOnline) != null;
}

/** Sends in flight per chat that wake its computer; the mark ends with the last one. */
const wakeHolds = new Map<string, number>();
/** A send that never settles still ends its mark (and its store watch) after twice its computer's wake wait. */
const WAKE_MARK_BACKSTOP_WAITS = 2;

/** One send's part of a chat's waking mark (`markCloudWakeForSend`). */
export type CloudWakeSendMark = {
  /**
   * The send ended. The first call decides; later calls do nothing. A call
   * that gave up waiting (a transport timeout) after the message left keeps
   * the mark until the turn shows live, or for its computer's wake wait
   * (`wokenMachineConnectWaitMs`: a Mac's start takes minutes): the machine
   * usually still delivers it. Anything else (success, a refusal, a message
   * that never left) ends the mark now. A send that never settles ends it at
   * `WAKE_MARK_BACKSTOP_WAITS` of those waits.
   */
  settle: (failure?: unknown, messageLeft?: boolean) => void;
};

type MachineLanes = ReturnType<typeof rootAppStoreApi.getState>["crossMachineLanesByMachineId"];

/** Turn starts of this chat that its own machine shows live (never a saved copy). */
function liveTurnStarts(machines: MachineLanes, sessionId: string): string[] {
  const starts: string[] = [];
  for (const entry of Object.values(machines)) {
    for (const session of entry.sessions) {
      if (session.id === sessionId && sessionTurnLive(session)) starts.push(session.currentTurnStartedAt ?? "");
    }
  }
  return starts;
}

/**
 * Marks the chat as waking its computer when this send wakes one: the chat is
 * a saved copy, and its computer is not connected and still exists. Returns
 * the send's mark, or null when the send wakes nothing. Display only: the
 * send goes out unchanged. A new turn that the woken machine shows live ends
 * the mark at any point; this reads the store's own updates, no poll.
 */
export function markCloudWakeForSend(
  sessionId: string,
  pin: OpenProjectBinding | null | undefined,
): CloudWakeSendMark | null {
  const location = savedChatLocation(pin, sessionId, machineOnline);
  if (!location || location.computerGone) return null;
  // A DAEX Cloud Mac is known by its id, with no read.
  const waitMs = wokenMachineConnectWaitMs(location.row.instanceId != null && isCloudMacInstanceId(location.row.instanceId));
  const holds = wakeHolds.get(sessionId) ?? 0;
  wakeHolds.set(sessionId, holds + 1);
  if (holds === 0) rootAppStoreApi.getState().setCloudSessionWaking(sessionId, new Date().toISOString());
  let seen = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  // A row kept from before the sleep can still show an old turn; only a new one counts.
  const earlierTurns = new Set(liveTurnStarts(seen, sessionId));
  let settled = false;
  let ended = false;
  let timer: number | null = null;
  const end = () => {
    if (ended) return;
    ended = true;
    unsubscribe();
    window.clearTimeout(backstop);
    if (timer != null) window.clearTimeout(timer);
    const left = (wakeHolds.get(sessionId) ?? 1) - 1;
    if (left > 0) {
      wakeHolds.set(sessionId, left);
      return;
    }
    wakeHolds.delete(sessionId);
    rootAppStoreApi.getState().setCloudSessionWaking(sessionId, null);
  };
  const backstop = window.setTimeout(end, WAKE_MARK_BACKSTOP_WAITS * waitMs);
  const unsubscribe = rootAppStoreApi.subscribe((state) => {
    if (state.crossMachineLanesByMachineId === seen) return;
    seen = state.crossMachineLanesByMachineId;
    if (liveTurnStarts(seen, sessionId).some((start) => !earlierTurns.has(start))) end();
  });
  return {
    settle: (failure, messageLeft = true) => {
      if (settled || ended) return;
      settled = true;
      if (failure != null && messageLeft && isRuntimeTransportTimeoutError(failure)) {
        timer = window.setTimeout(end, waitMs);
        return;
      }
      end();
    },
  };
}

/** The chat's waking mark for a wake that is not a saved chat's send; returns its end. */
function beginCloudWakeMark(sessionId: string): () => void {
  const holds = wakeHolds.get(sessionId) ?? 0;
  wakeHolds.set(sessionId, holds + 1);
  if (holds === 0) rootAppStoreApi.getState().setCloudSessionWaking(sessionId, new Date().toISOString());
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (wakeHolds.get(sessionId) ?? 1) - 1;
    if (left > 0) {
      wakeHolds.set(sessionId, left);
      return;
    }
    wakeHolds.delete(sessionId);
    rootAppStoreApi.getState().setCloudSessionWaking(sessionId, null);
  };
}

/**
 * Sends with the chat's waking mark around it: every send to a saved chat
 * (submit, retry, a command) says it is waking the computer the same way.
 */
export async function sendWithCloudWakeMark<T>(
  sessionId: string | null | undefined,
  pin: OpenProjectBinding | null | undefined,
  send: () => Promise<T>,
): Promise<T> {
  const mark = sessionId ? markCloudWakeForSend(sessionId, pin) : null;
  try {
    return await send();
  } catch (error) {
    mark?.settle(error);
    throw error;
  } finally {
    mark?.settle();
  }
}

/** Wakes and connects the computer behind `machineKey`: the pin of the same project there. The chat says it is waking meanwhile. */
async function wokenPin(
  machineKey: string,
  pin: OpenProjectBinding & { kind: "remote" },
  sessionId: string | null | undefined,
): Promise<OpenProjectBinding | null> {
  const mark = sessionId ? beginCloudWakeMark(sessionId) : null;
  try {
    const { pin: woken } = await projectPinOnMachine(machineKey, {
      projectId: pin.projectId,
      rootPath: pin.rootPath,
      originUrl: pin.gitOriginUrl ?? null,
    }, { forceWakeCheck: true });
    if (woken?.kind === "remote") rememberCloudConnectionTarget(woken.targetId, machineKey);
    return woken;
  } finally {
    mark?.();
  }
}

/**
 * Where an action that needs the session's own computer goes: the pin as it
 * is, or the woken computer's when the pin is a resting DAEX Cloud computer.
 */
export async function awakeSessionPin(pin: OpenProjectBinding, sessionId: string): Promise<OpenProjectBinding> {
  const machineKey = cloudMachineKeyAtRest(pin);
  if (!machineKey || pin.kind !== "remote") return pin;
  if (cloudComputerGone(pin)) throw new Error(SAVED_CHAT_COMPUTER_GONE_MESSAGE);
  return await wokenPin(machineKey, pin, sessionId) ?? pin;
}

const wrappedApis = new WeakMap<object, AgentChatApi>();

/**
 * `window.ade.agentChat` for a chat pane: reads a saved copy while the chat's
 * cloud computer isn't connected, and is otherwise the same API.
 */
export function savedChatAwareAgentChatApi(api: AgentChatApi): AgentChatApi {
  if (!api) return api;
  const cached = wrappedApis.get(api);
  if (cached) return cached;
  // A saved chat's computer this window never connected to is reached by its
  // machine key (contract C2), and the window follows the chat there.
  // Only the method is checked: ADE Web implements `machines.connect` (it
  // wakes an asleep ADE Cloud computer through the account) while its
  // `machines` namespace reads as a stand-in, and a window without it gets
  // the fallback proxy's stand-in method, which `isAdeAvailable` rejects.
  const reach: SavedChatReach | null = isAdeAvailable(window.ade?.machines?.connect)
    ? {
        pinFor: async (location) => {
          try {
            const { pin } = await projectPinOnMachine(location.machineKey, {
              projectId: location.row.projectId,
              rootPath: location.row.projectRoot,
              originUrl: location.row.projectKey,
            });
            if (pin?.kind === "remote") rememberCloudConnectionTarget(pin.targetId, location.machineKey);
            return pin;
          } catch (error) {
            if (error instanceof MachineConnectError && error.failure.reason === "not_in_account") {
              goneMachineKeys.add(location.machineKey.toLowerCase());
              notifyCloudConnectionOnline();
              throw new Error(SAVED_CHAT_COMPUTER_GONE_MESSAGE);
            }
            throw error;
          }
        },
        reached: (location) => {
          // Loaded on use: a static import closes an import cycle (navigation →
          // the app store → the saved chats) that the test runner deadlocks on.
          void import("../lib/otherMachineNavigation")
            .then(({ followSessionToMachine }) => followSessionToMachine(location.chatId, location.machineKey))
            .catch((error: unknown) => console.warn("[cloud] following a saved chat to its computer failed", error));
        },
        queueSend: sendThroughAdeCloudQueue,
        wakeForSend: async (pin, sessionId) => {
          const machineKey = cloudConnectionMachineKey(pin.targetId);
          return machineKey ? wokenPin(machineKey, pin, sessionId) : null;
        },
      }
    : null;
  const wrapped = withSavedChatReads(api, window.ade?.cloud?.savedChats, machineOnline, reach, async (location, pin, edit) => {
    // Loaded on use: that module reads this one.
    const { editSavedCloudSessions } = await import("./cloudSavedSessionEdits");
    await editSavedCloudSessions(location.machineKey, [location.chatId], edit, pin);
  }, (chatId) => getChatLaunchEntry(chatId)?.snapshot ?? null);
  wrappedApis.set(api, wrapped);
  return wrapped;
}

/**
 * The account key of the DAEX Cloud computer behind `pin` while it is not
 * connected here (asleep, stopped or deleted): a change to one of its chats or
 * CLIs then goes to the account, which keeps it for the computer's next wake.
 * Null when the machine is online or not a cloud computer.
 */
export function cloudMachineKeyAtRest(pin: OpenProjectBinding | null | undefined): string | null {
  if (pin?.kind !== "remote") return null;
  const fromSynthetic = savedChatsMachineKey(pin.targetId);
  if (fromSynthetic) return fromSynthetic;
  if (!machineOnline(pin.targetId)) {
    const fromConnection = cloudConnectionMachineKey(pin.targetId) ?? goneCloudMachineKey(pin.targetId);
    if (fromConnection) return fromConnection;
  }
  return null;
}

/** The account key of a deleted computer whose connection this window still has: its saved chats, or only CLIs and shells, show under that connection. */
export function goneCloudMachineKey(machineId: string): string | null {
  const fromChats = goneSavedChatsMachineKey(machineId);
  if (fromChats) return fromChats;
  const slice = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId];
  if (slice?.computerGone !== true) return null;
  for (const session of slice.sessions) {
    const address = savedTerminalAddress(session.id);
    if (address) return address.machineKey;
  }
  return null;
}

/** Whether the cloud computer behind `pin` was deleted: only its saved copies are left. */
export function cloudComputerGone(pin: OpenProjectBinding | null | undefined): boolean {
  if (pin?.kind !== "remote") return false;
  if (rootAppStoreApi.getState().crossMachineLanesByMachineId[pin.targetId]?.computerGone === true) return true;
  const key = savedChatsMachineKey(pin.targetId) ?? cloudConnectionMachineKey(pin.targetId);
  return key != null && goneMachineKeys.has(key.toLowerCase());
}

/**
 * Whether comment writes for this chat must stay on this device until Send
 * carries them: the chat's cloud computer is resting, uses a synthetic saved
 * copy pin (`cloud-saved:`), or points at an offline DAEX Cloud connection.
 * Holding comments here avoids waking a sleeping cloud computer before Send.
 * The open tab's own computer has no slice until its saved chats arrive: there
 * the account's "asleep" decides, never the link, which also drops for a moment.
 */
export function shouldHoldThreadCommentOnDevice(
  machineRests: boolean,
  pin: OpenProjectBinding | null | undefined,
): boolean {
  if (machineRests) return true;
  if (isSavedChatsPin(pin)) return true;
  if (!isCloudPin(pin)) return false;
  // A read that fails as the computer falls asleep can leave its rows "online" for a moment.
  if (asleepCloudTargetIds.has(pin.targetId)) return true;
  return rootAppStoreApi.getState().crossMachineLanesByMachineId[pin.targetId]?.online === false;
}

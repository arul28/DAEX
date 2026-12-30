/**
 * The cross-machine Work union.
 *
 * The Work sidebar shows every chat in flight on *every* connected machine,
 * always — independent of which machine the project tab is bound to. The tab's
 * machine stays the global execution context (Lanes/PRs/Files/Git/Run); this
 * module only widens what the sidebar can *see*.
 *
 * Shape of the model, which everything here follows:
 * - A lane owns its machine (`lanes.worktree_path` is an absolute path on
 *   exactly one machine). Chats inherit their machine through `laneId`, so
 *   machines are tagged onto LANES and never onto chats.
 * - Machines are named absolutely (`THIS_MACHINE_NAME`, "MacBook Pro (97)").
 *   The word "remote" is never a machine name: once the tab's machine can
 *   change, "remote" has no fixed referent.
 * - A machine that drops is dimmed, not deleted. Its lanes and chats stay on
 *   screen, collapsed and inert, marked with the machine that owns them. Rows
 *   leave the sidebar for two reasons only: the machine is gone from the
 *   registry, or it has been unreachable for a full day.
 *
 * Performance shape: the active binding has its own event-driven refresh. Other
 * machines do not have a renderer change feed, so one shared, ref-counted
 * fallback refresh keeps them current while the window is visible. Change
 * events can request that refresh, but never pull a foreign read ahead of its
 * bounded cadence. Reads are timed out, generation-cancellable, and never gate
 * the local list.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { remoteProjectBindingKey } from "../../shared/projectIdentity";
import { decorateLifecycleSlices, useLifecycleRowDecorator } from "./sessionLifecycleOptimism";
import { forwardSignalToSentry } from "../../shared/sentry/logBridge";
import { isLocalRuntimeRootRefusal } from "../../shared/localRuntimeRootRefusal";
import type {
  AgentChatSession,
  LaneSummary,
  ListSessionsArgs,
  OpenProjectBinding,
  PrSummary,
  RecentProjectSummary,
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeConnectionState,
  RemoteRuntimeConnectionStatus,
  SettledSessionCursor,
  TerminalSessionSummary,
} from "../../shared/types";
import {
  isSettledCursorStrictlyOlder,
  mergeSessionsByStartedAtDesc,
  oldestSettledSessionCursor,
  settledCursorOfRow,
  settledRoomFor,
} from "../../shared/sessionPagination";
import { readWorkHistoryPage, type WorkHistoryCursor } from "../lib/workHistoryPage";
import { sameSessionWorkGroupValue, setSessionWorkGroups, withSessionWorkGroups } from "../lib/sessionListCache";
import type { SessionWorkGroup } from "../../shared/workGroups";
import { isHiddenFromWork } from "../../shared/types/sessions";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";
import {
  buildOptimisticChatSessionSummary,
  isChatToolType,
  MAX_HYDRATED_SESSIONS_PER_SCOPE,
  touchLruMapEntry,
} from "../lib/sessions";
import {
  checkoutSlotId,
  machineIdForBinding,
  machineIdOfSlot,
  machineNameForBinding,
  THIS_MACHINE_ID,
  THIS_MACHINE_NAME,
} from "../../shared/machineIdentity";
import { normalizeGitRemoteIdentity, pickCtoCheckoutOf } from "../../shared/crossMachineHandoff";
import { isLinkedWorktree } from "../../shared/linkedWorktree";
import { folderMayBeThere, preferFoldersThatMayBeThere } from "../../shared/projectFolderState";
import { lastOpenedMs } from "../../shared/repositoryTab";
import {
  EMPTY_MACHINE_BRANCH_STATES,
  toMachineBranchState,
  type MachineBranchState,
} from "../../shared/laneDivergence";
import {
  cachedGitRemoteIdentity,
  deriveLaneMachineOptions,
  originUrlForBinding,
  otherMatchedCheckouts,
  rememberProjectOriginSummaries,
  type LaneMachineOption,
} from "../components/lanes/laneMachines";
import {
  compareWorkLanes,
  type WorkLaneOrderInput,
  type WorkLaneSortMode,
} from "../components/terminals/workLaneOrder";
import {
  projectStateKeyForBinding,
  rootAppStoreApi,
  selectActiveProjectStateKey,
  useAppStore,
  useRootAppStore,
  type AppState,
  type CrossMachineMachineLanes,
} from "./appStore";
import { chatLaunchBindingKey, noteChatLaunchSourceRead } from "./chatLaunchStore";
import {
  forgetKeptSlices,
  keptSeedForScope,
  markSlicesRestored,
  noteSavedSeedPending,
  onKeptSlicesForgotten,
  onKeptSlicesRestored,
  rememberRepoSlices,
  resetSliceFreshness,
  setReconnectingMachineIds,
  takeSavedSeedPending,
} from "./crossMachineLaneMemory";
import { connectionPhase, isSameLiveConnection, REMOTE_FAST_REDIAL_WINDOW_MS } from "../../shared/remoteConnectionPhase";
import {
  HEAVY_MACHINE_READ_TIMEOUT_MS,
  MACHINE_READ_TIMEOUT_MS,
  machineReadTimeoutForConnection,
  type RemoteReadTier,
} from "./machineReadTimeout";
import { createSessionFeeds } from "./crossMachineSessionFeeds";
import {
  applyHeldWorkGroup,
  holdWorkGroups,
  type HeldWorkGroup,
  type WorkGroupChanges,
  type WorkGroupHoldState,
} from "./workGroupWrites";
import { captureError } from "../../shared/sentry/capture";
import { isAdeAvailable } from "../lib/adeAvailability";
import { BindingKeyMap, localPathKey, sameBindingKey, sameLocalPath } from "../lib/pathUtils";
import { resetThisComputerCatalogForTest, useLiveThisComputerCatalog, withCatalogFolders } from "./thisComputerCatalog";
import { isWebClientMode } from "../lib/webClientMode";
import { classifyFirstLoadError } from "../lib/firstLoadRetry";
import { isWebRuntimePinUnroutableError } from "../webclient/adapter/runtimePinGuard";
import { subscribeAdeCloudAccess } from "./cloudAccess";
import { useMachinesWithoutUpstream, useSlicesWithoutUpstream } from "./upstreamLanes";
import { claimSessionsLiveFirst, machineIsCloudResting, rowShowsConnected } from "./cloudRestingRows";
import { sessionTurnLive } from "../../shared/sessionStatusPresentation";
import { useStableBinding } from "./laneMachineRouting";
import { sameRepositoryNow, subscribeAccountProjectList, useAccountProjectList, useThisMachineKey, type AccountProjectListState } from "./accountProjectListStore";
import { sameMachineKey } from "../../shared/machineAddress";
import { refreshCloudMachinesIfStale } from "../components/remoteTargets/useCloudMachines";
import { cloudConnectionMachineKey, isCloudConnectionTarget, isSavedChatsMachineId } from "./cloudSavedChats";
import { savedChatsMachineKey } from "../../shared/cloudSavedChats";
import { isAdeCloudBinding } from "../../shared/adeCloud/binding";
import { cloudMachineResting } from "../../shared/adeCloud";
import { cloudBoxForMachine } from "../components/remoteTargets/cloudMachineModel";
import { readWebAccountMachineKeys } from "./webAccountMachineKeys";
import { cloudMachineKeyAtRest, dropWaitingCloudSavedChatsRead, holdSliceUntilSavedRead, isDeletedCloudTarget, noteCloudConnectionStates, noteLiveMachineRead, scheduleCloudSavedChatsRefresh, type SavedChatsContext } from "./cloudSavedChatsSync";
import { withoutDeletesWaiting } from "./cloudSavedSessionEdits";
import { adeCloudLaneComputersNow, isAdeCloudLaneComputerMachine, isForgottenAdeCloudComputer, machineLabelForMachine, subscribeAdeCloudLaneComputers, useAdeCloudLaneComputers, type AdeCloudLaneComputer } from "./adeCloudLaneIndex";

/**
 * Resolve the account machine key for any connection targetId — including the
 * active remote tab's own binding, which is intentionally excluded from
 * `crossMachineLanesByMachineId`.
 */
export function accountMachineKeyForTargetId(targetId: string | null | undefined): string | null {
  if (!targetId) return null;
  const conn = runtime.connections.find((candidate) => candidate.target.id === targetId);
  const fromConn = conn?.target.pairedMachine?.machineKey?.trim();
  if (fromConn) return fromConn;
  const fromWebMap = readWebAccountMachineKeys().get(targetId)?.trim();
  if (fromWebMap) return fromWebMap;
  const fromCloudMap = cloudConnectionMachineKey(targetId)?.trim();
  if (fromCloudMap) return fromCloudMap;
  const fromSlice = rootAppStoreApi.getState().crossMachineLanesByMachineId?.[targetId]?.accountMachineKey?.trim();
  return fromSlice || null;
}

/** Coalescing window for burst-y event sources (lane lifecycle, session churn). */
const REFRESH_COALESCE_MS = 400;
/** A machine that stops answering must never stall the sidebar: its read times out by tier (`light` vs `heavy`). */
function machineReadTimeoutMs(targetId: string, tier: RemoteReadTier = "light"): number {
  return machineReadTimeoutForConnection(runtime.connections.find((candidate) => candidate.target.id === targetId), tier);
}
/**
 * Failed reads in a row before Work says a machine's chats could not load. The
 * first read after a reconnect often times out while that machine is still
 * waking; the next one, ten seconds later, usually succeeds.
 */
export const MACHINE_READ_FAILURE_NOTICE_THRESHOLD = 2;
/** Upper bound on machines read at once, so ten paired machines can't fan out. */
const MAX_PARALLEL_MACHINE_READS = 4;
/**
 * Fallback change feed for machines other than the active binding, and only
 * while the window is visible. Chats are what move between ticks; see
 * `FOREIGN_LANE_REFRESH_MS` for why the lane read runs at its own, slower rate.
 */
const FOREIGN_MACHINE_REFRESH_MS = 10_000;
/**
 * How often a foreign machine's lane list is re-read. `lane.list` with
 * `includeStatus` resolves a git status and a worktree probe per lane and
 * writes a state snapshot row per lane, on the OTHER machine, every time. Lane
 * records themselves change on the scale of minutes, so paying that cost at the
 * chat cadence bought nothing; a chat that appears on a lane we have never seen
 * still forces an immediate lane read (`readMachine`).
 */
const FOREIGN_LANE_REFRESH_MS = 30_000;
/**
 * How a refresh is allowed to read lanes.
 *
 * `status` resolves a git status and a worktree probe per lane and writes a
 * `lane_state_snapshots` row per lane on the machine being read. Those writes
 * replicate, and a replicated write is itself a change notification — so a
 * change-driven refresh that reads with status feeds the next change, forever.
 * Change feeds therefore ask for `identity`: the same lane rows, no git work,
 * no snapshot writes. Full status is paid on a timer and when the surface is
 * actually looked at, which is when a stale badge would be visible.
 */
type LaneReadDepth = "identity" | "status";
/** What a read of a machine's sessions covers: its whole page, or (`cadence`) maybe only its running rows. */
type SessionReadKind = "full" | "cadence";
const EMPTY_WORK_LANE_ORDER: readonly string[] = [];
const OFFLINE_DIVERGENCE_MAX_AGE_MS = 60_000;
/**
 * Floor on how long a drop must persist before Work shows a machine as offline.
 * `connect()` publishes `connecting` before every automatic redial and a single
 * failed liveness ping publishes `error`, so believing the first non-connected
 * snapshot would dim a machine on every websocket blip. One connect candidate
 * alone is allowed ten seconds and candidates are tried in sequence, so this
 * floor sits above a full dial cycle.
 */
const UNREACHABLE_FLOOR_MS = 40_000;
/**
 * Backstop for a machine that never completes a reconnect attempt at all — a
 * dial wedged past its own timeout, or a target whose autoconnect sweep never
 * arrives. Without it, "wait for a failed attempt" would hold a dead machine
 * bright forever.
 */
const UNREACHABLE_CEILING_MS = 120_000;
/**
 * How long an unreachable machine keeps its rows. A laptop that is shut for the
 * night is still a machine you own with work on it; a machine you have not seen
 * for a day is clutter.
 */
const OFFLINE_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * When the dropped link of a machine went down, while it still counts as
 * reconnecting: held or redialling (`shared/remoteConnectionPhase.ts`; a first
 * connect, a deliberate Disconnect or a machine that waits for the person do
 * not) and inside the fast redial window (`REMOTE_FAST_REDIAL_WINDOW_MS`).
 * The Lanes list keeps such a machine's rows (dimmed, "Reconnecting…") until
 * then, instead of hiding them at the 40 s floor that dims them. The drop time
 * is the status's, else the drop this union recorded; null otherwise.
 */
function reconnectingSinceMs(targetId: string, recordedDropMs: number | null, nowMs: number): number | null {
  const connection = runtime.connections.find((candidate) => candidate.target.id === targetId);
  const { phase, sinceMs } = connectionPhase(connection, nowMs);
  if (phase !== "held" && phase !== "redialing") return null;
  const droppedAtMs = sinceMs ?? recordedDropMs;
  return droppedAtMs != null && nowMs - droppedAtMs < REMOTE_FAST_REDIAL_WINDOW_MS ? droppedAtMs : null;
}
/**
 * Foreign session reads are a sidebar preview, not an archive. Archived rows are
 * left out on the remote side (`includeArchived: false`), so they cannot use up the
 * page: a pile of archived shells once pushed a live chat past it, and opening
 * that chat from the Lanes tab found nothing.
 */
const FOREIGN_SESSION_LIMIT = 200;
/**
 * Settled rows are capped on their own (`settledLimit`), so every chat still
 * working on that machine fits the page. A newest-first page of 60 once dropped
 * a long-running coordinator chat behind ~100 newer, settled agent chats, and it
 * blinked in and out of the Work list. Older brains ignore the cap and return
 * the plain newest page of `FOREIGN_SESSION_LIMIT`.
 */
const FOREIGN_SETTLED_SESSION_LIMIT = 60;
const FOREIGN_SESSION_LIST_ARGS: ListSessionsArgs = {
  limit: FOREIGN_SESSION_LIMIT,
  settledLimit: FOREIGN_SETTLED_SESSION_LIMIT,
  includeArchived: false,
  excludeSettledSubagents: true,
  rollUpFinishedSubagents: true,
};
/**
 * The page a brain gets once it has shown it ignores `settledLimit` (more
 * settled rows came back than the cap): the old 60, so an older brain is not
 * asked for 200 summaries on every tick.
 */
const LEGACY_FOREIGN_SESSION_LIST_ARGS: ListSessionsArgs = { limit: 60, includeArchived: false };
/** Match the local optimistic-session window while a foreign list catches up. */
const FOREIGN_OPTIMISTIC_SESSION_TTL_MS = 2 * 60 * 1000;

type PendingForeignOptimisticSession = {
  session: TerminalSessionSummary;
  createdAtMs: number;
};

const pendingForeignOptimisticSessionsByBinding = new BindingKeyMap<Map<string, PendingForeignOptimisticSession>>();
/**
 * Sessions hydrated on demand (for example an older settled chat opened from
 * the Lanes tab or via "Open parent thread") that fell outside the bounded
 * foreign page (`FOREIGN_SETTLED_SESSION_LIMIT`). Kept per binding in LRU
 * order so periodic cross-machine polls do not evict an actively viewed chat.
 */
const hydratedForeignSessionsByBinding = new BindingKeyMap<Map<string, TerminalSessionSummary>>();
/**
 * Older Work rows explicitly paged in by the user ("Load older") beyond the
 * initial 200/60 page — both settled-only rows and supplemental `workPage`
 * history rows (settled or unsettled). Kept append-only with no arbitrary cap
 * so periodic background refreshes never re-fetch historical pages.
 */
const olderSettledForeignSessionsByBinding = new BindingKeyMap<Map<string, TerminalSessionSummary>>();
const MAX_MISSING_RETAINED_FOREIGN_VERIFY = 6;
const URGENT_RETAINED_FOREIGN_VERIFY_COOLDOWN_MS = 30_000;
const SETTLED_RETAINED_FOREIGN_VERIFY_COOLDOWN_MS = 60_000;
const retainedForeignVerifyAtMs = new Map<string, number>();
const inFlightRetainedForeignVerifyKeys = new Set<string>();
const retainedForeignVerifyKey = (bindingKey: string, sessionId: string) => `${bindingKey}\u0000${sessionId}`;
const isUrgentMissingRetainedRow = (session: TerminalSessionSummary): boolean =>
  session.lead != null
  || session.runtimeState === "running"
  || session.runtimeState === "waiting-input"
  || Boolean(session.pendingInputItemId)
  || !session.settledAt;
type ForeignSettledPagingEntry = {
  machineId: string;
  machineName: string;
  binding: OpenProjectBinding;
  hasMore: boolean;
  loading: boolean;
  loadingToken?: number;
  /** True while the settled-only track can page older settled rows. */
  settledEligible: boolean;
  /** True once settled-only paging has run for this binding. */
  settledPaged: boolean;
  exhausted: boolean;
  cursor: SettledSessionCursor | null;
  /** True when a full first page (>=200) requires supplemental `workPage` history. */
  workHistoryActive: boolean;
  /** True once `readWorkHistoryPage` has run for this binding. */
  workHistoryPaged: boolean;
  workHistoryExhausted: boolean;
  workHistoryCursor: WorkHistoryCursor | null;
};
let foreignSettledLoadingTokenSeq = 0;
const foreignSettledPagingByMachineId = new Map<string, ForeignSettledPagingEntry>();
const inFlightForeignPagingDropsByToken = new Map<number, { bindingKey: string; droppedIds: Set<string> }>();
const foreignSettledPagingListeners = new Set<() => void>();
let foreignSettledPagingSnapshot: { hasMore: boolean; loading: boolean } = { hasMore: false, loading: false };

function hasMoreSettledTrack(
  entry: Pick<ForeignSettledPagingEntry, "settledEligible" | "exhausted" | "cursor">,
): boolean {
  return entry.settledEligible && !entry.exhausted && entry.cursor != null;
}

function hasMoreWorkHistoryTrack(
  entry: Pick<ForeignSettledPagingEntry, "workHistoryActive" | "workHistoryExhausted">,
): boolean {
  return entry.workHistoryActive && !entry.workHistoryExhausted;
}

function computeForeignPagingHasMore(
  entry: Pick<
    ForeignSettledPagingEntry,
    "settledEligible" | "exhausted" | "cursor" | "workHistoryActive" | "workHistoryExhausted"
  >,
): boolean {
  return hasMoreWorkHistoryTrack(entry) || hasMoreSettledTrack(entry);
}

function noteForeignSessionDroppedDuringPaging(bindingKey: string, sessionIds: readonly string[]): void {
  if (inFlightForeignPagingDropsByToken.size === 0 || sessionIds.length === 0) return;
  for (const tracker of inFlightForeignPagingDropsByToken.values()) {
    if (!sameBindingKey(tracker.bindingKey, bindingKey)) continue;
    for (const sessionId of sessionIds) tracker.droppedIds.add(sessionId);
  }
}

function isForeignPagingEntryActive(entry: ForeignSettledPagingEntry): boolean {
  const slice = rootAppStoreApi.getState().crossMachineLanesByMachineId[entry.machineId];
  if (!slice || slice.online !== true) return false;
  if (slice.binding && !sameBindingKey(slice.binding.key, entry.binding.key)) return false;
  if (sameBindingKey(runtime.scope.tabBinding?.key, entry.binding.key)) return false;
  const activeMachineId = runtime.scope.boundTargetId ?? (runtime.scope.scopeKey != null ? THIS_MACHINE_ID : null);
  if (activeMachineId && entry.machineId === activeMachineId) return false;
  return true;
}

function isPagingRequestCurrent(
  machineId: string,
  requestedBindingKey: string,
  requestToken: number,
): boolean {
  const latest = foreignSettledPagingByMachineId.get(machineId);
  return !!latest && sameBindingKey(latest.binding.key, requestedBindingKey)
    && latest.loadingToken === requestToken && isForeignPagingEntryActive(latest);
}

function emitForeignSettledPagingChange(): void {
  let hasMore = false;
  let loading = false;
  for (const entry of foreignSettledPagingByMachineId.values()) {
    if (!isForeignPagingEntryActive(entry)) continue;
    if (entry.hasMore) hasMore = true;
    if (entry.loading) loading = true;
  }
  if (
    foreignSettledPagingSnapshot.hasMore === hasMore
    && foreignSettledPagingSnapshot.loading === loading
  ) {
    return;
  }
  foreignSettledPagingSnapshot = { hasMore, loading };
  for (const listener of foreignSettledPagingListeners) listener();
}

function clearForeignSettledPagingState(): void {
  olderSettledForeignSessionsByBinding.clear();
  foreignSettledPagingByMachineId.clear();
  emitForeignSettledPagingChange();
}

function subscribeForeignSettledPaging(listener: () => void): () => void {
  foreignSettledPagingListeners.add(listener);
  return () => {
    foreignSettledPagingListeners.delete(listener);
  };
}

export function useForeignSettledPagingState(): { hasMore: boolean; loading: boolean } {
  return useSyncExternalStore(
    subscribeForeignSettledPaging,
    () => foreignSettledPagingSnapshot,
    () => foreignSettledPagingSnapshot,
  );
}

registerAccountOwnedCache("crossMachineLanes: hydrated foreign sessions", () => {
  hydratedForeignSessionsByBinding.clear();
  pendingForeignWorkGroupsByBinding.clear();
  retainedForeignVerifyAtMs.clear();
  inFlightRetainedForeignVerifyKeys.clear();
  clearForeignSettledPagingState();
});

const NO_LINKED_ROOTS: ReadonlySet<string> = new Set();

/**
 * Whether a recent project is a checkout of the tab's repository: the same
 * origin, or a folder the account lists as a copy of the tab's account project
 * on this computer (`linkedRoots`). A repository renamed on its host has two
 * origins, and this computer's checkouts can hold either; the account project
 * joins them, as it joins other machines' copies (`otherMatchedCheckouts`).
 * A Git worktree opened as a project is no checkout of its own, whatever it says.
 * `linkedRoots` holds `localPathKey` keys: the account list and
 * the folder catalog can spell one Windows path in two ways.
 */
function isCheckoutOfRepository(
  candidate: RecentProjectSummary,
  originIdentity: string | null,
  linkedRoots: ReadonlySet<string>,
): boolean {
  if (candidate.kind === "remote" || candidate.exists === false || isLinkedWorktree(candidate)) return false;
  if (originIdentity && normalizeGitRemoteIdentity(candidate.gitOriginUrl) === originIdentity) return true;
  return linkedRoots.has(localPathKey(candidate.rootPath));
}

function localBindingOf(project: Pick<RecentProjectSummary, "rootPath" | "displayName" | "gitOriginUrl">): Extract<OpenProjectBinding, { kind: "local" }> {
  return {
    kind: "local",
    key: `local:${project.rootPath}`,
    rootPath: project.rootPath,
    displayName: project.displayName,
    gitOriginUrl: project.gitOriginUrl ?? null,
  };
}

export function resolveThisMachineBindingForOrigin(
  projects: readonly RecentProjectSummary[],
  originUrl: string | null | undefined,
  linkedRoots: ReadonlySet<string> = NO_LINKED_ROOTS,
): Extract<OpenProjectBinding, { kind: "local" }> | null {
  const originIdentity = normalizeGitRemoteIdentity(originUrl);
  if (!originIdentity && linkedRoots.size === 0) return null;
  // The repository's main folder first, under any of its addresses. Else a
  // checkout with the tab's own origin, which main accepts on the origin
  // alone; a linked checkout on the other origin only when there is none.
  // A folder whose drive is not plugged in comes after all of them.
  const checkouts = preferFoldersThatMayBeThere(
    projects.filter((candidate) => isCheckoutOfRepository(candidate, originIdentity, linkedRoots)),
  );
  const ownOrigin = originIdentity
    ? checkouts.filter((candidate) => isCheckoutOfRepository(candidate, originIdentity, NO_LINKED_ROOTS))
    : [];
  const localProject = checkouts.find((candidate) => candidate.isMain)
    ?? ownOrigin[0]
    ?? checkouts[0];
  return localProject ? localBindingOf(localProject) : null;
}

/** This computer's folder of a repository's CTO, whose addresses are `origins` (`pickCtoCheckoutOf`). */
export function resolveThisMachineCtoBinding(
  projects: readonly RecentProjectSummary[],
  origins: readonly string[],
): Extract<OpenProjectBinding, { kind: "local" }> | null {
  const folder = pickCtoCheckoutOf(
    projects
      .filter((project) => project.kind !== "remote")
      .map((project) => ({ ...project, lastOpenedAt: lastOpenedMs(project.lastOpenedAt) })),
    origins,
  );
  return folder ? localBindingOf(folder) : null;
}

/**
 * The folders the account lists on `machineKey`, by account project, as a
 * stable string (sorted): `[[accountProjectId, [rootPath, …]], …]`.
 */
function accountCopiesOnMachineKey(list: AccountProjectListState, machineKey: string | null): string {
  if (!machineKey || list.state !== "ready") return "[]";
  const byProject: Array<[string, string[]]> = [];
  for (const project of list.projects) {
    const roots = project.copies
      .filter((copy) => copy.machineKey === machineKey && copy.rootPath)
      .map((copy) => copy.rootPath)
      .sort();
    if (roots.length > 0) byProject.push([project.id, roots]);
  }
  byProject.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(byProject);
}

/**
 * This computer's checkouts of the repository, other than `exceptRootPath`.
 * Lane worktrees and folders that are gone are not checkouts, and one on a
 * drive that is not plugged in has no lanes or chats to read.
 */
function resolveThisMachineCheckoutsForOrigin(
  projects: readonly RecentProjectSummary[],
  originUrl: string | null | undefined,
  exceptRootPath: string | null,
  linkedRoots: ReadonlySet<string> = NO_LINKED_ROOTS,
): Array<Extract<OpenProjectBinding, { kind: "local" }>> {
  const originIdentity = normalizeGitRemoteIdentity(originUrl);
  if (!originIdentity && linkedRoots.size === 0) return [];
  return projects
    .filter((candidate) =>
      !sameLocalPath(candidate.rootPath, exceptRootPath)
      && folderMayBeThere(candidate)
      && isCheckoutOfRepository(candidate, originIdentity, linkedRoots))
    .map(localBindingOf)
    .sort((a, b) => a.rootPath.localeCompare(b.rootPath));
}

// ── Derived rows ────────────────────────────────────────────────────────────

export type CrossMachineLaneRow = {
  lane: LaneSummary;
  machineId: string;
  /** Absolute machine name; safe to show verbatim. */
  machineName: string;
  online: boolean;
  /**
   * The machine is an ADE Cloud computer that is asleep (or stopped) and still
   * exists: not connected, but its chats are saved copies a send wakes it for.
   * It looks like a connected machine (`rowShowsConnected`); `online` stays
   * false for the guards. A deleted computer's saved chats never set it.
   */
  cloudResting?: boolean;
  /**
   * The machine was an ADE Cloud computer that has been deleted: its lane and
   * saved chats stay listed and look like an asleep computer's
   * (`rowShowsConnected`), with one "Computer deleted" mark. A send in one of
   * its chats makes a new computer through the account's queue; nothing is
   * ever sent to the machine. `online` stays false.
   */
  computerGone?: boolean;
  isThisMachine: boolean;
  /** True for the tab-bound machine whose lanes already render in the primary list. */
  isActiveBinding: boolean;
  /** Sessions belonging to this lane. Empty for local rows (the local list owns them). */
  sessions: TerminalSessionSummary[];
  /** Remote-runtime target id + project id, for "open this on that machine". */
  targetId: string | null;
  projectId: string | null;
  binding: OpenProjectBinding | null;
};

/**
 * Everything the Work sidebar is allowed to see.
 *
 * Rows for a machine that has dropped are present and flagged `online: false`,
 * not removed: the sidebar dims them and collapses their contents. Deciding
 * what has actually left happens once, in `applyReachability`, at the store —
 * so there is still no filter for a consumer here to get wrong.
 */
type CrossMachineUnion = {
  /** Rows on machines other than this one, reachable first, then by activity. */
  foreignRows: CrossMachineLaneRow[];
  /**
   * Lane id → marker, present ONLY for lanes that are not on this machine.
   * Absence is the common case and costs nothing to render.
   */
  markersByLaneId: Map<string, CrossMachineLaneMarker>;
};

/**
 * The machine marker.
 *
 * ONE rule, and it is the whole vocabulary of this indicator: a marker exists
 * for a lane if and only if that lane is not on the physical Mac this app is
 * running on. Absence therefore means "this work is here" — which only reads as
 * information because the rule has no exceptions. It is deliberately blind to
 * the project tab's binding: the tab can point anywhere, and a badge that moved
 * with it would be answering a question nobody asked.
 *
 * The form is always a bare glyph; the name is on hover. An earlier version
 * promoted the name inline when a glyph alone looked ambiguous (offline, two
 * foreign machines, same branch elsewhere), which meant a row's shape changed
 * for reasons the reader could not see. A single resting form that never moves
 * beat a cleverer one that did. `mode` survives as a field because the command
 * palette renders the name — it has no lane header to disambiguate a glyph
 * against — and that exception is worth being explicit about rather than
 * implicit in a second component.
 *
 * Only an OFFLINE machine's marker is drawn (`isMachineMarkerShown`): a dimmed
 * tower that says why those rows went quiet. An online machine's work just works
 * wherever it lives, and the top bar's connection dot already says the machines
 * are linked. Online markers are still resolved, because the session hover card
 * names the machine and the Files pane labels whose disk it shows.
 */
export type CrossMachineLaneMarker = {
  machineId: string;
  machineName: string;
  /** False while the owning machine is unreachable; the row reads as dimmed. */
  online: boolean;
  /**
   * Always `"glyph"` from `resolveCrossMachineLaneMarkers`. Surfaces with no
   * lane header of their own (the command palette) override it to `"name"`.
   */
  mode: "glyph" | "name";
  /** Always the machine name — the glyph form still exposes it on hover. */
  title: string;
  /**
   * True when the same branch exists as a lane on another machine. No longer
   * changes the marker's form; the push-divergence guard reasons about the same
   * condition and this is the cheapest place to surface it.
   */
  sameBranchElsewhere: boolean;
};

const EMPTY_ROWS: CrossMachineLaneRow[] = [];
const EMPTY_SESSION_IDS: ReadonlySet<string> = new Set<string>();
const EMPTY_MARKERS = new Map<string, CrossMachineLaneMarker>();
const EMPTY_CROSS_MACHINE_UNION: CrossMachineUnion = {
  foreignRows: EMPTY_ROWS,
  markersByLaneId: EMPTY_MARKERS,
};
const EMPTY_LANES: LaneSummary[] = [];
const EMPTY_RETAINED_SLICES: readonly CrossMachineMachineLanes[] = [];
const EMPTY_MACHINE_RECORD: Record<string, CrossMachineMachineLanes> = {};
const EMPTY_BINDING_MAP: ReadonlyMap<string, CrossMachineMachineLanes> = new Map();
const EMPTY_SESSION_LANE_MAP: ReadonlyMap<string, string> = new Map();

type ReadonlyRetainedSlotView = {
  readonly slices: readonly CrossMachineMachineLanes[];
  readonly byBindingKey: ReadonlyMap<string, CrossMachineMachineLanes>;
  readonly laneIdBySessionId: ReadonlyMap<string, string>;
};

type RetainedCrossMachineSlices = {
  projectStateKey: string | null;
  /** Normalized git origin, or null when this checkout has none yet. */
  repoKey: string | null;
  machinesById: Map<string, CrossMachineMachineLanes>;
  /** Fallback for older callers that have not supplied authoritative scope intent yet. */
  pendingMachineIds: Set<string> | null;
  /** Derived array & lookup indices, replaced only when `machinesById` actually mutates. */
  slices: readonly CrossMachineMachineLanes[];
  byBindingKey: BindingKeyMap<CrossMachineMachineLanes>;
  laneIdBySessionId: Map<string, string>;
  /** Last root store references reconciled into this slot for O(1) idempotent reads. */
  lastLive: Record<string, CrossMachineMachineLanes> | null;
  lastIntended: string[] | null;
  lastUnionScopeKey: string | null;
};

const EMPTY_RETAINED_SLOT_VIEW: ReadonlyRetainedSlotView = {
  slices: EMPTY_RETAINED_SLICES,
  byBindingKey: EMPTY_BINDING_MAP,
  laneIdBySessionId: EMPTY_SESSION_LANE_MAP,
};

function repoKeyForBinding(binding: OpenProjectBinding | null | undefined): string | null {
  return cachedGitRemoteIdentity(originUrlForBinding(binding));
}

/**
 * Resolve the normalized git repo key for a scope consistently between the
 * root-store subscriber and React selectors. Local bindings do not carry
 * `gitOriginUrl`, and `originByLocalRoot` populates asynchronously after
 * `listRecent()`, so preferring `runtime.scope.repoOriginUrl` when the active
 * sync scope matches keeps both paths reading the exact same retain slot.
 */
function resolveRepoKeyForScope(
  projectStateKey: string | null,
  binding: OpenProjectBinding | null | undefined,
): string | null {
  if (projectStateKey && runtime.scope.scopeKey === projectStateKey && runtime.scope.repoOriginUrl) {
    const fromScope = cachedGitRemoteIdentity(runtime.scope.repoOriginUrl);
    if (fromScope) return fromScope;
  }
  return repoKeyForBinding(binding);
}

function emptyRetainedSlices(
  projectStateKey: string | null,
  repoKey: string | null,
): RetainedCrossMachineSlices {
  return {
    projectStateKey,
    repoKey,
    machinesById: new Map(),
    pendingMachineIds: null,
    slices: EMPTY_RETAINED_SLICES,
    byBindingKey: new BindingKeyMap(),
    laneIdBySessionId: new Map(),
    lastLive: null,
    lastIntended: null,
    lastUnionScopeKey: null,
  };
}

function retainSlotKey(repoKey: string | null, projectStateKey: string | null): string {
  if (repoKey) return `repo:${repoKey}`;
  if (projectStateKey) return `tab:${projectStateKey}`;
  return "unknown";
}

/**
 * Last retain pass, one slot per proven origin (or per tab when origin is
 * unknown). Git mounting during refill reads the same slot Work already filled,
 * instead of starting empty and wiping it. A second project tab cannot prune
 * this repo's Studio slice: it writes a different slot.
 */
const retainedSlots = new Map<string, RetainedCrossMachineSlices>();
/** Cross-slot index by binding key so pin lookups stay O(1) without scanning every slot. */
const retainedByBindingKey = new BindingKeyMap<CrossMachineMachineLanes>();
let rootStoreRetainedSubInstalled = false;

function retainedEntryForPin(pin: OpenProjectBinding): CrossMachineMachineLanes | null {
  return retainedByBindingKey.get(pin.key) ?? null;
}

function ensureRootStoreRetainedSubscription(): void {
  if (rootStoreRetainedSubInstalled) return;
  try {
    if (typeof rootAppStoreApi?.subscribe !== "function") return;
    rootAppStoreApi.subscribe((state, prev) => {
      if (
        state.crossMachineLanesByMachineId === prev.crossMachineLanesByMachineId
        && state.crossMachineLaneIntendedMachineIds === prev.crossMachineLaneIntendedMachineIds
        && state.crossMachineLaneScopeKey === prev.crossMachineLaneScopeKey
      ) {
        return;
      }
      const activeKey = selectActiveProjectStateKey(state);
      const scopeKey = state.crossMachineLaneScopeKey ?? activeKey;
      const bindingForScope = state.crossMachineLaneScopeKey == null
        || state.crossMachineLaneScopeKey === activeKey
        ? state.projectBinding
        : null;
      const repoKey = resolveRepoKeyForScope(scopeKey, bindingForScope);
      reconcileRetainedSlot(state, scopeKey, repoKey);
    });
    rootStoreRetainedSubInstalled = true;
  } catch {
    // Partial test mocks of `appStore` may omit `rootAppStoreApi`; selectors
    // still reconcile synchronously on read.
  }
}

function clearRetainedSlots(): void {
  retainedSlots.clear();
  retainedByBindingKey.clear();
}

function rebuildGlobalRetainedByBindingKey(): void {
  retainedByBindingKey.clear();
  for (const slot of retainedSlots.values()) {
    for (const [bindingKey, entry] of slot.byBindingKey) {
      retainedByBindingKey.set(bindingKey, entry);
    }
  }
}

function rebuildRetainedSlotDerived(slot: RetainedCrossMachineSlices): void {
  const previousByBindingKey = slot.byBindingKey;
  const slices = slot.machinesById.size === 0
    ? EMPTY_RETAINED_SLICES
    : Array.from(slot.machinesById.values());
  const byBindingKey = new BindingKeyMap<CrossMachineMachineLanes>();
  const laneIdBySessionId = new Map<string, string>();
  for (const entry of slices) {
    if (entry.binding?.key) byBindingKey.set(entry.binding.key, entry);
    for (const session of entry.sessions) {
      if (!laneIdBySessionId.has(session.id)) {
        laneIdBySessionId.set(session.id, session.laneId);
      }
    }
  }
  slot.slices = slices;
  slot.byBindingKey = byBindingKey;
  slot.laneIdBySessionId = laneIdBySessionId;
  // Incrementally patch `retainedByBindingKey` instead of clearing & rebuilding across every slot.
  let needsFullRebuild = false;
  for (const oldKey of previousByBindingKey.keys()) {
    if (!byBindingKey.has(oldKey)) {
      needsFullRebuild = true;
      break;
    }
  }
  if (needsFullRebuild) {
    rebuildGlobalRetainedByBindingKey();
  } else {
    for (const [bindingKey, entry] of byBindingKey) {
      retainedByBindingKey.set(bindingKey, entry);
    }
  }
}

function findExistingRetainedSlot(
  repoKey: string | null,
  projectStateKey: string | null,
): RetainedCrossMachineSlices | null {
  const key = retainSlotKey(repoKey, projectStateKey);
  const existing = retainedSlots.get(key);
  if (existing) return existing;
  if (repoKey) {
    const tabKey = retainSlotKey(null, projectStateKey);
    if (tabKey !== key) return retainedSlots.get(tabKey) ?? null;
  }
  return null;
}

function retainedSlotFor(
  repoKey: string | null,
  projectStateKey: string | null,
): RetainedCrossMachineSlices {
  const key = retainSlotKey(repoKey, projectStateKey);
  const existing = retainedSlots.get(key);
  if (existing) {
    if (repoKey) {
      const tabKey = retainSlotKey(null, projectStateKey);
      if (tabKey !== key && retainedSlots.delete(tabKey)) {
        rebuildGlobalRetainedByBindingKey();
      }
    }
    return existing;
  }
  const tabKey = retainSlotKey(null, projectStateKey);
  const pending = repoKey && tabKey !== key ? retainedSlots.get(tabKey) : undefined;
  if (pending) {
    retainedSlots.delete(tabKey);
    pending.repoKey = repoKey;
    retainedSlots.set(key, pending);
    return pending;
  }
  const created = emptyRetainedSlices(projectStateKey, repoKey);
  retainedSlots.set(key, created);
  return created;
}

type RetainedRootSliceState = Pick<
  AppState,
  "crossMachineLanesByMachineId" | "crossMachineLaneIntendedMachineIds" | "crossMachineLaneScopeKey"
>;

/**
 * Reconciles the root store's live cross-machine union into the owning retain
 * slot and returns that slot's read-only, referentially-stable derived views.
 *
 * Idempotent in O(1) when the root inputs have not changed, so Zustand
 * selectors (`useRetainedCrossMachineSlices`, `useMachineEntryForBinding`,
 * `useLanesForPin`, `useSessionsForPin`, `useForeignSessionLaneId`) never
 * mutate inside component `useMemo` and bail out with `Object.is` whenever
 * an unrelated machine ticks.
 */
function reconcileRetainedSlot(
  rootState: RetainedRootSliceState,
  projectStateKey: string | null,
  nextRepoKey: string | null,
): ReadonlyRetainedSlotView {
  ensureRootStoreRetainedSubscription();
  const crossMachineLanesByMachineId = rootState.crossMachineLanesByMachineId ?? EMPTY_MACHINE_RECORD;
  const intendedMachineIds = rootState.crossMachineLaneIntendedMachineIds ?? null;
  const unionScopeKey = rootState.crossMachineLaneScopeKey ?? null;

  // The live union is one repository. A background tab for another repo must
  // not copy those machines into its slot (or prune its own with that intent).
  const ownsUnion = unionScopeKey == null || unionScopeKey === projectStateKey;
  if (!ownsUnion) {
    return findExistingRetainedSlot(nextRepoKey, projectStateKey) ?? EMPTY_RETAINED_SLOT_VIEW;
  }

  let retained = retainedSlotFor(nextRepoKey, projectStateKey);
  if (
    retained.projectStateKey === projectStateKey
    && retained.lastLive === crossMachineLanesByMachineId
    && retained.lastIntended === intendedMachineIds
    && retained.lastUnionScopeKey === unionScopeKey
  ) {
    return retained;
  }

  let mutated = false;
  if (retained.projectStateKey !== projectStateKey) {
    // The project state key is the tab's binding key, so a same-repo machine
    // switch changes it and also clears the live store. Keep slices only when
    // both sides resolve to the same origin (binding stamp or recents).
    // Local tabs do not carry gitOriginUrl; guessing "unknown means same
    // repo" leaked repo A's PTYs into repo B. Fail closed unless the
    // identities match.
    const sameKnownRepo = nextRepoKey != null
      && retained.repoKey != null
      && nextRepoKey === retained.repoKey;
    if (intendedMachineIds != null && sameKnownRepo) {
      retained.projectStateKey = projectStateKey;
      retained.repoKey = nextRepoKey ?? retained.repoKey;
    } else {
      const hadEntries = retained.machinesById.size > 0;
      retained = emptyRetainedSlices(projectStateKey, nextRepoKey);
      retainedSlots.set(retainSlotKey(retained.repoKey, projectStateKey), retained);
      if (hadEntries) mutated = true;
    }
  }

  const machines = Object.values(crossMachineLanesByMachineId);
  if (intendedMachineIds != null) {
    const intended = new Set(intendedMachineIds);
    for (const machineId of retained.machinesById.keys()) {
      if (!intended.has(machineId)) {
        retained.machinesById.delete(machineId);
        mutated = true;
      }
    }
    for (const machine of machines) {
      if (intended.has(machine.machineId) && retained.machinesById.get(machine.machineId) !== machine) {
        retained.machinesById.set(machine.machineId, machine);
        mutated = true;
      }
    }
    // Authoritative intent makes arrival bookkeeping unnecessary: absence is
    // pending until membership says otherwise, however many peers arrive first.
    retained.pendingMachineIds = null;
  } else if (machines.length === 0) {
    // Compatibility fallback while scope identity is still unresolved. Once
    // intent is published, the branch above becomes the only lifecycle rule.
    if (retained.machinesById.size > 0 && retained.pendingMachineIds == null) {
      retained.pendingMachineIds = new Set(retained.machinesById.keys());
    }
  } else {
    const presentMachineIds = new Set(machines.map((machine) => machine.machineId));
    if (retained.pendingMachineIds == null) {
      for (const machineId of retained.machinesById.keys()) {
        if (!presentMachineIds.has(machineId)) {
          retained.machinesById.delete(machineId);
          mutated = true;
        }
      }
    }
    for (const machine of machines) {
      if (retained.machinesById.get(machine.machineId) !== machine) {
        retained.machinesById.set(machine.machineId, machine);
        mutated = true;
      }
      retained.pendingMachineIds?.delete(machine.machineId);
    }
    if (retained.pendingMachineIds?.size === 0) retained.pendingMachineIds = null;
  }

  if (mutated) {
    rebuildRetainedSlotDerived(retained);
  }
  retained.lastLive = crossMachineLanesByMachineId;
  retained.lastIntended = intendedMachineIds;
  retained.lastUnionScopeKey = unionScopeKey;
  return retained;
}

function useRetainedScopeInputs(enabled: boolean): {
  projectStateKey: string | null;
  projectBinding: OpenProjectBinding | null;
} {
  const projectStateKey = useAppStore((s) => (enabled ? selectActiveProjectStateKey(s) : null));
  const projectBinding = useAppStore((s) => (enabled ? s.projectBinding : null));
  return { projectStateKey, projectBinding };
}

/**
 * One retained cross-machine slice lifecycle for both Work rows and runtime pins.
 *
 * `crossMachineLanesByMachineId` is replace-on-refill. The separate intended-id
 * list is the authoritative membership contract: an absent but intended machine
 * is still loading, while an id removed from that list is gone immediately.
 * Keeping complete slices here means the session index, lane index, and binding
 * index cannot disagree during a partial refill.
 */
export function useRetainedCrossMachineSlices(): readonly CrossMachineMachineLanes[] {
  const { projectStateKey, projectBinding } = useRetainedScopeInputs(true);
  return useSlicesWithoutUpstream(useRootAppStore((state) => (
    reconcileRetainedSlot(state, projectStateKey, resolveRepoKeyForScope(projectStateKey, projectBinding)).slices
  )));
}

function machineEntryForBindingKey(
  state: Pick<AppState, "crossMachineLanesByMachineId">,
  pinKey: string,
): CrossMachineMachineLanes | null {
  const map = state.crossMachineLanesByMachineId;
  if (!map) return null;
  for (const machineId in map) {
    const entry = map[machineId];
    if (sameBindingKey(entry?.binding?.key, pinKey)) return entry;
  }
  return null;
}

function selectPinnedMachineEntry(
  state: RetainedRootSliceState,
  pinKey: string,
  projectStateKey: string | null,
  projectBinding: OpenProjectBinding | null,
): CrossMachineMachineLanes | null {
  // Always reconcile (O(1) idempotent when unchanged) so retention is primed
  // even on views where `useRetainedCrossMachineSlices()` is not mounted.
  const slot = reconcileRetainedSlot(
    state,
    projectStateKey,
    resolveRepoKeyForScope(projectStateKey, projectBinding),
  );
  const live = machineEntryForBindingKey(state, pinKey);
  if (live && live.lanes.length > 0) return live;
  const kept = slot.byBindingKey.get(pinKey) ?? retainedByBindingKey.get(pinKey) ?? null;
  return kept ?? live;
}

function usePinnedMachineSlice<T>(
  pinKey: string | null,
  pick: (entry: CrossMachineMachineLanes) => T,
): T | null {
  const { projectStateKey, projectBinding } = useRetainedScopeInputs(pinKey != null);
  return useRootAppStore((state) => {
    if (!pinKey) return null;
    const entry = selectPinnedMachineEntry(state, pinKey, projectStateKey, projectBinding);
    return entry ? pick(entry) : null;
  });
}

/**
 * The union slice owned by a pinned machine, or null when the pin is absent
 * (the chat lives on the tab's own binding) or that machine has not been read
 * into the union yet.
 *
 * A binding key — not a machine id — is the join: `machineId` is only known
 * once a machine has answered, while a pin carries its routing target from the
 * moment a chat is selected.
 *
 * `state` MUST be ROOT state. `crossMachineLanesByMachineId` is written only to
 * the root store (every writer goes through `rootAppStoreApi`) and
 * `createProjectAppStore` does not copy it, so a project-scoped store sees an
 * empty record forever. React callers must use {@link useMachineEntryForBinding}
 * rather than passing a `useAppStore` state here.
 */
export function machineEntryForBinding(
  state: Pick<AppState, "crossMachineLanesByMachineId">,
  pin: OpenProjectBinding | null | undefined,
): CrossMachineMachineLanes | null {
  if (!pin) return null;
  return machineEntryForBindingKey(state, pin.key);
}

function laneCacheKeyForPin(pin: OpenProjectBinding): string {
  return pin.kind === "remote" ? pin.key : pin.rootPath;
}

/**
 * The pinned machine's union slice, read from the ROOT store, then the
 * retained Work slices when a same-repo tab switch has already wiped the live
 * map.
 *
 * Narrowly keyed on `pin?.key`: unrelated remote/cloud machine ticks return the
 * exact same object reference (or `null` when unpinned) and bail out with
 * `Object.is` and zero re-renders.
 */
export function useMachineEntryForBinding(
  pin: OpenProjectBinding | null | undefined,
): CrossMachineMachineLanes | null {
  return usePinnedMachineSlice(pin?.key ?? null, (entry) => entry);
}

/**
 * A session's lane, found on some OTHER machine.
 *
 * A chat selected from another machine is absent from this tab's session list,
 * so its lane — and with it its machine — is only knowable from the
 * cross-machine union. `presentLocally` short-circuits the scan for the common
 * case: the tab already holds the session, so its lane is already known.
 */
export function useForeignSessionLaneId(
  sessionId: string | null,
  presentLocally: boolean,
): string | null {
  const activeSessionId = sessionId && !presentLocally ? sessionId : null;
  const { projectStateKey, projectBinding } = useRetainedScopeInputs(activeSessionId != null);
  return useRootAppStore((state) => {
    if (!activeSessionId) return null;
    const slot = reconcileRetainedSlot(
      state,
      projectStateKey,
      resolveRepoKeyForScope(projectStateKey, projectBinding),
    );
    const map = state.crossMachineLanesByMachineId;
    if (map) {
      for (const machineId in map) {
        const machine = map[machineId];
        if (!machine) continue;
        for (const candidate of machine.sessions) {
          if (candidate.id === activeSessionId) return candidate.laneId;
        }
      }
    }
    return slot.laneIdBySessionId.get(activeSessionId) ?? null;
  });
}

/**
 * Whether a call with this pin goes to the copy the tab is bound to: no pin, or
 * a pin that names the tab's copy. UI branches that mean "the tab's machine"
 * read this, never a null pin.
 */
export function usePinTargetsTab(pin: { key: string } | null | undefined): boolean {
  const key = pin?.key ?? null;
  return useAppStore((state) => key == null || sameBindingKey(key, state.projectBinding?.key));
}

/**
 * The ONLY lane list a pinned lane id may be resolved against: the pinned
 * machine's own, from the live union, the retained Work slices during a
 * same-repo refill, or its warm cache.
 *
 * Never `state.lanes`. Lane ids are unique per machine, not globally, so
 * falling back to the tab-bound machine's list can match a *different* lane
 * that happens to share the id — and then hand its worktree path to a tool
 * about to drive the other machine. An unread machine yields an empty list,
 * which surfaces as "not found" rather than as the wrong lane.
 *
 * Returns null for an absent pin so callers keep their own unpinned source
 * (`state.lanes`, `availableLanes`, …) explicitly rather than by accident.
 *
 * Narrowly selects `lanes` for `pin?.key`, so unrelated machines and even
 * session-only ticks on the pinned machine bail out with zero re-renders.
 */
export function useLanesForPin(
  pin: OpenProjectBinding | null | undefined,
): LaneSummary[] | null {
  const pinKey = pin?.key ?? null;
  const pinCacheKey = pin ? laneCacheKeyForPin(pin) : null;
  const entryLanes = usePinnedMachineSlice(pinKey, (entry) => entry.lanes);
  // A pin that names the tab's own copy reads the tab's live lane list.
  const tabLanes = useAppStore((state) =>
    (sameBindingKey(pinKey, state.projectBinding?.key) ? state.lanes : null));
  const cachedLanes = useAppStore((state) =>
    (pinCacheKey ? state.laneCacheByProject[pinCacheKey]?.lanes ?? null : null));
  if (!pinKey) return null;
  return tabLanes ?? entryLanes ?? cachedLanes ?? EMPTY_LANES;
}

const EMPTY_SESSIONS: TerminalSessionSummary[] = [];

/**
 * The pinned machine's sessions, the twin of {@link useLanesForPin}: the union
 * slice when the Work tab has loaded one, else the project-scoped session cache
 * that `useWorkSessions` keeps for the same checkout. A local chat often has no
 * union slice at all, so reading only the slice left every chat id unresolved.
 */
export function useSessionsForPin(
  pin: OpenProjectBinding | null | undefined,
): TerminalSessionSummary[] | null {
  const pinKey = pin?.key ?? null;
  const pinStateKey = pin ? projectStateKeyForBinding(pin) : null;
  const entrySessions = usePinnedMachineSlice(pinKey, (entry) => entry.sessions);
  const cachedSessions = useAppStore((state) =>
    (pinStateKey ? state.sessionsCacheByProject[pinStateKey] ?? null : null));
  if (!pinKey) return null;
  return entrySessions ?? cachedSessions ?? EMPTY_SESSIONS;
}

/** What `useLanesForPin` and `useSessionsForPin` answer, read once: for a click, not for a render. */
export function readMachineRowsForPin(
  tabState: AppState,
  pin: OpenProjectBinding | null | undefined,
): { lanes: LaneSummary[] | null; sessions: TerminalSessionSummary[] | null } {
  if (!pin) return { lanes: null, sessions: null };
  const entry = machineEntryForBinding(rootAppStoreApi.getState(), pin);
  return {
    lanes: (sameBindingKey(pin.key, tabState.projectBinding?.key) ? tabState.lanes : null)
      ?? entry?.lanes
      ?? tabState.laneCacheByProject[laneCacheKeyForPin(pin)]?.lanes
      ?? EMPTY_LANES,
    sessions: entry?.sessions
      ?? tabState.sessionsCacheByProject[projectStateKeyForBinding(pin)]
      ?? EMPTY_SESSIONS,
  };
}

const NOOP_STORE_SUBSCRIBE = () => () => {};

/** Look up a session by id across all cross-machine / DAEX Cloud project slices. */
export function findCrossMachineSessionById(
  sessionId: string,
  byMachineId: Record<string, CrossMachineMachineLanes> = rootAppStoreApi.getState().crossMachineLanesByMachineId,
): TerminalSessionSummary | null {
  const target = sessionId.toLowerCase();
  for (const machineId in byMachineId) {
    const entry = byMachineId[machineId];
    const match = entry?.sessions.find((candidate) => candidate.id.toLowerCase() === target);
    if (match) return match;
  }
  return null;
}

/** Subscribe to a single cross-machine / cloud session by id (zero subscriptions when null). */
export function useCrossMachineSessionById(sessionId: string | null): TerminalSessionSummary | null {
  const cacheRef = useRef<{
    id: string | null;
    byMachineId: Record<string, CrossMachineMachineLanes> | null;
    value: TerminalSessionSummary | null;
  }>({ id: null, byMachineId: null, value: null });
  const subscribe = useCallback(
    (listener: () => void) => (sessionId && rootAppStoreApi?.subscribe ? rootAppStoreApi.subscribe(listener) : NOOP_STORE_SUBSCRIBE()),
    [sessionId],
  );
  const getSnapshot = useCallback((): TerminalSessionSummary | null => {
    if (!sessionId || !rootAppStoreApi?.getState) return null;
    const byMachineId = rootAppStoreApi.getState().crossMachineLanesByMachineId;
    if (cacheRef.current.id === sessionId && cacheRef.current.byMachineId === byMachineId) {
      return cacheRef.current.value;
    }
    const value = findCrossMachineSessionById(sessionId, byMachineId);
    cacheRef.current = { id: sessionId, byMachineId, value };
    return value;
  }, [sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Immediately projects a foreign launch into its owning machine slice. The
 * periodic union refresh replaces this optimistic summary by stable session id.
 *
 * Every optimistic launch has to land on the machine that owns its lane, not on
 * whichever machine the tab happens to be bound to. Lane ids only resolve
 * against their own machine's lane list, so a row filed under the wrong machine
 * has no lane to group under: the sidebar renders it as a loose, laneless
 * "orphaned session" named by the raw lane UUID. Chats and CLI/shell sessions
 * both reach this through {@link seedCrossMachineOptimisticSession}.
 */
function insertSessionByStartedAtDesc(
  sessions: readonly TerminalSessionSummary[],
  inserted: TerminalSessionSummary,
): TerminalSessionSummary[] {
  const without = sessions.filter((candidate) => candidate.id !== inserted.id);
  const insertedMs = Date.parse(inserted.startedAt);
  if (!Number.isFinite(insertedMs)) return [...without, inserted];
  const index = without.findIndex((candidate) => {
    const candidateMs = Date.parse(candidate.startedAt);
    return !Number.isFinite(candidateMs) || insertedMs >= candidateMs;
  });
  if (index === -1) return [...without, inserted];
  return [...without.slice(0, index), inserted, ...without.slice(index)];
}

function projectForeignSessionIntoSlice(
  session: TerminalSessionSummary,
  binding: OpenProjectBinding,
  options: { forceOnline: boolean; prepend: boolean },
): TerminalSessionSummary {
  const store = rootAppStoreApi.getState();
  const existing = machineEntryForBinding(store, binding);
  const machineId = existing?.machineId ?? unionSlotIdForBinding(binding);
  const machineName = existing?.machineName ?? (
    binding.kind === "remote" ? binding.runtimeName : THIS_MACHINE_NAME
  );
  // The caller resolved the lane name against the ACTIVE binding's lane list,
  // which by construction does not contain a foreign lane — so it fell back to
  // the raw id. The owning slice is the only list that can name it.
  const normalized = session.laneName.trim() && session.laneName !== session.laneId
    ? session
    : {
        ...session,
        laneName: existing?.lanes.find((lane) => lane.id === session.laneId)?.name
          ?? session.laneName,
      };
  const existingSessions = existing?.sessions ?? [];
  const nextSessions = options.prepend
    ? [normalized, ...existingSessions.filter((candidate) => candidate.id !== normalized.id)]
    : insertSessionByStartedAtDesc(existingSessions, normalized);
  store.mergeCrossMachineLanes({
    machineId,
    machineName,
    targetId: binding.kind === "remote" ? binding.targetId : null,
    projectId: binding.kind === "remote" ? binding.projectId : null,
    binding,
    ...(options.forceOnline || !existing ? { online: true } : {}),
    sessions: nextSessions,
    error: null,
  });
  return normalized;
}

export function seedCrossMachineOptimisticSession(
  session: TerminalSessionSummary,
  binding: OpenProjectBinding,
): void {
  const optimistic = projectForeignSessionIntoSlice(session, binding, { forceOnline: true, prepend: true });
  const pending = pendingForeignOptimisticSessionsByBinding.get(binding.key) ?? new Map();
  pending.set(optimistic.id, { session: optimistic, createdAtMs: Date.now() });
  pendingForeignOptimisticSessionsByBinding.set(binding.key, pending);
}

/**
 * Retain a foreign session fetched on demand (e.g. an older settled parent
 * chat outside the periodic `settledLimit` page) inside its owning machine's
 * slice so Work can open it and keep it open across later union polls.
 */
export function retainCrossMachineHydratedSession(
  session: TerminalSessionSummary,
  binding: OpenProjectBinding,
): void {
  const hydrated = projectForeignSessionIntoSlice(session, binding, { forceOnline: false, prepend: false });
  let bucket = hydratedForeignSessionsByBinding.get(binding.key);
  if (!bucket) {
    bucket = new Map();
    hydratedForeignSessionsByBinding.set(binding.key, bucket);
  }
  touchLruMapEntry(bucket, hydrated.id, hydrated, MAX_HYDRATED_SESSIONS_PER_SCOPE);
}

function evictCrossMachineHydratedSessions(
  binding: OpenProjectBinding,
  sessionIds: readonly string[],
): void {
  noteForeignSessionDroppedDuringPaging(binding.key, sessionIds);
  const pending = pendingForeignOptimisticSessionsByBinding.get(binding.key);
  if (pending?.size) {
    for (const sessionId of sessionIds) pending.delete(sessionId);
    if (pending.size === 0) pendingForeignOptimisticSessionsByBinding.delete(binding.key);
  }
  const bucket = hydratedForeignSessionsByBinding.get(binding.key);
  if (bucket?.size) {
    for (const sessionId of sessionIds) bucket.delete(sessionId);
    if (bucket.size === 0) hydratedForeignSessionsByBinding.delete(binding.key);
  }
  const older = olderSettledForeignSessionsByBinding.get(binding.key);
  if (older?.size) {
    for (const sessionId of sessionIds) older.delete(sessionId);
    if (older.size === 0) olderSettledForeignSessionsByBinding.delete(binding.key);
  }
  for (const sessionId of sessionIds) {
    retainedForeignVerifyAtMs.delete(retainedForeignVerifyKey(binding.key, sessionId));
  }
}

/**
 * Revalidates hydrated / older-paged foreign rows that disappeared from a full
 * first-page `sessions.list` response. If a remote delete event was missed
 * (coalesced, hidden window, reconnect, or unnamed web invalidation), this
 * verifies missing Leads / live / unsettled rows and hydrated rows via
 * `sessions.get` and evicts confirmed-gone rows instead of resurrecting stale
 * snapshots indefinitely.
 */
function revalidateMissingRetainedForeignSessions(
  machineId: string,
  binding: OpenProjectBinding,
  listed: readonly TerminalSessionSummary[],
  generation: number,
): void {
  const getSession = window.ade?.sessions?.get;
  if (!isAdeAvailable(getSession)) return;
  const hydrated = hydratedForeignSessionsByBinding.get(binding.key);
  const older = olderSettledForeignSessionsByBinding.get(binding.key);
  if (!hydrated?.size && !older?.size) return;

  const rowVerifyStamp = (session: TerminalSessionSummary | undefined): string => (
    session
      ? [
          session.status ?? "",
          session.runtimeState ?? "",
          session.lastActivityAt ?? "",
          session.endedAt ?? "",
          session.settledAt ?? "",
          session.archivedAt ?? "",
          session.pendingInputItemId ?? "",
          session.title ?? "",
          session.laneId ?? "",
          session.pinned ? "1" : "0",
        ].join("\u001f")
      : ""
  );

  const listedIds = new Set(listed.map((session) => session.id));
  const nowMs = Date.now();
  const candidates = new Map<string, { id: string; urgent: boolean; verifiedAtMs: number; stamp: string }>();
  const consider = (session: TerminalSessionSummary, includeSettled: boolean) => {
    if (listedIds.has(session.id)) {
      retainedForeignVerifyAtMs.delete(retainedForeignVerifyKey(binding.key, session.id));
      return;
    }
    const urgent = isUrgentMissingRetainedRow(session);
    if (!urgent && !includeSettled) return;
    const key = retainedForeignVerifyKey(binding.key, session.id);
    if (inFlightRetainedForeignVerifyKeys.has(key)) return;
    const verifiedAtMs = retainedForeignVerifyAtMs.get(key) ?? 0;
    const cooldownMs = urgent ? URGENT_RETAINED_FOREIGN_VERIFY_COOLDOWN_MS : SETTLED_RETAINED_FOREIGN_VERIFY_COOLDOWN_MS;
    if (verifiedAtMs > 0 && nowMs - verifiedAtMs < cooldownMs) return;
    const existing = candidates.get(session.id);
    if (!existing || (urgent && !existing.urgent)) {
      candidates.set(session.id, { id: session.id, urgent, verifiedAtMs, stamp: rowVerifyStamp(session) });
    }
  };
  if (hydrated) for (const entry of hydrated.values()) consider(entry, true);
  if (older) for (const entry of older.values()) consider(entry, false);
  if (candidates.size === 0) return;

  // Fair-share selection: reserve up to 2 slots for non-urgent settled rows when
  // present so 6+ live urgent rows can never permanently starve deleted settled chats.
  const urgentCandidates = [...candidates.values()]
    .filter((item) => item.urgent)
    .sort((a, b) => a.verifiedAtMs - b.verifiedAtMs);
  const settledCandidates = [...candidates.values()]
    .filter((item) => !item.urgent)
    .sort((a, b) => a.verifiedAtMs - b.verifiedAtMs);
  const settledReserve = settledCandidates.length > 0 ? Math.min(2, settledCandidates.length) : 0;
  const urgentTake = Math.min(urgentCandidates.length, MAX_MISSING_RETAINED_FOREIGN_VERIFY - settledReserve);
  const settledTake = Math.min(settledCandidates.length, MAX_MISSING_RETAINED_FOREIGN_VERIFY - urgentTake);
  const pickedItems = [
    ...urgentCandidates.slice(0, urgentTake),
    ...settledCandidates.slice(0, settledTake),
  ];
  const initialStampById = new Map(pickedItems.map((item) => [item.id, item.stamp] as const));
  const picked = pickedItems.map((item) => item.id);
  for (const id of picked) inFlightRetainedForeignVerifyKeys.add(retainedForeignVerifyKey(binding.key, id));

  const timeoutMs = binding.kind === "remote" ? machineReadTimeoutMs(binding.targetId) : MACHINE_READ_TIMEOUT_MS;
  void Promise.all(
    picked.map((id) =>
      withTimeout(getSession(id, binding, { authoritative: true }), timeoutMs, "sessions.get")
        .then((row) => ({ id, row: (row ?? null) as TerminalSessionSummary | null, ok: true as const }))
        .catch(() => ({ id, row: null, ok: false as const }))
        .finally(() => {
          inFlightRetainedForeignVerifyKeys.delete(retainedForeignVerifyKey(binding.key, id));
        }),
    ),
  ).then((results) => {
    const doneMs = Date.now();
    if (retainedForeignVerifyAtMs.size > 1_000) retainedForeignVerifyAtMs.clear();
    if (generation !== runtime.generation) return;
    const latestStore = rootAppStoreApi.getState();
    const latestEntry = latestStore.crossMachineLanesByMachineId[machineId];
    if (!latestEntry || (latestEntry.binding && !sameBindingKey(latestEntry.binding.key, binding.key))) return;

    const droppedIds: string[] = [];
    const refreshedById = new Map<string, TerminalSessionSummary>();
    const currentHydrated = hydratedForeignSessionsByBinding.get(binding.key);
    const currentOlder = olderSettledForeignSessionsByBinding.get(binding.key);
    const currentSessionsById = new Map(latestEntry.sessions.map((session) => [session.id, session] as const));
    for (const item of results) {
      const key = retainedForeignVerifyKey(binding.key, item.id);
      if (!item.ok) {
        retainedForeignVerifyAtMs.set(key, doneMs);
        continue;
      }
      // Reject stale verification replies when a targeted refresh or work-group
      // update already replaced the row while this read was in flight.
      const expectedStamp = initialStampById.get(item.id) ?? "";
      const currentRow = currentSessionsById.get(item.id) ?? currentHydrated?.get(item.id) ?? currentOlder?.get(item.id);
      if (currentRow && rowVerifyStamp(currentRow) !== expectedStamp) {
        continue;
      }
      const hidden = item.row != null && isHiddenFromWork(item.row) && isChatToolType(item.row.toolType);
      const liveRow = item.row && !item.row.archivedAt && !hidden ? item.row : null;
      if (!liveRow) {
        droppedIds.push(item.id);
        continue;
      }
      retainedForeignVerifyAtMs.set(key, doneMs);
      if (currentHydrated?.has(liveRow.id)) currentHydrated.set(liveRow.id, liveRow);
      if (currentOlder?.has(liveRow.id)) currentOlder.set(liveRow.id, liveRow);
      refreshedById.set(liveRow.id, liveRow);
    }

    if (droppedIds.length > 0) evictCrossMachineHydratedSessions(binding, droppedIds);
    if (droppedIds.length === 0 && refreshedById.size === 0) return;
    const droppedSet = new Set(droppedIds);
    let changed = false;
    const nextSessions: TerminalSessionSummary[] = [];
    for (const session of latestEntry.sessions) {
      if (droppedSet.has(session.id)) {
        changed = true;
        continue;
      }
      const fresh = refreshedById.get(session.id);
      if (fresh) {
        nextSessions.push(fresh);
        changed = true;
      } else {
        nextSessions.push(session);
      }
    }
    if (!changed) return;
    latestStore.mergeCrossMachineLanes({
      machineId: latestEntry.machineId,
      machineName: latestEntry.machineName,
      sessions: applyPendingForeignMetadata(binding, nextSessions, doneMs),
    });
  });
}

/**
 * Show a pin change on another machine's rows at once. The write goes to that
 * machine; the next read of its chats confirms or replaces this.
 */
export function patchCrossMachineSessionsPinned(
  binding: OpenProjectBinding,
  sessionIds: ReadonlySet<string>,
  pinned: boolean,
  writing = false,
): string | null {
  // Held until that machine's read agrees, so a read that started before the
  // write cannot flip the row back.
  const held = pendingForeignPinsByBinding.get(binding.key) ?? new Map();
  const expiresAtMs = Date.now() + FOREIGN_PENDING_PIN_TTL_MS;
  const optimistic = pendingForeignOptimisticSessionsByBinding.get(binding.key);
  const hydrated = hydratedForeignSessionsByBinding.get(binding.key);
  const older = olderSettledForeignSessionsByBinding.get(binding.key);
  for (const id of sessionIds) {
    held.set(id, { pinned, expiresAtMs, writing });
    const entry = optimistic?.get(id);
    if (entry && Boolean(entry.session.pinned) !== pinned) {
      optimistic?.set(id, { ...entry, session: { ...entry.session, pinned } });
    }
    const hydratedRow = hydrated?.get(id);
    if (hydratedRow && Boolean(hydratedRow.pinned) !== pinned) {
      hydrated?.set(id, { ...hydratedRow, pinned });
    }
    const olderRow = older?.get(id);
    if (olderRow && Boolean(olderRow.pinned) !== pinned) {
      older?.set(id, { ...olderRow, pinned });
    }
  }
  pendingForeignPinsByBinding.set(binding.key, held);
  const store = rootAppStoreApi.getState();
  const existing = machineEntryForBinding(store, binding);
  if (!existing) return null;
  let changed = false;
  const sessions = existing.sessions.map((session) => {
    if (!sessionIds.has(session.id) || Boolean(session.pinned) === pinned) return session;
    changed = true;
    return { ...session, pinned };
  });
  if (changed) {
    store.mergeCrossMachineLanes({
      machineId: existing.machineId,
      machineName: existing.machineName,
      sessions,
    });
  }
  return existing.machineId;
}

/** A pin shown before its write lands, per machine binding and session id. */
const pendingForeignPinsByBinding = new BindingKeyMap<Map<string, { pinned: boolean; expiresAtMs: number; writing: boolean }>>();
const FOREIGN_PENDING_PIN_TTL_MS = 15_000;

/** Keep a pin the person just set over a read of that machine that predates it. */
function applyPendingForeignPins(
  binding: OpenProjectBinding,
  sessions: TerminalSessionSummary[],
  nowMs: number,
): TerminalSessionSummary[] {
  const held = pendingForeignPinsByBinding.get(binding.key);
  if (!held?.size) return sessions;
  for (const [id, entry] of held) {
    if (!entry.writing && entry.expiresAtMs <= nowMs) held.delete(id);
  }
  let changed = false;
  const next = sessions.map((session) => {
    const entry = held.get(session.id);
    if (!entry) return session;
    if (Boolean(session.pinned) === entry.pinned) {
      if (!entry.writing) held.delete(session.id);
      return session;
    }
    changed = true;
    return { ...session, pinned: entry.pinned };
  });
  if (held.size === 0) pendingForeignPinsByBinding.delete(binding.key);
  return changed ? next : sessions;
}

/** A Workstream Group change shown before its foreign write lands, per binding and session id. */
const pendingForeignWorkGroupsByBinding = new BindingKeyMap<Map<string, HeldWorkGroup>>();

/**
 * Show a Workstream Group assignment/ungroup/dissolve on another machine's rows
 * immediately in the cross-machine union store.
 */
export function patchCrossMachineSessionsWorkGroup(
  binding: OpenProjectBinding,
  changes: WorkGroupChanges,
  state: WorkGroupHoldState,
): void {
  if (changes.size === 0) return;
  const held = pendingForeignWorkGroupsByBinding.get(binding.key) ?? new Map<string, HeldWorkGroup>();
  holdWorkGroups(held, changes, state, Date.now());
  if (held.size === 0) pendingForeignWorkGroupsByBinding.delete(binding.key);
  else pendingForeignWorkGroupsByBinding.set(binding.key, held);

  const optimistic = pendingForeignOptimisticSessionsByBinding.get(binding.key);
  for (const [id, workGroup] of changes) {
    const entry = optimistic?.get(id);
    if (entry && !sameSessionWorkGroupValue(entry.session.workGroup, workGroup)) {
      optimistic?.set(id, { ...entry, session: { ...entry.session, workGroup } });
    }
  }
  setSessionWorkGroups(hydratedForeignSessionsByBinding.get(binding.key), changes);
  setSessionWorkGroups(olderSettledForeignSessionsByBinding.get(binding.key), changes);

  const store = rootAppStoreApi.getState();
  const existing = machineEntryForBinding(store, binding);
  if (!existing) return;
  const sessions = withSessionWorkGroups(existing.sessions, changes);
  if (sessions === existing.sessions) return;
  store.mergeCrossMachineLanes({
    machineId: existing.machineId,
    machineName: existing.machineName,
    sessions,
  });
}

/** Keep a Workstream Group change the person just made over a stale foreign read. */
function applyPendingForeignWorkGroups(
  binding: OpenProjectBinding,
  sessions: TerminalSessionSummary[],
  nowMs: number,
): TerminalSessionSummary[] {
  const held = pendingForeignWorkGroupsByBinding.get(binding.key);
  if (!held?.size) return sessions;
  for (const [id, entry] of held) {
    if (entry.expiresAtMs <= nowMs) held.delete(id);
  }
  let changed = false;
  const next = sessions.map((session) => {
    const shown = applyHeldWorkGroup(held, session, nowMs);
    if (shown !== session) changed = true;
    return shown;
  });
  if (held.size === 0) pendingForeignWorkGroupsByBinding.delete(binding.key);
  return changed ? next : sessions;
}

function applyPendingForeignMetadata(
  binding: OpenProjectBinding,
  sessions: TerminalSessionSummary[],
  nowMs: number,
): TerminalSessionSummary[] {
  return applyPendingForeignWorkGroups(binding, applyPendingForeignPins(binding, sessions, nowMs), nowMs);
}

/** Chat-shaped entry point for {@link seedCrossMachineOptimisticSession}. */
export function seedCrossMachineOptimisticChatSession(
  session: AgentChatSession,
  binding: OpenProjectBinding,
  laneName?: string | null,
): void {
  seedCrossMachineOptimisticSession(
    buildOptimisticChatSessionSummary({
      session,
      laneName: laneName ?? session.laneId,
    }),
    binding,
  );
}

/** Removes a foreign optimistic or hydrated row after a successful pinned delete. */
export function cancelCrossMachineOptimisticChatSession(
  binding: OpenProjectBinding,
  sessionId: string,
): void {
  noteForeignSessionDroppedDuringPaging(binding.key, [sessionId]);
  const pending = pendingForeignOptimisticSessionsByBinding.get(binding.key);
  pending?.delete(sessionId);
  if (pending && pending.size === 0) {
    pendingForeignOptimisticSessionsByBinding.delete(binding.key);
  }
  const hydrated = hydratedForeignSessionsByBinding.get(binding.key);
  hydrated?.delete(sessionId);
  if (hydrated && hydrated.size === 0) {
    hydratedForeignSessionsByBinding.delete(binding.key);
  }
  const older = olderSettledForeignSessionsByBinding.get(binding.key);
  older?.delete(sessionId);
  if (older && older.size === 0) {
    olderSettledForeignSessionsByBinding.delete(binding.key);
  }
  const store = rootAppStoreApi.getState();
  const existing = machineEntryForBinding(store, binding);
  if (existing?.sessions.some((session) => session.id === sessionId)) {
    store.mergeCrossMachineLanes({
      machineId: existing.machineId,
      machineName: existing.machineName,
      sessions: existing.sessions.filter((session) => session.id !== sessionId),
    });
  }
}

/** Retains foreign optimistic and on-demand hydrated rows across periodic list responses. */
export function reconcileCrossMachineOptimisticSessions(
  binding: OpenProjectBinding,
  incoming: TerminalSessionSummary[],
  nowMs: number = Date.now(),
  options: {
    isFullFirstPage?: boolean;
    previousSessions?: readonly TerminalSessionSummary[];
    machineId?: string;
  } = {},
): TerminalSessionSummary[] {
  const sessions = applyPendingForeignMetadata(binding, incoming, nowMs);
  const pending = pendingForeignOptimisticSessionsByBinding.get(binding.key);
  const hydrated = hydratedForeignSessionsByBinding.get(binding.key);
  let older = olderSettledForeignSessionsByBinding.get(binding.key);
  const pagingEntry = options.machineId
    ? foreignSettledPagingByMachineId.get(options.machineId)
    : undefined;
  // Mixed history already retains every overlap by ID. The settled-only
  // cursor starts below the head, so retain settled rows pushed past that
  // boundary on a later refresh as well.
  const pagedSettled = pagingEntry != null && sameBindingKey(pagingEntry.binding.key, binding.key) && pagingEntry.settledPaged;
  if (!pending?.size && !hydrated?.size && !older?.size && !pagedSettled) return sessions;
  const authoritativeById = new Map(sessions.map((session) => [session.id, session] as const));
  if (pagedSettled && options.isFullFirstPage && options.previousSessions?.length) {
    const cutoff = oldestSettledSessionCursor(sessions);
    const settledCount = sessions.reduce((count, row) => count + (row.settledAt ? 1 : 0), 0);
    if (cutoff && (sessions.length >= FOREIGN_SESSION_LIMIT || settledCount >= FOREIGN_SETTLED_SESSION_LIMIT)) {
      for (const row of options.previousSessions) {
        if (!row.settledAt || row.archivedAt || authoritativeById.has(row.id) || older?.has(row.id)
          || hydrated?.has(row.id) || pending?.has(row.id) || !isSettledCursorStrictlyOlder(settledCursorOfRow(row), cutoff)) continue;
        if (!older) {
          older = new Map();
          olderSettledForeignSessionsByBinding.set(binding.key, older);
        }
        older.set(row.id, row);
      }
    }
  }
  const retainedOptimistic: TerminalSessionSummary[] = [];
  const retainedHydrated: TerminalSessionSummary[] = [];
  const retainedIds = new Set<string>();
  if (pending?.size) {
    for (const [sessionId, entry] of pending) {
      if (authoritativeById.has(sessionId)) {
        pending.delete(sessionId);
      } else if (nowMs - entry.createdAtMs > FOREIGN_OPTIMISTIC_SESSION_TTL_MS) {
        pending.delete(sessionId);
      } else {
        retainedOptimistic.push(entry.session);
        retainedIds.add(sessionId);
      }
    }
    if (pending.size === 0) {
      pendingForeignOptimisticSessionsByBinding.delete(binding.key);
    }
  }
  if (hydrated?.size) {
    for (const [sessionId, entry] of hydrated) {
      const authoritative = authoritativeById.get(sessionId);
      if (authoritative) {
        // Refresh the retained snapshot so it stays fresh if it later drops past the settled cap.
        hydrated.set(sessionId, authoritative);
      } else if (!retainedIds.has(sessionId)) {
        retainedHydrated.push(entry);
        retainedIds.add(sessionId);
      }
    }
  }
  if (older?.size) {
    for (const [sessionId, entry] of older) {
      const authoritative = authoritativeById.get(sessionId);
      if (authoritative) {
        // Keep the retained snapshot fresh rather than dropping it so a row
        // that temporarily re-enters a full head does not vanish if later
        // pushed back past the head cutoff.
        older.set(sessionId, authoritative);
      } else if (!retainedIds.has(sessionId)) {
        retainedHydrated.push(entry);
        retainedIds.add(sessionId);
      }
    }
    if (older.size === 0) olderSettledForeignSessionsByBinding.delete(binding.key);
  }
  const merged = retainedHydrated.length > 0
    ? mergeSessionsByStartedAtDesc(sessions, applyPendingForeignMetadata(binding, retainedHydrated, nowMs))
    : sessions;
  return retainedOptimistic.length > 0
    ? [...applyPendingForeignMetadata(binding, retainedOptimistic, nowMs), ...merged]
    : merged;
}

/** `refs/heads/x`, `x`, and `  x  ` are the same branch (matches laneDivergence). */
function normalizeBranchRef(branchRef: string | null | undefined): string {
  const trimmed = typeof branchRef === "string" ? branchRef.trim() : "";
  if (!trimmed) return "";
  return trimmed.replace(/^refs\/heads\//, "");
}

function laneLastActivityMs(row: CrossMachineLaneRow): number | null {
  let latest: number | null = null;
  for (const session of row.sessions) {
    const at = Date.parse(session.lastActivityAt ?? session.startedAt ?? "");
    if (!Number.isNaN(at) && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

function crossMachineLaneId(row: CrossMachineLaneRow): string {
  return `${row.machineId}:${row.lane.id}`;
}

function crossMachineLaneOrderInput(row: CrossMachineLaneRow): WorkLaneOrderInput {
  return {
    id: crossMachineLaneId(row),
    name: row.lane.name,
    laneType: row.lane.laneType,
    createdAt: row.lane.createdAt,
    lastActivityMs: laneLastActivityMs(row),
    // Foreign pin/shelving state is renderer-local and is applied after this
    // sync-layer order. Keeping these false preserves that layer boundary.
    quiet: false,
    pinned: false,
  };
}

const laneIdSetCache = new WeakMap<readonly LaneSummary[], Set<string>>();
function getLaneIdSetForMachine(lanes: readonly LaneSummary[]): Set<string> {
  let cached = laneIdSetCache.get(lanes);
  if (!cached) {
    cached = new Set(lanes.map((lane) => lane.id));
    laneIdSetCache.set(lanes, cached);
  }
  return cached;
}

type CachedMachineLaneRows = {
  cloudResting: boolean;
  rows: CrossMachineLaneRow[];
};
const uncollidedMachineRowsCache = new WeakMap<CrossMachineMachineLanes, CachedMachineLaneRows>();

/**
 * Builds the union rows: this machine's lanes plus every machine slice held in
 * the store, offline ones included. The builder stays policy-free about
 * reachability on purpose — that is decided in exactly one place
 * (`useCrossMachineLaneUnion`), and keeping the raw shape here lets tests assert
 * store retention separately from what renders. The one policy it does own is
 * `localSessionIds` below, because "one session renders once" has to hold before
 * anything downstream reads a row's sessions.
 */
export function buildCrossMachineLaneRows(input: {
  localLanes: readonly LaneSummary[];
  machines: Readonly<Record<string, CrossMachineMachineLanes>>;
  activeBinding?: OpenProjectBinding | null;
  /**
   * Session ids the active binding's own roster already renders. Machine-level
   * exclusion below cannot catch these: it drops the bound machine's slice, but
   * a single session can still reach both lists — an optimistic launch injected
   * locally while its owning machine also reports it. The sidebar then showed
   * one new chat as two rows, each with its own elapsed clock.
   *
   * Local wins, the same precedence `sessionsById` and `buildThreadIndex` use:
   * a click resolves against the local record, so surviving as the union's copy
   * would render one row and open another. Omit it to get the raw shape.
   */
  localSessionIds?: ReadonlySet<string>;
  /** The ADE Cloud lane index the caller follows; decides which offline machines are only asleep. */
  cloudLaneComputers?: readonly AdeCloudLaneComputer[];
}): CrossMachineLaneRow[] {
  const rows: CrossMachineLaneRow[] = [];
  const activeBinding = input.activeBinding ?? null;
  const activeMachineId = activeBinding?.kind === "remote"
    ? activeBinding.targetId
    : THIS_MACHINE_ID;
  const activeMachineName = activeBinding?.kind === "remote"
    ? activeBinding.runtimeName
    : THIS_MACHINE_NAME;
  const activeRemoteBinding = activeBinding?.kind === "remote" ? activeBinding : null;
  // The active target's retained slice is omitted from the union below to avoid
  // duplicate rows, but it is still the source of truth for a dropped target.
  // A local binding (and an active target without a retained slice) stays live
  // until the connection snapshot has recorded otherwise.
  const activeMachineOnline = activeRemoteBinding
    ? input.machines[activeRemoteBinding.targetId]?.online ?? true
    : true;
  for (const lane of input.localLanes) {
    rows.push({
      lane,
      machineId: activeMachineId,
      machineName: activeMachineName,
      online: activeMachineOnline,
      isThisMachine: activeMachineId === THIS_MACHINE_ID,
      isActiveBinding: true,
      sessions: [],
      targetId: activeRemoteBinding?.targetId ?? null,
      projectId: activeRemoteBinding?.projectId ?? null,
      binding: activeRemoteBinding,
    });
  }
  // One session renders once. Seeded with the ids the active binding's roster
  // already owns, then carried ACROSS machines so two slices reporting the same
  // session cannot both claim it either — the same shape `buildThreadIndex`
  // uses for the command palette. Deduping here rather than at render time is
  // what makes every consumer agree on what a machine contributes: the render
  // list, the headerless/shape rules, and the quiet-expansion check. A lane
  // left with no sessions is dropped downstream by the rule that already drops
  // a filtered-out one.
  // The active binding is already represented by `localLanes`. The sync
  // cache may also contain that remote machine, so drop its stale/duplicate
  // slice instead of rendering the same lane twice.
  const entries = Object.values(input.machines).filter((entry) => entry.machineId !== activeMachineId);
  // Only lanes this machine actually reports become rows below, so a session
  // naming a lane it does not have renders nothing here. Claiming it anyway
  // would block the machine that DOES have that lane from rendering it, and
  // the session would vanish from the sidebar entirely — worse than the
  // duplicate this dedupe exists to remove. A machine that reports the chat
  // itself owns it over a saved copy (`claimSessionsLiveFirst`).
  const laneIdsByMachineId = new Map<string, Set<string>>();
  for (const entry of entries) {
    laneIdsByMachineId.set(entry.machineId, getLaneIdSetForMachine(entry.lanes));
  }
  const sessionsByMachineId = new Map<string, Map<string, TerminalSessionSummary[]>>();
  const claimedCountByMachineId = new Map<string, number>();
  for (const { entry, session } of claimSessionsLiveFirst(entries, {
    claimed: input.localSessionIds ?? [],
    laneFilter: (owner, laneId) => laneIdsByMachineId.get(owner.machineId)?.has(laneId) === true,
  })) {
    const laneId = session.laneId!;
    claimedCountByMachineId.set(entry.machineId, (claimedCountByMachineId.get(entry.machineId) ?? 0) + 1);
    let sessionsByLaneId = sessionsByMachineId.get(entry.machineId);
    if (!sessionsByLaneId) {
      sessionsByLaneId = new Map();
      sessionsByMachineId.set(entry.machineId, sessionsByLaneId);
    }
    const list = sessionsByLaneId.get(laneId);
    if (list) list.push(session);
    else sessionsByLaneId.set(laneId, [session]);
  }
  // A tab bound to ADE Cloud has no own computer online: an own computer that
  // is offline lists nothing there. Its lanes come back when it connects.
  const onAdeCloud = isAdeCloudBinding(activeBinding);
  for (const entry of entries) {
    const cloudResting = machineIsCloudResting(entry, input.cloudLaneComputers);
    if (
      onAdeCloud
      && !entry.online
      && !cloudResting
      && !isSavedChatsMachineId(entry.machineId)
      && !isCloudConnectionTarget(entry.machineId)
    ) continue;
    // Fast path: when every valid session in `entry` survived dedupe uncollided
    // (the common case for unchanged foreign machines), reuse the cached
    // `CrossMachineLaneRow[]` for this exact `entry` reference in O(lanes).
    const laneIdSet = laneIdsByMachineId.get(entry.machineId)!;
    let eligibleSessionCount = 0;
    for (let i = 0; i < entry.sessions.length; i += 1) {
      const s = entry.sessions[i]!;
      if (s.id && s.laneId && laneIdSet.has(s.laneId)) eligibleSessionCount += 1;
    }
    const uncollided = (claimedCountByMachineId.get(entry.machineId) ?? 0) === eligibleSessionCount;
    if (uncollided) {
      const cached = uncollidedMachineRowsCache.get(entry);
      if (cached && cached.cloudResting === cloudResting) {
        for (let i = 0; i < cached.rows.length; i += 1) rows.push(cached.rows[i]!);
        continue;
      }
    }
    const sessionsByLaneId = sessionsByMachineId.get(entry.machineId);
    const machineRows: CrossMachineLaneRow[] = [];
    const isThisMachine = machineIdOfSlot(entry.machineId) === THIS_MACHINE_ID;
    for (const lane of entry.lanes) {
      const row: CrossMachineLaneRow = {
        lane,
        machineId: entry.machineId,
        machineName: entry.machineName,
        online: entry.online,
        ...(cloudResting ? { cloudResting: true } : {}),
        ...(entry.computerGone === true ? { computerGone: true } : {}),
        isThisMachine,
        isActiveBinding: false,
        sessions: sessionsByLaneId?.get(lane.id) ?? [],
        targetId: entry.targetId,
        projectId: entry.projectId,
        binding: entry.binding ?? null,
      };
      machineRows.push(row);
      rows.push(row);
    }
    if (uncollided) {
      uncollidedMachineRowsCache.set(entry, { cloudResting, rows: machineRows });
    }
  }
  return rows;
}

/**
 * Sidebar order for foreign rows: reachable machines first, then the same raw
 * Work sort mode used by the local lane list. Foreign shelving and pin state
 * are applied later by SessionListPane, so this comparator deliberately keeps
 * those presentation-only concerns out of the sync layer.
 *
 * Activity is therefore opt-in. The default is creation order, which prevents
 * terminal output (`lastActivityAt`) from moving a shell between two renders.
 * The final machine/lane key makes equal sort values total across refreshes.
 */
export function orderCrossMachineRows(
  rows: readonly CrossMachineLaneRow[],
  mode: WorkLaneSortMode = "created",
  manualOrder: readonly string[] = EMPTY_WORK_LANE_ORDER,
): CrossMachineLaneRow[] {
  const manualIndex = new Map<string, number>();
  manualOrder.forEach((id, index) => {
    if (!manualIndex.has(id)) manualIndex.set(id, index);
  });
  return rows
    .map((row) => ({ row, input: crossMachineLaneOrderInput(row) }))
    .sort((left, right) => {
      const leftShown = rowShowsConnected(left.row);
      if (leftShown !== rowShowsConnected(right.row)) return leftShown ? -1 : 1;
      const modeDelta = compareWorkLanes(left.input, right.input, mode, manualIndex);
      if (modeDelta !== 0) return modeDelta;
      return crossMachineLaneId(left.row).localeCompare(crossMachineLaneId(right.row));
    })
    .map(({ row }) => row);
}

/** Whether a marker is drawn at all: only for a machine that is offline. */
export function isMachineMarkerShown(marker: CrossMachineLaneMarker): boolean {
  return !marker.online;
}

/**
 * Resolves the marker for every lane that is not on this physical Mac. Rows on
 * this machine get no entry at all, so on a single-machine setup this map is
 * empty. Whether a resolved marker is drawn is `isMachineMarkerShown`'s call.
 *
 * Note what this does NOT consult: `isActiveBinding`. A lane on the machine the
 * project tab happens to point at is still foreign work if you are sitting at a
 * different Mac, and it gets a marker like any other.
 *
 * Offline machines are included, and their branches still count toward
 * "same branch elsewhere": a branch you cannot see right now is exactly the one
 * you are most likely to strand commits behind.
 */
export function resolveCrossMachineLaneMarkers(
  rows: readonly CrossMachineLaneRow[],
  /** The lane index's computers, to name ADE Cloud computers "ADE Cloud" (the hook passes its subscribed list). */
  cloudLaneComputers: readonly AdeCloudLaneComputer[] = adeCloudLaneComputersNow(),
): Map<string, CrossMachineLaneMarker> {
  const foreign = rows.filter((row) => !row.isThisMachine);
  if (foreign.length === 0) return EMPTY_MARKERS;

  // Same-branch-elsewhere: a branch held as a lane on two or more machines. The
  // push-divergence guard reasons about the same condition; carrying it on the
  // marker means a consumer that wants to warn does not have to recompute it.
  const machinesByBranch = new Map<string, Set<string>>();
  for (const row of rows) {
    const branch = normalizeBranchRef(row.lane.branchRef);
    if (!branch) continue;
    const set = machinesByBranch.get(branch);
    if (set) set.add(row.machineId);
    else machinesByBranch.set(branch, new Set([row.machineId]));
  }

  const markers = new Map<string, CrossMachineLaneMarker>();
  for (const row of foreign) {
    const branch = normalizeBranchRef(row.lane.branchRef);
    const sameBranchElsewhere = (machinesByBranch.get(branch)?.size ?? 0) >= 2;
    // Active-binding lanes render through the primary lane list, whose key is
    // the bare lane id. Other machines render through composite union rows.
    const markerKey = row.isActiveBinding
      ? row.lane.id
      : `${row.machineId}:${row.lane.id}`;
    markers.set(markerKey, {
      machineId: row.machineId,
      // An ADE Cloud computer reads "ADE Cloud"; its own name stays in the title for support.
      machineName: machineLabelForMachine({
        hostname: row.binding?.kind === "remote" ? row.binding.hostname ?? null : null,
        machineKey: row.machineId,
        name: row.machineName,
      }, cloudLaneComputers),
      // A sleeping (or deleted) cloud computer is not marked offline: a send wakes it, or makes a new one.
      online: rowShowsConnected(row),
      // Always the resting form. Offline is expressed by `online: false`, which
      // dims the glyph and the whole row — a shape change on top of that would
      // be a second signal for one fact.
      mode: "glyph",
      title: row.machineName,
      sameBranchElsewhere,
    });
  }
  return markers;
}

// ── Push-divergence producer ────────────────────────────────────────────────

type BranchStateCacheKey = {
  lanes: readonly LaneSummary[];
  machines: Readonly<Record<string, CrossMachineMachineLanes>>;
  projectBinding: OpenProjectBinding | null;
  subjectBinding: OpenProjectBinding | null;
  laneId: string;
  expiresAtMs: number | null;
  value: MachineBranchState[] | readonly MachineBranchState[];
};

let branchStateCache: BranchStateCacheKey | null = null;

/**
 * Cross-machine branch state for the push-divergence guard.
 *
 * `detectPushDivergence` has been receiving an empty `others` list because
 * nothing in the renderer produced cross-machine branch state. The union is that
 * producer: every union lane on the SAME branch and a DIFFERENT machine becomes
 * one `MachineBranchState`.
 *
 * Grounded in `branchRef` + `status.ahead`/`behind` exactly as
 * `toMachineBranchState` expects — no lane record in ADE carries a head sha, so
 * `headSha` stays null and the guard's ahead-based rule does the deciding.
 *
 * Offline machines are deliberately included: a machine being unreachable does
 * not make its unpushed commits safe to strand — it makes them *less* visible,
 * which is exactly when the warning is worth the most.
 *
 * `subjectBinding` is the checkout that pushes. Two clones on one computer hold
 * lanes with the same id (`primary`), so the lane id alone names no checkout,
 * and each clone is an "other" of its own.
 */
export function selectOtherMachineBranchStates(
  state: Pick<AppState, "lanes" | "crossMachineLanesByMachineId" | "projectBinding">,
  laneId: string,
  subjectBinding: OpenProjectBinding | null = state.projectBinding,
): readonly MachineBranchState[] {
  const trimmedLaneId = laneId?.trim() ?? "";
  if (!trimmedLaneId) return EMPTY_MACHINE_BRANCH_STATES;

  const cached = branchStateCache;
  if (
    cached
    && cached.laneId === trimmedLaneId
    && cached.lanes === state.lanes
    && cached.machines === state.crossMachineLanesByMachineId
    && cached.projectBinding === state.projectBinding
    && cached.subjectBinding === subjectBinding
    && (cached.expiresAtMs == null || Date.now() < cached.expiresAtMs)
  ) {
    return cached.value;
  }

  const remember = (
    value: MachineBranchState[] | readonly MachineBranchState[],
    expiresAtMs: number | null = null,
  ): readonly MachineBranchState[] => {
    branchStateCache = {
      lanes: state.lanes,
      machines: state.crossMachineLanesByMachineId,
      projectBinding: state.projectBinding,
      subjectBinding,
      laneId: trimmedLaneId,
      expiresAtMs,
      value,
    };
    return value;
  };

  // `state.lanes` belongs to the active tab's checkout, which may be on a
  // remote machine. Any other checkout's lanes are in its own slice.
  const activeSlotId = unionSlotIdForBinding(state.projectBinding);
  const subjectSlotId = unionSlotIdForBinding(subjectBinding);
  const subjectIsActive = !subjectBinding || sameBindingKey(subjectBinding.key, state.projectBinding?.key);
  const subjectLanes = subjectIsActive
    ? state.lanes
    : (machineEntryForBinding(state, subjectBinding) ?? retainedEntryForPin(subjectBinding))?.lanes ?? EMPTY_LANES;
  const subjectBranch = normalizeBranchRef(subjectLanes.find((lane) => lane.id === trimmedLaneId)?.branchRef ?? "");
  if (!subjectBranch) return remember(EMPTY_MACHINE_BRANCH_STATES);

  const others: MachineBranchState[] = [];
  let expiresAtMs: number | null = null;
  for (const entry of Object.values(state.crossMachineLanesByMachineId)) {
    // `state.lanes` is the authoritative active-binding slice. Ignore any
    // retained union copy of that machine and add the live slice below only
    // when it is genuinely "other" than the subject.
    if (entry.machineId === subjectSlotId || entry.machineId === activeSlotId) continue;
    if (
      !entry.online
      && (
        entry.lastSyncedAtMs == null
        || Date.now() - entry.lastSyncedAtMs > OFFLINE_DIVERGENCE_MAX_AGE_MS
      )
    ) {
      continue;
    }
    for (const lane of entry.lanes) {
      if (normalizeBranchRef(lane.branchRef) !== subjectBranch) continue;
      if (!entry.online && entry.lastSyncedAtMs != null) {
        const entryExpiresAtMs = entry.lastSyncedAtMs + OFFLINE_DIVERGENCE_MAX_AGE_MS;
        expiresAtMs = expiresAtMs == null
          ? entryExpiresAtMs
          : Math.min(expiresAtMs, entryExpiresAtMs);
      }
      others.push(
        toMachineBranchState({
          machineId: entry.machineId,
          machineName: entry.machineName,
          lane,
        }),
      );
    }
  }
  // A lane outside the active binding compares against the active binding too;
  // `state.lanes` is not necessarily This computer.
  if (!subjectIsActive) {
    for (const lane of state.lanes) {
      if (normalizeBranchRef(lane.branchRef) !== subjectBranch) continue;
      others.push(
        toMachineBranchState({
          machineId: activeSlotId,
          machineName: machineNameForBinding(state.projectBinding),
          lane,
        }),
      );
    }
  }
  return remember(
    others.length === 0 ? EMPTY_MACHINE_BRANCH_STATES : others,
    expiresAtMs,
  );
}

/** Test seam — the branch-state memo is module state. */
function resetCrossMachineBranchStateCacheForTest(): void {
  branchStateCache = null;
}

// ── Sync engine ─────────────────────────────────────────────────────────────

export type CrossMachineLaneScope = {
  /** Project state key of the tab whose repo the union describes. */
  scopeKey: string | null;
  /** Repo folder name, used to find the same checkout on other machines. */
  repoDisplayName: string | null;
  /** Verified local origin URL; null means this repo has no usable origin. */
  repoOriginUrl: string | null;
  /**
   * The account project id of the tab's checkout, when its machine reports
   * one. A machine joins when its project row has the same id OR the same
   * origin. Null keeps the origin join alone.
   */
  repoAccountProjectId?: string | null;
  /** Target id the tab is bound to; null when the tab is on this computer. */
  boundTargetId: string | null;
  /** Project id on the bound machine, when the tab is bound to a remote one. */
  boundProjectId: string | null;
  /** Verified local checkout of the same repo, while the tab is remote-bound. */
  thisMachineBinding?: Extract<OpenProjectBinding, { kind: "local" }> | null;
  /**
   * This computer's other checkouts of the repository: beside the tab's own
   * folder when the tab is local, beside `thisMachineBinding` when it is not.
   * Each one is read into its own slice.
   */
  thisMachineOtherBindings?: readonly Extract<OpenProjectBinding, { kind: "local" }>[];
  /** The tab's copy: its change feeds are subscribed on this address. Null: no feed. */
  tabBinding?: OpenProjectBinding | null;
};

type SyncRuntime = {
  connections: readonly RemoteRuntimeConnectionStatus[];
  scope: CrossMachineLaneScope;
  refCount: number;
  generation: number;
  /**
   * Bumped only by teardown and scope change — NOT by each refresh, the way
   * `generation` is. An in-flight read is stale as soon as a newer refresh
   * starts, but the first connection snapshot is not: it stays valid until the
   * runtime is actually torn down or retargeted.
   */
  lifecycle: number;
  disposers: Array<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  refreshInFlight: boolean;
  refreshQueued: boolean;
  refreshQueuedStatus: boolean;
  /** Start time of the most recent foreign refresh, used to rate-limit events. */
  lastRefreshStartedAtMs: number | null;
  /** Open drop record per machine that is currently not connected. */
  dropsByMachineId: Map<string, MachineDrop>;
  /** Re-evaluates reachability when the next drop deadline lapses. */
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** Last `lane.list` read of any depth per machine, keyed as the store is. */
  laneReadAtMsByMachineId: Map<string, number>;
  /**
   * Last `lane.list` read that asked for status, tracked separately so a run of
   * cheap identity reads cannot keep taking the cadence slot and leave every
   * machine's status frozen at whatever the first read happened to see.
   */
  laneStatusReadAtMsByMachineId: Map<string, number>;
  /**
   * Depth the next refresh may read at. Raised to `status` by the triggers that
   * mean "a person is looking at this now, or the timer came round"; left at
   * `identity` by change feeds. Consumed and reset by each refresh.
   */
  pendingLaneReadDepth: LaneReadDepth;
  /** Lane ids a completed lane read did not explain, so we stop re-asking. */
  unresolvedLaneIdsByMachineId: Map<string, Set<string>>;
  /** Machines whose brain ignored `settledLimit`; they get the legacy page. */
  legacySessionPageMachineIds: Set<string>;
  /** `connectionsReadSignature` of the last snapshot that forced a read. */
  connectionsReadSignature: string | null;
  /** The change feeds of the tab's copy, and the address they follow. */
  tabFeed: { key: string; dispose: () => void } | null;
  /**
   * What the next refresh reads of each machine's sessions: `full` (its whole
   * page) when a person is looking again (show, focus, mount, a scope or
   * connection change), else `cadence` (the bare timer tick, which may read
   * only running rows; `readMachine`). Consumed by each refresh, like
   * `pendingLaneReadDepth`.
   */
  pendingSessionRead: SessionReadKind;
};

/**
 * What we know about one machine's current disconnection.
 *
 * A drop is believed only once a reconnect attempt has run to completion and
 * failed — `connecting` seen while dropped, then a non-connected state — because
 * that is the difference between "the link blipped" and "the machine is gone".
 * `lastAttemptedAt` cannot answer this on its own: a failed RPC over an already
 * established connection stamps it too (`markCallFailure`), which is the very
 * event that starts most drops.
 */
type MachineDrop = {
  droppedAtMs: number;
  /** A dial has been observed since the drop. */
  sawAttempt: boolean;
  /** That dial has since finished without reaching `connected`. */
  attemptFailed: boolean;
  /** The open tab's own computer: its saved chats were read for this drop. */
  savedChatsRead?: boolean;
  /** The open tab's own computer: a snapshot since the drop did not list it. */
  unlisted?: boolean;
};

const runtime: SyncRuntime = {
  connections: [],
  scope: {
    scopeKey: null,
    repoDisplayName: null,
    repoOriginUrl: null,
    repoAccountProjectId: null,
    boundTargetId: null,
    boundProjectId: null,
    thisMachineBinding: null,
  },
  refCount: 0,
  generation: 0,
  lifecycle: 0,
  disposers: [],
  timer: null,
  refreshTimer: null,
  refreshInFlight: false,
  refreshQueued: false,
  refreshQueuedStatus: false,
  lastRefreshStartedAtMs: null,
  dropsByMachineId: new Map(),
  graceTimer: null,
  laneReadAtMsByMachineId: new Map(),
  laneStatusReadAtMsByMachineId: new Map(),
  pendingLaneReadDepth: "identity",
  unresolvedLaneIdsByMachineId: new Map(),
  legacySessionPageMachineIds: new Set(),
  connectionsReadSignature: null,
  tabFeed: null,
  pendingSessionRead: "cadence",
};

/**
 * The read clocks of the last scope, kept across a detach. Every surface that
 * lists other machines can be parked at once (Work parks when Lanes shows, and
 * Lanes unmounts when Work shows), which detaches the union for a moment; the
 * re-attach of the same scope must not pay a full status read of every
 * machine again. A machine's kept clock counts only while its connection is
 * the same one (`connectedAt`) and connected: the first read after a
 * reconnect is never skipped. A scope change drops them.
 */
type KeptReadClocks = {
  scopeKey: string | null;
  byMachineId: Map<string, { laneReadAtMs?: number; statusReadAtMs?: number; connectedAt: string }>;
};
let keptReadClocks: KeptReadClocks | null = null;

function keepReadClocks(): void {
  const byMachineId: KeptReadClocks["byMachineId"] = new Map();
  const machineIds = new Set([
    ...runtime.laneReadAtMsByMachineId.keys(),
    ...runtime.laneStatusReadAtMsByMachineId.keys(),
  ]);
  for (const machineId of machineIds) {
    byMachineId.set(machineId, {
      laneReadAtMs: runtime.laneReadAtMsByMachineId.get(machineId),
      statusReadAtMs: runtime.laneStatusReadAtMsByMachineId.get(machineId),
      connectedAt: connectedAtOf(machineIdOfSlot(machineId)),
    });
  }
  keptReadClocks = byMachineId.size > 0 ? { scopeKey: runtime.scope.scopeKey, byMachineId } : null;
}

/** A kept clock for this machine that may still stand in for a live one, or undefined. */
function keptReadClock(machineId: string, kind: "lanes" | "status"): number | undefined {
  const kept = keptReadClocks;
  // Before this attach's first snapshot the connections are the old ones:
  // nothing proves the machine has not reconnected since.
  if (!kept || !connectionSnapshotSeen || kept.scopeKey !== runtime.scope.scopeKey) return undefined;
  const entry = kept.byMachineId.get(machineId);
  if (!entry) return undefined;
  const slotMachineId = machineIdOfSlot(machineId);
  if (slotMachineId !== THIS_MACHINE_ID) {
    const connection = runtime.connections.find((candidate) => candidate.target.id === slotMachineId);
    if (!isSameLiveConnection(connection, entry.connectedAt)) {
      kept.byMachineId.delete(machineId);
      return undefined;
    }
  }
  return kind === "lanes" ? entry.laneReadAtMs : entry.statusReadAtMs;
}

/** `repo:<normalized origin>` of a scope, or null: a repository with no proven origin is never remembered. */
function scopeRepoKey(scope: CrossMachineLaneScope = runtime.scope): string | null {
  const identity = cachedGitRemoteIdentity(scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(scope));
  return identity ? `repo:${identity}` : null;
}

/**
 * Fills the union from the scope's kept slices: on a scope change in place of
 * an empty union, and after the saved copy comes back (only machines with no
 * slice yet). Seeded slices start offline and unconfirmed; the connection
 * snapshot decides which are reachable.
 */
function seedKeptSlices(scope: CrossMachineLaneScope, intendedMachineIds: readonly string[] | undefined, options: { savedOnly?: boolean } = {}): void {
  const seed = keptSeedForScope(scopeRepoKey(scope), scope, options);
  const store = rootAppStoreApi.getState();
  store.applyCrossMachineLaneScope(scope.scopeKey, intendedMachineIds, seed);
  if (seed.length === 0) return;
  const live = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  // Only the slices that went in: a machine this scope already read keeps its own.
  const inserted = seed.filter((slice) => live[slice.machineId]?.lanes === slice.lanes && live[slice.machineId]?.online === false);
  markSlicesRestored(inserted.map((slice) => slice.machineId));
  if (inserted.length > 0 && connectionSnapshotSeen) applyReachability();
}

/** Notes the union's slices for its repository (memory, and the saved copy for the next launch). */
function rememberUnionSlices(): void {
  const state = rootAppStoreApi.getState();
  const repoKey = scopeRepoKey();
  if (!repoKey || state.crossMachineLaneScopeKey !== runtime.scope.scopeKey) return;
  rememberRepoSlices(
    repoKey,
    Object.values(state.crossMachineLanesByMachineId),
    // This computer's own checkouts are read from this disk; only other machines are saved.
    (slice) => machineIdOfSlot(slice.machineId) !== THIS_MACHINE_ID,
  );
}

// The saved copy for this account came back: the union shows its machines
// before they answer (only machines with no slice yet). Detached, or before
// the union has a scope, the next attach seeds from it.
onKeptSlicesRestored(() => {
  const store = rootAppStoreApi.getState();
  if (runtime.refCount === 0 || store.crossMachineLaneScopeKey !== runtime.scope.scopeKey) {
    noteSavedSeedPending();
    return;
  }
  takeSavedSeedPending();
  seedKeptSlices(runtime.scope, undefined, { savedOnly: true });
});

// A sign-out or another account: no slice of the last one may stay on screen.
onKeptSlicesForgotten(() => {
  // A read still on its way started for the last account: its merge must find
  // the generation moved, or it writes that account's lanes back after the clear.
  runtime.generation += 1;
  const store = rootAppStoreApi.getState();
  const machineIds = Object.keys(store.crossMachineLanesByMachineId);
  if (machineIds.length > 0) store.dropCrossMachineLanes(machineIds);
  restingCloud.machineIds.clear();
  // A drop remembers that its saved chats were read: for the last account.
  runtime.dropsByMachineId.clear();
  // With nobody attached, the connections are the last account's too: no snapshot replaces them.
  if (!connectionSnapshotSeen) runtime.connections = [];
  publishCloudConnectionStates();
  clearRetainedSlots();
  hydratedForeignSessionsByBinding.clear();
  retainedForeignVerifyAtMs.clear();
  inFlightRetainedForeignVerifyKeys.clear();
  clearForeignSettledPagingState();
  sessionFeeds.forgetUnlistedChats();
  runtime.laneReadAtMsByMachineId.clear();
  runtime.laneStatusReadAtMsByMachineId.clear();
  keptReadClocks = null;
  if (runtime.refCount > 0) scheduleRefresh("status");
});
ensureRootStoreRetainedSubscription();

/**
 * Nobody is looking at the sidebar, so nothing is worth reading for it. The
 * union's whole cost is remote reads on other people's machines; a hidden window
 * pays it for a list that will be refreshed the moment it comes back.
 */
function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** Held while the notch shows chats to a person in another app. */
let readsWhileHidden = 0;

/**
 * Lets change events read other machines in a hidden window too. The cadence
 * poll still stops: only what a machine announces is read.
 */
export function setCrossMachineReadWhileHidden(): () => void {
  readsWhileHidden += 1;
  return () => {
    readsWhileHidden -= 1;
  };
}

function mayReadOnEvent(): boolean {
  return readsWhileHidden > 0 || isDocumentVisible();
}

function bindingKeysOf(bindings: readonly OpenProjectBinding[] | null | undefined): string {
  return (bindings ?? []).map((binding) => binding.key).join("\n");
}

function sameScope(a: CrossMachineLaneScope, b: CrossMachineLaneScope): boolean {
  return (
    a.scopeKey === b.scopeKey
    && a.repoDisplayName === b.repoDisplayName
    && a.repoOriginUrl === b.repoOriginUrl
    && (a.repoAccountProjectId ?? null) === (b.repoAccountProjectId ?? null)
    && a.boundTargetId === b.boundTargetId
    && a.boundProjectId === b.boundProjectId
    && a.thisMachineBinding?.key === b.thisMachineBinding?.key
    && bindingKeysOf(a.thisMachineOtherBindings) === bindingKeysOf(b.thisMachineOtherBindings)
    && (a.tabBinding?.key ?? null) === (b.tabBinding?.key ?? null)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decodes a foreign `lane.list` payload. Foreign data is untrusted input from
 * another process: anything that isn't lane-shaped is dropped rather than
 * rendered as a half-lane.
 */
export function decodeForeignLanes(result: unknown): LaneSummary[] {
  const list = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.lanes)
      ? result.lanes
      : [];
  const lanes: LaneSummary[] = [];
  for (const candidate of list) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.id !== "string" || !candidate.id.trim()) continue;
    if (typeof candidate.name !== "string") continue;
    if (typeof candidate.branchRef !== "string") continue;
    lanes.push(candidate as unknown as LaneSummary);
  }
  return lanes;
}

/**
 * Same contract as `decodeForeignLanes`, for `pr.listAll`.
 *
 * Validates every field the badge path actually reads, not just the joining
 * ones: a peer on an older build that omits `githubPrNumber` would render
 * "PR #undefined", and one that omits `githubUrl` would render a badge whose
 * click is a silent no-op (the foreign click-through has nowhere else to go).
 * Dropping the row shows no badge, which is honest; a half-decoded one is not.
 */
export function decodeForeignPrs(result: unknown): PrSummary[] {
  const list = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.prs)
      ? result.prs
      : [];
  const prs: PrSummary[] = [];
  for (const candidate of list) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.id !== "string" || !candidate.id.trim()) continue;
    if (typeof candidate.laneId !== "string" || !candidate.laneId.trim()) continue;
    if (typeof candidate.headBranch !== "string") continue;
    if (typeof candidate.githubPrNumber !== "number") continue;
    if (typeof candidate.githubUrl !== "string" || !candidate.githubUrl.trim()) continue;
    if (typeof candidate.state !== "string") continue;
    prs.push(candidate as unknown as PrSummary);
  }
  return prs;
}

/** Same contract as `decodeForeignLanes`, for `session.list`. */
export function decodeForeignSessions(result: unknown): TerminalSessionSummary[] {
  const list = Array.isArray(result)
    ? result
    : isRecord(result) && Array.isArray(result.sessions)
      ? result.sessions
      : [];
  const sessions: TerminalSessionSummary[] = [];
  for (const candidate of list) {
    if (!isRecord(candidate)) continue;
    if (typeof candidate.id !== "string" || !candidate.id.trim()) continue;
    if (typeof candidate.laneId !== "string" || !candidate.laneId.trim()) continue;
    // Work lists live work; the remote's archived rows (its archived lanes'
    // shells and CLIs) stay out, as they do for this machine's rows.
    if (typeof candidate.archivedAt === "string" && candidate.archivedAt) continue;
    const session = candidate as unknown as TerminalSessionSummary;
    // Older/partial remote runtimes can omit the chat projection fields. A
    // persisted chat remains `status: "running"` between turns, so an absent
    // runtimeState must not turn a quiet remote chat into an apparently active
    // row (which hides Settle from its context menu). Mirror the main-process
    // projection fallback, but never override an explicit runtime state.
    if (
      candidate.status === "running"
      && typeof candidate.toolType === "string"
      && isChatToolType(candidate.toolType)
      && candidate.runtimeState == null
    ) {
      sessions.push({
        ...session,
        runtimeState: session.pendingInputItemId ? "waiting-input" : "idle",
        currentTurnStartedAt: null,
        chatIdleSinceAt: session.chatIdleSinceAt ?? null,
      });
    } else {
      sessions.push(session);
    }
  }
  return sessions;
}

function foreignSessionListArgs(machineId: string): ListSessionsArgs {
  return runtime.legacySessionPageMachineIds.has(machineId)
    ? LEGACY_FOREIGN_SESSION_LIST_ARGS
    : FOREIGN_SESSION_LIST_ARGS;
}

function noteForeignSessionPage(
  machineId: string,
  sessions: readonly TerminalSessionSummary[],
  binding?: OpenProjectBinding,
  machineName?: string,
): void {
  let settled = 0;
  for (const session of sessions) if (session.settledAt) settled += 1;
  if (!runtime.legacySessionPageMachineIds.has(machineId) && settled > FOREIGN_SETTLED_SESSION_LIMIT) {
    runtime.legacySessionPageMachineIds.add(machineId);
  }
  if (!binding) return;
  const isLegacy = runtime.legacySessionPageMachineIds.has(machineId);
  const unsettled = sessions.length - settled;
  const expectedSettledRoom = settledRoomFor(FOREIGN_SETTLED_SESSION_LIMIT, FOREIGN_SESSION_LIMIT, unsettled);
  const settledPageWasFull = !isLegacy && expectedSettledRoom > 0 && settled >= expectedSettledRoom;
  const totalPageWasFull = !isLegacy && sessions.length >= FOREIGN_SESSION_LIMIT;
  const existing = foreignSettledPagingByMachineId.get(machineId);
  const sameBinding = existing != null && sameBindingKey(existing.binding.key, binding.key);
  const preserveWorkHistory = !isLegacy && sameBinding && existing.workHistoryPaged;
  const workHistoryActive = totalPageWasFull || preserveWorkHistory;

  if (isLegacy || (!settledPageWasFull && !workHistoryActive)) {
    if (sameBinding) {
      foreignSettledPagingByMachineId.set(machineId, {
        ...existing,
        binding,
        machineName: machineName ?? existing.machineName,
        settledEligible: false,
        workHistoryActive: false,
        hasMore: false,
      });
      emitForeignSettledPagingChange();
    } else if (existing) {
      foreignSettledPagingByMachineId.delete(machineId);
      emitForeignSettledPagingChange();
    }
    return;
  }

  const firstPageSettledCursor = settledPageWasFull ? oldestSettledSessionCursor(sessions) : null;
  if (sameBinding) {
    const keepSettledProgress = existing.exhausted || existing.settledPaged;
    const settledEligible = settledPageWasFull
      || (expectedSettledRoom === 0 && existing.settledEligible && !existing.exhausted && existing.cursor != null);
    const cursor = keepSettledProgress
      ? (existing.cursor ?? firstPageSettledCursor)
      : (firstPageSettledCursor ?? existing.cursor);
    const next: ForeignSettledPagingEntry = {
      ...existing,
      binding,
      machineName: machineName ?? existing.machineName,
      settledEligible,
      cursor,
      workHistoryActive,
      hasMore: false,
    };
    next.hasMore = computeForeignPagingHasMore(next);
    foreignSettledPagingByMachineId.set(machineId, next);
  } else {
    const next: ForeignSettledPagingEntry = {
      machineId,
      machineName: machineName ?? machineId,
      binding,
      hasMore: false,
      loading: false,
      settledEligible: settledPageWasFull,
      settledPaged: false,
      exhausted: false,
      cursor: firstPageSettledCursor,
      workHistoryActive,
      workHistoryPaged: false,
      workHistoryExhausted: false,
      workHistoryCursor: null,
    };
    next.hasMore = computeForeignPagingHasMore(next);
    foreignSettledPagingByMachineId.set(machineId, next);
  }
  emitForeignSettledPagingChange();
}

function retainWorkHistoryOverlap(
  machineId: string,
  binding: OpenProjectBinding,
  overlap: readonly TerminalSessionSummary[],
  droppedDuringRequest: ReadonlySet<string>,
): void {
  if (overlap.length === 0) return;
  const store = rootAppStoreApi.getState();
  const existingSlice = store.crossMachineLanesByMachineId[machineId];
  const sliceMatchesBinding = existingSlice != null && (!existingSlice.binding || sameBindingKey(existingSlice.binding.key, binding.key));
  const liveById = sliceMatchesBinding
    ? new Map(existingSlice.sessions.map((session) => [session.id, session] as const))
    : null;
  let olderBucket = olderSettledForeignSessionsByBinding.get(binding.key);
  for (const row of overlap) {
    if (row.archivedAt || droppedDuringRequest.has(row.id)) continue;
    if (!olderBucket) {
      olderBucket = new Map();
      olderSettledForeignSessionsByBinding.set(binding.key, olderBucket);
    }
    if (!olderBucket.has(row.id)) {
      olderBucket.set(row.id, liveById?.get(row.id) ?? row);
    }
  }
}

function mergeOlderForeignSessions(
  machineId: string,
  binding: OpenProjectBinding,
  incoming: readonly TerminalSessionSummary[],
  droppedDuringRequest: ReadonlySet<string>,
): TerminalSessionSummary[] {
  const store = rootAppStoreApi.getState();
  const existingSlice = store.crossMachineLanesByMachineId[machineId];
  const sliceMatchesBinding = existingSlice != null && (!existingSlice.binding || sameBindingKey(existingSlice.binding.key, binding.key));
  const existingIds = new Set<string>();
  if (sliceMatchesBinding) {
    for (const session of existingSlice.sessions) existingIds.add(session.id);
  }
  let olderBucket = olderSettledForeignSessionsByBinding.get(binding.key);
  if (olderBucket) {
    for (const sessionId of olderBucket.keys()) existingIds.add(sessionId);
  }
  const newlyAdded = incoming.filter(
    (session) => !session.archivedAt && !droppedDuringRequest.has(session.id) && !existingIds.has(session.id),
  );
  if (newlyAdded.length === 0) return newlyAdded;
  if (!olderBucket) {
    olderBucket = new Map();
    olderSettledForeignSessionsByBinding.set(binding.key, olderBucket);
  }
  const pinnedAdded = applyPendingForeignMetadata(binding, newlyAdded, Date.now());
  for (const row of pinnedAdded) {
    olderBucket.set(row.id, row);
  }
  if (sliceMatchesBinding) {
    store.mergeCrossMachineLanes({
      machineId,
      machineName: existingSlice.machineName,
      sessions: mergeSessionsByStartedAtDesc(existingSlice.sessions, pinnedAdded),
    });
  }
  return pinnedAdded;
}

/**
 * Loads the next page of older Work sessions from every online foreign machine
 * that still has more history beyond its initial page — via supplemental
 * `workPage` history when the first page hit the total cap (>=200), or
 * settled-only paging when below it.
 */
export async function loadMoreForeignSettledSessions(): Promise<void> {
  const listSessions = window.ade?.sessions?.list;
  if (!isAdeAvailable(listSessions)) return;
  const candidates = [...foreignSettledPagingByMachineId.values()].filter(
    (entry) => entry.hasMore && !entry.loading && computeForeignPagingHasMore(entry) && isForeignPagingEntryActive(entry),
  );
  if (candidates.length === 0) return;
  await Promise.all(
    candidates.map(async (entry) => {
      const current = foreignSettledPagingByMachineId.get(entry.machineId);
      if (
        !current
        || current.loading
        || !current.hasMore
        || !computeForeignPagingHasMore(current)
        || !isForeignPagingEntryActive(current)
      ) {
        return;
      }
      const requestedBinding = current.binding;
      const requestedBindingKey = requestedBinding.key;
      const requestedMachineName = current.machineName;
      const withoutDeleted = (rows: TerminalSessionSummary[]) => (
        requestedBinding.kind === "remote" ? withoutDeletesWaiting(requestedBinding.targetId, rows) : rows
      );
      const requestToken = ++foreignSettledLoadingTokenSeq;
      const droppedDuringRequest = new Set<string>();
      inFlightForeignPagingDropsByToken.set(requestToken, {
        bindingKey: requestedBindingKey,
        droppedIds: droppedDuringRequest,
      });
      foreignSettledPagingByMachineId.set(entry.machineId, { ...current, loading: true, loadingToken: requestToken });
      emitForeignSettledPagingChange();
      try {
        const timeoutMs = requestedBinding.kind === "remote"
          ? machineReadTimeoutMs(requestedBinding.targetId, "light")
          : MACHINE_READ_TIMEOUT_MS;
        let activeEntry = foreignSettledPagingByMachineId.get(entry.machineId);
        if (!activeEntry || !isPagingRequestCurrent(entry.machineId, requestedBindingKey, requestToken)) return;

        let runSettledFallback = false;
        if (hasMoreWorkHistoryTrack(activeEntry)) {
          const knownIds = new Set<string>();
          const initialSlice = rootAppStoreApi.getState().crossMachineLanesByMachineId[entry.machineId];
          if (initialSlice && (!initialSlice.binding || sameBindingKey(initialSlice.binding.key, requestedBindingKey))) {
            for (const session of initialSlice.sessions) knownIds.add(session.id);
          }
          const existingOlder = olderSettledForeignSessionsByBinding.get(requestedBindingKey);
          if (existingOlder) {
            for (const sessionId of existingOlder.keys()) knownIds.add(sessionId);
          }
          const existingHydrated = hydratedForeignSessionsByBinding.get(requestedBindingKey);
          if (existingHydrated) {
            for (const sessionId of existingHydrated.keys()) knownIds.add(sessionId);
          }
          const existingPending = pendingForeignOptimisticSessionsByBinding.get(requestedBindingKey);
          if (existingPending) {
            for (const sessionId of existingPending.keys()) knownIds.add(sessionId);
          }
          const page = await readWorkHistoryPage({
            before: activeEntry.workHistoryCursor,
            knownIds,
            read: async (args) => {
              if (!isPagingRequestCurrent(entry.machineId, requestedBindingKey, requestToken)) {
                return [];
              }
              const raw = await withTimeout(
                trackMachineCall(
                  entry.machineId,
                  listSessions(args, requestedBinding, { authoritative: true }),
                ),
                timeoutMs,
                `session.list work history on ${requestedMachineName}`,
              );
              return decodeForeignSessions(raw);
            },
          });
          const latest = foreignSettledPagingByMachineId.get(entry.machineId);
          if (!latest || !isPagingRequestCurrent(entry.machineId, requestedBindingKey, requestToken)) return;
          if (!page.repeated) {
            retainWorkHistoryOverlap(entry.machineId, requestedBinding, withoutDeleted(page.overlap), droppedDuringRequest);
          }
          mergeOlderForeignSessions(entry.machineId, requestedBinding, withoutDeleted(page.rows), droppedDuringRequest);
          const workHistoryExhausted = page.next == null;
          const workHistoryCursor = page.next ?? latest.workHistoryCursor;
          const settledExhausted = latest.exhausted || (workHistoryExhausted && !page.repeated);
          const updated: ForeignSettledPagingEntry = {
            ...latest,
            workHistoryPaged: true,
            workHistoryExhausted,
            workHistoryCursor,
            exhausted: settledExhausted,
            hasMore: false,
          };
          updated.hasMore = computeForeignPagingHasMore(updated);
          if (workHistoryExhausted && page.repeated && hasMoreSettledTrack(updated)) {
            // An older host that supports `settledBefore` but ignores `workPage`
            // repeated its head page; fall back immediately to settled-only
            // paging so older settled rows remain reachable.
            foreignSettledPagingByMachineId.set(entry.machineId, updated);
            activeEntry = updated;
            runSettledFallback = true;
          } else {
            foreignSettledPagingByMachineId.set(entry.machineId, { ...updated, loading: false });
            return;
          }
        }

        if (runSettledFallback || hasMoreSettledTrack(activeEntry)) {
          const requestedCursor = activeEntry.cursor;
          if (!requestedCursor) return;
          const raw = await withTimeout(
            trackMachineCall(
              entry.machineId,
              listSessions(
                {
                  limit: FOREIGN_SETTLED_SESSION_LIMIT,
                  settledLimit: FOREIGN_SETTLED_SESSION_LIMIT,
                  includeArchived: false,
                  excludeSettledSubagents: true,
                  rollUpFinishedSubagents: true,
                  settledOnly: true,
                  settledBefore: requestedCursor,
                },
                requestedBinding,
                { authoritative: true },
              ),
            ),
            timeoutMs,
            `session.list older settled on ${requestedMachineName}`,
          );
          const latest = foreignSettledPagingByMachineId.get(entry.machineId);
          if (!latest || !isPagingRequestCurrent(entry.machineId, requestedBindingKey, requestToken)) return;
          const decoded = decodeForeignSessions(raw).filter((session) => Boolean(session.settledAt));
          mergeOlderForeignSessions(entry.machineId, requestedBinding, withoutDeleted(decoded), droppedDuringRequest);
          const pageOldestCursor = oldestSettledSessionCursor(decoded);
          const advanced = isSettledCursorStrictlyOlder(pageOldestCursor, requestedCursor);
          const nextCursor = advanced ? pageOldestCursor : requestedCursor;
          const exhausted = !advanced || decoded.length < FOREIGN_SETTLED_SESSION_LIMIT;
          const updated: ForeignSettledPagingEntry = {
            ...latest,
            loading: false,
            settledPaged: true,
            exhausted,
            cursor: nextCursor,
            hasMore: false,
          };
          updated.hasMore = computeForeignPagingHasMore(updated);
          foreignSettledPagingByMachineId.set(entry.machineId, updated);
        }
      } catch {
        // Handled by finally: releases loading if this request still owns the slot.
      } finally {
        inFlightForeignPagingDropsByToken.delete(requestToken);
        const latest = foreignSettledPagingByMachineId.get(entry.machineId);
        if (latest && latest.loading && latest.loadingToken === requestToken) {
          foreignSettledPagingByMachineId.set(entry.machineId, { ...latest, loading: false });
        }
        emitForeignSettledPagingChange();
      }
    }),
  );
}

class MachineReadTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new MachineReadTimeout(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Remote calls still running per machine. Giving up at `MACHINE_READ_TIMEOUT_MS`
 * does not cancel the call: the main process keeps it open for up to 25s. A
 * new read every tick on top of it piles work onto a machine that is already
 * slow (a cold Windows brain after an update), so its reads time out again
 * and Work says it could not load its chats. A machine with a call still
 * running sits the tick out instead.
 */
let machineCallsInFlight = new Map<string, number>();

function trackMachineCall<T>(machineId: string, promise: Promise<T>): Promise<T> {
  // A call that outlives a detach settles against the map it was counted in.
  const counts = machineCallsInFlight;
  counts.set(machineId, (counts.get(machineId) ?? 0) + 1);
  const settle = () => {
    const left = (counts.get(machineId) ?? 1) - 1;
    if (left > 0) counts.set(machineId, left);
    else counts.delete(machineId);
  };
  promise.then(settle, settle);
  return promise;
}

/** The origin URL of the repo the tab is showing, when the bound machine knows it. */
function resolveBoundRepoOriginUrl(scope: CrossMachineLaneScope): string | null {
  if (!scope.boundTargetId || !scope.boundProjectId) return null;
  const connection = runtime.connections.find(
    (candidate) => candidate.target.id === scope.boundTargetId,
  );
  const project = connection?.projects?.find(
    (candidate) => candidate.projectId === scope.boundProjectId,
  );
  return project?.gitOriginUrl ?? null;
}

/** Eligibility truth as of the newest snapshot this runtime has seen. */
function isMachineEligibleNow(machineId: string): boolean {
  if (machineIdOfSlot(machineId) !== machineId) {
    return resolveOtherCheckoutTargets().some((target) => target.slotId === machineId);
  }
  return resolveEligibleMachines().some((option) => option.id === machineId);
}

/** The two lane-read clocks are one fact; they are never forgotten separately. */
function forgetLaneReads(machineId: string): void {
  runtime.laneReadAtMsByMachineId.delete(machineId);
  runtime.laneStatusReadAtMsByMachineId.delete(machineId);
  keptReadClocks?.byMachineId.delete(machineId);
}

/**
 * Whether this tick should re-read a machine's lanes as well as its chats.
 * First read always does; after that the lane list has its own slow cadence.
 * A clock kept across a detach of the same scope counts as the first read's
 * (`keptReadClock`), so coming back to a page does not re-read every machine.
 */
function shouldReadLanes(machineId: string): boolean {
  const readAtMs = runtime.laneReadAtMsByMachineId.get(machineId) ?? keptReadClock(machineId, "lanes");
  return readAtMs == null || Date.now() - readAtMs >= FOREIGN_LANE_REFRESH_MS;
}

/**
 * Whether this tick may pay for a machine's lane status. Same cadence as the
 * lane read itself, on its own clock: identity reads do not count as having
 * refreshed status.
 */
function shouldReadLaneStatus(machineId: string, depth: LaneReadDepth): boolean {
  if (depth !== "status") return false;
  const readAtMs = runtime.laneStatusReadAtMsByMachineId.get(machineId) ?? keptReadClock(machineId, "status");
  return readAtMs == null || Date.now() - readAtMs >= FOREIGN_LANE_REFRESH_MS;
}

/**
 * Carries each lane's last known status across an identity read.
 *
 * `lane.list` with `includeStatus: false` still returns a `status` — a default
 * placeholder — so taking the payload at face value would blank every badge on
 * the machine. Same contract the local lane store keeps for its own metadata-
 * only refreshes.
 */
function withPreservedLaneStatus(machineId: string, lanes: LaneSummary[]): LaneSummary[] {
  const previous = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId]?.lanes;
  if (!previous?.length) return lanes;
  const previousById = new Map(previous.map((lane) => [lane.id, lane] as const));
  return lanes.map((lane) => {
    const prior = previousById.get(lane.id);
    return prior
      ? { ...lane, status: prior.status }
      : lane;
  });
}

/**
 * A chat on a lane we have no row for, that a lane read has not already failed
 * to explain.
 *
 * The second half is load-bearing. `session.list` does not filter on lane
 * status while `lane.list` asks for `includeArchived: false`, so a chat on an
 * archived lane is permanently unresolvable — and without remembering that, it
 * would demand a fresh lane read on every single tick, which is exactly the cost
 * this cadence exists to remove.
 */
function hasUnknownLaneReference(
  machineId: string,
  sessions: readonly TerminalSessionSummary[],
): boolean {
  const known = new Set(
    (rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId]?.lanes ?? [])
      .map((lane) => lane.id),
  );
  const unexplained = runtime.unresolvedLaneIdsByMachineId.get(machineId);
  return sessions.some((session) =>
    session.laneId && !known.has(session.laneId) && !unexplained?.has(session.laneId));
}

/**
 * Applies the lane cadence to one machine's read and records what it settled.
 *
 * Both read paths share this because the invariant they must not drift on is
 * "stamp the cadence only when lanes were actually read" — get that wrong on one
 * side and that machine pays the full `includeStatus` cost on every tick forever.
 */
async function resolveLaneCadence(
  machineId: string,
  prefetched: LaneSummary[] | null,
  sessions: readonly TerminalSessionSummary[],
  generation: number,
  catchUp: () => Promise<LaneSummary[]>,
  statusRead: boolean,
): Promise<LaneSummary[] | null> {
  const lanes = prefetched
    ?? (hasUnknownLaneReference(machineId, sessions) ? await catchUp() : null);
  if (!lanes) return null;
  // The catch-up read awaits the network, and a scope change in that window has
  // already cleared these maps for the new scope. Re-populating them here would
  // suppress that scope's first lane read for a full cadence.
  if (generation !== runtime.generation) return null;
  runtime.laneReadAtMsByMachineId.set(machineId, Date.now());
  // Only a read that actually resolved status may stamp the status clock. The
  // catch-up read never does — it exists to name a lane, not to price it.
  if (statusRead && prefetched) runtime.laneStatusReadAtMsByMachineId.set(machineId, Date.now());
  const known = new Set(lanes.map((lane) => lane.id));
  const unexplained = new Set<string>();
  for (const session of sessions) {
    if (session.laneId && !known.has(session.laneId)) unexplained.add(session.laneId);
  }
  if (unexplained.size > 0) runtime.unresolvedLaneIdsByMachineId.set(machineId, unexplained);
  else runtime.unresolvedLaneIdsByMachineId.delete(machineId);
  return lanes;
}

/** This store reads each machine again on its events and on its cadence. */
const SAVED_ROWS_FIRST = { allowSaved: true } as const;

async function readMachine(
  machineId: string,
  machineName: string,
  targetId: string,
  projectId: string,
  binding: Extract<OpenProjectBinding, { kind: "remote" }>,
  generation: number,
  depth: LaneReadDepth,
  /** `full`: the whole session page. `cadence`: the timer tick, which may read running rows only. */
  sessionRead: SessionReadKind = "full",
): Promise<void> {
  const store = rootAppStoreApi.getState();
  // The pinned reads route by the binding on every client: the desktop
  // preload sends them through the same remote-runtime IPC (and its
  // conditional-read cache) as any other pinned call, and ADE Web's federated
  // proxy sends them to that machine's own adapter. A raw `callAction` would
  // exist only on the desktop, and the union would read nothing on the web.
  const listLanes = window.ade?.lanes?.list;
  const listSessions = window.ade?.sessions?.list;
  const listPrs = window.ade?.prs?.listAll;
  if (!isAdeAvailable(listLanes) || !isAdeAvailable(listSessions)) {
    reportMissingMachineReadBridge(machineId, machineName, targetId, projectId, generation);
    return;
  }
  if (machineCallsInFlight.has(machineId)) return;
  const lightReadTimeoutMs = machineReadTimeoutMs(targetId, "light");
  const heavyReadTimeoutMs = machineReadTimeoutMs(targetId, "heavy");
  const read = machineReadProgress();
  const track = <T,>(promise: Promise<T>): Promise<T> => trackMachineCall(machineId, promise);
  const readLanes = (includeStatus: boolean) =>
    withTimeout(
      track(listLanes({ includeArchived: false, includeStatus }, binding, SAVED_ROWS_FIRST)),
      includeStatus ? heavyReadTimeoutMs : lightReadTimeoutMs,
      `lane.list on ${machineName}`,
    );
  const decodeLanes = (result: unknown, includeStatus: boolean): LaneSummary[] => {
    // An ADE Cloud lane computer exists for its one lane: its main checkout is
    // only the clone the lane came from, so the lists leave it out.
    // A computer reached through the relay has the relay's host name, so its
    // account key decides as well. The lane lists decide again when they are
    // built (`listedLanesOfMachine`): this read can come before the index knows
    // the computer.
    const connection = runtime.connections.find((candidate) => candidate.target.id === targetId);
    const cloudLaneComputer = isAdeCloudLaneComputerMachine({
      hostname: binding.hostname,
      machineKey: connection ? cloudKeyOfConnection(connection) : null,
      targetId,
    });
    const decoded = decodeForeignLanes(result);
    const lanes = cloudLaneComputer ? decoded.filter((lane) => lane.laneType !== "primary") : decoded;
    return includeStatus ? lanes : withPreservedLaneStatus(machineId, lanes);
  };
  // PRs ride the lane cadence, not the chat cadence. A PR is only ever rendered
  // by joining it to a lane, it changes on the same slow scale a lane does, and
  // the read is a foreign round trip — paying for it every ten seconds would
  // buy a fresher check dot at the cost this cadence exists to avoid.
  // Best-effort: a machine that answers `lane.list` but fails `pr.listAll` (an
  // older build, a transient error) must still contribute its lanes and chats.
  // No bound-machine skip needed: `isEligibleMachineOption` already excludes the
  // tab's machine from every target this function is called with, so the rows
  // read here are always a machine `useLanePrsByLaneId` cannot answer itself.
  const readPrs = async (): Promise<PrSummary[] | null> => {
    if (!isAdeAvailable(listPrs)) return null;
    try {
      const response = await withTimeout(
        track(listPrs(binding, SAVED_ROWS_FIRST)),
        heavyReadTimeoutMs,
        `pr.listAll on ${machineName}`,
      );
      return decodeForeignPrs(response);
    } catch {
      return null;
    }
  };
  try {
    // A read counts toward a pinned launch's bridge only if it began after the launch
    // started (`noteChatLaunchSourceRead`), so its start is taken before anything else.
    const readStartedAtMs = Date.now();
    const statusDue = shouldReadLaneStatus(machineId, depth);
    const lanesDue = statusDue || shouldReadLanes(machineId);
    const readSessionList = () => withTimeout(
      track(listSessions(foreignSessionListArgs(machineId), binding, SAVED_ROWS_FIRST)),
      lightReadTimeoutMs,
      `session.list on ${machineName}`,
    );
    // While this machine's event feed is healthy, a cadence tick reads only
    // its running rows (the volatile part a card shows) instead of the whole
    // list; the list stays the safety net (`fullSessionListDue`).
    const fullList = sessionRead === "full" || sessionFeeds.fullSessionListDue(machineId, targetId);
    const previousSessions = store.crossMachineLanesByMachineId[machineId]?.sessions;
    const readSessions = async (): Promise<{ result: unknown; full: boolean }> => {
      if (!fullList) {
        const narrow = await sessionFeeds.readRunningSessions(machineId, binding, track);
        if (narrow) return { result: narrow, full: false };
      }
      return { result: await readSessionList(), full: true };
    };
    const [laneResult, sessionsAnswer, duePrs] = await Promise.all([
      lanesDue ? read.watch(statusDue ? "lanes_status" : "lanes_list", () => readLanes(statusDue)) : null,
      read.watch("sessions_list", readSessions),
      lanesDue ? readPrs() : null,
    ]);
    // Cancellation: a scope change or a newer snapshot bumped the generation
    // while this read was in flight, so its answer is about a different world.
    if (generation !== runtime.generation) return;
    const listed = decodeForeignSessions(sessionsAnswer.result);
    const sessions = withoutDeletesWaiting(targetId, listed);
    if (sessionsAnswer.full) {
      sessionFeeds.noteFullSessionList(machineId, targetId, previousSessions, sessions);
    }
    // A chat is rendered under its lane, so a chat launched on a lane this
    // machine has never reported would be invisible until the slow lane cadence
    // came round. Seeing one is the signal to pay for the lane read now.
    const lanes = await resolveLaneCadence(
      machineId,
      laneResult ? decodeLanes(laneResult, statusDue) : null,
      sessions,
      generation,
      async () => decodeLanes(await read.watch("lanes_catchup", () => readLanes(false)), false),
      statusDue,
    );
    if (generation !== runtime.generation) return;
    // On a cadence tick the PR read already went out alongside the lane read, so
    // it costs no extra latency. Only the off-cadence catch-up (a chat on a lane
    // we had never seen forces a lane read mid-tick) has to fetch here — without
    // it that lane renders with no PR badge until the next 30s tick, the exact
    // blank this change exists to remove. Deliberately NOT a blanket sequential
    // read: that would hold this machine's lanes and chats out of the store
    // behind an 8s PR timeout, and stall every other machine's cadence with it.
    const prResult = duePrs ?? (lanes && !lanesDue ? await readPrs() : null);
    if (generation !== runtime.generation) return;
    const connForKey = runtime.connections.find((candidate) => candidate.target.id === targetId) ?? null;
    const accountMachineKey =
      connForKey?.target.pairedMachine?.machineKey?.trim()
      || (connForKey ? cloudConnectionMachineKey(connForKey.target.id) : null)
      || savedChatsMachineKey(machineId)
      || null;
    const latestSliceSessions = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId]?.sessions;
    store.mergeCrossMachineLanes({
      machineId,
      machineName,
      targetId,
      ...(accountMachineKey ? { accountMachineKey } : {}),
      projectId,
      binding,
      // Confirm reachable, never resurrect. Reachability is owned by the
      // connection snapshot and its drop deadlines; a read that was in flight
      // across a disconnect must not flip a machine the snapshot path already
      // dimmed back on — nothing would dim it again until the next snapshot
      // happens to fire. Omitting the flag retains that verdict.
      ...(isMachineEligibleNow(machineId) ? { online: true } : {}),
      ...(lanes ? { lanes } : {}),
      // Same retention contract as lanes: a PR read that failed or was not due
      // this tick omits the key, so the machine keeps what it last reported.
      ...(prResult ? { prs: prResult } : {}),
      sessions: reconcileCrossMachineOptimisticSessions(binding, sessions, Date.now(), {
        isFullFirstPage: sessionsAnswer.full,
        previousSessions: sessionsAnswer.full ? latestSliceSessions : undefined,
        machineId,
      }),
      error: null,
    });
    if (isMachineEligibleNow(machineId)) noteLiveMachineRead(machineId, accountMachineKey);
    // Only a full page can say a launched chat is absent from it, and paging
    // availability must publish AFTER the online slice commits to the store.
    if (sessionsAnswer.full) {
      // The page as it was read: one hidden delete must not make a full page look like the last one.
      noteForeignSessionPage(machineId, listed, binding, machineName);
      noteChatLaunchSourceRead(chatLaunchBindingKey(binding), readStartedAtMs, new Set(sessions.map((session) => session.id)));
      revalidateMissingRetainedForeignSessions(machineId, binding, listed, generation);
    }
  } catch (error) {
    if (generation !== runtime.generation) return;
    // Record the failure WITHOUT lanes/sessions: retention is the point. A
    // machine we briefly couldn't reach keeps everything it last told us.
    // Reachability follows the snapshot exactly as on success, so a machine
    // that is connected but refuses its very first read (a project folder that
    // is gone there) is a live machine with an error, which Work shows, not an
    // offline one it hides.
    const message = error instanceof Error ? error.message : String(error);
    const connForKey = runtime.connections.find((candidate) => candidate.target.id === targetId) ?? null;
    const accountMachineKey =
      connForKey?.target.pairedMachine?.machineKey?.trim()
      || (connForKey ? cloudConnectionMachineKey(connForKey.target.id) : null)
      || savedChatsMachineKey(machineId)
      || null;
    store.mergeCrossMachineLanes({
      machineId,
      machineName,
      targetId,
      ...(accountMachineKey ? { accountMachineKey } : {}),
      projectId,
      ...(isMachineEligibleNow(machineId) ? { online: true } : {}),
      error: message,
    });
    reportPersistentMachineReadFailure(machineId, error, read.operation, "remote", sessionRead);
  }
}

/**
 * A client whose `window.ade` lacks the pinned list reads cannot read another
 * machine at all. That used to return silently, and the union stayed empty
 * with no trace (ADE Web before it routed pinned reads). Now the machine
 * carries the error, Work shows it, and Sentry hears of it on the signal budget.
 */
function reportMissingMachineReadBridge(
  machineId: string,
  machineName: string,
  targetId: string,
  projectId: string,
  generation: number,
): void {
  if (generation !== runtime.generation) return;
  const message = "This window cannot read other machines' lanes.";
  rootAppStoreApi.getState().mergeCrossMachineLanes({
    machineId,
    machineName,
    targetId,
    projectId,
    ...(isMachineEligibleNow(machineId) ? { online: true } : {}),
    error: message,
  });
  forwardSignalToSentry("work.machine_read_bridge_missing", { error: message });
}

type MachineReadOperation = "lanes_status" | "lanes_list" | "sessions_list" | "lanes_catchup";

/** Observe the first rejecting branch without changing Promise.all or the error it returns. */
function machineReadProgress() {
  let failed: MachineReadOperation | undefined;
  return {
    watch<T>(operation: MachineReadOperation, start: () => Promise<T>): Promise<T> {
      try {
        const promise = start();
        void promise.catch(() => { failed ??= operation; });
        return promise;
      } catch (error) {
        failed = operation;
        throw error;
      }
    },
    get operation(): MachineReadOperation | "apply_rows" { return failed ?? "apply_rows"; },
  };
}

function machineReadReason(error: unknown) {
  if (error instanceof MachineReadTimeout) return "renderer_timeout";
  if (isWebRuntimePinUnroutableError(error)) return "stale_pin";
  switch (isRecord(error) ? error.code : null) {
    case "project_changed": return "project_changed";
    case "missing_project":
    case "project_not_open": return "project_not_open";
    case "unsupported_action": return "unsupported";
    case "host_unavailable": return "host_unavailable";
    case "timeout": return "transport_timeout";
    case "connection_lost_outcome_unknown":
    case "not_connected":
    case "disconnected": return "disconnected";
    default: return classifyFirstLoadError(error);
  }
}

/** Sends a machine's read failure to Sentry once, when Work starts showing it. */
function reportPersistentMachineReadFailure(
  machineId: string, error: unknown, operation: MachineReadOperation | "apply_rows",
  scope: "remote" | "local", cadence: SessionReadKind,
): void {
  const entry = rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId];
  if (entry?.failedReads !== MACHINE_READ_FAILURE_NOTICE_THRESHOLD) return;
  const reason = machineReadReason(error);
  const stale = reason === "stale_pin" || reason === "project_changed";
  forwardSignalToSentry("work.machine_read_failed", {
    stage: operation === "lanes_catchup" ? "catch_up" : operation === "apply_rows" ? "apply" : "list",
    operation, reason, scope, cadence,
    outcome: stale ? "stale" : !entry.online ? "offline" : reason === "unsupported" ? "unsupported" : "sustained",
    retry: !entry.online ? "await_connection" : machineCallsInFlight.has(machineId) ? "pending_call" : "next_refresh",
    failedReads: entry.failedReads,
    online: entry.online,
    hasRetainedSessions: entry.sessions.length > 0,
  });
}

async function readThisMachine(
  binding: Extract<OpenProjectBinding, { kind: "local" }>,
  generation: number,
  depth: LaneReadDepth,
  slotId: string = THIS_MACHINE_ID,
): Promise<void> {
  const store = rootAppStoreApi.getState();
  const read = machineReadProgress();
  const readLanes = async (includeStatus: boolean) => {
    const lanes = await withTimeout(
      window.ade.lanes.list(
        { includeArchived: false, includeStatus },
        binding,
      ),
      includeStatus ? HEAVY_MACHINE_READ_TIMEOUT_MS : MACHINE_READ_TIMEOUT_MS,
      "lane.list on This computer",
    );
    return includeStatus ? lanes : withPreservedLaneStatus(slotId, lanes);
  };
  // See `readMachine`: PRs ride the lane cadence for the same reasons, and the
  // read is best-effort — a machine that fails only this read must still
  // contribute its lanes and chats rather than falling into the error path and
  // blanking the whole slice. No active-binding skip here: this function only
  // runs when the tab is bound to a REMOTE machine (see its one caller), so
  // This Mac is never the machine `useLanePrsByLaneId` already answers.
  const readPrs = async (): Promise<PrSummary[] | null> => {
    try {
      return await withTimeout(
        window.ade.prs.listAll(binding),
        HEAVY_MACHINE_READ_TIMEOUT_MS,
        "pr.listAll on This Mac",
      );
    } catch {
      return null;
    }
  };
  try {
    const readStartedAtMs = Date.now();
    const statusDue = shouldReadLaneStatus(slotId, depth);
    const lanesDue = statusDue || shouldReadLanes(slotId);
    const [laneResult, sessions, duePrs] = await Promise.all([
      lanesDue ? read.watch(statusDue ? "lanes_status" : "lanes_list", () => readLanes(statusDue)) : null,
      read.watch("sessions_list", () => withTimeout(
        window.ade.sessions.list(
          foreignSessionListArgs(slotId),
          binding,
        ),
        MACHINE_READ_TIMEOUT_MS,
        "session.list on This computer",
      )),
      lanesDue ? readPrs() : null,
    ]);
    if (generation !== runtime.generation) return;
    sessionFeeds.noteListedSessions(slotId, sessions);
    const lanes = await resolveLaneCadence(
      slotId,
      laneResult,
      sessions,
      generation,
      () => read.watch("lanes_catchup", () => readLanes(false)),
      statusDue,
    );
    if (generation !== runtime.generation) return;
    // See `readMachine`: parallel on a cadence tick, sequential only for the
    // off-cadence catch-up, so a slow PR read never holds back lanes and chats.
    const prs = duePrs ?? (lanes && !lanesDue ? await readPrs() : null);
    if (generation !== runtime.generation) return;
    const latestSliceSessions = rootAppStoreApi.getState().crossMachineLanesByMachineId[slotId]?.sessions;
    store.mergeCrossMachineLanes({
      machineId: slotId,
      machineName: THIS_MACHINE_NAME,
      targetId: null,
      projectId: null,
      binding,
      online: true,
      ...(lanes ? { lanes } : {}),
      ...(prs ? { prs } : {}),
      sessions: reconcileCrossMachineOptimisticSessions(binding, sessions, Date.now(), {
        isFullFirstPage: true,
        previousSessions: latestSliceSessions,
        machineId: slotId,
      }),
      error: null,
    });
    noteForeignSessionPage(slotId, sessions, binding, THIS_MACHINE_NAME);
    noteChatLaunchSourceRead(chatLaunchBindingKey(binding), readStartedAtMs, new Set(sessions.map((session) => session.id)));
    revalidateMissingRetainedForeignSessions(slotId, binding, sessions, generation);
  } catch (error) {
    if (generation !== runtime.generation) return;
    const message = error instanceof Error ? error.message : String(error);
    if (isLocalRuntimeRootRefusal(message)) {
      refuseLocalCopy(binding, slotId);
      return;
    }
    store.mergeCrossMachineLanes({
      machineId: slotId,
      machineName: THIS_MACHINE_NAME,
      targetId: null,
      projectId: null,
      binding,
      online: true,
      error: message,
    });
    reportPersistentMachineReadFailure(slotId, error, read.operation, "local", "full");
  }
}

/**
 * The desktop reads a computer's project list when it connects, and then only
 * when something asks. A repository added there later (also one removed and
 * added again) never reached the union, so its chats stayed missing. Each
 * refresh re-reads, at most every 30 s, the list of a connected computer that
 * does not host this repository. ADE Web needs none of this: each computer
 * pushes its catalog to the tab when it changes.
 */
const PROJECT_LIST_REREAD_MS = 30_000;
const projectListReadAtMs = new Map<string, number>();

function rereadProjectListsWithoutRepo(): void {
  if (isWebClientMode()) return;
  const listProjects = window.ade?.remoteRuntime?.listProjects;
  if (!isAdeAvailable(listProjects)) return;
  const nowMs = Date.now();
  for (const option of resolveMachineOptions()) {
    if (option.repoMatch !== "missing" || !option.targetId || option.id === THIS_MACHINE_ID) continue;
    if (nowMs - (projectListReadAtMs.get(option.targetId) ?? 0) < PROJECT_LIST_REREAD_MS) continue;
    projectListReadAtMs.set(option.targetId, nowMs);
    // The read updates the connection snapshot, which re-runs the union.
    void listProjects(option.targetId).catch(() => {});
  }
}

async function runRefresh(): Promise<void> {
  rereadProjectListsWithoutRepo();
  const generation = ++runtime.generation;
  const depth = runtime.pendingLaneReadDepth;
  runtime.pendingLaneReadDepth = "identity";
  const sessionRead = runtime.pendingSessionRead;
  runtime.pendingSessionRead = "cadence";
  const scope = runtime.scope;
  const store = rootAppStoreApi.getState();
  const targets = resolveReadTargets();
  store.applyCrossMachineLaneScope(
    scope.scopeKey,
    resolveRefillIntendedMachineIds(targets, true),
  );

  // The event feeds first: a page read with its feed already listening is
  // what verifies that feed (`noteFullSessionList`).
  sessionFeeds.syncSessionFeeds(wantedSessionFeeds(targets));

  // Bounded fan-out. Reads are independent, so a wedged machine costs one slot
  // for at most `MACHINE_READ_TIMEOUT_MS` and never blocks the others.
  let cursor = 0;
  const workers = new Array(Math.min(MAX_PARALLEL_MACHINE_READS, targets.length))
    .fill(null)
    .map(async () => {
      for (;;) {
        const target = targets[cursor++];
        if (!target) return;
        if (generation !== runtime.generation) return;
        await readUnionTarget(target, generation, depth, sessionRead);
      }
    });
  const thisMachine = thisMachineMainBinding();
  await Promise.all([
    ...workers,
    ...(thisMachine ? [readThisMachine(thisMachine, generation, depth)] : []),
    ...thisMachineOtherCheckouts().map(({ slotId, binding }) =>
      readThisMachine(binding, generation, depth, slotId)),
  ]);
}

/** The pin of one checkout the union reads on another computer. */
function bindingForUnionTarget(target: UnionReadTarget): Extract<OpenProjectBinding, { kind: "remote" }> {
  const { option, checkout } = target;
  return {
    kind: "remote",
    key: remoteProjectBindingKey(option.targetId as string, checkout.projectId),
    targetId: option.targetId as string,
    runtimeName: option.name,
    transport: option.transport ?? "ssh",
    ...(option.hostname ? { hostname: option.hostname } : {}),
    projectId: checkout.projectId,
    rootPath: checkout.rootPath,
    displayName: checkout.displayName,
  };
}

function readUnionTarget(
  target: UnionReadTarget,
  generation: number,
  depth: LaneReadDepth,
  sessionRead: SessionReadKind,
): Promise<void> {
  return readMachine(
    target.slotId,
    target.option.name,
    target.option.targetId as string,
    target.checkout.projectId,
    bindingForUnionTarget(target),
    generation,
    depth,
    sessionRead,
  );
}

/**
 * The pin a union slot is read through, or null when the scope no longer reads
 * that slot: a machine's checkout, this computer's main slot while the tab is
 * on another machine, or one of this computer's other checkouts.
 */
function bindingForUnionSlot(slotId: string, targets: readonly UnionReadTarget[] = resolveReadTargets()): OpenProjectBinding | null {
  const target = targets.find((candidate) => candidate.slotId === slotId);
  if (target) return bindingForUnionTarget(target);
  if (slotId === THIS_MACHINE_ID) return thisMachineMainBinding();
  return thisMachineOtherCheckouts().find((checkout) => checkout.slotId === slotId)?.binding ?? null;
}

/** The normal read of one union slot (its session page, its lanes when due), whichever kind of slot it is. */
async function readUnionSlot(slotId: string, generation: number): Promise<void> {
  const target = resolveReadTargets().find((candidate) => candidate.slotId === slotId);
  if (target) {
    await readUnionTarget(target, generation, "identity", "full");
    return;
  }
  const binding = bindingForUnionSlot(slotId);
  if (binding?.kind === "local") await readThisMachine(binding, generation, "identity", slotId);
}

/** The copies whose event feeds the union holds: every slot it reads, but the tab's own copy (`retargetTabFeed`). */
function wantedSessionFeeds(targets: readonly UnionReadTarget[]): BindingKeyMap<{ slotId: string; binding: OpenProjectBinding }> {
  const wanted = new BindingKeyMap<{ slotId: string; binding: OpenProjectBinding }>();
  if (runtime.refCount === 0) return wanted;
  for (const target of targets) {
    const binding = bindingForUnionTarget(target);
    wanted.set(binding.key, { slotId: target.slotId, binding });
  }
  const scope = runtime.scope;
  const thisMachine = thisMachineMainBinding();
  if (thisMachine) wanted.set(thisMachine.key, { slotId: THIS_MACHINE_ID, binding: thisMachine });
  for (const { slotId, binding } of thisMachineOtherCheckouts()) wanted.set(binding.key, { slotId, binding });
  if (scope.tabBinding) wanted.delete(scope.tabBinding.key);
  return wanted;
}

/** The union's event feeds of the other machines (`crossMachineSessionFeeds.ts`). */
const sessionFeeds = createSessionFeeds({
  attached: () => runtime.refCount > 0,
  visible: mayReadOnEvent,
  generation: () => runtime.generation,
  connection: (targetId) => runtime.connections.find((candidate) => candidate.target.id === targetId),
  slice: (machineId) => rootAppStoreApi.getState().crossMachineLanesByMachineId[machineId],
  mergeSessions: (machineId, machineName, binding, sessions) => {
    rootAppStoreApi.getState().mergeCrossMachineLanes({
      machineId,
      machineName,
      sessions: reconcileCrossMachineOptimisticSessions(binding, sessions),
    });
  },
  onSessionsDropped: (binding, sessionIds) => {
    evictCrossMachineHydratedSessions(binding, sessionIds);
  },
  callInFlight: (machineId) => machineCallsInFlight.has(machineId),
  trackCall: trackMachineCall,
  withTimeout,
  readTimeoutMs: (binding) => (binding.kind === "remote" ? machineReadTimeoutMs(binding.targetId) : MACHINE_READ_TIMEOUT_MS),
  bindingForSlot: (slotId) => bindingForUnionSlot(slotId),
  readSlot: readUnionSlot,
  coalesceMs: REFRESH_COALESCE_MS,
});

/** One checkout to read for the union: a machine's first checkout, or another one under its own slot. */
type UnionReadTarget = {
  slotId: string;
  option: LaneMachineOption;
  checkout: { projectId: string; rootPath: string; displayName: string };
};

function resolveReadTargets(): UnionReadTarget[] {
  const targets: UnionReadTarget[] = resolveEligibleMachines().map((option) => ({
    slotId: option.id,
    option,
    checkout: {
      projectId: option.project?.projectId as string,
      rootPath: option.project?.rootPath as string,
      displayName: option.project?.displayName as string,
    },
  }));
  return [...targets, ...resolveOtherCheckoutTargets()];
}

/**
 * The other checkouts of this repository on each connected computer, the
 * tab's own computer included: every checkout of the project lists its rows.
 * ADE Cloud computers are left out; each holds one checkout of a project, and
 * their saved chats are keyed on the computer.
 */
function resolveOtherCheckoutTargets(): UnionReadTarget[] {
  const scope = runtime.scope;
  const repoIdentity = cachedGitRemoteIdentity(scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(scope));
  const repoAccountProjectId = scope.repoAccountProjectId?.trim() || null;
  if (!repoIdentity && !repoAccountProjectId) return [];
  const targets: UnionReadTarget[] = [];
  for (const option of resolveMachineOptions()) {
    if (option.id === THIS_MACHINE_ID || !option.targetId) continue;
    if (!option.isBound && !isEligibleMachineOption(option)) continue;
    if (isCloudConnectionTarget(option.targetId) || asleepOnItsConnection(option.id)) continue;
    const connection = runtime.connections.find((candidate) => candidate.target.id === option.targetId);
    const keepProjectId = option.isBound ? scope.boundProjectId : option.project?.projectId ?? null;
    for (const checkout of otherMatchedCheckouts(connection?.projects ?? [], repoIdentity, repoAccountProjectId, keepProjectId)) {
      targets.push({ slotId: checkoutSlotId(option.id, checkout.projectId), option, checkout });
    }
  }
  return targets;
}

/** This computer's other checkouts of the repository, each under its own slot. */
function thisMachineOtherCheckouts(): Array<{ slotId: string; binding: Extract<OpenProjectBinding, { kind: "local" }> }> {
  return (runtime.scope.thisMachineOtherBindings ?? [])
    .filter((binding) => !refusedLocalCopyKeys.has(binding.key))
    .map((binding) => ({
      slotId: checkoutSlotId(THIS_MACHINE_ID, binding.rootPath),
      binding,
    }));
}

/** This computer's copy a tab on another machine reads as "This computer", unless main refused it. */
function thisMachineMainBinding(): Extract<OpenProjectBinding, { kind: "local" }> | null {
  const scope = runtime.scope;
  if (!scope.boundTargetId || !scope.thisMachineBinding) return null;
  return refusedLocalCopyKeys.has(scope.thisMachineBinding.key) ? null : scope.thisMachineBinding;
}

/**
 * This computer's folders main refused to this window in the current scope
 * (`isLocalRuntimeRootRefusal`). The folder list comes from this computer's
 * recent projects as they were when the tab's repository was resolved; a
 * folder whose origin changed since, or that main does not count as the
 * tab's repository, is refused on every read. That answer is not a machine
 * failure: the folder leaves the union quietly, until the scope changes.
 */
const refusedLocalCopyKeys = new BindingKeyMap<true>();

function refuseLocalCopy(binding: Extract<OpenProjectBinding, { kind: "local" }>, slotId: string): void {
  if (refusedLocalCopyKeys.has(binding.key)) return;
  refusedLocalCopyKeys.set(binding.key, true);
  forwardSignalToSentry("work.local_copy_refused", { slot: slotId === THIS_MACHINE_ID ? "this_machine" : "other_checkout" });
  sessionFeeds.syncSessionFeeds(wantedSessionFeeds(resolveReadTargets()));
  rootAppStoreApi.getState().dropCrossMachineLanes([slotId]);
}

/**
 * The union slice id for a call-routing binding: the slice that reads that
 * checkout, or the machine id when no slice does. A second checkout on a
 * machine has a slice id of its own, so joins on the union (lane keys, a
 * chat's lane, a lane link) go through this, not `machineIdForBinding`.
 */
export function unionSlotIdForBinding(binding: OpenProjectBinding | null | undefined): string {
  const machineId = machineIdForBinding(binding);
  if (!binding) return machineId;
  const live = machineEntryForBinding(rootAppStoreApi.getState(), binding);
  return live?.machineId ?? retainedEntryForPin(binding)?.machineId ?? machineId;
}

/**
 * @param depth `status` for the triggers that justify paying for git status —
 * the surface being mounted, retargeted, or looked at again, a machine
 * appearing, and the poll timer coming round. Change feeds leave it at
 * `identity`; see {@link LaneReadDepth}. Identity events coalesce onto the
 * existing foreign cadence instead of restarting it.
 */
function scheduleRefresh(depth: LaneReadDepth = "identity", sessionRead: SessionReadKind = "full"): void {
  const force = depth === "status";
  if (force) runtime.pendingLaneReadDepth = "status";
  // Every status trigger but the bare cadence tick (show, focus, mount, scope,
  // a connection change, a machine asked for) reads whole session pages.
  if (force && sessionRead === "full") runtime.pendingSessionRead = "full";
  // Hidden windows read nothing at all. The visibility listener in `attach`
  // calls straight back here on the way in, so the list is refreshed once,
  // immediately, when it can actually be seen again.
  if (!mayReadOnEvent()) {
    if (force && runtime.refreshTimer) {
      clearTimeout(runtime.refreshTimer);
      runtime.refreshTimer = null;
    }
    return;
  }
  // A change feed is not a reason to pull the foreign poll forward. The active
  // machine still updates through its own event path; the union's foreign reads
  // stay bounded even when shell output produces frequent session events.
  if (runtime.refreshTimer && !force) return;
  if (runtime.refreshTimer) {
    clearTimeout(runtime.refreshTimer);
    runtime.refreshTimer = null;
  }
  if (runtime.refreshInFlight) {
    runtime.refreshQueued = true;
    runtime.refreshQueuedStatus ||= force;
    return;
  }
  if (runtime.timer) return;
  const elapsedSinceLastRefresh = runtime.lastRefreshStartedAtMs == null
    ? null
    : Date.now() - runtime.lastRefreshStartedAtMs;
  const delay = force || elapsedSinceLastRefresh == null
    ? REFRESH_COALESCE_MS
    : Math.max(REFRESH_COALESCE_MS, FOREIGN_MACHINE_REFRESH_MS - elapsedSinceLastRefresh);
  runtime.timer = setTimeout(() => {
    runtime.timer = null;
    // A refresh outlives its own runtime: reads are bounded but slow, and
    // teardown does not cancel them. Bookkeeping from a run whose runtime has
    // since been torn down would re-arm a poll timer nobody is subscribed to,
    // and leave `refreshInFlight` set for whoever mounts next — which then never
    // schedules anything at all.
    const lifecycle = runtime.lifecycle;
    runtime.refreshInFlight = true;
    runtime.lastRefreshStartedAtMs = Date.now();
    void runRefresh()
      .catch(() => {})
      .finally(() => {
        if (lifecycle !== runtime.lifecycle) return;
        runtime.refreshInFlight = false;
        if (runtime.refCount === 0) return;
        if (runtime.refreshQueued) {
          const queuedDepth: LaneReadDepth = runtime.refreshQueuedStatus ? "status" : "identity";
          runtime.refreshQueued = false;
          runtime.refreshQueuedStatus = false;
          scheduleRefresh(queuedDepth);
          return;
        }
        if (!isDocumentVisible()) return;
        runtime.refreshTimer = setTimeout(() => {
          runtime.refreshTimer = null;
          // The timer is the one caller that is allowed to price lanes without
          // anyone asking. Its own period is the chat cadence; the lane status
          // cadence gates it down to `FOREIGN_LANE_REFRESH_MS` per machine.
          scheduleRefresh("status", "cadence");
        }, FOREIGN_MACHINE_REFRESH_MS);
      });
  }, delay);
}

/**
 * The machines that can contribute rows for the current scope: connected AND
 * still hosting this repository, excluding This computer and the tab's own binding
 * (both of which the primary list already owns).
 *
 * Reachability and the read list share this one definition on purpose. When they
 * were computed separately, a machine that reconnected after the repo had been
 * removed there stayed `online` — connected, so never hidden — while the read
 * list dropped it, so its rows were never refreshed either: permanently visible,
 * permanently stale.
 */
function resolveMachineOptions(): LaneMachineOption[] {
  const scope = runtime.scope;
  return deriveLaneMachineOptions({
    connections: runtime.connections,
    boundTargetId: scope.boundTargetId,
    repoOriginUrl: scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(scope),
    repoAccountProjectId: scope.repoAccountProjectId ?? null,
    repoDisplayName: scope.repoDisplayName,
  });
}

function isEligibleMachineOption(option: LaneMachineOption): boolean {
  const scope = runtime.scope;
  return (
    option.id !== THIS_MACHINE_ID
    && option.id !== (scope.boundTargetId ?? THIS_MACHINE_ID)
    && Boolean(option.targetId)
    && Boolean(option.project?.projectId)
    && option.repoMatch === "matched"
  );
}

function resolveEligibleMachines(): LaneMachineOption[] {
  const eligible: LaneMachineOption[] = [];
  for (const [machineId, machine] of resolveMachineConnectivity()) {
    // Not read while asleep: a late read would mark its rows live again.
    if (machine.eligible && machine.option && !asleepOnItsConnection(machineId)) eligible.push(machine.option);
  }
  return eligible;
}

/**
 * Machine membership for one refill, independent of which slices have arrived.
 *
 * Existing intended ids include retained offline machines; `applyReachability`
 * removes them only when its normal forgotten verdict fires. Eligible targets
 * and the local counterpart are added before any read starts, so a slow slice
 * remains distinguishable from a removed machine throughout the refill.
 */
function resolveRefillIntendedMachineIds(
  targets: readonly UnionReadTarget[],
  preserveExisting: boolean,
): string[] {
  const store = rootAppStoreApi.getState();
  const intended = new Set<string>();
  if (preserveExisting) {
    for (const machineId of (
      store.crossMachineLaneIntendedMachineIds
      ?? Object.keys(store.crossMachineLanesByMachineId)
    )) {
      intended.add(machineId);
    }
  }
  for (const target of targets) intended.add(target.slotId);
  if (thisMachineMainBinding()) intended.add(THIS_MACHINE_ID);
  for (const { slotId } of thisMachineOtherCheckouts()) intended.add(slotId);
  return Array.from(intended).sort();
}

/**
 * What the newest snapshot says about one machine. A machine that is not in the
 * snapshot at all has no entry here — absence in the map IS that fact, which is
 * why there is no "gone" state to represent.
 */
type MachineConnectivity = {
  state: RemoteRuntimeConnectionState;
  /** Present only for connected machines: the match needs their project list. */
  option: LaneMachineOption | null;
  eligible: boolean;
  /** The person disconnected it: its rows leave at once, with no floor. */
  userDisconnected: boolean;
  /** Shown connected during a reconnect window: when it really dropped. */
  reconnectingSinceMs: number | null;
};

function resolveMachineConnectivity(): Map<string, MachineConnectivity> {
  const byMachineId = new Map<string, MachineConnectivity>();
  for (const connection of runtime.connections) {
    byMachineId.set(connection.target.id, {
      state: connection.state,
      option: null,
      eligible: false,
      userDisconnected: connection.reconnectBlocked === "disconnected",
      reconnectingSinceMs: typeof connection.reconnectingSinceMs === "number" ? connection.reconnectingSinceMs : null,
    });
  }
  // `deriveLaneMachineOptions` only returns connected machines, so anything it
  // names is connected and carries a usable repo verdict.
  for (const option of resolveMachineOptions()) {
    if (option.id === THIS_MACHINE_ID) continue;
    const known = byMachineId.get(option.id);
    if (known) {
      known.option = option;
      known.eligible = isEligibleMachineOption(option);
      continue;
    }
    byMachineId.set(option.id, {
      state: "connected",
      option,
      eligible: isEligibleMachineOption(option),
      userDisconnected: false,
      reconnectingSinceMs: null,
    });
  }
  return byMachineId;
}

/**
 * Decides, from the latest connection snapshot, which machines Work shows as
 * live, which it dims, and which it forgets.
 *
 * Three verdicts, and the difference between them is what this whole module is
 * about:
 *
 * - LIVE. Connected and still hosting this repository.
 * - DIMMED. Its lanes and chats stay on screen, collapsed and inert, because a
 *   machine being asleep does not make the work on it stop existing — and
 *   yanking a lane group out of the list on every wifi blip is what made
 *   machines look like they vanish. Believing a drop takes at least
 *   `UNREACHABLE_FLOOR_MS`, and at most `UNREACHABLE_CEILING_MS` when no attempt
 *   ever completes. A machine that is CONNECTED but whose repository we cannot
 *   re-prove dims on the same floor: it is not being read, so calling it live is
 *   a lie — but it is not removed, because absence of proof is not proof of
 *   absence and a project list that has not caught up after a reconnect must not
 *   read as "the repo is gone".
 * - FORGOTTEN. Three things earn removal: the machine is gone from the
 *   connection snapshot entirely (unpaired or deleted — nothing will ever
 *   refresh it again); it is connected and positively reports the repository
 *   missing, with an origin to prove it by (the case #941 was about); or it has
 *   been dimmed for `OFFLINE_RETENTION_MS`.
 *
 * The floor and the ceiling are one deadline, not two rules: `UNREACHABLE_FLOOR_MS`
 * is never above `UNREACHABLE_CEILING_MS`, so a machine is simply held until the
 * one that applies.
 */
function applyReachability(): void {
  const store = rootAppStoreApi.getState();
  const nowMs = Date.now();
  const connectivity = resolveMachineConnectivity();
  const reachable: string[] = [];
  const forgotten: string[] = [];
  let soonestDeadlineMs: number | null = null;
  const noteDeadline = (deadlineMs: number) => {
    // A deadline already passed has nothing left to wait for; scheduling it
    // would re-run this pass at once, every time.
    if (deadlineMs <= nowMs) return;
    if (soonestDeadlineMs == null || deadlineMs < soonestDeadlineMs) {
      soonestDeadlineMs = deadlineMs;
    }
  };

  for (const [machineId, machine] of connectivity) {
    if (!machine.eligible) continue;
    if (machine.reconnectingSinceMs != null) {
      // An ADE Cloud computer the account says went to sleep has no blip to
      // wait out: its rows dim now, and its saved chats show.
      if (restingCloud.machineIds.has(machineId)) continue;
      // Shown connected while it reconnects, but it dropped then: the floor
      // runs from the drop, so every client hides it at the same moment.
      // A record older than this reconnect is from an earlier drop: the floor
      // (and the asleep check, which reads it) runs from this one.
      const known = runtime.dropsByMachineId.get(machineId);
      const drop = known && known.droppedAtMs >= machine.reconnectingSinceMs
        ? known
        : { droppedAtMs: machine.reconnectingSinceMs, sawAttempt: true, attemptFailed: false };
      runtime.dropsByMachineId.set(machineId, drop);
      const dimAtMs = drop.droppedAtMs + UNREACHABLE_FLOOR_MS;
      if (nowMs < dimAtMs) {
        reachable.push(machineId);
        noteDeadline(dimAtMs);
      }
      continue;
    }
    // The account says it went to sleep while its connection still reads
    // connected (a relay can hold the connection open for a while): its rows
    // dim now. A new connection (it was woken) clears the mark.
    if (asleepOnItsConnection(machineId)) continue;
    runtime.dropsByMachineId.delete(machineId);
    restingCloud.machineIds.delete(machineId);
    reachable.push(machineId);
  }
  // A computer's other checkouts follow its verdict; this computer's are always live.
  const otherSlotIds = new Set<string>();
  const reachableMachineIds = new Set(reachable);
  for (const { slotId } of resolveOtherCheckoutTargets()) {
    otherSlotIds.add(slotId);
    // The tab's own computer is never one of the union's machines, so it is
    // not in `reachable`; its other checkouts are listed only while it is connected.
    const slotMachineId = machineIdOfSlot(slotId);
    if (reachableMachineIds.has(slotMachineId) || slotMachineId === runtime.scope.boundTargetId) {
      runtime.dropsByMachineId.delete(slotId);
      reachable.push(slotId);
    }
  }
  const localSlotIds = new Set(thisMachineOtherCheckouts().map(({ slotId }) => slotId));
  for (const slotId of localSlotIds) reachable.push(slotId);
  const boundTargetId = runtime.scope.boundTargetId;
  let readSavedChats = false;
  if (boundTargetId) {
    const bound = connectivity.get(boundTargetId);
    // Paired here again: that record is about the connection before.
    if (bound && runtime.dropsByMachineId.get(boundTargetId)?.unlisted) runtime.dropsByMachineId.delete(boundTargetId);
    // Not connected, or a snapshot does not list it any more.
    const boundLost = bound ? bound.state !== "connected" : connectionSnapshotSeen;
    // Its relay can outlast it, and a read made meanwhile leaves its chats to that connection.
    const deleted = isDeletedCloudTarget(boundTargetId);
    if (bound?.state === "connected" && bound.reconnectingSinceMs != null && !restingCloud.machineIds.has(boundTargetId)) {
      const known = runtime.dropsByMachineId.get(boundTargetId);
      const drop = known && known.droppedAtMs >= bound.reconnectingSinceMs
        ? known
        : { droppedAtMs: bound.reconnectingSinceMs, sawAttempt: true, attemptFailed: false };
      runtime.dropsByMachineId.set(boundTargetId, drop);
    } else if (bound?.state === "connected" && bound.reconnectingSinceMs == null && !asleepOnItsConnection(boundTargetId)) {
      runtime.dropsByMachineId.delete(boundTargetId);
      restingCloud.machineIds.delete(boundTargetId);
    } else if (
      boundLost
      && !store.crossMachineLanesByMachineId[boundTargetId]
      && !runtime.dropsByMachineId.has(boundTargetId)
    ) {
      // With no rows here, the pass below records no drop for it: without this
      // one the account is never asked whether it went to sleep.
      runtime.dropsByMachineId.set(boundTargetId, { droppedAtMs: nowMs, sawAttempt: false, attemptFailed: false });
    }
    // Its saved chats take over when the floor ends, as another machine's rows
    // dim: the account may never call it asleep (deleted, failed, or no answer).
    const drop = runtime.dropsByMachineId.get(boundTargetId);
    if (drop && !bound && boundLost) drop.unlisted = true;
    if (
      drop && !drop.savedChatsRead
      && boundLost
      && !store.crossMachineLanesByMachineId[boundTargetId]
      && (deleted || isCloudConnectionTarget(boundTargetId))
    ) {
      // No blip to wait out: the person disconnected it, it is not paired here any more, or it was deleted.
      const readAtMs = !bound || bound.userDisconnected || deleted ? nowMs : drop.droppedAtMs + UNREACHABLE_FLOOR_MS;
      if (nowMs < readAtMs) noteDeadline(readAtMs);
      else {
        drop.savedChatsRead = true;
        readSavedChats = true;
      }
    }
  }
  /** Forgotten like the others, but listed until the saved chats read. */
  const heldForSavedRead = new Set<string>();
  const scopedMachineIds = new Set([
    ...Object.keys(store.crossMachineLanesByMachineId),
    ...(store.crossMachineLaneIntendedMachineIds ?? []),
  ]);
  for (const machineId of scopedMachineIds) {
    const entry = store.crossMachineLanesByMachineId[machineId] ?? null;
    const slotMachineId = machineIdOfSlot(machineId);
    // This computer is not a connection target and is always reachable; holding a
    // drop record for it would leak a map entry nothing can ever clear. Another
    // checkout of it leaves when the tab's scope no longer names it.
    if (slotMachineId === THIS_MACHINE_ID) {
      if (machineId !== THIS_MACHINE_ID && !localSlotIds.has(machineId)) forgotten.push(machineId);
      continue;
    }
    // A deleted computer's saved chats belong to no connection; the list read owns it.
    if (isSavedChatsMachineId(machineId)) continue;
    // Another checkout on a computer: read while it is listed, verdict from its computer.
    if (otherSlotIds.has(machineId)) continue;
    const machine = connectivity.get(slotMachineId);
    if (slotMachineId === machineId && machine?.eligible) continue;
    // The active remote tab's own computer is not a foreign union slice while
    // awake: drop any resting slice saved-chats placed here while it slept so
    // live RPCs take over again immediately on wake. Keep `computerGone` slices
    // intact even if a stale relay still briefly reads connected.
    if (
      machineId === runtime.scope.boundTargetId
      && entry?.computerGone !== true
      && machine?.state === "connected"
      && machine.reconnectingSinceMs == null
      && !asleepOnItsConnection(machineId)
    ) {
      forgotten.push(machineId);
      continue;
    }

    if (!machine) {
      // Its saved chats list with no connection from here on, once they are read again.
      if (entry && (isCloudConnectionTarget(slotMachineId) || isDeletedCloudTarget(slotMachineId))) {
        readSavedChats = true;
        // Until then its rows stay, as at rest: dropped now, they would leave the list and come back.
        if (entry.sessions.length > 0 && holdSliceUntilSavedRead(machineId)) heldForSavedRead.add(machineId);
      }
      forgotten.push(machineId);
      continue;
    }
    if (slotMachineId !== machineId && machine.state === "connected") {
      // Connected, and its project list no longer names this checkout: it was
      // removed there. An empty list after a reconnect proves nothing yet.
      const projects = runtime.connections.find((candidate) => candidate.target.id === slotMachineId)?.projects ?? [];
      if (projects.length > 0 && !projects.some((project) => checkoutSlotId(slotMachineId, project.projectId) === machineId)) {
        forgotten.push(machineId);
        continue;
      }
    }
    // Only an origin can prove a repository absent. `repoMatchFor` will say
    // "missing" off a folder-name mismatch alone, and the scope's origin URL is
    // re-resolved from the bound machine — so it can be transiently null while
    // that machine blips. Deleting rows on that evidence is not recoverable.
    // Nor can an empty project list: a computer that just woke or reconnected
    // reads connected before its list arrives, and forgetting it then closed
    // its open chat.
    if (
      machine.state === "connected"
      && machine.option?.repoMatch === "missing"
      && (runtime.connections.find((candidate) => candidate.target.id === slotMachineId)?.projects?.length ?? 0) > 0
      && (runtime.scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(runtime.scope))
    ) {
      forgotten.push(machineId);
      continue;
    }

    const drop = runtime.dropsByMachineId.get(machineId)
      ?? (entry?.online !== false
        ? { droppedAtMs: nowMs, sawAttempt: false, attemptFailed: false }
        // Already dimmed with no drop record: a remount cleared the records
        // while the store slice survived. A fresh record would restart the floor
        // and flash the machine back to live, so the standing verdict is kept
        // and only the retention deadline is re-anchored — to the last
        // successful read, the closest thing to when it stopped answering.
        : { droppedAtMs: entry.lastSyncedAtMs ?? nowMs, sawAttempt: true, attemptFailed: true });
    if (machine.state === "connecting") drop.sawAttempt = true;
    else if (drop.sawAttempt) drop.attemptFailed = true;
    runtime.dropsByMachineId.set(machineId, drop);

    // The person's own Disconnect is not a blip to wait out: its rows leave
    // now, with no floor, and only the retention below still applies. Nor is
    // an ADE Cloud computer the account says went to sleep.
    if (!machine.userDisconnected && !restingCloud.machineIds.has(machineId)) {
      // `idle` means the target is not dialing and will not start on its own,
      // and `connected` means it answers but cannot be read for this
      // repository — in both cases there is no attempt left to wait for.
      const answered = drop.attemptFailed
        || machine.state === "idle"
        || machine.state === "connected";
      const dimAtMs = drop.droppedAtMs
        + (answered ? UNREACHABLE_FLOOR_MS : UNREACHABLE_CEILING_MS);
      // A machine that is already dimmed stays dimmed until it is eligible
      // again, whatever the deadline says — the verdict is the store's, not
      // this tick's.
      if (entry?.online !== false && nowMs < dimAtMs) {
        if (entry) reachable.push(machineId);
        noteDeadline(dimAtMs);
        continue;
      }
    }
    // Saved chats stay readable however long the computer has been away.
    if (nowMs - drop.droppedAtMs >= OFFLINE_RETENTION_MS && !entry?.sessions.some((session) => session.cloudSavedCopy)) {
      forgotten.push(machineId);
      continue;
    }
    noteDeadline(drop.droppedAtMs + OFFLINE_RETENTION_MS);
  }

  if (forgotten.length > 0) {
    for (const machineId of forgotten) {
      runtime.dropsByMachineId.delete(machineId);
      forgetLaneReads(machineId);
      runtime.unresolvedLaneIdsByMachineId.delete(machineId);
      runtime.legacySessionPageMachineIds.delete(machineId);
      const pagingEntry = foreignSettledPagingByMachineId.get(machineId);
      const forgottenBindingKey = pagingEntry?.binding.key
        ?? store.crossMachineLanesByMachineId[machineId]?.binding?.key;
      if (forgottenBindingKey) {
        olderSettledForeignSessionsByBinding.delete(forgottenBindingKey);
      }
      if (pagingEntry) {
        foreignSettledPagingByMachineId.delete(machineId);
      }
    }
    store.dropCrossMachineLanes(forgotten.filter((machineId) => !heldForSavedRead.has(machineId)));
  }
  const reachableIds = new Set(reachable);
  const dimmed = Object.entries(store.crossMachineLanesByMachineId).some(([machineId, entry]) =>
    entry.online && machineIdOfSlot(machineId) !== THIS_MACHINE_ID && !reachableIds.has(machineId) && !forgotten.includes(machineId));
  store.setCrossMachineMachinesOnline(reachable);
  emitForeignSettledPagingChange();
  // Reconnecting: held through a drop (inside its redial floor, still online),
  // or dimmed past the floor while this app still redials it fast. Both are
  // listed with what they last sent, marked as not current; a machine given
  // up on (no redial, or past the fast window) is offline.
  const reconnecting = reachable.filter((machineId) => runtime.dropsByMachineId.has(machineId));
  for (const machineId of scopedMachineIds) {
    if (reachableIds.has(machineId) || forgotten.includes(machineId)) continue;
    if (isSavedChatsMachineId(machineId) || restingCloud.machineIds.has(machineId)) continue;
    const slotMachineId = machineIdOfSlot(machineId);
    if (slotMachineId === THIS_MACHINE_ID) continue;
    const droppedAtMs = reconnectingSinceMs(slotMachineId, runtime.dropsByMachineId.get(machineId)?.droppedAtMs ?? null, nowMs);
    if (droppedAtMs == null) continue;
    reconnecting.push(machineId);
    noteDeadline(droppedAtMs + REMOTE_FAST_REDIAL_WINDOW_MS);
  }
  setReconnectingMachineIds(reconnecting);
  // A machine whose rows just dimmed may be an ADE Cloud computer that fell
  // asleep: its saved chats take over its rows now, not at the next snapshot
  // (ADE Web's relay can keep the connection up, so none may come).
  if ((dimmed || readSavedChats) && connectionSnapshotSeen) scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });

  publishCloudConnectionStates();
  if (runtime.graceTimer) {
    clearTimeout(runtime.graceTimer);
    runtime.graceTimer = null;
  }
  // Nothing else re-runs this on its own: a machine held through its floor
  // produces no further snapshot, so without this the row would stay bright
  // indefinitely after a real disconnect.
  if (soonestDeadlineMs != null) {
    runtime.graceTimer = setTimeout(() => {
      runtime.graceTimer = null;
      applyReachability();
    }, Math.max(0, soonestDeadlineMs - nowMs));
  }
}

/**
 * ADE Cloud computers whose connection dropped and that the account lists as
 * asleep or stopped. A turn that ran there stopped with the computer, so the
 * rows take the saved state at once instead of after `UNREACHABLE_FLOOR_MS`.
 */
const restingCloud: {
  /**
   * Machine id → null when it rests with its connection dropped, or the
   * connection's `connectedAt` when the account named it asleep while that
   * connection still read connected.
   */
  machineIds: Map<string, string | null>;
  probeTimer: ReturnType<typeof setTimeout> | null;
  probing: boolean;
  turnWatchTimer: ReturnType<typeof setTimeout> | null;
  turnWatchReading: boolean;
  /** The resting computers the watch reads for alone, and since when, for its back-off. */
  restWatch: { ids: string; sinceMs: number; gapMs: number } | null;
  /** The pending read waits `CLOUD_IDLE_WATCH_MS`: a turn that starts, or a computer that rests, cuts it short. */
  turnWatchIdle: boolean;
} = { machineIds: new Map(), probeTimer: null, probing: false, turnWatchTimer: null, turnWatchReading: false, restWatch: null, turnWatchIdle: false };
/** How soon a dropped ADE Cloud computer is asked about again, while its floor runs. */
const RESTING_CLOUD_PROBE_GAP_MS = 8_000;
/** How often the account is asked about an ADE Cloud computer while a turn runs there, or while it rests. */
const CLOUD_TURN_WATCH_MS = 4_000;
/**
 * A computer that only rests is read every `CLOUD_TURN_WATCH_MS` for this long
 * (a wake from another device shows within seconds), then less often, the gap
 * doubling up to `CLOUD_REST_WATCH_MAX_MS`: a cloud chat left open on an asleep
 * computer must not read the account every 4 s for hours.
 */
const CLOUD_REST_WATCH_FAST_MS = 60_000;
const CLOUD_REST_WATCH_MAX_MS = 30_000;
/**
 * How often the account is asked about a connected ADE Cloud computer with
 * nothing running there. The server can stop one with no click here (no
 * credits left, its own idle sleep, another device), and a relay can hold its
 * connection open well over a minute after: without this read the chat says
 * "Awake" all that time.
 */
const CLOUD_IDLE_WATCH_MS = 60_000;

/** The wait before the next read of the account's cloud computers. */
function nextCloudWatchGapMs(nowMs: number): number {
  if (cloudConnectionsWithLiveTurns().length > 0) {
    restingCloud.restWatch = null;
    return CLOUD_TURN_WATCH_MS;
  }
  const ids = restingDroppedCloudConnections().map((connection) => connection.target.id).sort().join("\n");
  if (!ids) {
    restingCloud.restWatch = null;
    return CLOUD_IDLE_WATCH_MS;
  }
  const watch = restingCloud.restWatch;
  if (!watch || watch.ids !== ids) {
    restingCloud.restWatch = { ids, sinceMs: nowMs, gapMs: CLOUD_TURN_WATCH_MS };
    return CLOUD_TURN_WATCH_MS;
  }
  if (nowMs - watch.sinceMs < CLOUD_REST_WATCH_FAST_MS) return CLOUD_TURN_WATCH_MS;
  watch.gapMs = Math.min(watch.gapMs * 2, CLOUD_REST_WATCH_MAX_MS);
  return watch.gapMs;
}

/**
 * Views on screen that show an ADE Cloud computer's work: a Work list with a
 * cloud row, an open chat on a cloud computer. The account is asked about a
 * cloud computer every few seconds only while one shows.
 */
let cloudViewsOnScreen = 0;

/**
 * False under a page that stays mounted while another page is in front (the
 * Work and Lanes pages): its cloud rows and chats are not on screen then.
 */
export const CloudViewsShownContext = createContext(true);

/** While `active` and its page is in front, this view shows an ADE Cloud computer's work (see `cloudViewsOnScreen`). */
export function useCloudViewOnScreen(active: boolean): void {
  const shown = useContext(CloudViewsShownContext);
  const onScreen = active && shown;
  useEffect(() => {
    if (!onScreen) return undefined;
    cloudViewsOnScreen += 1;
    syncCloudTurnWatch();
    return () => {
      cloudViewsOnScreen -= 1;
      syncCloudTurnWatch();
    };
  }, [onScreen]);
}

/** Connects asked for by the resting watch, by connection target: one at a time per computer. */
const backgroundWakeConnects = new Set<string>();

/** First wait after a failed connect to a computer woken elsewhere; it doubles up to the cap. */
const WOKEN_CONNECT_RETRY_MIN_MS = 8_000;
const WOKEN_CONNECT_RETRY_MAX_MS = 5 * 60_000;

/**
 * Failed connects to a computer the account says runs, by connection target.
 * Its brain may not answer yet (or at all): the next try waits longer each
 * time, instead of a dial at every 4 s read.
 */
const wokenConnectRetries = new Map<string, { failures: number; nextAtMs: number }>();

/** In-flight background connects for awake CLI-created cloud lanes not yet paired in `runtime.connections`. */
const backgroundUnpairedCloudConnects = new Map<string, number>();
/** Unpaired cloud lanes the user explicitly declined / disconnected. */
const declinedUnpairedCloudConnects = new Set<string>();
/** Exponential backoff for failed background connects to unpaired running cloud lanes. */
const unpairedCloudConnectRetries = new Map<string, { failures: number; nextAtMs: number }>();
/** Pending retry timer for failed unpaired cloud lane connects. */
let unpairedCloudConnectTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped on detach/scope reset so late in-flight connect results never repopulate cleared state. */
let unpairedCloudConnectGen = 0;

function clearUnpairedCloudConnectTimer(): void {
  if (unpairedCloudConnectTimer != null) {
    clearTimeout(unpairedCloudConnectTimer);
    unpairedCloudConnectTimer = null;
  }
}

function currentUnpairedRunningCloudLaneKeys(): string[] {
  const projectKey = normalizeGitRemoteIdentity(runtime.scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(runtime.scope));
  if (!projectKey) return [];
  return selectUnpairedRunningCloudLaneKeys({
    computers: adeCloudLaneComputersNow(),
    connections: runtime.connections,
    projectKey,
  });
}

function scheduleUnpairedCloudConnectRetry(): void {
  clearUnpairedCloudConnectTimer();
  if (runtime.refCount === 0 || !isDocumentVisible() || unpairedCloudConnectRetries.size === 0) return;
  const eligibleKeys = new Set(currentUnpairedRunningCloudLaneKeys().map((key) => key.toLowerCase()));
  let earliestAt = Infinity;
  for (const [flightKey, entry] of unpairedCloudConnectRetries.entries()) {
    if (!eligibleKeys.has(flightKey)) {
      unpairedCloudConnectRetries.delete(flightKey);
      continue;
    }
    if (backgroundUnpairedCloudConnects.has(flightKey) || declinedUnpairedCloudConnects.has(flightKey)) continue;
    if (entry.nextAtMs < earliestAt) earliestAt = entry.nextAtMs;
  }
  if (!Number.isFinite(earliestAt)) return;
  const delayMs = Math.max(250, earliestAt - Date.now());
  unpairedCloudConnectTimer = setTimeout(() => {
    unpairedCloudConnectTimer = null;
    connectUnpairedRunningCloudLanes();
  }, delayMs);
}

/**
 * Selects account machine keys of ALREADY-RUNNING cloud lane computers whose
 * repository matches `projectKey` and which are not yet paired in `connections`.
 *
 * CRITICAL INVARIANT: only `state === "running"` computers are eligible —
 * sleeping, stopped, starting, or offline cloud computers are NEVER returned.
 */
export function selectUnpairedRunningCloudLaneKeys(args: {
  computers: readonly AdeCloudLaneComputer[];
  connections: readonly RemoteRuntimeConnectionStatus[];
  projectKey: string | null;
  isForgotten?: (machine: { machineKey?: string | null }) => boolean;
  matchesRepo?: (left: string | null | undefined, right: string | null | undefined) => boolean;
}): string[] {
  const { computers, connections, projectKey } = args;
  if (!projectKey) return [];
  const forgotten = args.isForgotten ?? isForgottenAdeCloudComputer;
  const matchesRepo = args.matchesRepo ?? sameRepositoryNow;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const computer of computers) {
    // NEVER wake or attach a sleeping, stopped, starting, or offline cloud computer.
    if (computer.state !== "running") continue;
    const machineKey = computer.machineKey?.trim();
    if (!machineKey) continue;
    const normKey = machineKey.toLowerCase();
    if (seen.has(normKey)) continue;
    if (forgotten({ machineKey })) continue;
    if (!computer.projectOrigin || !matchesRepo(computer.projectOrigin, projectKey)) continue;
    const alreadyPaired = connections.some((connection) => sameMachineKey(cloudKeyOfConnection(connection), machineKey));
    if (alreadyPaired) continue;
    seen.add(normKey);
    keys.push(machineKey);
  }
  return keys;
}

/**
 * Auto-pairs and background-connects awake CLI-created DAEX Cloud lane computers
 * matching the open project so their live lanes/chats appear in Work without
 * requiring the user to send a dummy chat first. Never wakes sleeping boxes.
 */
function connectUnpairedRunningCloudLanes(): void {
  if (!connectionSnapshotSeen || runtime.refCount === 0 || !isDocumentVisible()) return;
  const connect = window.ade?.machines?.connect;
  if (!isAdeAvailable(connect)) return;
  const keys = currentUnpairedRunningCloudLaneKeys();
  const eligibleKeys = new Set(keys.map((key) => key.toLowerCase()));
  // Prune stale retry records for computers that stopped, disappeared, or paired
  // so expired entries never cause a tight 250ms retry loop while another box backs off.
  for (const flightKey of unpairedCloudConnectRetries.keys()) {
    if (!eligibleKeys.has(flightKey)) unpairedCloudConnectRetries.delete(flightKey);
  }
  if (eligibleKeys.size === 0) {
    clearUnpairedCloudConnectTimer();
    return;
  }
  for (const machineKey of keys) {
    const flightKey = machineKey.toLowerCase();
    if (backgroundUnpairedCloudConnects.has(flightKey) || declinedUnpairedCloudConnects.has(flightKey)) continue;
    const retry = unpairedCloudConnectRetries.get(flightKey);
    if (retry && Date.now() < retry.nextAtMs) {
      scheduleUnpairedCloudConnectRetry();
      continue;
    }
    const gen = unpairedCloudConnectGen;
    backgroundUnpairedCloudConnects.set(flightKey, gen);
    let succeeded = false;
    const clearInFlight = () => {
      if (backgroundUnpairedCloudConnects.get(flightKey) === gen) {
        backgroundUnpairedCloudConnects.delete(flightKey);
      }
    };
    const failed = () => {
      clearInFlight();
      if (gen !== unpairedCloudConnectGen) {
        // A scope reset happened while this connect was in flight. The new scope
        // may have skipped this machine while it was tracked in flight, so
        // reschedule eligible machines for the active scope now.
        if (runtime.refCount > 0) connectUnpairedRunningCloudLanes();
        return;
      }
      const failures = (unpairedCloudConnectRetries.get(flightKey)?.failures ?? 0) + 1;
      const waitMs = Math.min(WOKEN_CONNECT_RETRY_MIN_MS * 2 ** (failures - 1), WOKEN_CONNECT_RETRY_MAX_MS);
      unpairedCloudConnectRetries.set(flightKey, { failures, nextAtMs: Date.now() + waitMs });
      scheduleUnpairedCloudConnectRetry();
    };
    void connect(machineKey, { background: true })
      .then((result) => {
        if (result?.ok) {
          succeeded = true;
          if (gen === unpairedCloudConnectGen) {
            unpairedCloudConnectRetries.delete(flightKey);
          }
          return;
        }
        if (gen !== unpairedCloudConnectGen) {
          failed();
          return;
        }
        if (result?.reason === "declined") {
          declinedUnpairedCloudConnects.add(flightKey);
          unpairedCloudConnectRetries.delete(flightKey);
        } else {
          failed();
        }
      })
      .catch((error: unknown) => {
        failed();
        console.warn("[cloud] background-connecting an awake cloud lane computer failed", error);
      })
      .finally(() => {
        clearInFlight();
        if (!succeeded && gen !== unpairedCloudConnectGen && runtime.refCount > 0) {
          // Ensure any remaining eligible machines in the new scope are re-evaluated.
          scheduleUnpairedCloudConnectRetry();
        }
      });
  }
}

/** The connection's `connectedAt`, as the mark of one connection. */
function connectedAtOf(machineId: string): string {
  const connection = runtime.connections.find((candidate) => candidate.target.id === machineId);
  return String(connection?.connectedAt ?? "");
}

/**
 * Whether the account named this ADE Cloud computer asleep while its current
 * connection still reads connected. A new connection (it was woken) ends it.
 */
function asleepOnItsConnection(machineId: string): boolean {
  const mark = restingCloud.machineIds.get(machineId);
  return mark != null && mark === connectedAtOf(machineId);
}

/** The account key of the ADE Cloud computer behind a connection, or null. */
function cloudKeyOfConnection(connection: RemoteRuntimeConnectionStatus): string | null {
  return cloudConnectionMachineKey(connection.target.id)
    ?? connection.target.pairedMachine?.machineKey
    ?? readWebAccountMachineKeys().get(connection.target.id)
    ?? null;
}

/**
 * ADE Cloud connections that dropped inside their floor and are not known to
 * rest. Only a drop this page recorded counts: a computer it never read has no
 * rows to dim, and asking about it would repeat for as long as it stays down.
 * A connection that ADE Web still shows connected while it dials again
 * (`reconnectingSinceMs`) dropped too: the account is asked at once, not after
 * that half-minute hold, so its chat says "asleep" within seconds.
 */
function droppedCloudConnections(nowMs: number): RemoteRuntimeConnectionStatus[] {
  return runtime.connections.filter((connection) => {
    const machineId = connection.target.id;
    const held = connection.state === "connected" && typeof connection.reconnectingSinceMs === "number";
    if ((connection.state === "connected" && !held) || restingCloud.machineIds.has(machineId)) return false;
    if (!isCloudConnectionTarget(machineId)) return false;
    const drop = runtime.dropsByMachineId.get(machineId);
    return drop != null && nowMs - drop.droppedAtMs < UNREACHABLE_FLOOR_MS;
  });
}

/**
 * Connected ADE Cloud connections the account named asleep. A relay can keep
 * such a connection up through the sleep and the wake, so the account is asked
 * again until it says the computer woke.
 */
function asleepConnectedCloudConnections(): RemoteRuntimeConnectionStatus[] {
  return runtime.connections.filter((connection) =>
    connection.state === "connected" && asleepOnItsConnection(connection.target.id));
}

/** Whether a cloud read that began in `lifecycle` may still apply or try again. */
function cloudReadsWanted(lifecycle: number): boolean {
  return lifecycle === runtime.lifecycle && runtime.refCount > 0 && isDocumentVisible();
}

/**
 * The account just named a computer asleep: its saved chats take over now.
 * `applyReachability` asks for them when rows dim, but the open tab's own
 * computer has no rows here, and its relay can stay connected, so no snapshot
 * may come. Without this read its chat stays "working" and a send goes to a
 * connection that no longer answers.
 */
function readSavedChatsOfComputersNowAsleep(): void {
  scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
}

/**
 * Asks the account whether a dropped ADE Cloud computer went to sleep: one read
 * of the account's computers, again every few seconds while the floor runs (the
 * provider can name the box asleep a little after its brain stopped). The same
 * read tells when a computer named asleep on a live connection woke again.
 */
function probeRestingCloudComputers(): void {
  if (restingCloud.probing || restingCloud.probeTimer) return;
  const lifecycle = runtime.lifecycle;
  const listMachines = window.ade?.cloud?.listMachines;
  if (!cloudReadsWanted(lifecycle) || !isAdeAvailable(listMachines)) return;
  const dropped = droppedCloudConnections(Date.now());
  if (dropped.length === 0 && asleepConnectedCloudConnections().length === 0) return;
  // A computer can wake and drop again while the read runs: the answer is about
  // the drop it was asked for, never a later one.
  const askedDrops = new Map(dropped.map((connection) => [connection.target.id, runtime.dropsByMachineId.get(connection.target.id)]));
  restingCloud.probing = true;
  void listMachines().then(
    (result) => {
      if (result?.state !== "ok" || lifecycle !== runtime.lifecycle) return;
      let changed = false;
      let fellAsleep = false;
      for (const connection of droppedCloudConnections(Date.now())) {
        const targetId = connection.target.id;
        if (askedDrops.get(targetId) !== runtime.dropsByMachineId.get(targetId)) continue;
        const box = cloudBoxForMachine(result.machines, {
          machineKey: cloudKeyOfConnection(connection),
          hostname: connection.target.hostname,
        });
        if (!box || !cloudMachineResting(box.state)) continue;
        restingCloud.machineIds.set(targetId, null);
        changed = true;
        fellAsleep = true;
      }
      for (const connection of asleepConnectedCloudConnections()) {
        const box = cloudBoxForMachine(result.machines, {
          machineKey: cloudKeyOfConnection(connection),
          hostname: connection.target.hostname,
        });
        if (!box || cloudMachineResting(box.state)) continue;
        restingCloud.machineIds.delete(connection.target.id);
        changed = true;
      }
      if (changed) {
        applyReachability();
        if (fellAsleep) readSavedChatsOfComputersNowAsleep();
        scheduleRefresh("status");
        // A computer that now rests is watched for a wake from another device.
        syncCloudTurnWatch();
      }
    },
    () => undefined,
  ).finally(() => {
    restingCloud.probing = false;
    // A detach+reattach bumped `lifecycle` while this probe was in flight, so
    // the new lifecycle's `probeRestingCloudComputers()` bailed on `probing`.
    if (lifecycle !== runtime.lifecycle) {
      if (runtime.refCount > 0 && isDocumentVisible()) probeRestingCloudComputers();
      return;
    }
    // The last reader left or the window hid: the next attach or show asks again.
    if (!cloudReadsWanted(lifecycle)) return;
    if (droppedCloudConnections(Date.now()).length === 0 && asleepConnectedCloudConnections().length === 0) return;
    restingCloud.probeTimer = setTimeout(() => {
      restingCloud.probeTimer = null;
      probeRestingCloudComputers();
    }, RESTING_CLOUD_PROBE_GAP_MS);
  });
}

/**
 * Connected ADE Cloud computers with a turn running there. A relay can hold
 * the connection open for half a minute after the computer went to sleep, and
 * all that time the turn would read as running.
 */
function cloudConnectionsWithLiveTurns(): RemoteRuntimeConnectionStatus[] {
  const slices = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  return connectedCloudConnections().filter((connection) =>
    slices[connection.target.id]?.sessions.some((session) => sessionTurnLive(session)) === true);
}

/** Connected ADE Cloud computers the account has not named asleep. */
function connectedCloudConnections(): RemoteRuntimeConnectionStatus[] {
  return runtime.connections.filter((connection) =>
    connection.state === "connected"
    && !restingCloud.machineIds.has(connection.target.id)
    && isCloudConnectionTarget(connection.target.id));
}

/**
 * Dropped ADE Cloud computers known to rest. Another device (or the phone)
 * can wake one at any time, and this window learns of it only from the
 * account: the saved connection redials a resting computer every few minutes.
 */
function restingDroppedCloudConnections(): RemoteRuntimeConnectionStatus[] {
  return runtime.connections.filter((connection) =>
    connection.state !== "connected"
    && restingCloud.machineIds.get(connection.target.id) === null
    && isCloudConnectionTarget(connection.target.id));
}

/**
 * While a cloud row or chat shows, asks the account every few seconds about
 * the ADE Cloud computers that matter: one with a turn running (did it go to
 * sleep, so the turn stops reading as running within seconds), and one that
 * rests (did another device wake it, so this window connects within seconds).
 * A connected one with nothing running is asked once a minute (did the server
 * stop it). Only while the window is visible; one read of the account's
 * computers each time.
 */
function syncCloudTurnWatch(): void {
  const quick = cloudConnectionsWithLiveTurns().length > 0 || restingDroppedCloudConnections().length > 0;
  const watching = runtime.refCount > 0
    && cloudViewsOnScreen > 0
    && isDocumentVisible()
    && (quick || connectedCloudConnections().length > 0);
  if (!watching) {
    if (restingCloud.turnWatchTimer) {
      clearTimeout(restingCloud.turnWatchTimer);
      restingCloud.turnWatchTimer = null;
    }
    restingCloud.restWatch = null;
    restingCloud.turnWatchIdle = false;
    return;
  }
  if (restingCloud.turnWatchReading) return;
  if (restingCloud.turnWatchTimer) {
    if (!restingCloud.turnWatchIdle || !quick) return;
    clearTimeout(restingCloud.turnWatchTimer);
  }
  const gapMs = nextCloudWatchGapMs(Date.now());
  restingCloud.turnWatchIdle = gapMs === CLOUD_IDLE_WATCH_MS;
  restingCloud.turnWatchTimer = setTimeout(readCloudTurnComputers, gapMs);
}

function readCloudTurnComputers(): void {
  restingCloud.turnWatchTimer = null;
  restingCloud.turnWatchIdle = false;
  const listMachines = window.ade?.cloud?.listMachines;
  const watched = connectedCloudConnections();
  const resting = restingDroppedCloudConnections();
  if (!isAdeAvailable(listMachines) || (watched.length === 0 && resting.length === 0) || !isDocumentVisible() || cloudViewsOnScreen === 0) return;
  restingCloud.turnWatchReading = true;
  const lifecycle = runtime.lifecycle;
  // A read that began before a connection did may describe the computer
  // before it woke: each connection keeps the mark it had when the read began.
  const marks = new Map(watched.map((connection) => [connection.target.id, connectedAtOf(connection.target.id)]));
  void listMachines().then(
    (result) => {
      if (result?.state !== "ok" || lifecycle !== runtime.lifecycle) return;
      let changed = false;
      for (const connection of connectedCloudConnections()) {
        const mark = marks.get(connection.target.id);
        if (mark == null || mark !== connectedAtOf(connection.target.id)) continue;
        const box = cloudBoxForMachine(result.machines, {
          machineKey: cloudKeyOfConnection(connection),
          hostname: connection.target.hostname,
        });
        if (!box || !cloudMachineResting(box.state)) continue;
        restingCloud.machineIds.set(connection.target.id, mark);
        changed = true;
      }
      if (changed) {
        applyReachability();
        readSavedChatsOfComputersNowAsleep();
      }
      // Woken elsewhere: connect now, in the background (a background connect
      // never wakes a computer). The rows and the chat read the computer as
      // asleep until that connection lands; it ends the rest (`applySnapshot`).
      // The page may have hidden, or its cloud views left, while the read ran.
      if (!isDocumentVisible() || cloudViewsOnScreen === 0) return;
      for (const connection of restingDroppedCloudConnections()) {
        const machineKey = cloudKeyOfConnection(connection);
        const box = cloudBoxForMachine(result.machines, { machineKey, hostname: connection.target.hostname });
        if (!machineKey || !box || box.state !== "running") continue;
        connectWokenCloudComputer(connection.target.id, machineKey);
      }
    },
    () => undefined,
  ).finally(() => {
    restingCloud.turnWatchReading = false;
    syncCloudTurnWatch();
    // A computer just named asleep is asked about again until it wakes.
    probeRestingCloudComputers();
  });
}

function connectWokenCloudComputer(targetId: string, machineKey: string): void {
  const connect = window.ade?.machines?.connect;
  if (!isAdeAvailable(connect) || backgroundWakeConnects.has(targetId)) return;
  const retry = wokenConnectRetries.get(targetId);
  if (retry && Date.now() < retry.nextAtMs) return;
  backgroundWakeConnects.add(targetId);
  const failed = () => {
    const failures = (wokenConnectRetries.get(targetId)?.failures ?? 0) + 1;
    const waitMs = Math.min(WOKEN_CONNECT_RETRY_MIN_MS * 2 ** (failures - 1), WOKEN_CONNECT_RETRY_MAX_MS);
    wokenConnectRetries.set(targetId, { failures, nextAtMs: Date.now() + waitMs });
  };
  void connect(machineKey, { background: true })
    .then((result) => {
      if (result?.ok) wokenConnectRetries.delete(targetId);
      else failed();
    })
    .catch((error: unknown) => {
      failed();
      console.warn("[cloud] connecting a computer woken elsewhere failed", error);
    })
    .finally(() => backgroundWakeConnects.delete(targetId));
}

/** Publishes live connection states and the computers the account named asleep, for `machineOnline` and the comment rule. */
function publishCloudConnectionStates(): void {
  const asleepCloudIds = new Set<string>();
  for (const connection of runtime.connections) {
    const id = connection.target.id;
    const linkDown = connection.state !== "connected" || typeof connection.reconnectingSinceMs === "number";
    if (asleepOnItsConnection(id) || (linkDown && restingCloud.machineIds.has(id))) {
      asleepCloudIds.add(id);
    }
  }
  noteCloudConnectionStates(runtime.connections, asleepCloudIds, connectionSnapshotSeen);
}

/** Forgets every per-machine record. Used by teardown and by scope changes. */
function resetMachineTracking(options: { preserveSessionHistory?: boolean; preserveRestingCloud?: boolean } = {}): void {
  if (runtime.graceTimer) {
    clearTimeout(runtime.graceTimer);
    runtime.graceTimer = null;
  }
  if (restingCloud.probeTimer) {
    clearTimeout(restingCloud.probeTimer);
    restingCloud.probeTimer = null;
  }
  if (restingCloud.turnWatchTimer) {
    clearTimeout(restingCloud.turnWatchTimer);
    restingCloud.turnWatchTimer = null;
  }
  restingCloud.restWatch = null;
  if (options.preserveRestingCloud) {
    // Cloud sleep state is machine-global, not per-repo: keep marks that still
    // match the current connection snapshot across tab switches.
    for (const [id, mark] of [...restingCloud.machineIds]) {
      const connection = runtime.connections.find((candidate) => candidate.target.id === id);
      const stillMatches = connection != null && (
        mark != null
          ? connection.state === "connected" && String(connection.connectedAt ?? "") === mark
          : connection.state !== "connected" || typeof connection.reconnectingSinceMs === "number"
      );
      if (!stillMatches) restingCloud.machineIds.delete(id);
    }
  } else {
    restingCloud.machineIds.clear();
  }
  publishCloudConnectionStates();
  wokenConnectRetries.clear();
  unpairedCloudConnectGen += 1;
  clearUnpairedCloudConnectTimer();
  unpairedCloudConnectRetries.clear();
  declinedUnpairedCloudConnects.clear();
  runtime.dropsByMachineId.clear();
  runtime.laneReadAtMsByMachineId.clear();
  runtime.laneStatusReadAtMsByMachineId.clear();
  runtime.unresolvedLaneIdsByMachineId.clear();
  runtime.legacySessionPageMachineIds.clear();
  if (!options.preserveSessionHistory) {
    hydratedForeignSessionsByBinding.clear();
    clearForeignSettledPagingState();
  }
  retainedForeignVerifyAtMs.clear();
  inFlightRetainedForeignVerifyKeys.clear();
  runtime.connectionsReadSignature = null;
}

/** Whether two sync scopes refer to the same repository (e.g. a rebind across machines). */
function isSameRepoScope(prev: CrossMachineLaneScope, next: CrossMachineLaneScope): boolean {
  if (prev.scopeKey == null || next.scopeKey == null) return false;
  if (prev.scopeKey === next.scopeKey) return true;
  const prevAccountProjectId = prev.repoAccountProjectId?.trim() || null;
  const nextAccountProjectId = next.repoAccountProjectId?.trim() || null;
  if (prevAccountProjectId && nextAccountProjectId) return prevAccountProjectId === nextAccountProjectId;
  const prevOrigin = prev.repoOriginUrl ?? resolveBoundRepoOriginUrl(prev);
  const nextOrigin = next.repoOriginUrl ?? resolveBoundRepoOriginUrl(next);
  const prevRepoKey = prevOrigin ? cachedGitRemoteIdentity(prevOrigin) : null;
  const nextRepoKey = nextOrigin ? cachedGitRemoteIdentity(nextOrigin) : null;
  if (prevRepoKey && nextRepoKey && prevRepoKey === nextRepoKey) return true;
  if (prevOrigin && nextOrigin && sameRepositoryNow(prevOrigin, nextOrigin)) return true;
  return false;
}

/**
 * What in a connection snapshot can change which machines the union reads, or
 * what it finds there. Everything else (timestamps, errors on a machine that
 * stays down) is not a reason to read anyone.
 */
function connectionsReadSignature(connections: readonly RemoteRuntimeConnectionStatus[]): string {
  return connections
    .map((connection) => [
      connection.target.id,
      connection.state,
      connection.projects
        .map((project) => `${project.projectId}@${project.rootPath}@${project.gitOriginUrl ?? ""}`)
        .sort()
        .join(","),
    ].join("|"))
    .sort()
    .join("\n");
}

/** What the saved-chats read needs to know, at the moment it runs. */
function savedChatsContext(): SavedChatsContext {
  const projectKeyOf = () => normalizeGitRemoteIdentity(runtime.scope.repoOriginUrl ?? resolveBoundRepoOriginUrl(runtime.scope));
  const machineKeyOf = () => savedChatsMachineKey(runtime.scope.boundTargetId);
  const projectIdOf = () => runtime.scope.boundProjectId;
  const projectKey = projectKeyOf();
  const machineKey = projectKey ? null : machineKeyOf();
  const projectId = projectIdOf();
  const account = accountReadStamp();
  return {
    get connections() {
      return runtime.connections;
    },
    projectKey,
    machineKey,
    projectId,
    get boundTargetId() {
      return runtime.scope.boundTargetId;
    },
    // Before the first snapshot of an attach the connections are old ones.
    isActive: () => runtime.refCount > 0
      && connectionSnapshotSeen
      && isDocumentVisible()
      && isAccountReadCurrent(account)
      && projectKeyOf() === projectKey
      && projectIdOf() === projectId
      && (projectKey != null || machineKeyOf() === machineKey),
  };
}

let connectionSnapshotSeen = false;
/** The keys of the cloud computers that the last snapshot named as paired. ADE Web lists a connection first and its key in a later snapshot. */
let pairedCloudKeys: readonly string[] = [];

function applySnapshot(snapshot: RemoteRuntimeConnectionSnapshot): void {
  // Before the first snapshot of this attach the connections are old ones: a
  // computer paired again in between is a new one here too.
  const pairedBefore = connectionSnapshotSeen ? pairedCloudKeys : [];
  runtime.connections = Array.isArray(snapshot?.connections) ? snapshot.connections : [];
  connectionSnapshotSeen = true;
  // A computer named asleep on a live connection that then dropped rests as a
  // dropped one: its next connection is a wake, whatever its `connectedAt`.
  for (const connection of runtime.connections) {
    if (connection.state === "connected") continue;
    if (restingCloud.machineIds.get(connection.target.id) != null) restingCloud.machineIds.set(connection.target.id, null);
  }
  // A machine that drops may come back on another build (an upgrade restarts
  // its brain), so its page is asked for in full again on the next read.
  for (const connection of runtime.connections) {
    if (connection.state !== "connected") runtime.legacySessionPageMachineIds.delete(connection.target.id);
  }
  applyReachability();
  // A dropped ADE Cloud computer may have gone to sleep: then nothing runs
  // there, and its rows should not wait out the floor.
  probeRestingCloudComputers();
  syncCloudTurnWatch();
  // A machine going to sleep is when its saved chats start to matter. One that
  // is paired here again still lists them with no connection until a read moves them.
  const listedMachineIds = Object.keys(rootAppStoreApi.getState().crossMachineLanesByMachineId);
  pairedCloudKeys = runtime.connections.flatMap((connection) => cloudKeyOfConnection(connection) ?? []);
  const pairedAgain = pairedCloudKeys.some((key) =>
    !pairedBefore.some((before) => sameMachineKey(before, key))
    && listedMachineIds.some((machineId) => sameMachineKey(savedChatsMachineKey(machineId), key)));
  scheduleCloudSavedChatsRefresh(savedChatsContext, { force: pairedAgain });
  connectUnpairedRunningCloudLanes();
  // A machine that just appeared has no rows at all, so its first read has to be
  // the full one or it renders statusless until the cadence comes round. A
  // snapshot that changes nothing the union reads is not one: forcing a status
  // read of every machine on each of those made the reads produce the snapshots.
  const signature = connectionsReadSignature(runtime.connections);
  if (signature === runtime.connectionsReadSignature) return;
  runtime.connectionsReadSignature = signature;
  scheduleRefresh("status");
}

function attach(): void {
  const remoteRuntime = window.ade?.remoteRuntime;
  if (!remoteRuntime) return;
  const unsubscribeSnapshot = remoteRuntime.onConnectionSnapshotChanged?.(applySnapshot);
  if (unsubscribeSnapshot) runtime.disposers.push(unsubscribeSnapshot);
  // The first read is dropped when the access answer lands after its debounce.
  runtime.disposers.push(subscribeAdeCloudAccess(() => {
    if (connectionSnapshotSeen) scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
  }));
  // A lane computer with no saved chat gets its row from the lane index. The
  // index can arrive after the first read, so its change reads again (forced:
  // that first read is usually inside the 30 s wait). It changes rarely.
  runtime.disposers.push(subscribeAdeCloudLaneComputers(() => {
    if (connectionSnapshotSeen) {
      scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
      connectUnpairedRunningCloudLanes();
    }
  }));
  // The saved-chat filter joins a renamed repository's addresses through the
  // account's project list (`sameRepositoryNow`). A list that lands, or gains
  // an address, after a read reads again, or chats under the other address
  // stay hidden until the next cadence.
  runtime.disposers.push(subscribeAccountProjectList(() => {
    if (connectionSnapshotSeen) {
      scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
      connectUnpairedRunningCloudLanes();
    }
  }));
  if (isDocumentVisible()) refreshCloudMachinesIfStale();
  retargetTabFeed();
  // The refresh loop stops itself while the window is hidden, so coming back is
  // the only thing that can restart it. Returning to the surface is also when a
  // stale status badge is about to be looked at, so this read pays for status.
  // A turn that starts or ends on an ADE Cloud computer starts or stops the
  // watch for its sleep. Only the slices' identity is compared on each change.
  let lastSlices = rootAppStoreApi.getState().crossMachineLanesByMachineId;
  runtime.disposers.push(rootAppStoreApi.subscribe((state) => {
    if (state.crossMachineLanesByMachineId === lastSlices) return;
    lastSlices = state.crossMachineLanesByMachineId;
    syncCloudTurnWatch();
    emitForeignSettledPagingChange();
    // What a project switch back, or the next launch, shows before these machines answer.
    rememberUnionSlices();
  }));
  if (typeof document !== "undefined") {
    const onVisibilityChange = () => {
      syncCloudTurnWatch();
      if (!isDocumentVisible()) return;
      probeRestingCloudComputers();
      connectUnpairedRunningCloudLanes();
      scheduleRefresh("status");
      // The open tab's own computer can have gone to sleep while nobody asked.
      scheduleCloudSavedChatsRefresh(savedChatsContext);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    runtime.disposers.push(() => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    });
  }
  if (typeof window !== "undefined") {
    const onFocus = () => {
      scheduleRefresh("status");
      scheduleCloudSavedChatsRefresh(savedChatsContext);
    };
    window.addEventListener("focus", onFocus);
    runtime.disposers.push(() => {
      window.removeEventListener("focus", onFocus);
    });
  }
  // Lifecycle-guarded, deliberately NOT generation-guarded: if every consumer
  // unmounts before this first read resolves, applying it would write
  // reachability and arm a grace timer for a runtime nobody is subscribed to.
  // `generation` would be the wrong token — the 400ms coalesced refresh bumps it
  // on its own, so a snapshot slower than that would be discarded, leaving
  // `runtime.connections` empty and no foreign machine ever discovered.
  const lifecycle = runtime.lifecycle;
  void remoteRuntime.getConnectionSnapshot?.()
    .then((snapshot) => {
      if (lifecycle !== runtime.lifecycle) return;
      applySnapshot(snapshot);
    })
    .catch(() => {});
  // The preload event pump follows the active binding only. A bounded refresh
  // is therefore required for every other connected machine; without it their
  // lane/session rows remain stale indefinitely.
}

/**
 * Follows the change feeds of the tab's copy (`scope.tabBinding`). Other
 * machines are covered by the shared bounded refresh, because each of them
 * would cost a relay pump of its own.
 *
 * Both are change feeds, so both request `identity` depth. On the web
 * transport a lifecycle event is synthesized from a coarse table invalidation,
 * and reading status here would write the rows that produce the next
 * invalidation — the loop this depth split exists to cut. The scheduler also
 * keeps these events from restarting the foreign poll on every shell tick.
 */
function retargetTabFeed(): void {
  const pin = runtime.refCount > 0 ? runtime.scope.tabBinding ?? null : null;
  if (runtime.tabFeed && runtime.tabFeed.key === pin?.key) return;
  runtime.tabFeed?.dispose();
  runtime.tabFeed = null;
  if (!pin) return;
  const disposers: Array<() => void> = [];
  const unsubscribeSessions = window.ade?.sessions?.onChanged?.(() => scheduleRefresh(), pin);
  if (unsubscribeSessions) disposers.push(unsubscribeSessions);
  const unsubscribeLanes = window.ade?.lanes?.onLifecycleEvent?.(() => scheduleRefresh(), pin);
  if (unsubscribeLanes) disposers.push(unsubscribeLanes);
  runtime.tabFeed = {
    key: pin.key,
    dispose: () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // A subscription that already tore itself down is not an error here.
        }
      }
    },
  };
}

function detach(): void {
  connectionSnapshotSeen = false;
  dropWaitingCloudSavedChatsRead();
  runtime.tabFeed?.dispose();
  runtime.tabFeed = null;
  sessionFeeds.disposeSessionFeeds();
  // A re-attach of the same scope picks these up again (`keptReadClock`).
  keepReadClocks();
  runtime.generation += 1;
  runtime.lifecycle += 1;
  machineCallsInFlight = new Map();
  if (runtime.timer) {
    clearTimeout(runtime.timer);
    runtime.timer = null;
  }
  if (runtime.refreshTimer) {
    clearTimeout(runtime.refreshTimer);
    runtime.refreshTimer = null;
  }
  resetMachineTracking({ preserveSessionHistory: true, preserveRestingCloud: true });
  runtime.refreshQueued = false;
  runtime.refreshQueuedStatus = false;
  runtime.refreshInFlight = false;
  runtime.lastRefreshStartedAtMs = null;
  runtime.pendingLaneReadDepth = "identity";
  runtime.pendingSessionRead = "cadence";
  for (const dispose of runtime.disposers.splice(0)) {
    try {
      dispose();
    } catch {
      // A subscription that already tore itself down is not an error here.
    }
  }
}

/**
 * Re-read one machine's lanes as soon as the union can, instead of waiting for
 * `FOREIGN_LANE_REFRESH_MS` to come round.
 *
 * The foreign cadence is deliberately slow because lane rows change on the
 * scale of minutes — but a surface that is ABOUT to route a launch at a machine
 * needs that machine's lane catalog now, not in thirty seconds. Clearing the
 * machine's lane-read timestamp makes the next tick pay for it; the tick itself
 * is still the shared, coalesced one, so this can be called from a render
 * effect without fanning out reads.
 *
 * No-op when nothing is subscribed: a refresh outside a live scope would read
 * against an empty scope and publish rows nobody asked for.
 */
/** Reads the account's saved chats again now, past the 30 s wait: a delete just changed them. */
export function requestCloudSavedChatsRead(): void {
  if (runtime.refCount === 0 || !connectionSnapshotSeen) return;
  scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
}

export function requestCrossMachineLanesForMachine(machineId: string): void {
  const trimmed = machineId.trim();
  if (!trimmed || runtime.refCount === 0) return;
  forgetLaneReads(trimmed);
  scheduleRefresh("status");
}

const MAX_DIRECT_SESSION_METADATA_REFRESH = 6;

/**
 * Lightweight session-only refresh for one foreign machine binding after a
 * session metadata write (such as changing or dissolving a workstream group).
 * Unlike {@link requestCrossMachineLanesForMachine}, this never clears lane
 * status clocks or queues a full multi-machine `lanes.list({ includeStatus: true })`
 * + `pr.listAll` refresh behind the background poll.
 */
export function refreshCrossMachineSessionsForBinding(
  binding: OpenProjectBinding,
  sessionIds?: readonly string[],
): void {
  // A DAEX Cloud computer at rest has nothing to read: the account took the change, and its rows show it already.
  if (cloudMachineKeyAtRest(binding)) return;
  const store = rootAppStoreApi.getState();
  const existing = machineEntryForBinding(store, binding);
  if (!existing) return;
  const generation = runtime.generation;
  const uniqueIds = sessionIds
    ? Array.from(new Set(sessionIds.map((id) => id.trim()).filter((id) => id.length > 0)))
    : [];
  const timeoutMs = binding.kind === "remote" ? machineReadTimeoutMs(binding.targetId) : MACHINE_READ_TIMEOUT_MS;

  if (
    uniqueIds.length > 0
    && uniqueIds.length <= MAX_DIRECT_SESSION_METADATA_REFRESH
    && isAdeAvailable(window.ade?.sessions?.get)
  ) {
    const getSession = window.ade.sessions.get;
    void Promise.all(
      uniqueIds.map((id) =>
        withTimeout(getSession(id, binding, { authoritative: true }), timeoutMs, "sessions.get")
          .then((row) => ({ id, row, ok: true as const }))
          .catch(() => ({ id, row: null, ok: false as const })),
      ),
    ).then((results) => {
      if (generation !== runtime.generation) return;
      const latestStore = rootAppStoreApi.getState();
      const latestEntry = latestStore.crossMachineLanesByMachineId[existing.machineId];
      if (!latestEntry || (latestEntry.binding && !sameBindingKey(latestEntry.binding.key, binding.key))) return;
      const byId = new Map<string, TerminalSessionSummary | null>();
      for (const item of results) {
        if (!item.ok) continue;
        const hidden = item.row && isHiddenFromWork(item.row) && isChatToolType(item.row.toolType);
        byId.set(item.id, item.row && !item.row.archivedAt && !hidden ? item.row : null);
      }
      if (byId.size === 0) return;
      const hydrated = hydratedForeignSessionsByBinding.get(binding.key);
      const older = olderSettledForeignSessionsByBinding.get(binding.key);
      let changed = false;
      const nextRaw: TerminalSessionSummary[] = [];
      for (const session of latestEntry.sessions) {
        if (!byId.has(session.id)) {
          nextRaw.push(session);
          continue;
        }
        const fresh = byId.get(session.id) ?? null;
        if (!fresh) {
          hydrated?.delete(session.id);
          older?.delete(session.id);
          changed = true;
          continue;
        }
        if (hydrated?.has(fresh.id)) hydrated.set(fresh.id, fresh);
        if (older?.has(fresh.id)) older.set(fresh.id, fresh);
        nextRaw.push(fresh);
        changed = true;
      }
      if (!changed) return;
      latestStore.mergeCrossMachineLanes({
        machineId: latestEntry.machineId,
        machineName: latestEntry.machineName,
        sessions: reconcileCrossMachineOptimisticSessions(binding, nextRaw),
      });
    });
    return;
  }

  if (!isAdeAvailable(window.ade?.sessions?.list)) return;
  const listSessions = window.ade.sessions.list;
  void withTimeout(
    listSessions(foreignSessionListArgs(existing.machineId), binding, { authoritative: true }),
    timeoutMs,
    "sessions.list",
  ).then((raw) => {
    if (generation !== runtime.generation) return;
    const latestStore = rootAppStoreApi.getState();
    const latestEntry = latestStore.crossMachineLanesByMachineId[existing.machineId];
    if (!latestEntry || (latestEntry.binding && !sameBindingKey(latestEntry.binding.key, binding.key))) return;
    const listed = decodeForeignSessions(raw);
    const sessions = binding.kind === "remote"
      ? withoutDeletesWaiting(binding.targetId, listed)
      : listed;
    latestStore.mergeCrossMachineLanes({
      machineId: latestEntry.machineId,
      machineName: latestEntry.machineName,
      sessions: reconcileCrossMachineOptimisticSessions(binding, sessions, Date.now(), {
        isFullFirstPage: true,
        previousSessions: latestEntry.sessions,
        machineId: latestEntry.machineId,
      }),
    });
    revalidateMissingRetainedForeignSessions(latestEntry.machineId, binding, listed, generation);
  }).catch(() => {
    // Periodic sync retains optimistic rows and reconciles on the next tick.
  });
}

/**
 * Resolves once `laneId` is no longer in `machineId`'s lane list in the union
 * (true), or once `timeoutMs` has passed (false), whichever comes first. Never
 * rejects.
 *
 * Pair it with {@link requestCrossMachineLanesForMachine}, which asks for a
 * re-read and returns nothing to await. A machine with no slice does not count
 * as "gone": it may not have been read yet, so the wait runs out instead of
 * resolving early.
 */
export function waitForForeignLaneToLeave(
  machineId: string,
  laneId: string,
  timeoutMs: number,
): Promise<boolean> {
  const hasLeft = (state: Pick<AppState, "crossMachineLanesByMachineId">): boolean => {
    const entry = state.crossMachineLanesByMachineId[machineId];
    return entry != null && !entry.lanes.some((lane) => lane.id === laneId);
  };
  return new Promise((resolve) => {
    if (hasLeft(rootAppStoreApi.getState())) {
      resolve(true);
      return;
    }
    let unsubscribe: (() => void) | null = null;
    const finish = (left: boolean) => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve(left);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    unsubscribe = rootAppStoreApi.subscribe((state) => {
      if (hasLeft(state)) finish(true);
    });
  });
}

/** How long a delete whose answer was lost is checked for before it counts as failed. */
const FOREIGN_LANE_DELETE_OUTCOME_CHECK_MS = 60_000;
const FOREIGN_LANE_DELETE_OUTCOME_REREAD_MS = 5_000;

/**
 * A delete on another machine whose answer was lost (the connection dropped,
 * or the wait for it ran out) may still have gone through there. Re-reads that
 * machine every few seconds until the lane is gone (true) or the check runs
 * out (false).
 */
export async function confirmForeignLaneDeleted(machineId: string, laneId: string): Promise<boolean> {
  requestCrossMachineLanesForMachine(machineId);
  const reread = setInterval(
    () => requestCrossMachineLanesForMachine(machineId),
    FOREIGN_LANE_DELETE_OUTCOME_REREAD_MS,
  );
  try {
    return await waitForForeignLaneToLeave(machineId, laneId, FOREIGN_LANE_DELETE_OUTCOME_CHECK_MS);
  } finally {
    clearInterval(reread);
  }
}

/** Everyone who uses the union now, oldest first. `front`: a page over the project tabs, with a repository of its own. */
let scopeHolders: readonly { scope: CrossMachineLaneScope; front: boolean }[] = [];

function frontScopeHolder(): (typeof scopeHolders)[number] | null {
  return scopeHolders.filter((holder) => holder.front).at(-1) ?? null;
}

/**
 * Starts (or joins) the union sync for a repo scope. Ref-counted: many mounted
 * consumers share ONE set of subscriptions and one fetch path, on the scope of
 * the newest. A `front` consumer keeps its scope until it stops: the shell
 * reads for the project tab behind it all the time, and starts at any moment.
 */
export function startCrossMachineLaneSync(ownScope: CrossMachineLaneScope, options: { front?: boolean } = {}): () => void {
  const holder = { scope: ownScope, front: options.front === true };
  scopeHolders = [...scopeHolders, holder];
  joinScope(frontScopeHolder()?.scope ?? ownScope);
  return () => {
    if (!scopeHolders.includes(holder)) return;
    scopeHolders = scopeHolders.filter((entry) => entry !== holder);
    runtime.refCount = scopeHolders.length;
    if (runtime.refCount === 0) {
      detach();
      return;
    }
    if (!holder.front) return;
    // After this commit: an effect that only restarts, or the tab that comes in front, starts its own first.
    queueMicrotask(() => {
      const next = frontScopeHolder() ?? scopeHolders.at(-1);
      if (next && !sameScope(runtime.scope, next.scope)) joinScope(next.scope);
    });
  };
}

/** Points the shared runtime at a scope, for everyone in `scopeHolders`. */
function joinScope(scope: CrossMachineLaneScope): void {
  const scopeChanged = !sameScope(runtime.scope, scope);
  if (scopeChanged) {
    const preserveExistingIntent = runtime.scope.scopeKey === scope.scopeKey;
    // Project-tab transitions can briefly overlap React effect cleanup. Retarget
    // the shared runtime immediately; rejecting the new scope would leave it
    // permanently unsubscribed once the previous effect cleans up.
    runtime.generation += 1;
    // Deliberately NOT a `lifecycle` bump. Connections are machine-global, so a
    // scope change does not invalidate an in-flight first snapshot — and with
    // ref-counted consumers overlapping across a project-tab transition,
    // `refCount` never reaches zero, so no second snapshot read is coming.
    // Discarding it would leave `runtime.connections` empty for good.
    // The new scope does wipe every machine slice, though, so a deadline carried
    // over from the old one could hide a machine with no grace at all the moment
    // it reappears here.
    const preserveSessionHistory = isSameRepoScope(runtime.scope, scope);
    resetMachineTracking({ preserveSessionHistory, preserveRestingCloud: true });
    keptReadClocks = null;
    resetSliceFreshness();
    refusedLocalCopyKeys.clear();
    runtime.scope = scope;
    // The new scope starts from what this window (or this account's saved
    // copy) last knew of its repository's other machines, not from nothing.
    // Every kept slice comes in offline; `applyReachability` decides from the
    // live snapshot which machines are reachable.
    seedKeptSlices(scope, resolveRefillIntendedMachineIds(resolveReadTargets(), preserveExistingIntent));
    emitForeignSettledPagingChange();
    takeSavedSeedPending();
  }
  runtime.scope = scope;
  const first = runtime.refCount === 0;
  runtime.refCount = scopeHolders.length;
  if (first) attach();
  else if (scopeChanged) retargetTabFeed();
  // The saved copy came back while the union was detached on this same scope.
  if (!scopeChanged && takeSavedSeedPending()) seedKeptSlices(scope, undefined, { savedOnly: true });
  if (scopeChanged || first) {
    if (restingCloud.machineIds.size > 0) {
      probeRestingCloudComputers();
      syncCloudTurnWatch();
    }
    scheduleRefresh("status");
    // Before a first connection snapshot every saved computer would look deleted.
    if (connectionSnapshotSeen) {
      scheduleCloudSavedChatsRefresh(savedChatsContext, { force: true });
      connectUnpairedRunningCloudLanes();
    }
  }
}

/** Test seam — the sync engine is a module singleton. */
export function resetCrossMachineLaneSyncForTest(): void {
  detach();
  restingCloud.machineIds.clear();
  unpairedCloudConnectGen += 1;
  clearUnpairedCloudConnectTimer();
  backgroundUnpairedCloudConnects.clear();
  declinedUnpairedCloudConnects.clear();
  unpairedCloudConnectRetries.clear();
  keptReadClocks = null;
  resetSliceFreshness();
  runtime.refCount = 0;
  scopeHolders = [];
  forgetKeptSlices();
  runtime.connections = [];
  noteCloudConnectionStates(null);
  pendingForeignOptimisticSessionsByBinding.clear();
  hydratedForeignSessionsByBinding.clear();
  retainedForeignVerifyAtMs.clear();
  inFlightRetainedForeignVerifyKeys.clear();
  inFlightForeignPagingDropsByToken.clear();
  clearForeignSettledPagingState();
  pendingForeignPinsByBinding.clear();
  pendingForeignWorkGroupsByBinding.clear();
  clearRetainedSlots();
  projectListReadAtMs.clear();
  refusedLocalCopyKeys.clear();
  runtime.scope = {
    scopeKey: null,
    repoDisplayName: null,
    repoOriginUrl: null,
    repoAccountProjectId: null,
    boundTargetId: null,
    boundProjectId: null,
    thisMachineBinding: null,
  };
  resetCrossMachineBranchStateCacheForTest();
  resetThisComputerCatalogForTest();
}

// ── React entry point ───────────────────────────────────────────────────────

/** What the active tab's repository is, and this computer's checkouts of it. */
type RepoIdentity = {
  scopeKey: string | null;
  originUrl: string | null;
  /** The bound remote checkout's account project id. Local recents do not carry one yet. */
  accountProjectId?: string | null;
  thisMachineBinding: Extract<OpenProjectBinding, { kind: "local" }> | null;
  thisMachineOtherBindings?: readonly Extract<OpenProjectBinding, { kind: "local" }>[];
};

/**
 * This computer's folder catalog, held by what decides a checkout: a folder
 * opened again (a new `lastOpenedAt`) keeps the same list, so it does not
 * restart the identity read.
 */
function useCheckoutCatalog(active: boolean): readonly RecentProjectSummary[] {
  const catalog = useLiveThisComputerCatalog(active);
  const held = useRef<{ key: string; folders: readonly RecentProjectSummary[] }>({ key: "[]", folders: [] });
  return useMemo(() => {
    const key = JSON.stringify(catalog.map((folder) => [
      folder.rootPath, folder.displayName, folder.gitOriginUrl ?? null, folder.exists, folder.folderState ?? null, folder.isMain === true, folder.worktreeOf != null,
    ]));
    if (held.current.key !== key) held.current = { key, folders: catalog };
    return held.current.folders;
  }, [catalog]);
}

/**
 * Joins the shared, ref-counted union sync for the active project tab's repo,
 * without deriving any rows. Every surface that shows other machines' lanes
 * (Work, Lanes, Files) mounts this while visible; the runtime below keeps ONE
 * set of subscriptions and one bounded refresh across all of them, so a second
 * consumer adds no reads. `front`: the surface covers the project tabs and has a
 * repository of its own, so no surface of a tab behind it may take the sync.
 */
export function useCrossMachineLaneSync(active = true, front = false): void {
  const projectBinding = useAppStore((state) => state.projectBinding);
  const tabBinding = useStableBinding(projectBinding);
  // Read by the identity effect below, which restarts only on the binding's ids.
  const tabBindingRef = useRef(tabBinding);
  tabBindingRef.current = tabBinding;
  // The origin on the live binding: a DAEX Cloud tab built before the account
  // list was read takes it later under the same key, and the identity effect
  // must see it then, or the tab never lists its saved chats.
  const tabOrigin = projectBinding?.gitOriginUrl?.trim() || null;
  const scopeKey = useAppStore((state) => selectActiveProjectStateKey(state));
  const projectRoot = useAppStore((state) => state.project?.rootPath ?? null);
  const projectDisplayName = useAppStore((state) => state.project?.displayName ?? null);
  const [localRepoIdentity, setLocalRepoIdentity] = useState<RepoIdentity | null>(null);

  const repoDisplayName = projectBinding?.displayName ?? projectDisplayName;
  const boundTargetId = projectBinding?.kind === "remote" ? projectBinding.targetId : null;
  const boundProjectId = projectBinding?.kind === "remote" ? projectBinding.projectId : null;
  const repoOriginUrl = localRepoIdentity?.scopeKey === scopeKey
    ? localRepoIdentity.originUrl
    : undefined;
  const thisMachineBinding = localRepoIdentity?.scopeKey === scopeKey
    ? localRepoIdentity.thisMachineBinding
    : null;
  // A renamed repository (arul28/ADE became arul28/DAEX) has two origins: this
  // checkout reads the new one, another machine's brain still reports the one
  // it registered. Both brains stamp the same account project id on their
  // copy, so the id joins them (`resolveProjectMatch`). A remote tab gets the
  // id from its bound copy. A local tab takes it from this computer's own copy
  // in the account list (this machine key, this folder): the id this brain
  // registered, never an address joined on the list alone.
  const isLocalTab = projectBinding?.kind !== "remote";
  // Also for a tab on another machine: this computer's own copies of its
  // account project join under a renamed repository's other origin.
  const thisMachineKey = useThisMachineKey(Boolean(projectRoot) || Boolean(boundTargetId));
  const accountProjectList = useAccountProjectList();
  // Keyed on content: the list publishes again on any change anywhere on the
  // account, and the identity effect below restarts on this value.
  const thisMachineAccountCopiesKey = useMemo(
    () => accountCopiesOnMachineKey(accountProjectList, thisMachineKey),
    [accountProjectList, thisMachineKey],
  );
  const thisMachineAccountCopies = useMemo(
    () => new Map<string, ReadonlySet<string>>(
      (JSON.parse(thisMachineAccountCopiesKey) as Array<[string, string[]]>).map(([id, roots]) => [id, new Set(roots.map(localPathKey))]),
    ),
    [thisMachineAccountCopiesKey],
  );
  // Every folder this computer's brain registers. It can arrive after this
  // mounts (Work restored before the brain connected), and the identity effect
  // below runs again then.
  const catalogFolders = useCheckoutCatalog(Boolean(projectRoot));
  const listedAccountProjectId = useMemo(() => {
    if (!isLocalTab || !thisMachineKey || !projectRoot || accountProjectList.state !== "ready") return null;
    return accountProjectList.projects.find((project) =>
      project.copies.some((copy) => copy.machineKey === thisMachineKey && sameLocalPath(copy.rootPath, projectRoot)))?.id ?? null;
  }, [accountProjectList, isLocalTab, projectRoot, thisMachineKey]);
  const repoAccountProjectId = localRepoIdentity?.scopeKey === scopeKey
    ? localRepoIdentity.accountProjectId ?? listedAccountProjectId
    : null;
  const thisMachineOtherBindings = localRepoIdentity?.scopeKey === scopeKey
    ? localRepoIdentity.thisMachineOtherBindings
    : undefined;

  useEffect(() => {
    if (!projectRoot) return;
    let cancelled = false;
    const listRecent = window.ade?.project?.listRecent;
    if (typeof listRecent !== "function") {
      setLocalRepoIdentity({
        scopeKey,
        originUrl: null,
        thisMachineBinding: null,
      });
      return;
    }
    // The latest snapshot this effect has applied, so a slow initial
    // `getConnectionSnapshot` cannot resolve after a newer pushed snapshot and
    // overwrite it. `useDraftMachineRouting` orders the same feed the same way.
    let latestAppliedSnapshotUpdatedAt = Number.NEGATIVE_INFINITY;
    // Only write when something the sync scope keys on actually changed. The
    // scope effect depends on `thisMachineBinding`'s identity, so an unguarded
    // write would tear down and restart the whole union on every connection tick.
    // `resolve` answers from the identity this tab holds now; null keeps it.
    const commitIdentity = (resolve: (current: RepoIdentity | null) => Omit<RepoIdentity, "scopeKey"> | null) => {
      setLocalRepoIdentity((held) => {
        const current = held?.scopeKey === scopeKey ? held : null;
        const identity = resolve(current);
        if (!identity) return held;
        return current
          && current.originUrl === identity.originUrl
          && (current.accountProjectId ?? null) === (identity.accountProjectId ?? null)
          && current.thisMachineBinding?.key === identity.thisMachineBinding?.key
          && bindingKeysOf(current.thisMachineOtherBindings) === bindingKeysOf(identity.thisMachineOtherBindings)
          ? current
          : { scopeKey, ...identity };
      });
    };
    // Every local checkout of the repository: the first is the one a remote
    // tab reads as this computer, the rest get slices of their own.
    const localCheckouts = (
      projects: readonly RecentProjectSummary[],
      originUrl: string | null | undefined,
      exceptRootPath: string | null,
      accountProjectId: string | null | undefined,
    ) => {
      const linkedRoots = (accountProjectId && thisMachineAccountCopies.get(accountProjectId)) || undefined;
      const checkouts = resolveThisMachineCheckoutsForOrigin(projects, originUrl, exceptRootPath, linkedRoots);
      if (exceptRootPath) return { thisMachineBinding: null, thisMachineOtherBindings: checkouts };
      const first = resolveThisMachineBindingForOrigin(projects, originUrl, linkedRoots);
      return {
        thisMachineBinding: first,
        thisMachineOtherBindings: checkouts.filter((checkout) => !sameBindingKey(checkout.key, first?.key)),
      };
    };
    const applySnapshotIdentity = (
      snapshot: RemoteRuntimeConnectionSnapshot | null,
      projects: readonly RecentProjectSummary[],
    ) => {
      if (!boundTargetId || !boundProjectId) {
        const project = projects.find((candidate) => candidate.kind !== "remote" && sameLocalPath(candidate.rootPath, projectRoot));
        commitIdentity(() => ({
          originUrl: project?.gitOriginUrl ?? null,
          ...localCheckouts(projects, project?.gitOriginUrl, projectRoot, listedAccountProjectId),
        }));
        return;
      }
      if (snapshot == null || snapshot.updatedAt < latestAppliedSnapshotUpdatedAt) return;
      latestAppliedSnapshotUpdatedAt = snapshot.updatedAt;
      const connection = snapshot.connections.find(
        (candidate) => candidate.target.id === boundTargetId,
      );
      const boundProject = connection?.projects?.find(
        (candidate) => candidate.projectId === boundProjectId,
      );
      if (connection) {
        rememberProjectOriginSummaries(
          (connection.projects ?? []).map((project) => ({
            rootPath: project.rootPath,
            kind: "remote" as const,
            remote: {
              targetId: connection.target.id,
              projectId: project.projectId,
              runtimeName: connection.target.name,
              hostname: connection.target.hostname,
            },
            gitOriginUrl: project.gitOriginUrl,
          })),
        );
      }
      // Only a CONNECTED bound target is authoritative about its project list.
      // While it dials, is idle, or is unreachable, a missing project is
      // inconclusive, so keep the counterpart already resolved rather than
      // dropping This Mac's chats on every reconnect blip. A connected target
      // that no longer lists the project has genuinely dropped it, and the same
      // module treats that as removable in `applyReachability`; clear then.
      if (!boundProject && connection?.state !== "connected") {
        // The bound machine is offline or still dialing, so it names no
        // origin. The tab still knows its repository (the origin on the
        // binding, or the one the recents and account copies remembered):
        // seed the identity from it, so this computer's copy and other
        // machines' copies stay listed while the tab's own copy is offline.
        // An identity already resolved for this tab keeps its origin; only this
        // computer's folders are looked up again, since the catalog can answer
        // after the first pass.
        const knownOrigin = tabOrigin ?? originUrlForBinding(tabBindingRef.current);
        commitIdentity((current) => {
          const originUrl = current?.originUrl ?? knownOrigin;
          if (!originUrl) return null;
          const accountProjectId = current?.accountProjectId ?? null;
          return { originUrl, accountProjectId, ...localCheckouts(projects, originUrl, null, accountProjectId) };
        });
        return;
      }
      commitIdentity(() => ({
        originUrl: boundProject?.gitOriginUrl ?? null,
        accountProjectId: boundProject?.accountProjectId ?? null,
        ...localCheckouts(projects, boundProject?.gitOriginUrl, null, boundProject?.accountProjectId),
      }));
    };
    // Recents are stable for the life of this effect — opening a local project
    // changes `projectRoot`/`scopeKey` and re-runs it, and a changed catalog
    // re-runs it too — so the snapshot subscription reuses this promise instead
    // of re-reading on every tick. The recents alone miss a checkout only the
    // brain knows (opened by the CLI or the phone, or past the recents' cap).
    const projectsPromise = listRecent().then((projects) => {
      if (!cancelled) rememberProjectOriginSummaries(projects, { replace: true });
      return withCatalogFolders(projects, catalogFolders);
    });
    const resolveAndApply = (snapshotOverride?: RemoteRuntimeConnectionSnapshot) => {
      void (async () => {
        const projects = await projectsPromise;
        if (cancelled) return;
        let snapshot = snapshotOverride ?? null;
        if (snapshotOverride === undefined && boundTargetId && boundProjectId) {
          snapshot = await window.ade.remoteRuntime.getConnectionSnapshot();
          if (cancelled) return;
        }
        applySnapshotIdentity(snapshot, projects);
      })().catch((error: unknown) => {
        if (cancelled) return;
        captureError(error, { fingerprint: ["cross-machine-lanes", "repo-identity-read"], level: "warning", handled: true });
        // A failed read must not clobber an identity already resolved for this
        // scope; only seed the empty one on a first-run failure.
        setLocalRepoIdentity((current) =>
          current && current.scopeKey === scopeKey
            ? current
            : { scopeKey, originUrl: null, thisMachineBinding: null });
      });
    };
    resolveAndApply();
    // The bound machine's project list — and with it the origin that locates the
    // local checkout of the same repo — only arrives once its connection
    // snapshot has loaded. When a tab restores straight to a remote binding that
    // snapshot is usually still dialing on the first pass, so `thisMachineBinding`
    // resolved to null and This Mac's chats never entered the union until the
    // user switched machines and back. Re-resolve on every snapshot change.
    const unsubscribe = boundTargetId && boundProjectId
      ? window.ade.remoteRuntime.onConnectionSnapshotChanged?.(
          (snapshot) => resolveAndApply(snapshot),
        )
      : undefined;
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [boundProjectId, boundTargetId, catalogFolders, listedAccountProjectId, projectRoot, scopeKey, tabOrigin, thisMachineAccountCopies]);

  useEffect(
    () => {
      if (!active) return undefined;
      if (repoOriginUrl === undefined) {
        if (!frontScopeHolder()) rootAppStoreApi.getState().applyCrossMachineLaneScope(scopeKey);
        return undefined;
      }
      return startCrossMachineLaneSync({
        scopeKey,
        repoDisplayName,
        repoOriginUrl,
        repoAccountProjectId,
        boundTargetId,
        boundProjectId,
        thisMachineBinding,
        thisMachineOtherBindings,
        tabBinding,
      }, { front });
    },
    [active, front, boundProjectId, boundTargetId, repoAccountProjectId, repoDisplayName, repoOriginUrl, scopeKey, tabBinding, thisMachineBinding, thisMachineOtherBindings],
  );
}

/**
 * The one subscription for the union. Every other surface reads the union out of
 * the store as derived state; nothing else opens its own feed.
 *
 * The returned object is memoized on the store slices it derives from, so a tick
 * that changes nothing hands back identical references and re-renders nothing.
 */
export function useCrossMachineLaneUnion(
  active = true,
  localSessions?: readonly TerminalSessionSummary[],
  workLaneSortMode: WorkLaneSortMode = "created",
  workLaneOrder: readonly string[] = EMPTY_WORK_LANE_ORDER,
): CrossMachineUnion {
  // Stabilized by CONTENT, not by the array's identity. The caller's roster is
  // replaced wholesale by every session poll (~5s while anything is running),
  // so deriving a fresh Set per tick would hand `buildCrossMachineLaneRows` a
  // changed input and rebuild every foreign row, its marker map, and its
  // ordering on a timer — the memo below exists precisely to make an unchanged
  // tick free. Compared rather than serialized into a key because a session id
  // is not guaranteed UUID-shaped (imported and handoff sessions carry ids ADE
  // did not mint), so any separator a join picked would be an assumption about
  // their contents.
  const localSessionIdsRef = useRef<ReadonlySet<string>>(EMPTY_SESSION_IDS);
  const localSessionIds = useMemo(() => {
    if (!localSessions) return undefined;
    const previous = localSessionIdsRef.current;
    // Compared set-to-set rather than array-to-set: a roster that ever repeated
    // an id would never match its own cached set, and the only symptom would be
    // this cache silently never hitting again — the exact churn it exists to
    // prevent, invisible.
    const next: ReadonlySet<string> = new Set(localSessions.map((session) => session.id));
    if (next.size === previous.size && [...next].every((id) => previous.has(id))) {
      return previous;
    }
    localSessionIdsRef.current = next;
    return next;
  }, [localSessions]);
  const localLanes = useAppStore((state) => state.lanes);
  const projectBinding = useAppStore((state) => state.projectBinding);
  const rawMachines = useMachinesWithoutUpstream(useRootAppStore((state) => state.crossMachineLanesByMachineId));
  // A settle, snooze or wake pressed on another machine's row reads on its card
  // and menu at once, as it does in the filing (`sessionLifecycleOptimism`).
  const decorateLifecycle = useLifecycleRowDecorator();
  const machines = useMemo(() => {
    const slices = Object.values(rawMachines);
    const shown = decorateLifecycleSlices(slices, decorateLifecycle);
    if (shown === slices) return rawMachines;
    return Object.fromEntries(Object.keys(rawMachines).map((machineId, index) => [machineId, shown[index]!]));
  }, [decorateLifecycle, rawMachines]);
  // Marker names follow the lane index: a freed lane computer stops being named at once.
  const { computers: cloudLaneComputers } = useAdeCloudLaneComputers();
  useCrossMachineLaneSync(active);

  const rows = useMemo(
    () => buildCrossMachineLaneRows({
      localLanes,
      machines,
      activeBinding: projectBinding,
      localSessionIds,
      cloudLaneComputers,
    }),
    [cloudLaneComputers, localLanes, localSessionIds, machines, projectBinding],
  );
  return useMemo(() => {
    // Two different questions, and conflating them is what hid every badge when
    // the tab was bound to another Mac:
    //
    //   - `isActiveBinding` decides where a row RENDERS. The tab's machine owns
    //     the primary lane list; everything else renders as a union row.
    //   - `isThisMachine` decides whether a row is BADGED. That is about the
    //     physical Mac in front of you and nothing else.
    //
    // This used to bail on `foreignRows.length === 0` and drop the marker map
    // with it. Bind the tab to the Studio while sitting at the MacBook and every
    // lane is active-binding, so `foreignRows` is empty — yet every one of those
    // lanes is somewhere else and had just earned a marker. The markers were
    // computed correctly and then thrown away one line later.
    const foreignRows = orderCrossMachineRows(
      rows.filter((row) => !row.isActiveBinding),
      workLaneSortMode,
      workLaneOrder,
    );
    // Single-machine setups take this branch forever: no marker map is built and
    // the lane header renders exactly as it did before this feature existed.
    if (!rows.some((row) => !row.isThisMachine)) {
      return foreignRows.length === 0
        ? EMPTY_CROSS_MACHINE_UNION
        : { foreignRows, markersByLaneId: EMPTY_MARKERS };
    }
    return {
      foreignRows,
      markersByLaneId: resolveCrossMachineLaneMarkers(rows, cloudLaneComputers),
    };
  }, [cloudLaneComputers, rows, workLaneOrder, workLaneSortMode]);
}

/**
 * Every lane this window lists for the tab's project, on every machine (ADE
 * Cloud's resting lanes too), read now. A new ADE Cloud lane picks a color
 * none of them uses (`withCloudLaneColor`): its computer holds only that lane.
 * `tabLanes` are the tab's own (the project store's `lanes`: the root store
 * does not hold them); the other machines' come from the root union.
 */
export function listedProjectLanesNow(tabLanes: readonly { id: string; color?: string | null }[]): Array<{ id: string; color?: string | null }> {
  return [
    ...tabLanes,
    ...Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId).flatMap((machine) => machine.lanes),
  ];
}

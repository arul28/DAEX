import { reconcileRowsById } from "../../lib/stableIdentity";
import { useProjectSidebarHeld } from "../app/projectSidebar/ProjectSidebarSlot";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { setSessionsPinned as setSessionsPinnedAction } from "./sessionLifecycleActions";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { readWorkHistoryPage, type WorkHistoryCursor } from "../../lib/workHistoryPage";
import type { AgentChatSession, LaneSummary, ListSessionsArgs, SettledSessionCursor, TerminalSessionSummary } from "../../../shared/types";
import {
  isSettledCursorStrictlyOlder,
  mergeSessionsByStartedAtDesc,
  oldestSettledSessionCursor,
  settledRoomFor,
} from "../../../shared/sessionPagination";
import { isChatLaunchPending } from "../../../shared/chatLaunch";
import { isDisposedWorkShell, isHiddenFromWork, type HiddenChatMarker } from "../../../shared/types/sessions";
import { parentChatRowId } from "../../../shared/runtimeClientNames";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { BindingKeyMap, sameBindingKey } from "../../lib/pathUtils";
import { focusWorkSession } from "../../lib/workSessionRequests";
import { scoutRoute } from "../bots/useMainScout";
import { captureError } from "../../../shared/sentry/capture";
import {
  nextScheduledWakeDeadlineMs,
  nextSessionStaleDeadlineMs,
  nextTurnStallDeadlineMs,
  scheduledWakeState,
} from "../../../shared/sessionStatusPresentation";
import { parentsWithAnyBusySubagents } from "../../../shared/sessionSpawnNesting";
import type { WorkBoardColumn } from "../../../shared/types/chat";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { workFilterMachineId } from "../../state/workFilterMachine";
import type { OpenProjectBinding } from "../../../shared/types/core";
import {
  PROVIDER_TOOL_TYPE,
  type ExternalSessionImportResult,
  type ImportedSessionOwner,
  type ExternalSessionSummary,
} from "./importSessions/contract";
import {
  createDefaultWorkProjectViewState,
  rootAppStoreApi,
  selectActiveProjectStateKey,
  selectActiveProjectRoot,
  useAppStore,
  useAppStoreApi,
  useRootAppStore,
  type WorkDraftKind,
  type WorkGridSet,
  type WorkProjectViewState,
  type WorkSessionListOrganization,
  type WorkViewMode,
} from "../../state/appStore";
import {
  getSessionAuthoritativeCoalesced,
  invalidateSessionListCache,
  listSessionsCached,
  patchSessionListCacheRow,
  removeSessionListCacheRow,
  setSessionWorkGroups,
  withSessionWorkGroups,
  WORK_SESSION_LIST_QUERY,
} from "../../lib/sessionListCache";
import { isWindowActive, subscribeWindowActive } from "../../lib/windowFocus";
import { runFirstLoadWithRetry, SessionListReadDeadlineError, type FirstLoadFailureStatus } from "../../lib/firstLoadRetry";
import { ensureHarnessPresetOnBrain } from "../../lib/harnessPresetAccountSync";
import { isEffectiveLeadSession, useOptimisticLeadMembershipVersion } from "../leads/leadApi";
import { ensureRootFullAccessFor } from "../chat/rootFullAccessPrompt";
import {
  canonicalInputFromSummary,
  effectiveSessionFilingBuckets,
  sessionCanonicalUiState,
  sessionFilingBucket,
} from "../../lib/terminalAttention";
import type { CanonicalStatusBucket } from "../../../shared/sessionCanonicalState";
import { nextSnoozeDeadlineMs } from "../../lib/sessionSnooze";
import { isWebClientMode } from "../../lib/webClientMode";
import { noteWorkDraftVisible } from "../../webclient/adapter/infra/bootPriority";
import {
  LAUNCH_URL_OPEN_PARAM,
  launchMayOpenItsSession,
  noteNewDraftRequested,
  takeLaunchUrlOpenAllowed,
} from "../../lib/draftLaunchJobs";
import { boundMachineLanePrs, laneHasAnyPr, useLanePrsByLaneId } from "./useLanePrs";
import { applyWorkLaneManualMove, type WorkLaneSortMode } from "./workLaneOrder";
import { EMPTY_WORK_SEEN_AT, stampWorkSeenAt } from "./workLaneFocus";
import {
  EMPTY_WORK_SESSION_FILTERS,
  isWorkSessionFilterEmpty,
  matchesWorkSessionFilters,
  type WorkSessionFilters,
} from "./workSessionFilters";
import {
  buildOptimisticChatSessionSummary,
  isChatToolType,
  MAX_HYDRATED_SESSIONS_PER_SCOPE,
  touchLruMapEntry,
} from "../../lib/sessions";
import {
  matchesWorkSearchFilters,
  matchesWorkSearchTerms,
  parseWorkSearchQuery,
} from "../../../shared/workSearch";
import {
  shouldRefreshSessionListForChatEvent,
  subscribeWorkChatSessionCreated,
} from "../../lib/chatSessionEvents";
import { laneCloudProvider } from "../../../shared/cloudLanes";
import { normalizeDevinCloudSessionId } from "../../../shared/devinCloud";
import {
  LAUNCH_PROFILE_TITLE,
  LAUNCH_PROFILE_TOOL_TYPE,
  resolveLaunchFields,
  type WorkPtyLaunchArgs,
  type WorkPtyLaunchResult,
} from "./cliLaunch";
import { sortLanesForTabs } from "../lanes/laneUtils";
import { setPendingSessionAnchor } from "./pendingSessionAnchors";
import { showCallNotStarted } from "../app/callLinkNotice";
import { PENDING_VOICE_CALL_TTL_MS, requestPendingVoiceCall } from "../chat/pendingVoiceCallRequests";
import { useWorkSendStarts } from "./useWorkSendStarts";
import { reconcileLifecycleRows, useLifecycleDecoratedSlices, useLifecycleRowDecorator } from "../../state/sessionLifecycleOptimism";
import {
  accountMachineKeyForTargetId,
  loadMoreForeignSettledSessions,
  machineEntryForBinding,
  patchCrossMachineSessionsPinned,
  patchCrossMachineSessionsWorkGroup,
  refreshCrossMachineSessionsForBinding,
  requestCrossMachineLanesForMachine,
  retainCrossMachineHydratedSession,
  seedCrossMachineOptimisticSession,
  unionSlotIdForBinding,
  useForeignSettledPagingState,
  useRetainedCrossMachineSlices,
} from "../../state/crossMachineLanes";
import type { SessionWorkGroup } from "../../../shared/workGroups";
import {
  applyHeldWorkGroup,
  createWorkGroupWriter,
  holdWorkGroups,
  keepWorkGroups,
  machineOutsideTab,
  workGroupWriteOrigin,
  type HeldWorkGroup,
  type WorkGroupChanges,
  type WorkGroupWriteOrigin,
  type WorkGroupWriteTarget,
} from "../../state/workGroupWrites";
import { assignSessionWorkGroup } from "./WorkGroupUi";
import { PartialSavedChatsSettleError, editRestingWorkGroup } from "../../state/cloudSavedSessionEdits";
import {
  beginSavedChatRead,
  cloudMachineKeyAtRest,
  currentSavedChatsAccountGeneration,
  hydrateSavedChatRowInUnion,
  machineOnline,
} from "../../state/cloudSavedChatsSync";
import { cloudConnectionMachineKey, savedChatLocation } from "../../state/cloudSavedChats";
import { scoutsByChatId } from "../../state/botsStore";
import { adeCloudAccountProjectId, isAccountAnsweredPin, isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { isNativeSubagentCopy, savedChatsMachineKey, type CloudSavedChatRow } from "../../../shared/cloudSavedChats";
import { isPeerMissingMethodMessage } from "../../../shared/sentry/expectedFailure";
import { lookupSavedCopyForSession } from "../../lib/otherMachineNavigation";
import { isUnsupportedRemoteCommandError } from "../../webclient/adapter/infra/commandCaller";
import {
  isSavedTerminalSession,
  remapTerminalTabs,
  savedTerminalAddress,
  terminalTabSwaps,
  type TerminalRoster,
} from "../../state/cloudSavedTerminals";
import { showToast } from "../app/toast/toastStore";
import { plainErrorText } from "../../lib/plainError";
import { useLaunchesWithoutUpstream } from "../../state/upstreamLanes";
import { cachedGitRemoteIdentity, originUrlForBinding } from "../lanes/laneMachines";
import { useWorkMachineRouter } from "./useWorkMachineRouter";
import { clearChatCompanionUiState } from "../chat/chatCompanionUiState";
import {
  chatLaunchAwaitingHostRowOn,
  chatLaunchBindingKey,
  claimChatLaunchWorkGroupFlush,
  getChatLaunchEntry,
  getChatLaunchPendingWorkGroup,
  noteChatLaunchSourceRead,
  retireChatLaunchBridges,
  setChatLaunchPendingWorkGroup,
  settleChatLaunchWorkGroupFlush,
  useChatLaunchRowSources,
} from "../../state/chatLaunchStore";
import {
  chatLaunchRowId,
  isCliLaunchStandIn,
  mergeChatLaunchRows,
  selectKnownLaunchSessionIds,
  selectProjectChatLaunches,
  selectRosterChatLaunches,
} from "../chat/launch/chatLaunchSynthetic";
import { matchesChatLaunchProjectScope, subscribeChatLaunchClosed } from "../chat/launch/chatLaunchDraftRestore";

type WorkStatusNavigation = "all" | "running" | "awaiting-input" | "ended" | "settled";

const DEFAULT_PROJECT_WORK_STATE: WorkProjectViewState = createDefaultWorkProjectViewState();

const OPTIMISTIC_PTY_SESSION_TTL_MS = 2 * 60 * 1000;
/**
 * How long one list read may hold the refresh. Reads run one at a time and
 * every later refresh queues behind the one in flight, so a read the machine
 * never answers froze the whole list: rows kept their first titles ("Cursor
 * chat", "AI Chat") and "No output" while their chats ran on. Past this the
 * read counts as failed (rows stay), and the next read skips the cache.
 */
const SESSION_LIST_READ_TIMEOUT_MS = 20_000;
/** How long a pin shown before its write lands outranks a read that disagrees. */
const PENDING_PIN_TTL_MS = 15_000;
/** Upper bound on the single snooze-expiry timer (setTimeout overflows past ~24.8 days). */
const SNOOZE_TICK_MAX_DELAY_MS = 10 * 60 * 1000;
const STOPPED_RUNTIME_GUARD_TTL_MS = 12_000;
/**
 * How long an open row this page has not seen yet stays open after the project
 * opens. Another computer's rows arrive after the tab's own list (a connect, a
 * saved chat list), so a reload must not close the chat that was open there.
 */
const UNSEEN_OPEN_ROW_GRACE_MS = 30_000;
const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_LANE_SESSION_ORDER: Record<string, string[]> = {};
const EMPTY_GRID_SETS: WorkGridSet[] = [];

type WorkTabGroupKind = "lane" | "status" | "time";
type WorkTabGroupLane = Pick<LaneSummary, "id" | "name" | "laneType" | "createdAt" | "color">;

function compareSessionsByStartedAtDesc(left: TerminalSessionSummary, right: TerminalSessionSummary): number {
  return new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime();
}

/**
 * Settled rows are ranked by when they settled, not when they started. The list they are
 * partitioned out of is ordered by startedAt, so without this a session you started
 * yesterday and settle right now buries itself under sessions settled long before it.
 * Falls back to last activity, then start, so rows missing settledAt still sort stably.
 */
function settledRank(session: TerminalSessionSummary): number {
  for (const value of [session.settledAt, session.lastActivityAt, session.startedAt]) {
    if (!value) continue;
    const ms = new Date(value).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function compareSessionsBySettledAtDesc(left: TerminalSessionSummary, right: TerminalSessionSummary): number {
  return settledRank(right) - settledRank(left);
}

/**
 * Snoozed rows rank by when they come BACK — the whole point of the group is
 * "what returns first". Rows without a parseable deadline sink to the bottom.
 */
function snoozeWakeRank(session: TerminalSessionSummary): number {
  const ms = session.snoozedUntil ? new Date(session.snoozedUntil).getTime() : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function compareSessionsByWakeAtAsc(left: TerminalSessionSummary, right: TerminalSessionSummary): number {
  return snoozeWakeRank(left) - snoozeWakeRank(right);
}

const LOCAL_SESSION_LIST_LIMIT = 500;
const LOCAL_SETTLED_PAGE_SIZE = 60;

function upsertSessionByStartedAt(
  sessions: readonly TerminalSessionSummary[],
  session: TerminalSessionSummary,
): TerminalSessionSummary[] {
  const existingIndex = sessions.findIndex((entry) => entry.id === session.id);
  if (existingIndex >= 0 && sessions[existingIndex]?.startedAt === session.startedAt) {
    const next = sessions.slice();
    next[existingIndex] = session;
    return next;
  }
  return [session, ...sessions.filter((entry) => entry.id !== session.id)].sort(compareSessionsByStartedAtDesc);
}

/**
 * A terminal row this window showed live that a list read now lists as ended,
 * when this window did not stop it (its own stops are recorded, not read).
 * A live test saw a live, idle Claude CLI read as "Session ended" until a
 * reload, with no exit on its machine; this logs what the read said, beside
 * the brain's `pty.session_projected_detached`.
 */
function logTerminalRowsEndedByListRead(
  previous: ReadonlyMap<string, TerminalSessionSummary>,
  rows: readonly TerminalSessionSummary[],
  pinKey: string,
): void {
  if (previous.size === 0) return;
  for (const row of rows) {
    if (row.status === "running" && row.ptyId) continue;
    const before = previous.get(row.id);
    if (!before || before.status !== "running" || !before.ptyId || isChatToolType(row.toolType)) continue;
    logRendererDebugEvent("work.terminal_row_ended_by_list_read", {
      sessionId: row.id,
      toolType: row.toolType ?? null,
      pinKey,
      previousPtyId: before.ptyId,
      status: row.status,
      ptyId: row.ptyId ?? null,
      runtimeState: row.runtimeState ?? null,
      endedAt: row.endedAt ?? null,
      exitCode: row.exitCode ?? null,
    });
  }
}

function mergePendingOptimisticSession(
  persisted: TerminalSessionSummary,
  optimistic: TerminalSessionSummary,
): { session: TerminalSessionSummary; keepPending: boolean } {
  const optimisticPtyId = optimistic.ptyId?.trim() || null;
  if (!optimisticPtyId) return { session: persisted, keepPending: false };

  if (persisted.status !== "running") {
    return { session: persisted, keepPending: false };
  }

  const persistedPtyId = persisted.ptyId?.trim() || null;
  if (persistedPtyId === optimisticPtyId) {
    return { session: persisted, keepPending: false };
  }

  return {
    session: {
      ...persisted,
      ptyId: optimisticPtyId,
      toolType: persisted.toolType ?? optimistic.toolType,
      runtimeState: persisted.runtimeState ?? optimistic.runtimeState,
    },
    keepPending: true,
  };
}

export type WorkTabGroup = {
  id: string;
  label: string;
  kind: WorkTabGroupKind;
  collapsed: boolean;
  sessionIds: string[];
  sessions: TerminalSessionSummary[];
  /** From Lanes tab; only set for `kind === "lane"`. */
  laneColor: string | null;
};

export type WorkTabGroupModel = {
  groups: WorkTabGroup[];
  sessionIds: string[];
  visibleSessions: TerminalSessionSummary[];
};

function bucketByTime(session: TerminalSessionSummary): "today" | "yesterday" | "older" {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86400000;
  const startedAt = new Date(session.startedAt).getTime();
  if (startedAt >= todayStart) return "today";
  if (startedAt >= yesterdayStart) return "yesterday";
  return "older";
}

/**
 * Snoozed is a partition of the status grouping, not a canonical bucket — it is
 * derived from the snooze columns and pulls the row OUT of whichever status
 * bucket it would otherwise land in, unless the row is asking for you.
 */
type WorkStatusGroupBucket = CanonicalStatusBucket | "snoozed";

function getStatusBucketLabel(bucket: WorkStatusGroupBucket): string {
  if (bucket === "running") return "Running";
  if (bucket === "awaiting-input") return "Your move";
  if (bucket === "snoozed") return "Snoozed";
  if (bucket === "settled") return "Settled";
  return "Ended";
}

/* ──────────────────────────────────────────────────────────────────────────
   The Kanban board's four columns.

   Derived from the SAME filtered buckets the list renders, never re-derived
   from the raw roster: search, the lane filter and the chip filters have to
   mean the same thing in both views, and a second derivation is a second place
   for them to drift.

   The columns are a PARTITION — every filtered session lands in exactly one —
   which is the whole contract the board rests on. Two of them are the plain
   status buckets (Needs you = awaiting-input, Done = ended + settled); the
   interesting pair is Working/Waiting, because "Waiting" is the one column that
   is not a status at all. It answers "this is blocked on something that is not
   you and not the agent" — a snooze, or a PR whose CI is still running or whose
   review has been asked for and not given. So it is assembled FIRST and Working
   is what is left of `runningFiltered` afterwards, which is what makes the
   partition true by construction rather than by two agreeing predicates.
   ────────────────────────────────────────────────────────────────────────── */
/**
 * The board's four columns come from the shared vocabulary (`shared/types/chat`)
 * rather than being respelled here. They were `needs-you` in the renderer and
 * `needs_you` everywhere else, which cost a hand translation at the drop handler
 * and a second validation behind it; one spelling is what keeps the bucket keys,
 * the action's `to`, the chat divider and the CLI reading the same four strings.
 */
export type WorkBoardBuckets = Record<WorkBoardColumn, TerminalSessionSummary[]>;

import type { WorkBoardWaitingReason } from "../../../shared/types/chat";
import { lanePrWaitingReason } from "../../../shared/sessionCanonicalState";
import { hydrateSavedCliInputQueues } from "./cliInputBoxState";
import { useTabCopyPin } from "../../state/repositoryScope";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { isReadStillOwned, useAccountOwnedReadEpoch, useOnAccountOwnedDrop } from "../../state/accountOwnedCaches";
import { useRemoteTargetPhase } from "../../state/projectMachines";
import { noChatMachineError } from "../chat/chatMachinePin";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";

export type { WorkBoardWaitingReason };
export { lanePrWaitingReason };

export type WorkBoardModel = {
  buckets: WorkBoardBuckets;
  /** Only populated for rows in Waiting; the card renders it as "why". */
  waitingReasonBySessionId: Map<string, WorkBoardWaitingReason>;
};

/**
 * The list's status partitions, which `buildWorkBoardModel` then lays into
 * columns. One function so the bound-machine roster and each foreign machine
 * the board unions in file a session the same way.
 */
export function partitionRosterForBoard(
  sessions: readonly TerminalSessionSummary[],
  effectiveFilingBuckets: ReadonlyMap<string, ReturnType<typeof sessionFilingBucket>>,
  nowMs: number,
): {
  runningFiltered: TerminalSessionSummary[];
  awaitingInputFiltered: TerminalSessionSummary[];
  needsYouFiltered: TerminalSessionSummary[];
  restingFiltered: TerminalSessionSummary[];
  endedFiltered: TerminalSessionSummary[];
  settledFiltered: TerminalSessionSummary[];
  snoozedFiltered: TerminalSessionSummary[];
} {
  const running: TerminalSessionSummary[] = [];
  const loud: TerminalSessionSummary[] = [];
  const quiet: TerminalSessionSummary[] = [];
  const ended: TerminalSessionSummary[] = [];
  const settled: TerminalSessionSummary[] = [];
  const snoozed: TerminalSessionSummary[] = [];
  for (const session of sessions) {
    // Snooze is a visibility overlay: it pulls the row OUT of whatever bucket
    // it would otherwise sit in, including Running — but it YIELDS to a raised
    // hand. A needs_you row is filed normally even while snoozed, which
    // keeps "Until I'm asked" honest.
    const phase = sessionCanonicalUiState(canonicalInputFromSummary(session, nowMs)).phase;
    const filingBucket = effectiveFilingBuckets.get(session.id)
      ?? sessionFilingBucket(session, nowMs);
    if (filingBucket === "snoozed") {
      snoozed.push(session);
      continue;
    }
    if (filingBucket === "running") running.push(session);
    else if (filingBucket === "awaiting-input") {
      // Loud (Needs you) rows float to the top of the Your-move section; the
      // two partitions each keep startedAt order, so rows never jitter.
      if (phase === "needs_you") loud.push(session);
      else quiet.push(session);
    } else if (filingBucket === "settled") settled.push(session);
    else ended.push(session);
  }
  return {
    runningFiltered: pinnedFirst(running),
    // The list's "Your move" section keeps both tiers: it is a container, and
    // each card states its own phase. The board splits them, because its
    // first column is a claim rather than a container.
    awaitingInputFiltered: [...pinnedFirst(loud), ...pinnedFirst(quiet)],
    needsYouFiltered: pinnedFirst(loud),
    restingFiltered: pinnedFirst(quiet),
    endedFiltered: pinnedFirst(ended),
    settledFiltered: pinnedFirst(settled.sort(compareSessionsBySettledAtDesc)),
    snoozedFiltered: pinnedFirst(snoozed.sort(compareSessionsByWakeAtAsc)),
  };
}

/**
 * Pinned rows lead their section; both halves keep the order they came in.
 * The pin is the synced `terminal_sessions.pinned` column, so a pin made on
 * one machine or on the phone orders the list everywhere.
 */
export function pinnedFirst<T extends Pick<TerminalSessionSummary, "pinned">>(sessions: T[]): T[] {
  if (!sessions.some((session) => session.pinned)) return sessions;
  return [
    ...sessions.filter((session) => session.pinned),
    ...sessions.filter((session) => !session.pinned),
  ];
}

/**
 * Append each other machine's already-filtered chats onto the bound-machine
 * board. Filing stays per machine so a child cannot pair with another
 * machine's parent, and each machine's PR wait can only park its own rows.
 */
export function appendForeignMachinesToBoard(args: {
  buckets: WorkBoardBuckets;
  waitingReasons: ReadonlyMap<string, WorkBoardWaitingReason>;
  machines: readonly {
    sessions: readonly TerminalSessionSummary[];
    /**
     * That machine's whole roster, unfiltered. Busy parents are read from it so
     * a search that hides a subagent cannot file its parent as Done.
     */
    rosterSessions: readonly TerminalSessionSummary[];
    filingBuckets: ReadonlyMap<string, ReturnType<typeof sessionFilingBucket>>;
    laneWaitingReason: (laneId: string) => WorkBoardWaitingReason | null;
  }[];
  /** Optional combined cross-machine busy-subagent parent set (local + all foreign rosters). */
  busySubagentParentIds?: ReadonlySet<string>;
  nowMs: number;
}): {
  buckets: WorkBoardBuckets;
  waitingReasons: Map<string, WorkBoardWaitingReason>;
} {
  const buckets: WorkBoardBuckets = {
    needs_you: [...args.buckets.needs_you],
    working: [...args.buckets.working],
    waiting: [...args.buckets.waiting],
    done: [...args.buckets.done],
  };
  const waitingReasons = new Map(args.waitingReasons);
  const combinedBusyParents = args.busySubagentParentIds;
  // Promote local resting rows in Done whose subagent is running on another machine.
  if (combinedBusyParents && combinedBusyParents.size > 0) {
    const remainingDone: TerminalSessionSummary[] = [];
    for (const session of buckets.done) {
      if (combinedBusyParents.has(session.id)) {
        const phase = sessionCanonicalUiState(canonicalInputFromSummary(session, args.nowMs)).phase;
        if (phase === "ready" || phase === "idle") {
          buckets.waiting.push(session);
          waitingReasons.set(session.id, "subagent");
          continue;
        }
      }
      remainingDone.push(session);
    }
    buckets.done = remainingDone;
  }
  for (const machine of args.machines) {
    if (machine.sessions.length === 0) continue;
    const partitioned = partitionRosterForBoard(
      machine.sessions,
      machine.filingBuckets,
      args.nowMs,
    );
    const model = buildWorkBoardModel({
      runningFiltered: partitioned.runningFiltered,
      needsYouFiltered: partitioned.needsYouFiltered,
      restingFiltered: partitioned.restingFiltered,
      endedFiltered: partitioned.endedFiltered,
      settledFiltered: partitioned.settledFiltered,
      snoozedFiltered: partitioned.snoozedFiltered,
      laneWaitingReason: machine.laneWaitingReason,
      busySubagentParentIds: combinedBusyParents ?? parentsWithAnyBusySubagents(machine.rosterSessions, args.nowMs),
      nowMs: args.nowMs,
    });
    for (const column of Object.keys(buckets) as WorkBoardColumn[]) {
      buckets[column].push(...model.buckets[column]);
    }
    for (const [sessionId, reason] of model.waitingReasonBySessionId) {
      waitingReasons.set(sessionId, reason);
    }
  }
  // Another machine's pinned chat leads the column too, above this machine's
  // unpinned ones.
  for (const column of Object.keys(buckets) as WorkBoardColumn[]) {
    buckets[column] = pinnedFirst(buckets[column]);
  }
  return { buckets, waitingReasons };
}

export function buildWorkBoardModel(args: {
  runningFiltered: readonly TerminalSessionSummary[];
  /**
   * Only rows whose phase is `needs_you` — a raised hand. NOT the list's whole
   * `awaiting-input` bucket, which also holds `ready` and `idle`.
   *
   * This parameter used to take that bucket, and the board's amber "Needs you"
   * column therefore claimed every finished and idle session was blocked on
   * the user, while the same card's own status dot read emerald "Done". The
   * split is spelled out in the two parameters so a caller cannot hand over
   * the container by accident again.
   */
  needsYouFiltered: readonly TerminalSessionSummary[];
  /** `ready`/`idle`: the agent finished and nothing is asked. Files under Done. */
  restingFiltered: readonly TerminalSessionSummary[];
  endedFiltered: readonly TerminalSessionSummary[];
  settledFiltered: readonly TerminalSessionSummary[];
  snoozedFiltered: readonly TerminalSessionSummary[];
  /** Lane → the PR-derived wait, if any. Injected so the model stays pure. */
  laneWaitingReason: (laneId: string) => WorkBoardWaitingReason | null;
  /**
   * Chats whose subagent is still busy (`parentsWithAnyBusySubagents`), from the
   * unfiltered roster so a search that hides the subagent cannot file its
   * parent as Done.
   */
  busySubagentParentIds?: ReadonlySet<string>;
  /** The clock for the scheduled-wake rule. */
  nowMs?: number;
}): WorkBoardModel {
  const nowMs = args.nowMs ?? Date.now();
  const waitingReasonBySessionId = new Map<string, WorkBoardWaitingReason>();
  const waiting: TerminalSessionSummary[] = [];
  const working: TerminalSessionSummary[] = [];
  const resting: TerminalSessionSummary[] = [];
  // A failed turn is the user's move: it files under Needs you, not Done, like
  // `canonicalBoardColumnForPhase` on the host. The list keeps it in Ended.
  const failed: TerminalSessionSummary[] = [];
  const ended: TerminalSessionSummary[] = [];
  for (const session of args.endedFiltered) {
    const phase = sessionCanonicalUiState(canonicalInputFromSummary(session, nowMs)).phase;
    (phase === "failed" ? failed : ended).push(session);
  }

  for (const session of args.snoozedFiltered) {
    // The host never files a failure as snoozed (`buildRosterItems`), so a
    // snoozed failure stays in Needs you here too, or the counts disagree.
    if (sessionCanonicalUiState(canonicalInputFromSummary(session, nowMs)).phase === "failed") {
      failed.push(session);
      continue;
    }
    waitingReasonBySessionId.set(session.id, "snoozed");
    waiting.push(session);
  }
  // A running row is Working — the same word its own status slot and the list
  // show. A lane PR that is mid-CI or in review no longer parks it in Waiting
  // (the board said "Waiting" while the card said "Working 4m"); the reason
  // rides along as the card's footer note instead.
  for (const session of args.runningFiltered) {
    working.push(session);
    const reason = args.laneWaitingReason(session.laneId);
    if (reason) waitingReasonBySessionId.set(session.id, reason);
  }
  // A finished chat that will start again on its own is not Done yet.
  for (const session of args.restingFiltered) {
    const reason: WorkBoardWaitingReason | null = scheduledWakeState(session.nextWakeAt, nowMs) === "pending"
      ? "scheduled"
      : args.busySubagentParentIds?.has(session.id) ? "subagent" : null;
    if (!reason) {
      resting.push(session);
      continue;
    }
    waitingReasonBySessionId.set(session.id, reason);
    waiting.push(session);
  }

  return {
    buckets: {
      needs_you: pinnedFirst([...args.needsYouFiltered, ...failed]),
      working: pinnedFirst(working),
      waiting: pinnedFirst(waiting),
      // Loudest tier first. Resting rows are live sessions that just finished a
      // turn, so they are the ones worth looking at; ended is a dead process;
      // settled is the quietest, because the user already filed it. A pin
      // outranks all three.
      done: pinnedFirst([...resting, ...ended, ...args.settledFiltered]),
    },
    waitingReasonBySessionId,
  };
}

export function buildWorkTabGroupModel(args: {
  sessions: TerminalSessionSummary[];
  lanes: WorkTabGroupLane[];
  organization: WorkSessionListOrganization;
  collapsedGroupIds: string[];
  laneSessionOrder?: Record<string, string[]>;
  pinnedSessionIds?: string[];
  /** Full-roster filing buckets, when the caller has sessions outside this tab slice. */
  effectiveFilingBuckets?: ReadonlyMap<string, ReturnType<typeof sessionFilingBucket>>;
  /** Injectable clock so snooze expiry stays testable (expiry is derived, never scheduled). */
  nowMs?: number;
}): WorkTabGroupModel {
  const orderedSessions = [...args.sessions].sort(compareSessionsByStartedAtDesc);
  const collapseSet = new Set(args.collapsedGroupIds);
  const pinnedSet = new Set(args.pinnedSessionIds ?? []);
  const laneOrderMap = args.laneSessionOrder ?? {};
  const nowMs = args.nowMs ?? Date.now();
  const effectiveFilingBuckets = args.effectiveFilingBuckets
    ?? effectiveSessionFilingBuckets(args.sessions, nowMs);

  if (args.organization === "by-lane") {
    const laneById = new Map(args.lanes.map((lane) => [lane.id, lane] as const));
    const laneOrder = new Map(sortLanesForTabs(args.lanes).map((lane, index) => [lane.id, index] as const));
    const laneGroups = new Map<string, { id: string; label: string; kind: WorkTabGroupKind; sessions: TerminalSessionSummary[] }>();

    for (const session of orderedSessions) {
      const lane = laneById.get(session.laneId);
      const groupId = `lane:${session.laneId}`;
      const group = laneGroups.get(groupId) ?? {
        id: groupId,
        label: lane ? laneDisplayName(lane) : sessionLaneDisplayName(session),
        kind: "lane" as const,
        sessions: [],
      };
      group.sessions.push(session);
      laneGroups.set(groupId, group);
    }

    const groups = [...laneGroups.values()].sort((left, right) => {
      const leftIdx = laneOrder.get(left.id.slice("lane:".length)) ?? Number.MAX_SAFE_INTEGER;
      const rightIdx = laneOrder.get(right.id.slice("lane:".length)) ?? Number.MAX_SAFE_INTEGER;
      if (leftIdx !== rightIdx) return leftIdx - rightIdx;
      return left.label.localeCompare(right.label);
    });

    const visibleSessions: TerminalSessionSummary[] = [];
    const finalGroups = groups.map((group) => {
      const laneId = group.id.startsWith("lane:") ? group.id.slice("lane:".length) : null;
      const lane = laneId ? laneById.get(laneId) ?? null : null;
      const collapsed = collapseSet.has(group.id);

      const customOrder = laneId ? laneOrderMap[laneId] : undefined;
      let arranged = group.sessions;
      if (customOrder && customOrder.length > 0) {
        const sessionById = new Map(group.sessions.map((s) => [s.id, s] as const));
        const used = new Set<string>();
        const ordered: TerminalSessionSummary[] = [];
        for (const id of customOrder) {
          const s = sessionById.get(id);
          if (s && !used.has(id)) {
            ordered.push(s);
            used.add(id);
          }
        }
        for (const s of group.sessions) {
          if (!used.has(s.id)) ordered.push(s);
        }
        arranged = ordered;
      }
      if (pinnedSet.size > 0) {
        const pinned: TerminalSessionSummary[] = [];
        const others: TerminalSessionSummary[] = [];
        for (const s of arranged) {
          if (pinnedSet.has(s.id)) pinned.push(s);
          else others.push(s);
        }
        arranged = [...pinned, ...others];
      }

      if (!collapsed) visibleSessions.push(...arranged);
      return {
        id: group.id,
        label: group.label,
        kind: group.kind,
        laneColor: group.kind === "lane" ? (lane?.color ?? null) : null,
        collapsed,
        sessionIds: arranged.map((session) => session.id),
        sessions: arranged,
      } satisfies WorkTabGroup;
    });
    return { groups: finalGroups, sessionIds: visibleSessions.map((session) => session.id), visibleSessions };
  }

  if (args.organization === "by-time") {
    const timeOrder: Array<"today" | "yesterday" | "older"> = ["today", "yesterday", "older"];
    const buckets = new Map<"today" | "yesterday" | "older", TerminalSessionSummary[]>();
    for (const session of orderedSessions) {
      const bucket = bucketByTime(session);
      const list = buckets.get(bucket) ?? [];
      list.push(session);
      buckets.set(bucket, list);
    }

    const visibleSessions: TerminalSessionSummary[] = [];
    const groups = timeOrder
      .filter((bucket) => (buckets.get(bucket)?.length ?? 0) > 0)
      .map((bucket) => {
        const sessions = buckets.get(bucket) ?? [];
        const groupId = `time:${bucket}`;
        const collapsed = collapseSet.has(groupId);
        if (!collapsed) visibleSessions.push(...sessions);
        return {
          id: groupId,
          label: bucket === "today" ? "Today" : bucket === "yesterday" ? "Yesterday" : "Older",
          kind: "time" as const,
          laneColor: null,
          collapsed,
          sessionIds: sessions.map((session) => session.id),
          sessions,
        } satisfies WorkTabGroup;
      });

    return { groups, sessionIds: visibleSessions.map((session) => session.id), visibleSessions };
  }

  const statusBuckets = new Map<WorkStatusGroupBucket, TerminalSessionSummary[]>();
  for (const session of orderedSessions) {
    // Snooze is a visibility overlay: it pulls the row out of its normal bucket
    // entirely — the same partitioning the flat sidebar list uses — EXCEPT when
    // the row's canonical phase is needs_you. The overlay yields to a raised
    // hand (`effectiveSessionFilingBuckets`, falling back to
    // `sessionFilingBucket`), which is the only thing that makes
    // "Until I'm asked" true for tracked CLI rows: their needs-input state is
    // derived, so no early-wake event ever fires for them.
    const bucket: WorkStatusGroupBucket = effectiveFilingBuckets.get(session.id)
      ?? sessionFilingBucket(session, nowMs);
    const list = statusBuckets.get(bucket) ?? [];
    list.push(session);
    statusBuckets.set(bucket, list);
  }
  // Same rule as the flat list: the settled group ranks by settle time, not start
  // time, and the snoozed group ranks by when each row wakes.
  statusBuckets.get("settled")?.sort(compareSessionsBySettledAtDesc);
  statusBuckets.get("snoozed")?.sort(compareSessionsByWakeAtAsc);

  const statusOrder: WorkStatusGroupBucket[] = ["running", "awaiting-input", "ended", "snoozed", "settled"];
  const visibleSessions: TerminalSessionSummary[] = [];
  const groups = statusOrder
    .filter((bucket) => (statusBuckets.get(bucket)?.length ?? 0) > 0)
    .map((bucket) => {
      const sessions = statusBuckets.get(bucket) ?? [];
      const groupId = `status:${bucket}`;
      const collapsed = collapseSet.has(groupId);
      if (!collapsed) visibleSessions.push(...sessions);
      return {
        id: groupId,
        label: getStatusBucketLabel(bucket),
        kind: "status" as const,
        laneColor: null,
        collapsed,
        sessionIds: sessions.map((session) => session.id),
        sessions,
      } satisfies WorkTabGroup;
    });

  return { groups, sessionIds: visibleSessions.map((session) => session.id), visibleSessions };
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function reorderLaneSessionIdsForDisplay(args: {
  baseOrder: string[];
  pinnedSessionIds: string[];
  movedSessionId: string;
  targetSessionId: string;
  edge: "before" | "after";
}): string[] | null {
  if (!args.movedSessionId || !args.targetSessionId || args.movedSessionId === args.targetSessionId) {
    return null;
  }
  const pinned = new Set(args.pinnedSessionIds);
  const displayedOrder = [
    ...args.baseOrder.filter((id) => pinned.has(id)),
    ...args.baseOrder.filter((id) => !pinned.has(id)),
  ];
  const fromIndex = displayedOrder.indexOf(args.movedSessionId);
  const targetIndex = displayedOrder.indexOf(args.targetSessionId);
  if (fromIndex < 0 || targetIndex < 0) return null;

  const next = [...displayedOrder];
  const [moved] = next.splice(fromIndex, 1);
  if (!moved) return null;
  const targetAfterRemoval = next.indexOf(args.targetSessionId);
  if (targetAfterRemoval < 0) return null;
  next.splice(args.edge === "after" ? targetAfterRemoval + 1 : targetAfterRemoval, 0, moved);
  return arraysEqual(args.baseOrder, next) ? null : next;
}

function mapUrlStatusFilter(statusParamRaw: string): WorkStatusNavigation | null {
  const statusParam = statusParamRaw.trim().toLowerCase();
  if (!statusParam) return null;
  if (statusParam === "running") return "running";
  if (statusParam === "awaiting-input" || statusParam === "awaiting") return "awaiting-input";
  if (statusParam === "ended") return "ended";
  if (statusParam === "settled") return "settled";
  if (statusParam === "all") return "all";
  if (statusParam === "completed" || statusParam === "failed" || statusParam === "disposed" || statusParam === "detached") return "ended";
  return null;
}

function statusSectionId(status: WorkStatusNavigation): string | null {
  if (status === "running") return "status:running";
  if (status === "awaiting-input") return "status:awaiting";
  if (status === "ended") return "status:ended";
  if (status === "settled") return "status:settled";
  return null;
}

type QueuedRefresh = {
  showLoading: boolean;
  force: boolean;
  deferred: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
  };
};

type PendingOptimisticSession = {
  session: TerminalSessionSummary;
  createdAtMs: number;
};

type StoppedRuntimeSession = {
  ptyId: string;
  endedAt: string;
  expiresAtMs: number;
};

type UseWorkSessionsOptions = {
  active?: boolean;
  scoutOpen?: boolean;
};

// Safety nets only. The list stays live from `sessions.onChanged` (desktop: the
// session service and PTY runtime signals; web: the cr-sqlite invalidation
// stream), agent-chat events and PTY exits. A `limit: 500` list is a heavy read
// — over a relay it is the dominant idle cost of the Work tab — so the timer
// only has to rescue a missed push, not drive the UI.
const LOCAL_RUNNING_SESSION_REFRESH_INTERVAL_MS = 30_000;
const REMOTE_RUNNING_SESSION_REFRESH_INTERVAL_MS = 60_000;

/**
 * Whether a row keeps the safety-net reload above running.
 *
 * A chat's row stays `running` until the chat ends, also while it rests, so
 * "any row running" kept the reload going every 30 s in every project with a
 * chat. A resting chat changes only through pushes this list already takes:
 * a turn start or end, an answer, a rename or a PR watch (agent-chat events),
 * and a settle verdict, a wake or a status note (`sessions.onChanged`). So a
 * chat counts only while its turn runs or waits on the person, or while its
 * background work runs: that work drains with no push this list takes, and
 * the reload is what shows the drain.
 *
 * A chat row the host could not match to its chat (no
 * `activeBackgroundTaskCount`, see `fallbackUnprojectedChatSession`) still
 * counts: its state is a guess until a reload brings the real one. Terminal
 * rows (shells and CLI agents) count while they run, as before.
 */
function sessionKeepsBackstopRefresh(session: TerminalSessionSummary): boolean {
  if (session.status !== "running") return false;
  if (!isChatToolType(session.toolType)) return true;
  if (typeof session.activeBackgroundTaskCount !== "number") return true;
  return session.runtimeState !== "idle" || session.activeBackgroundTaskCount > 0;
}

/**
 * Whether an installation uses the Work Focus view and its Focus grid. Emitted
 * at the two setters every entry point goes through, only when a mode turns
 * on. Coarse and closed: the mode and nothing else, never a lane, chat, count
 * or page. A per-mode 24-hour deduplication key holds this to at most two
 * accepted events per installation per UTC day, inside the existing
 * `ade_feature_used` limits; no ceiling was raised.
 */
function captureWorkFocusMode(mode: "focus" | "focus_grid"): void {
  void window.ade?.analytics?.capture({
    event: "ade_feature_used",
    properties: { feature: "work", action: "focus_mode", outcome: `mode_${mode}`, source: "renderer_route" },
    dedupeKey: `work_focus_mode:${mode}`,
    minimumIntervalMs: 24 * 60 * 60_000,
  }).catch(() => undefined);
}

const SESSION_HYDRATION_TIMEOUT_MS = 15_000;

/** A chat in a group change. `currentGroup`: the group its row shows, when the caller knows it. */
type WorkGroupMember = {
  sessionId: string;
  binding: OpenProjectBinding | null;
  currentGroup?: SessionWorkGroup | null;
};

type WorkGroupChat = Pick<WorkGroupWriteTarget, "sessionId" | "binding">;

/**
 * Sets one group on each chat. Every call names its machine: a change can wait
 * for an earlier one, and the window can show another tab by then.
 */
async function setWorkGroupOnEach(
  origin: WorkGroupWriteOrigin,
  chats: ReadonlyArray<WorkGroupChat>,
  group: SessionWorkGroup | null,
  landed: Map<string, SessionWorkGroup | null>,
): Promise<void> {
  await Promise.all(chats.map(async ({ sessionId, binding }) => {
    if (await assignSessionWorkGroup(sessionId, group, binding ?? origin.binding)) landed.set(sessionId, group);
  }));
}

/**
 * Changes whole groups, with one call for each group on each machine that can
 * have part of it. A chat its machine has in none of these groups stays as it is there: the
 * change that put it here on screen failed, and the person was told.
 */
async function changeWorkGroupsOnMachines(args: {
  origin: WorkGroupWriteOrigin;
  groupIds: ReadonlyArray<string>;
  chats: ReadonlyArray<WorkGroupChat>;
  /** The group each chat's machine has it in. */
  confirmed: WorkGroupChanges;
  landed: Map<string, SessionWorkGroup | null>;
  /** Machines that can have chats of these groups that are not in `chats`. */
  ownerBindings: ReadonlyArray<OpenProjectBinding | null>;
  actionLabel: string;
  errorTitle: string;
  errorFallback: string;
  treatNotFoundAsSuccess?: boolean;
  invoke: (groupId: string, pin: OpenProjectBinding | null) => Promise<boolean>;
  /** What a machine turns one of these groups into. */
  changed: (groupId: string) => SessionWorkGroup | null;
}): Promise<void> {
  const machineKey = (pin: OpenProjectBinding | null) => machineOutsideTab(args.origin, pin)?.key ?? "__local__";
  const machines = new Map<string, OpenProjectBinding | null>();
  for (const pin of [...args.chats.map(({ binding }) => binding), ...args.ownerBindings]) {
    if (!machines.has(machineKey(pin))) machines.set(machineKey(pin), pin);
  }
  if (machines.size === 0) machines.set("__local__", null);
  const reached = args.chats.flatMap(({ sessionId, binding }) => {
    const groupId = args.confirmed.get(sessionId)?.id;
    return groupId && args.groupIds.includes(groupId)
      ? [{ sessionId, groupId, callKey: `${machineKey(binding)}\0${groupId}` }]
      : [];
  });

  let firstError: unknown = null;
  await Promise.all([...machines].flatMap(([key, pin]) => args.groupIds.map(async (groupId) => {
    const callKey = `${key}\0${groupId}`;
    const next = args.changed(groupId);
    const land = (ids?: ReadonlySet<string>) => {
      for (const chat of reached) {
        if (chat.callKey === callKey && (!ids || ids.has(chat.sessionId))) args.landed.set(chat.sessionId, next);
      }
    };
    try {
      const targetPin = pin ?? args.origin.binding;
      const restingIds = reached.filter((chat) => chat.callKey === callKey).map((chat) => chat.sessionId);
      const resting = await editRestingWorkGroup(targetPin, restingIds, next);
      if (resting !== null) {
        if (resting) land();
      } else if (await args.invoke(groupId, targetPin)) {
        land();
      }
    } catch (error) {
      if (error instanceof PartialSavedChatsSettleError) land(new Set(error.changed));
      const message = error instanceof Error ? error.message : String(error ?? "");
      if (/Workstream group ['"][^'"]+['"] was not found\./i.test(message)) {
        if (args.treatNotFoundAsSuccess) {
          land();
          return;
        }
        // No listed chat is in this group on this machine, so not finding it is expected.
        if (!reached.some((chat) => chat.callKey === callKey)) return;
      }
      firstError ??= error;
      console.warn(`[work] ${args.actionLabel} failed on target ${key}:`, error);
    }
  })));
  if (firstError) {
    showToast({
      tone: "error",
      title: args.errorTitle,
      message: plainErrorText(firstError, args.errorFallback),
    });
  }
}

/** Reads other machines' chats again after a change, landed or not. */
function refreshForeignWorkGroups(
  origin: WorkGroupWriteOrigin,
  chats: ReadonlyArray<WorkGroupChat>,
  ownerBindings: ReadonlyArray<OpenProjectBinding | null> = [],
): void {
  const machines = new BindingKeyMap<{ machine: OpenProjectBinding; ids: string[] }>();
  const idsOn = (binding: OpenProjectBinding | null): string[] | null => {
    const machine = machineOutsideTab(origin, binding);
    if (!machine) return null;
    const entry = machines.get(machine.key) ?? { machine, ids: [] };
    machines.set(machine.key, entry);
    return entry.ids;
  };
  for (const { sessionId, binding } of chats) idsOn(binding)?.push(sessionId);
  for (const binding of ownerBindings) idsOn(binding);
  for (const { machine, ids } of machines.values()) refreshCrossMachineSessionsForBinding(machine, ids);
}

/**
 * The sessions this tab's copy runs, as a set that changes only when an id
 * does: the roster is replaced by every poll. A saved copy of another
 * computer's chat is not one of them.
 */
function useOwnSessionIds(rows: readonly TerminalSessionSummary[]): ReadonlySet<string> {
  const held = useRef<ReadonlySet<string>>(new Set());
  return useMemo(() => {
    const next = new Set(rows.filter((row) => row.cloudSavedCopy !== true).map((row) => row.id));
    if (next.size === held.current.size && [...next].every((id) => held.current.has(id))) return held.current;
    held.current = next;
    return next;
  }, [rows]);
}

/** Bounded wait for live foreign probes once a parallel saved-cloud lookup already answered. */
const LIVE_PROBE_PREFERENCE_MS = 4_000;

function isUnsupportedGetSessionError(error: unknown): boolean {
  if (isUnsupportedRemoteCommandError(error)) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return Boolean(message) && isPeerMissingMethodMessage(message);
}

function projectOriginForSavedLookup(pin: OpenProjectBinding | null | undefined): string | null {
  if (!pin) return null;
  const origin = originUrlForBinding(pin);
  if (origin) return cachedGitRemoteIdentity(origin);
  if (isAdeCloudBinding(pin)) {
    const id = adeCloudAccountProjectId(pin.projectId);
    if (id.startsWith("repo:")) return cachedGitRemoteIdentity(id.slice("repo:".length));
  }
  return null;
}

function savedRowMatchesProjectScope(
  row: CloudSavedChatRow,
  scope: { projectOrigin: string | null; projectId: string | null; searchedByProjectOrigin: boolean },
): boolean {
  if (scope.projectOrigin) {
    const rowRepoKey = row.projectKey ? (cachedGitRemoteIdentity(row.projectKey) ?? row.projectKey) : null;
    if (rowRepoKey) return sameRepositoryNow(rowRepoKey, scope.projectOrigin);
    return scope.searchedByProjectOrigin || (scope.projectId != null && row.projectId === scope.projectId);
  }
  return scope.projectId != null && row.projectId === scope.projectId;
}

export function useWorkSessions({ active = true, scoutOpen = false }: UseWorkSessionsOptions = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const appStore = useAppStoreApi();
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const projectStateKey = useAppStore(selectActiveProjectStateKey);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const isRemoteProject = useAppStore((s) => s.projectBinding?.kind === "remote");
  const remoteTargetId = projectBinding?.kind === "remote" ? projectBinding.targetId : null;
  const activeBindingKey = useAppStore((s) => s.projectBinding?.key ?? null);
  // The host roster is the tab copy's roster: its reads and feeds name that
  // copy. No copy: no read, and the list shows its empty state.
  const tabCopyPin = useTabCopyPin();
  const tabCopyPinRef = useRef(tabCopyPin);
  tabCopyPinRef.current = tabCopyPin;
  // The tab's machine dropped and ADE is dialing it again: its last rows stay.
  // Only `redialing` keeps rows: a `held` link still answers calls.
  const tabMachineReconnecting = useRemoteTargetPhase(remoteTargetId) === "redialing";
  const tabMachineReconnectingRef = useRef(tabMachineReconnecting);
  tabMachineReconnectingRef.current = tabMachineReconnecting;
  const tabCopyPinKey = tabCopyPin?.key ?? null;
  const lanes = useAppStore((s) => s.lanes);
  const focusSession = useAppStore((s) => s.focusSession);
  const selectLane = useAppStore((s) => s.selectLane);
  const refreshLanes = useAppStore((s) => s.refreshLanes);
  const workViewByProject = useAppStore((s) => s.workViewByProject);
  const setWorkViewState = useAppStore((s) => s.setWorkViewState);
  const rawCrossMachineSlices = useRetainedCrossMachineSlices();
  // Another machine's rows, with a settle, snooze or wake pressed a moment ago
  // painted on (`sessionLifecycleOptimism`); retired against the raw slices.
  const retainedCrossMachineSlices = useLifecycleDecoratedSlices(rawCrossMachineSlices);
  useEffect(() => {
    for (const machine of rawCrossMachineSlices) reconcileLifecycleRows(machine.sessions);
  }, [rawCrossMachineSlices]);
  const chatLaunchRowSources = useLaunchesWithoutUpstream(useChatLaunchRowSources());
  // A launch pinned to another machine routes its chat there from the first
  // frame, before that machine's slice lists the session. After a launch is done
  // and a list has shown its chat (`bridgeRetired`), the lane can move, so the
  // launch stops deciding.
  const launchPins = useMemo(() => {
    const pins = new Map<string, OpenProjectBinding>();
    for (const { snapshot, binding, bridgeRetired } of chatLaunchRowSources) {
      if (!binding || snapshot.kind === "lane" || sameBindingKey(binding.key, activeBindingKey)) continue;
      if (bridgeRetired && !isChatLaunchPending(snapshot)) continue;
      pins.set(chatLaunchRowId(snapshot), binding);
    }
    return pins.size > 0 ? pins : null;
  }, [activeBindingKey, chatLaunchRowSources]);
  // `hostSessions` is exactly what the active binding's runtime reported (plus
  // the usual optimistic PTY/chat rows); `sessions` below also lists chats whose
  // new-lane launch is still being set up, so they can be opened and grouped
  // before the host has created them.
  const [hostSessions, setHostSessions] = useState<TerminalSessionSummary[]>([]);
  /** The project whose rows `hostSessions` holds (set where they are seeded). */
  const hostSessionsKeyRef = useRef<string | null>(null);
  const hostSessionIds = useOwnSessionIds(hostSessions);
  // Right after a project switch the rows are still the last project's, and
  // none of them is this tab's own.
  const ownSessionIds = hostSessionsKeyRef.current === projectStateKey ? hostSessionIds : null;
  // The router reads bindings only, so it takes the raw slices and does not
  // re-derive for a pending settle or snooze.
  const machineRouter = useWorkMachineRouter(rawCrossMachineSlices, launchPins, ownSessionIds);
  // The app-wide session list covers the tab's own copy. Work also knows
  // about live CLIs on other machines, even with their tabs closed.
  useEffect(() => {
    const unsubscribe = rawCrossMachineSlices.map((machine) => {
      const pin = machine.binding;
      if (!pin || machine.computerGone || pin.key === tabCopyPinKey) return;
      const rows = machine.sessions.filter((row) => machineRouter.pinForSession(row)?.key === pin.key);
      return hydrateSavedCliInputQueues(rows, pin, !machine.online);
    });
    return () => { for (const stop of unsubscribe) stop?.(); };
  }, [machineRouter, rawCrossMachineSlices, tabCopyPinKey]);

  const activeChatLaunchBindingKey = chatLaunchBindingKey(projectBinding);
  const activeChatLaunchBindingKeyRef = useRef(activeChatLaunchBindingKey);
  useEffect(() => {
    activeChatLaunchBindingKeyRef.current = activeChatLaunchBindingKey;
  }, [activeChatLaunchBindingKey]);
  // Bindings of this same project on other machines. A launch pinned to one of
  // them lists here too (that machine's slice does not list its chat yet); a
  // launch of any other project never ghosts into this roster.
  const crossMachineBindingKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const machine of retainedCrossMachineSlices) {
      if (machine.binding) keys.add(chatLaunchBindingKey(machine.binding));
    }
    return keys;
  }, [retainedCrossMachineSlices]);
  // The project's own CLI launches: the driver reads each one's terminal row
  // as soon as it starts (`useChatLaunchCliDriver`).
  const projectCliLaunchIds = useMemo(() => new Set(
    selectProjectChatLaunches(chatLaunchRowSources, activeChatLaunchBindingKey, crossMachineBindingKeys)
      .filter(({ snapshot }) => snapshot.kind === "cli")
      .map(({ snapshot }) => snapshot.launchId),
  ), [activeChatLaunchBindingKey, chatLaunchRowSources, crossMachineBindingKeys]);
  /**
   * Session ids owned by a live launch on this project — listed or not (see
   * `selectKnownLaunchSessionIds`). The prune below keeps these valid so the
   * hand-off from a launch's synthetic row to the host's own row never drops the
   * open tab and moves the active chat (the random jump after auto-create setup).
   */
  const knownLaunchSessionIds = useMemo(
    () => selectKnownLaunchSessionIds(chatLaunchRowSources, activeChatLaunchBindingKey, crossMachineBindingKeys),
    [activeChatLaunchBindingKey, chatLaunchRowSources, crossMachineBindingKeys],
  );
  // A started chat's row bridges until the reads or the roster end it (`selectRosterChatLaunches`,
  // `noteChatLaunchSourceRead`). No timer runs for it: nothing re-checks a bridge on a clock.
  // The real chat rows this roster has listed: the host's own, and a machine
  // slice's whose machine also lists its lane (`buildCrossMachineLaneRows`
  // renders nothing without one). A launch row yields to these wherever they
  // appear — this roster or the slice that owns a launch pinned to another
  // machine — and seeing one retires that launch's bridge for good.
  const listedChatSessionIds = useMemo(() => {
    const ids = new Set<string>(hostSessions.map((session) => session.id));
    for (const machine of retainedCrossMachineSlices) {
      const laneIds = new Set(machine.lanes.map((lane) => lane.id));
      for (const session of machine.sessions) {
        if (laneIds.has(session.laneId)) ids.add(session.id);
      }
    }
    return ids;
  }, [hostSessions, retainedCrossMachineSlices]);
  // A settle, snooze or wake pressed a moment ago shows on its row before the
  // host's re-read lands (`sessionLifecycleOptimism`). Retired against the raw
  // host rows once they are committed.
  const decorateLifecycle = useLifecycleRowDecorator();
  useEffect(() => {
    reconcileLifecycleRows(hostSessions);
  }, [hostSessions]);
  const sessions = useMemo(() => {
    const launches = selectRosterChatLaunches(
      chatLaunchRowSources,
      activeChatLaunchBindingKey,
      crossMachineBindingKeys,
    );
    const shownHostSessions = decorateLifecycle.rows(hostSessions);
    if (launches.length === 0) return shownHostSessions;
    return mergeChatLaunchRows(shownHostSessions, launches, listedChatSessionIds);
  }, [
    activeChatLaunchBindingKey,
    chatLaunchRowSources,
    crossMachineBindingKeys,
    decorateLifecycle,
    hostSessions,
    listedChatSessionIds,
  ]);

  // A launch pinned to another machine lands its chat in that machine's slice,
  // which the union re-reads only on its own tick. Ask for that machine as soon
  // as the agent starts — once per launch — so the chat lands on the next
  // coalesced read instead of up to one tick later.
  const foreignLaunchRefreshRequestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const { snapshot, binding, bindingKey, pendingEndedAtMs } of chatLaunchRowSources) {
      if (pendingEndedAtMs == null || snapshot.phase === "cancelled") continue;
      // A launch listed in this tab whose project was copied to another computer runs there.
      const hostKey = snapshot.cloud ? bindingKey : binding ? chatLaunchBindingKey(binding) : null;
      if (!binding || !hostKey || hostKey === activeChatLaunchBindingKey || !crossMachineBindingKeys.has(hostKey)) continue;
      if (foreignLaunchRefreshRequestedRef.current.has(snapshot.launchId)) continue;
      foreignLaunchRefreshRequestedRef.current.add(snapshot.launchId);
      requestCrossMachineLanesForMachine(unionSlotIdForBinding(binding));
    }
  }, [activeChatLaunchBindingKey, chatLaunchRowSources, crossMachineBindingKeys]);
  // Once the roster has listed a launch's real chat, its stand-in never bridges
  // again: a chat deleted or archived after that must not come back as a running
  // row (`chatLaunchAwaitsHostRow`). An empty batch writes nothing.
  useEffect(() => {
    const listed: string[] = [];
    for (const { snapshot, bridgeRetired } of chatLaunchRowSources) {
      if (!bridgeRetired && snapshot.sessionId && listedChatSessionIds.has(snapshot.sessionId)) {
        listed.push(snapshot.launchId);
      }
    }
    retireChatLaunchBridges(listed);
  }, [chatLaunchRowSources, listedChatSessionIds]);
  const [loading, setLoading] = useState(false);
  const [firstLoadRetrying, setFirstLoadRetrying] = useState(false);
  const [firstLoadFailure, setFirstLoadFailure] = useState<FirstLoadFailureStatus | null>(null);
  const retryFirstLoadRef = useRef<(() => void) | null>(null);
  const retryFirstLoad = useCallback(() => {
    retryFirstLoadRef.current?.();
  }, []);
  /** Bumped when the soonest snooze deadline lapses so the partition re-derives. */
  const [snoozeEpoch, setSnoozeEpoch] = useState(0);
  const [closingPtyIds, setClosingPtyIds] = useState<Set<string>>(new Set());
  const [hydratingSessionIds, setHydratingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const sessionsRef = useRef<TerminalSessionSummary[]>([]);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef<QueuedRefresh | null>(null);
  const pendingOptimisticSessionsRef = useRef<Map<string, PendingOptimisticSession>>(new Map());
  /** Local sessions fetched on demand (older than the active settled page), LRU-capped. */
  const hydratedLocalSessionsRef = useRef<Map<string, TerminalSessionSummary>>(new Map());
  /** Retained hydrated IDs queued for authoritative revalidation after Work returns from hidden. */
  const pendingHydratedRevalidationIdsRef = useRef<Set<string>>(new Set());
  /** Cooldown stamps for background verification of missing retained local rows. */
  const retainedLocalVerifyAtMsRef = useRef<Map<string, number>>(new Map());
  /** History explicitly loaded while this Work list is visible. */
  const olderLocalRowsRef = useRef<Map<string, TerminalSessionSummary>>(new Map());
  const localSettledPagingEpochRef = useRef(0);
  const localSettledCursorRef = useRef<SettledSessionCursor | null>(null);
  // Undefined uses the compact settled cursor. A saturated page needs a
  // separate walk of all history, starting at null (the newest creation).
  const historyBeforeRef = useRef<WorkHistoryCursor | null | undefined>(undefined);
  const historyUnsupportedRef = useRef(false);
  // Capture authoritative changes while a page is in flight, including
  // removals before React commits the new list. A metadata change alone
  // must never disqualify a row whose cursor we are about to pass.
  const historyRequestRef = useRef<Map<string, TerminalSessionSummary | null> | null>(null);
  const updateRetainedRow = useCallback((id: string, fresh: TerminalSessionSummary | null) => {
    historyRequestRef.current?.set(id, fresh);
    const retained = olderLocalRowsRef.current;
    if (!fresh) retained.delete(id);
    else if (retained.has(id)) retained.set(id, fresh);
  }, []);
  const localSettledExhaustedRef = useRef(false);
  const [hasMoreLocalSettled, setHasMoreLocalSettled] = useState(false);
  const [loadingMoreLocalSettled, setLoadingMoreLocalSettled] = useState(false);
  const foreignSettledPaging = useForeignSettledPagingState();
  /** Deduplicated in-flight on-demand `sessions.get` hydrations, keyed by session id. */
  const inFlightHydrationRef = useRef<Map<string, Promise<TerminalSessionSummary | null>>>(new Map());
  const inFlightHydrationCancelsRef = useRef<Set<() => void>>(new Set());
  const clearInFlightHydrations = useCallback(() => {
    for (const cancel of inFlightHydrationCancelsRef.current) {
      cancel();
    }
    inFlightHydrationCancelsRef.current.clear();
    inFlightHydrationRef.current.clear();
  }, []);
  /** Per-session invalidation generation bumped on delete/remove/change so stale `sessions.get` reads never resurrect deleted rows. */
  const sessionHydrationGenRef = useRef<Map<string, number>>(new Map());
  const bumpSessionHydrationGen = useCallback((sessionId: string): number => {
    const next = (sessionHydrationGenRef.current.get(sessionId) ?? 0) + 1;
    sessionHydrationGenRef.current.set(sessionId, next);
    return next;
  }, []);
  /** Tracks which `(projectStateKey, sessionId)` URL deeplinks already attempted on-demand hydration. */
  const attemptedUrlHydrationKeyRef = useRef<string | null>(null);
  // The `?sessionId=` whose chat lives on another page, which is opening.
  const redirectedUrlSessionIdRef = useRef<string | null>(null);
  // When this page first saw a call link's address. The call's 20 s run from
  // here, not from when a slow list finally shows the chat.
  const callLinkSeenRef = useRef<{ key: string; at: number } | null>(null);
  const stoppedRuntimeSessionsRef = useRef<Map<string, StoppedRuntimeSession>>(new Map());
  // Pins shown before the owning machine confirms them. A read that started
  // before the write must not flip the row back.
  const pendingPinsRef = useRef<Map<string, { pinned: boolean; expiresAtMs: number }>>(new Map());
  const pinWritesRef = useRef(new Map<string, { confirmed: { pinned: boolean }; done: Promise<void> }>());
  // Workstream Group assignments/ungroups/dissolves shown before the owning
  // machine confirms them (`workGroupWriter`).
  const pendingWorkGroupsRef = useRef<Map<string, HeldWorkGroup>>(new Map());
  // A pin that differs from the active binding used to mean "stale detached
  // launch", so its updates were dropped. Under per-chat runtime routing that
  // is the normal, correct state for every chat whose lane lives on another
  // machine — the whole point is that those chats stream without rebinding the
  // tab. The question is no longer "is this the active binding?" but "is this
  // binding still open?", so updates for a foreign chat are applied and only a
  // pin for a closed project is discarded.
  const canMutatePinnedProjectUi = useCallback(
    (pin: WorkPtyLaunchArgs["pin"] | undefined) => machineRouter.isLivePin(pin),
    [machineRouter],
  );
  const hasRunningSessionsRef = useRef(false);
  /** The last list read timed out (`SESSION_LIST_READ_TIMEOUT_MS`): the next one skips the cache. */
  const listReadTimedOutRef = useRef(false);
  /** Bumped on single-row patches/deletes so an older in-flight `sessions.list` cannot overwrite newer row state. */
  const hostSessionMutationRevRef = useRef(0);
  const backgroundRefreshTimerRef = useRef<number | null>(null);
  const pendingHiddenSessionRefreshRef = useRef(false);
  const appliedQuerySessionIdRef = useRef<string | null>(null);
  /** Web-only: exact query string of a pending `?sessionId=` URL superseded by explicit New/prompt typing; cleared as soon as the URL changes or clears. */
  const supersededUrlSearchRef = useRef<string | null>(null);
  const appliedUrlFilterKeyRef = useRef<string | null>(null);
  const partiallyAppliedUrlFilterKeyRef = useRef<string | null>(null);
  const hasLoadedOnceRef = useRef(false);
  /** True only after `refresh` has applied sessions for the active project (not cache-only). */
  const hasAuthoritativeSessionsRef = useRef(false);
  /** Blocks mirror/prune while `sessions` still reflects the previous project after `projectRoot` changes. */
  const pendingProjectSwitchRef = useRef<string | null>(null);
  const projectRootRef = useRef<string | null>(projectRoot);
  // The project the rows belong to by its state key: the binding key on a tab
  // on another machine, so two copies of one repository never share rows.
  const projectStateKeyRef = useRef<string | null>(projectStateKey);
  const laneRecoveryRefreshKeyRef = useRef<string | null>(null);
  const isWorkRoute = active && (location.pathname === "/work" || location.pathname.startsWith("/work/"));
  // Read by a request that answers later (`hiddenChatRedirect`).
  const shownRef = useRef(active);
  const timesShownRef = useRef(0);
  if (active && !shownRef.current) timesShownRef.current += 1;
  shownRef.current = active;
  const locationRef = useRef(location);
  locationRef.current = location;
  // Held under CTO or History, the list is on screen in the sidebar even though
  // Work is not.
  const sidebarHeld = useProjectSidebarHeld();
  // These reads go to whichever project the window shows, so a parked tab that
  // kept loading would fill itself with the visible project's chats.
  const isVisibleProject = useRootAppStore((s) => selectActiveProjectStateKey(s) === projectStateKey);
  // The list is on screen: on Work, or held in the sidebar. It follows the
  // tab's changes in both, or a chat the CTO starts stays out of it.
  const listShown = isWorkRoute || (sidebarHeld && isVisibleProject);

  useEffect(() => {
    projectRootRef.current = projectRoot;
  }, [projectRoot]);
  useEffect(() => {
    projectStateKeyRef.current = projectStateKey;
  }, [projectStateKey]);

  /**
   * A `?laneId=`/`?status=` deeplink retargets the view for one navigation. It
   * must not be written to the persisted view state: now that grouping and
   * collapse survive tab switches, persisting it would mean a single
   * notification tap permanently replaced the grouping the user chose. Held as
   * a transient layer over the persisted state instead, dropped as soon as the
   * user touches the view themselves or leaves Work.
   */
  const [deeplinkViewOverride, setDeeplinkViewOverride] = useState<{
    laneFilter: string | null;
    sessionListOrganization: WorkSessionListOrganization | null;
    expandSectionId: string | null;
    workViewMode?: "list" | null;
    workFocusGrid?: false | null;
  } | null>(null);

  const projectViewState = useMemo(() => {
    const persisted = projectStateKey
      ? workViewByProject[projectStateKey] ?? DEFAULT_PROJECT_WORK_STATE
      : DEFAULT_PROJECT_WORK_STATE;
    if (!deeplinkViewOverride) return persisted;
    return {
      ...persisted,
      laneFilter: deeplinkViewOverride.laneFilter ?? persisted.laneFilter,
      sessionListOrganization:
        deeplinkViewOverride.sessionListOrganization ?? persisted.sessionListOrganization,
      workViewMode: deeplinkViewOverride.workViewMode ?? persisted.workViewMode,
      workFocusGrid:
        deeplinkViewOverride.workFocusGrid === false ? false : persisted.workFocusGrid,
      workCollapsedSectionIds: deeplinkViewOverride.expandSectionId
        ? [
          ...(persisted.workCollapsedSectionIds ?? []).filter(
            (sectionId) => sectionId !== deeplinkViewOverride.expandSectionId,
          ),
          // The quiet shelves (`status:snoozed` / `status:settled`) default to
          // COLLAPSED, so dropping their id is not enough to open one — absence
          // is their closed state. They read an explicit `shelf-open:` marker
          // instead (see `quietShelfOpenMarker` in SessionListPane), which this
          // transient layer supplies for the navigation. Harmless for every
          // other section: nothing consults a marker they do not use.
          `shelf-open:${deeplinkViewOverride.expandSectionId}`,
        ]
        : persisted.workCollapsedSectionIds,
    };
  }, [deeplinkViewOverride, projectStateKey, workViewByProject]);

  // Set by the undo of a press-open (`selectionRestorer`): the row that the
  // press opened, and the seen stamps of the two rows as they were before it.
  // The press stamped the row it left, and the undo is about to leave the
  // pressed row; neither was a visit.
  const undonePressSeenRef = useRef<{
    pressedId: string;
    seenBefore: Record<string, string | undefined>;
  } | null>(null);
  // The selection as last rendered, kept by the seen-stamp layout effect below.
  const lastSelectionRef = useRef<{ projectStateKey: string | null; sessionId: string | null }>({
    projectStateKey: null,
    sessionId: null,
  });
  // A selection write that already stamped the row it left (see the seen-stamp
  // layout effect below), so the effect does not write a second time.
  const leaveStampedInWriteRef = useRef<{
    projectStateKey: string;
    leftId: string;
    selectedId: string | null;
  } | null>(null);

  const setProjectViewState = useCallback(
    (
      next:
        | Partial<WorkProjectViewState>
        | ((prev: WorkProjectViewState) => WorkProjectViewState),
    ) => {
      if (!projectStateKey) return;
      if (typeof next !== "function" && !("selectedItemId" in next)) {
        setWorkViewState(projectStateKey, next);
        return;
      }
      setWorkViewState(projectStateKey, (prev) => {
        const updated = typeof next === "function" ? next(prev) : { ...prev, ...next };
        // Leaving a row stamps it seen. Doing it in the selection's own write
        // saves the layout effect's second write, which rendered the whole
        // Work page and chat pane again before paint on every switch.
        // Only the row on screen is being left: a write that moves a project's
        // stored selection before it ever rendered (restoring the selection
        // after a project switch) leaves nothing.
        const leftId = prev.selectedItemId;
        const shown = lastSelectionRef.current;
        if (
          !leftId
          || updated.selectedItemId === leftId
          || shown.projectStateKey !== projectStateKey
          || shown.sessionId !== leftId
          || undonePressSeenRef.current?.pressedId === leftId
        ) {
          return updated;
        }
        leaveStampedInWriteRef.current = { projectStateKey, leftId, selectedId: updated.selectedItemId };
        return {
          ...updated,
          workSeenAtBySessionId: stampWorkSeenAt(updated.workSeenAtBySessionId ?? {}, [leftId], new Date().toISOString()),
        };
      });
    },
    [projectStateKey, setWorkViewState],
  );

  const workSelectionRepoKey = cachedGitRemoteIdentity(originUrlForBinding(projectBinding));
  const lastWorkSelectionRef = useRef<{
    projectStateKey: string | null;
    repoKey: string | null;
    activeItemId: string | null;
    selectedItemId: string | null;
    openItemIds: string[];
    workSidebarOpen: boolean;
    workSidebarTool: WorkProjectViewState["workSidebarTool"];
    workSidebarOpenTools: WorkProjectViewState["workSidebarOpenTools"];
  }>({
    projectStateKey: null,
    repoKey: null,
    activeItemId: null,
    selectedItemId: null,
    openItemIds: [],
    workSidebarOpen: false,
    workSidebarTool: null,
    workSidebarOpenTools: [],
  });
  useLayoutEffect(() => {
    const previous = lastWorkSelectionRef.current;
    const keyChanged = previous.projectStateKey !== projectStateKey;
    const sameRepo = previous.repoKey != null
      && workSelectionRepoKey != null
      && (previous.repoKey === workSelectionRepoKey || sameRepositoryNow(previous.repoKey, workSelectionRepoKey));
    const selectionDrifted = previous.activeItemId !== projectViewState.activeItemId
      || previous.selectedItemId !== projectViewState.selectedItemId
      || previous.workSidebarOpen !== projectViewState.workSidebarOpen
      || previous.workSidebarTool !== projectViewState.workSidebarTool;
    if (
      keyChanged
      && sameRepo
      && previous.activeItemId
      && selectionDrifted
    ) {
      setProjectViewState({
        activeItemId: previous.activeItemId,
        selectedItemId: previous.selectedItemId ?? previous.activeItemId,
        openItemIds: Array.from(new Set([
          ...projectViewState.openItemIds,
          ...previous.openItemIds,
          previous.activeItemId,
        ])),
        workSidebarOpen: previous.workSidebarOpen,
        workSidebarTool: previous.workSidebarTool,
        workSidebarOpenTools: [...previous.workSidebarOpenTools],
      });
      lastWorkSelectionRef.current = {
        ...previous,
        projectStateKey: projectStateKey ?? null,
        repoKey: workSelectionRepoKey,
      };
    } else {
      lastWorkSelectionRef.current = {
        projectStateKey: projectStateKey ?? null,
        repoKey: workSelectionRepoKey,
        activeItemId: projectViewState.activeItemId,
        selectedItemId: projectViewState.selectedItemId,
        openItemIds: [...projectViewState.openItemIds],
        workSidebarOpen: projectViewState.workSidebarOpen,
        workSidebarTool: projectViewState.workSidebarTool,
        workSidebarOpenTools: [...(projectViewState.workSidebarOpenTools ?? [])],
      };
    }
  }, [
    projectStateKey,
    projectViewState.activeItemId,
    projectViewState.openItemIds,
    projectViewState.selectedItemId,
    projectViewState.workSidebarOpen,
    projectViewState.workSidebarOpenTools,
    projectViewState.workSidebarTool,
    setProjectViewState,
    workSelectionRepoKey,
  ]);

  /**
   * Re-asserts the user's own view over a deeplink's temporary framing. Called
   * from the setters for the fields the override shadows — not from every
   * `setProjectViewState`, since opening a tab or focusing a session writes
   * unrelated fields and must not cancel the navigation the user just followed.
   */
  const clearDeeplinkViewOverride = useCallback(() => {
    setDeeplinkViewOverride((prev) => (prev ? null : prev));
  }, []);

  // Leaving Work ends the deeplink's navigation context.
  useEffect(() => {
    if (!isWorkRoute) setDeeplinkViewOverride(null);
  }, [isWorkRoute]);

  const openItemIds = projectViewState.openItemIds;
  const activeItemId = projectViewState.activeItemId;
  const selectedSessionId = projectViewState.selectedItemId;
  const draftKind = projectViewState.draftKind;
  const draftLaneId = projectViewState.draftLaneId;
  const draftMachineId = projectViewState.draftMachineId;
  const filterLaneId = projectViewState.laneFilter;
  const q = projectViewState.search;
  const sessionListOrganization: WorkSessionListOrganization =
    projectViewState.sessionListOrganization ?? "by-lane";
  const workViewMode: WorkViewMode = projectViewState.workViewMode ?? "list";
  const workCollapsedLaneIds = projectViewState.workCollapsedLaneIds ?? EMPTY_STRING_ARRAY;
  const workCollapsedTabGroupIds = projectViewState.workCollapsedTabGroupIds ?? EMPTY_STRING_ARRAY;
  const workCollapsedSectionIds = projectViewState.workCollapsedSectionIds ?? EMPTY_STRING_ARRAY;
  const workSidebarOpen = projectViewState.workSidebarOpen ?? false;
  const workSidebarWidthPct = projectViewState.workSidebarWidthPct ?? 36;
  const laneSessionOrder = projectViewState.laneSessionOrder ?? EMPTY_LANE_SESSION_ORDER;
  // Local pins from before pins synced. Read only to migrate them once.
  const legacyPinnedSessionIds = projectViewState.pinnedSessionIds ?? EMPTY_STRING_ARRAY;
  const workPinnedLaneIds = projectViewState.workPinnedLaneIds ?? EMPTY_STRING_ARRAY;
  const workLaneSortMode = projectViewState.workLaneSortMode ?? "created";
  const workLaneOrder = projectViewState.workLaneOrder ?? EMPTY_STRING_ARRAY;
  const workSessionFilters = projectViewState.workSessionFilters ?? EMPTY_WORK_SESSION_FILTERS;
  const workFoldBusyLanes = projectViewState.workFoldBusyLanes;
  const workFocusGrid = projectViewState.workFocusGrid === true;
  // Derive filing and filtered lists from the same optimistic view. The
  // indexes used for host reads and mutations keep the actual machine rows.
  const withSendStarts = useWorkSendStarts(
    workFoldBusyLanes && sessionListOrganization === "by-lane",
    workFocusGrid && !scoutOpen && isWorkRoute,
  );
  const listSessions = useMemo(() => withSendStarts(sessions), [sessions, withSendStarts]);
  const workSeenAtBySessionId = projectViewState.workSeenAtBySessionId ?? EMPTY_WORK_SEEN_AT;
  // This index is intentionally active-binding-only: local lane selection,
  // refresh cadence, and optimistic writes must never target a foreign slice.
  const localSessionsById = useMemo(() => {
    const map = new Map<string, TerminalSessionSummary>();
    for (const session of sessions) map.set(session.id, session);
    return map;
  }, [sessions]);
  const crossMachineSessionsById = useMemo(() => {
    const map = new Map<string, TerminalSessionSummary>();
    for (const machine of retainedCrossMachineSlices) {
      for (const session of machine.sessions) {
        if (!map.has(session.id)) map.set(session.id, session);
      }
    }
    return map;
  }, [retainedCrossMachineSlices]);
  const sessionsById = useMemo(() => {
    const map = new Map(localSessionsById);
    for (const [sessionId, session] of crossMachineSessionsById) {
      const local = map.get(sessionId);
      // A launching CLI's stand-in yields to its real row, live or already ended, also before that machine lists the lane.
      const launch = getChatLaunchEntry(sessionId)?.snapshot;
      if (!local || (isCliLaunchStandIn(local, launch) && !isCliLaunchStandIn(session, launch))) map.set(sessionId, session);
    }
    return map;
  }, [crossMachineSessionsById, localSessionsById]);
  // Resolve filing against the complete Work roster, including foreign rows
  // kept open in this tab. An attached shell must follow its settled chat even
  // when either row belongs to a different machine.
  const allKnownSessions = useMemo(
    () => withSendStarts([...sessionsById.values()]),
    [sessionsById, withSendStarts],
  );
  const filingNowMs = useMemo(() => {
    // The epoch is a deadline tick; reading it makes this clock refresh when a
    // snooze expires even if the roster array retains its identity. Reading
    // `listShown` also refreshes it when Work or the held sidebar becomes
    // visible after a deadline elapsed while parked off-route (the timer is
    // intentionally disabled while hidden). Reading the roster refreshes it
    // when a row arrives after its wake turned overdue, because the timer never
    // fires for a deadline that has already passed.
    void snoozeEpoch;
    void listShown;
    void allKnownSessions;
    return Date.now();
  }, [allKnownSessions, listShown, snoozeEpoch]);
  const optimisticLeadMembershipVersion = useOptimisticLeadMembershipVersion();
  const prevEffectiveFilingBucketsRef = useRef<Map<string, ReturnType<typeof sessionFilingBucket>> | null>(null);
  const effectiveFilingBuckets = useMemo(() => {
    void optimisticLeadMembershipVersion;
    const next = effectiveSessionFilingBuckets(allKnownSessions, filingNowMs, isEffectiveLeadSession);
    const prev = prevEffectiveFilingBucketsRef.current;
    if (prev && prev.size === next.size) {
      let identical = true;
      for (const [id, bucket] of next) {
        if (prev.get(id) !== bucket) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    prevEffectiveFilingBucketsRef.current = next;
    return next;
  }, [allKnownSessions, filingNowMs, optimisticLeadMembershipVersion]);
  const sessionsByIdRef = useRef(sessionsById);
  useLayoutEffect(() => {
    sessionsByIdRef.current = sessionsById;
  }, [sessionsById]);
  const missingSessionLaneIdsSignature = useMemo(() => {
    // Lane recovery refreshes only the active binding's lane service; foreign
    // rows are reconciled by their owning machine slice instead.
    if (hostSessions.length === 0) return "";
    const knownLaneIds = new Set(lanes.map((lane) => lane.id));
    const missingLaneIds = new Set<string>();
    for (const session of hostSessions) {
      const laneId = session.laneId?.trim();
      if (!laneId || knownLaneIds.has(laneId)) continue;
      missingLaneIds.add(laneId);
    }
    return Array.from(missingLaneIds).sort().join("\0");
  }, [hostSessions, lanes]);

  const selectLaneForActiveTab = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) return;
      const session = localSessionsById.get(sessionId);
      if (!session) return;
      selectLane(session.laneId);
    },
    [localSessionsById, selectLane],
  );

  /** Ids of pinned rows across the whole roster, read from the synced column. */
  const pinnedSessionIdsKey = useMemo(() => {
    const ids: string[] = [];
    for (const session of sessionsById.values()) if (session.pinned) ids.push(session.id);
    return ids.sort().join("\n");
  }, [sessionsById]);
  const pinnedSessionIds = useMemo(
    () => (pinnedSessionIdsKey ? pinnedSessionIdsKey.split("\n") : EMPTY_STRING_ARRAY),
    [pinnedSessionIdsKey],
  );

  const openSessions = useMemo(() => {
    return openItemIds
      .map((id) => sessionsById.get(id))
      .filter((session): session is TerminalSessionSummary => session != null);
  }, [openItemIds, sessionsById]);

  useEffect(() => {
    if (!isWorkRoute) return;
    selectLaneForActiveTab(activeItemId);
  }, [activeItemId, isWorkRoute, selectLaneForActiveTab]);

  const tabGroupModel = useMemo(
    () => buildWorkTabGroupModel({
      sessions: openSessions,
      lanes,
      organization: sessionListOrganization,
      collapsedGroupIds: workCollapsedTabGroupIds,
      laneSessionOrder,
      pinnedSessionIds,
      effectiveFilingBuckets,
    }),
    [effectiveFilingBuckets, lanes, openSessions, sessionListOrganization, workCollapsedTabGroupIds, laneSessionOrder, pinnedSessionIds],
  );

  const visibleSessions = openSessions;

  const tabVisibleSessionIds = tabGroupModel.sessionIds;

  const gridSets = projectViewState.gridSets ?? EMPTY_GRID_SETS;
  const setGridSets = useCallback(
    (next: WorkGridSet[] | ((prev: WorkGridSet[]) => WorkGridSet[])) => {
      setProjectViewState((prev) => ({
        ...prev,
        gridSets: typeof next === "function" ? next(prev.gridSets ?? []) : next,
      }));
    },
    [setProjectViewState],
  );

  const showDraftKind = useCallback(
    (nextKind: WorkDraftKind, options?: { automatic?: boolean }) => {
      if (options?.automatic && isWebClientMode()) {
        // Automatic CLI fallback is not deliberate user input: switch draft kind
        // without releasing boot-priority draft reads or clearing a loading session.
        setProjectViewState((prev) => (prev.draftKind === nextKind ? prev : { ...prev, draftKind: nextKind }));
        return;
      }
      // A send still on its way from the new-chat box must not open its chat
      // over the draft asked for now (`launchMayOpenItsSession`).
      if (scoutOpen) navigate("/work");
      noteNewDraftRequested(projectStateKey);
      if (isWebClientMode()) {
        const pendingSessionParam = isWorkRoute ? (searchParams.get("sessionId") ?? "").trim() : "";
        if (pendingSessionParam) {
          const currentSearch = searchParams.toString();
          supersededUrlSearchRef.current = currentSearch;
          const nextParams = new URLSearchParams(searchParams);
          for (const key of ["laneId", "lane", "status", "sessionId", "event", "offset", "call", LAUNCH_URL_OPEN_PARAM]) {
            nextParams.delete(key);
          }
          const nextSearch = nextParams.toString();
          if (currentSearch !== nextSearch) {
            navigate(
              `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash ?? ""}`,
              { replace: true },
            );
          }
        }
        noteWorkDraftVisible({ deliberate: true });
      }
      setProjectViewState((prev) => ({
        ...prev,
        ...(scoutOpen ? { workViewMode: "list", workFocusGrid: false } : {}),
        draftKind: nextKind,
        activeItemId: null,
        selectedItemId: null,
        // New chat has no Tools toggle; a leftover pane from the previous
        // session would sit on an empty draft and look like a second routing
        // mode. Close it with the session, silently.
        workSidebarOpen: false,
      }));
    },
    [isWorkRoute, location.hash, location.pathname, navigate, projectStateKey, scoutOpen, searchParams, setProjectViewState],
  );

  const setDraftLaneId = useCallback(
    (laneId: string) => {
      const normalizedLaneId = laneId.trim();
      setProjectViewState({ draftLaneId: normalizedLaneId || null });
      // Deliberately NOT `selectLane` here. Lane ids are per-machine, and this
      // draft can target a machine the project tab is not bound to — writing a
      // foreign lane id into the global selection points Lanes/PRs/Files at a
      // lane the bound project has never heard of, and the next lane refresh
      // silently rewrites it to that project's first lane. `WorkStartSurface`
      // owns the global sync and only performs it for the bound machine.
    },
    [setProjectViewState],
  );

  const setDraftMachineId = useCallback(
    (machineId: string | null) => {
      const normalizedMachineId = machineId?.trim() ?? "";
      setProjectViewState({ draftMachineId: normalizedMachineId || null });
    },
    [setProjectViewState],
  );

  const setFilterLaneId = useCallback(
    (laneId: string) => {
      clearDeeplinkViewOverride();
      setProjectViewState({ laneFilter: laneId || "all" });
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  const setSessionListOrganization = useCallback(
    (org: WorkSessionListOrganization) => {
      clearDeeplinkViewOverride();
      setProjectViewState({ sessionListOrganization: org });
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  /**
   * List ↔ board. Mirrors `setSessionListOrganization` exactly, deeplink
   * override included: switching the shape of the roster is the user taking
   * over the framing a deeplink imposed, same as switching its grouping.
   *
   * It deliberately does NOT touch `sessionListOrganization` — see the type's
   * comment in appStore: the grouping you left is the grouping you return to.
   */
  const setWorkViewMode = useCallback(
    (mode: WorkViewMode) => {
      if (scoutOpen && mode === "board") navigate("/work");
      clearDeeplinkViewOverride();
      setProjectViewState({ workViewMode: mode });
    },
    [clearDeeplinkViewOverride, navigate, scoutOpen, setProjectViewState],
  );

  // Chip filters, lane pins and lane sort all clear the deeplink override for
  // the same reason `setFilterLaneId` does: touching a view control is the user
  // taking over the framing a deeplink temporarily imposed.
  const setWorkSessionFilters = useCallback(
    (next: WorkSessionFilters | ((prev: WorkSessionFilters) => WorkSessionFilters)) => {
      clearDeeplinkViewOverride();
      setProjectViewState((prev) => ({
        ...prev,
        workSessionFilters: typeof next === "function"
          ? next(prev.workSessionFilters ?? EMPTY_WORK_SESSION_FILTERS)
          : next,
      }));
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  /**
   * Focus folds busy lanes, and folding needs the by-lane list, so turning
   * Focus on also groups by lane. Turning a mode on reports its adoption
   * (`captureWorkFocusMode`). Turning Focus off also leaves the grid,
   * because the grid shows what Focus left unfolded.
   */
  const setWorkFoldBusyLanes = useCallback(
    (enabled: boolean) => {
      clearDeeplinkViewOverride();
      setProjectViewState(enabled
        ? { workFoldBusyLanes: true, sessionListOrganization: "by-lane" }
        : { workFoldBusyLanes: false, workFocusGrid: false });
      if (enabled) captureWorkFocusMode("focus");
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );
  const setWorkFocusGrid = useCallback(
    (enabled: boolean) => {
      if (scoutOpen && enabled) navigate("/work");
      clearDeeplinkViewOverride();
      setProjectViewState(enabled
        ? { workFocusGrid: true, workFoldBusyLanes: true, sessionListOrganization: "by-lane", workViewMode: "list" }
        : { workFocusGrid: false });
      if (enabled) captureWorkFocusMode("focus_grid");
    },
    [clearDeeplinkViewOverride, navigate, scoutOpen, setProjectViewState],
  );

  // A row counts as seen once the user has LEFT it since it finished: leaving
  // covers everything it showed, including output that landed while it was
  // open. Opening alone does not stamp, so clicking a row in the inbox never
  // folds its lane out from under the cursor. `workLaneFocus.ts` reads the stamp
  // for a failed turn — the one kind of finish that still asks for the user; a
  // clean finish does not consult it at all. A layout effect, so the stamp lands
  // before paint and the lane does not flicker for a frame. A row left by
  // switching projects is stamped into the project it belongs to.
  useLayoutEffect(() => {
    const previous = lastSelectionRef.current;
    lastSelectionRef.current = { projectStateKey, sessionId: selectedSessionId };
    if (!previous.sessionId || !previous.projectStateKey) return;
    if (previous.sessionId === selectedSessionId && previous.projectStateKey === projectStateKey) return;
    const leftId = previous.sessionId;
    const undonePress = undonePressSeenRef.current;
    undonePressSeenRef.current = null;
    if (undonePress?.pressedId === leftId) {
      setWorkViewState(previous.projectStateKey, (prev) => {
        const seen = { ...(prev.workSeenAtBySessionId ?? {}) };
        for (const [id, at] of Object.entries(undonePress.seenBefore)) {
          if (at === undefined) delete seen[id];
          else seen[id] = at;
        }
        return { ...prev, workSeenAtBySessionId: seen };
      });
      return;
    }
    const stampedInWrite = leaveStampedInWriteRef.current;
    leaveStampedInWriteRef.current = null;
    if (
      stampedInWrite?.projectStateKey === previous.projectStateKey
      && stampedInWrite.leftId === leftId
      && stampedInWrite.selectedId === selectedSessionId
      && previous.projectStateKey === projectStateKey
    ) {
      return;
    }
    const at = new Date().toISOString();
    setWorkViewState(previous.projectStateKey, (prev) => ({
      ...prev,
      workSeenAtBySessionId: stampWorkSeenAt(prev.workSeenAtBySessionId ?? {}, [leftId], at),
    }));
  }, [projectStateKey, selectedSessionId, setWorkViewState]);

  const setWorkLaneSortMode = useCallback(
    (mode: WorkLaneSortMode) => {
      clearDeeplinkViewOverride();
      setProjectViewState({ workLaneSortMode: mode });
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  const toggleWorkLanePinned = useCallback(
    (laneId: string) => {
      clearDeeplinkViewOverride();
      setProjectViewState((prev) => {
        const current = prev.workPinnedLaneIds ?? [];
        return {
          ...prev,
          workPinnedLaneIds: current.includes(laneId)
            ? current.filter((id) => id !== laneId)
            : [...current, laneId],
        };
      });
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  /**
   * Move one lane beside another in the manual order.
   *
   * Dragging from any sort mode switches to "manual" and seeds the order from
   * what is currently on screen, so the drop lands where the user aimed instead
   * of against an empty (or stale) order. Dead ids are pruned here, on write —
   * pruning on read would cost a lane its slot whenever it is briefly absent
   * during a lane refresh.
   */
  const reorderWorkLanes = useCallback(
    (args: {
      movedLaneId: string;
      targetLaneId: string;
      edge: "before" | "after";
      renderedLaneIds: readonly string[];
    }) => {
      const { movedLaneId, targetLaneId, edge, renderedLaneIds } = args;
      clearDeeplinkViewOverride();
      setProjectViewState((prev) => {
        const liveIds = new Set(renderedLaneIds);
        const kept = (prev.workLaneOrder ?? []).filter((id) => liveIds.has(id));
        const base = kept.length > 0
          ? [...kept, ...renderedLaneIds.filter((id) => !kept.includes(id))]
          : [...renderedLaneIds];
        const next = applyWorkLaneManualMove({
          currentOrder: base,
          movedLaneId,
          targetLaneId,
          edge,
        });
        if (!next) {
          // No-op drop. Still adopt manual mode if the user dragged from another
          // mode, so the Sort control explains why nothing moved.
          return prev.workLaneSortMode === "manual"
            ? prev
            : { ...prev, workLaneSortMode: "manual", workLaneOrder: base };
        }
        return { ...prev, workLaneSortMode: "manual", workLaneOrder: next };
      });
    },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  const makeCollapsedToggle = useCallback(
    (key: "workCollapsedLaneIds" | "workCollapsedTabGroupIds" | "workCollapsedSectionIds") =>
      (itemId: string, options?: { preserveDeeplink?: boolean }) => {
        if (key === "workCollapsedSectionIds" && !options?.preserveDeeplink) {
          clearDeeplinkViewOverride();
        }
        setProjectViewState((prev) => {
          const cur = prev[key] ?? [];
          const has = cur.includes(itemId);
          return { ...prev, [key]: has ? cur.filter((id) => id !== itemId) : [...cur, itemId] };
        });
      },
    [clearDeeplinkViewOverride, setProjectViewState],
  );

  const toggleWorkLaneCollapsed = useMemo(
    () => makeCollapsedToggle("workCollapsedLaneIds"),
    [makeCollapsedToggle],
  );
  const toggleWorkTabGroupCollapsed = useMemo(
    () => makeCollapsedToggle("workCollapsedTabGroupIds"),
    [makeCollapsedToggle],
  );
  const toggleWorkSectionCollapsed = useMemo(
    () => makeCollapsedToggle("workCollapsedSectionIds"),
    [makeCollapsedToggle],
  );

  const reorderLaneSessions = useCallback(
    (laneId: string, movedSessionId: string, targetSessionId: string, edge: "before" | "after") => {
      if (!laneId || !movedSessionId || !targetSessionId || movedSessionId === targetSessionId) return;
      setProjectViewState((prev) => {
        const sessionsInLane = prev.openItemIds
          .map((id) => sessionsById.get(id))
          .filter((s): s is TerminalSessionSummary => s != null && s.laneId === laneId);
        if (sessionsInLane.length === 0) return prev;

        const existing = prev.laneSessionOrder?.[laneId];
        const baseOrder = existing && existing.length > 0
          ? [
              ...existing.filter((id) => sessionsInLane.some((s) => s.id === id)),
              ...sessionsInLane.filter((s) => !existing.includes(s.id)).map((s) => s.id),
            ]
          : sessionsInLane.map((s) => s.id);

        const next = reorderLaneSessionIdsForDisplay({
          baseOrder,
          pinnedSessionIds,
          movedSessionId,
          targetSessionId,
          edge,
        });
        if (!next) return prev;

        return {
          ...prev,
          laneSessionOrder: {
            ...(prev.laneSessionOrder ?? {}),
            [laneId]: next,
          },
        };
      });
    },
    [pinnedSessionIds, sessionsById, setProjectViewState],
  );

  /**
   * Pin or unpin rows. The pin is the synced `terminal_sessions.pinned`
   * column, written on the machine that owns each row, so the phone and every
   * other machine see the same pins.
   */
  const setSessionsPinned = useCallback(
    /** Resolves to the ids that now hold `pinned`, already-matching rows included. */
    async (targetSessions: ReadonlyArray<TerminalSessionSummary>, pinned: boolean): Promise<string[]> => {
      const writes = pinWritesRef.current;
      const already: string[] = [];
      const changing = targetSessions.filter((session) => {
        if (writes.has(session.id) || Boolean(session.pinned) !== pinned) return true;
        already.push(session.id);
        return false;
      });
      if (!changing.length) return already;
      const targets = changing.map((session) => ({ session, pin: machineRouter.pinForSession(session) }));
      // Show the pin now, on this machine's rows and on another machine's copy,
      // so the row moves the moment it is pinned. The write below confirms it.
      const tabPinKey = tabCopyPinRef.current?.key ?? null;
      const showPinned = (rows: typeof targets, value: boolean, writing = false) => {
        const ids = new Set(rows.map(({ session }) => session.id));
        const expiresAtMs = Date.now() + PENDING_PIN_TTL_MS;
        const foreignByPinKey = new Map<string, { pin: OpenProjectBinding; ids: Set<string> }>();
        for (const { session, pin } of rows) {
          if (!pin || sameBindingKey(pin.key, tabPinKey)) {
            // This tab's machine: held over the host roster's reads below.
            pendingPinsRef.current.set(session.id, { pinned: value, expiresAtMs });
            const hydratedRow = hydratedLocalSessionsRef.current.get(session.id);
            if (hydratedRow && Boolean(hydratedRow.pinned) !== value) {
              hydratedLocalSessionsRef.current.set(session.id, { ...hydratedRow, pinned: value });
            }
            const olderRow = olderLocalRowsRef.current.get(session.id);
            if (olderRow && Boolean(olderRow.pinned) !== value) {
              olderLocalRowsRef.current.set(session.id, { ...olderRow, pinned: value });
            }
            continue;
          }
          const group = foreignByPinKey.get(pin.key) ?? { pin, ids: new Set<string>() };
          group.ids.add(session.id);
          foreignByPinKey.set(pin.key, group);
        }
        setHostSessions((prev) => (prev.some((row) => ids.has(row.id) && Boolean(row.pinned) !== value)
          ? prev.map((row) => (ids.has(row.id) && Boolean(row.pinned) !== value ? { ...row, pinned: value } : row))
          : prev));
        const foreignMachineIds = new Set<string>();
        for (const { pin, ids: machineIds } of foreignByPinKey.values()) {
          try {
            const machineId = patchCrossMachineSessionsPinned(pin, machineIds, value, writing);
            if (machineId) foreignMachineIds.add(machineId);
          } catch (error) {
            // Showing it early is a nicety; it must never stop the write.
            console.warn("[work] could not show the pin before it was written", error);
          }
        }
        return foreignMachineIds;
      };
      const previous = targets.map(({ session }) => writes.get(session.id));
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      const batch = targets.map(({ session }, index) => ({
        confirmed: previous[index]?.confirmed ?? { pinned: Boolean(session.pinned) },
        done,
      }));
      targets.forEach(({ session }, index) => writes.set(session.id, batch[index]!));
      try {
        const foreignMachineIds = showPinned(targets, pinned, true);
        // Overlapping choices reach the owning runtime in the order the user made them.
        await Promise.all(previous.map((write) => write?.done));
        const written = await setSessionsPinnedAction(targets, pinned);
        const writtenIds = new Set(written.map(({ session }) => session.id));
        targets.forEach((target, index) => {
          const write = batch[index]!;
          const { id } = target.session;
          if (writtenIds.has(id)) write.confirmed.pinned = pinned;
        });
        // The local change feed refreshes its rows. Ask foreign machines to refresh now.
        for (const machineId of foreignMachineIds) requestCrossMachineLanesForMachine(machineId);
        return [...already, ...writtenIds];
      } finally {
        const pin: typeof targets = [];
        const unpin: typeof targets = [];
        targets.forEach((target, index) => {
          const write = batch[index]!;
          if (writes.get(target.session.id) !== write) return;
          writes.delete(target.session.id);
          (write.confirmed.pinned ? pin : unpin).push(target);
        });
        if (pin.length) showPinned(pin, true);
        if (unpin.length) showPinned(unpin, false);
        finish();
      }
    },
    [machineRouter],
  );

  const applyPendingLocalWorkGroupToRow = useCallback(
    (row: TerminalSessionSummary, now: number): TerminalSessionSummary => applyHeldWorkGroup(pendingWorkGroupsRef.current, row, now),
    [],
  );

  // Made once and never reset: a write that a project switch overtook still
  // has to end on the machine that owns its chats. So it reads the store from
  // a ref: the tab can get a new one.
  const appStoreRef = useRef(appStore);
  appStoreRef.current = appStore;
  const [workGroupWriter] = useState(() => createWorkGroupWriter({
    tab: () => workGroupWriteOrigin(appStoreRef.current.getState()),
    keepTabRows: (changes, owner) => keepWorkGroups(appStoreRef.current, changes, owner),
    showTabRows: (changes, state) => {
      holdWorkGroups(pendingWorkGroupsRef.current, changes, state, Date.now());
      setSessionWorkGroups(hydratedLocalSessionsRef.current, changes);
      setSessionWorkGroups(olderLocalRowsRef.current, changes);
      hostSessionMutationRevRef.current += 1;
      setHostSessions((prev) => withSessionWorkGroups(prev, changes));
    },
    showForeignRows: (binding, changes, state) => {
      try {
        patchCrossMachineSessionsWorkGroup(binding, changes, state);
      } catch (error) {
        console.warn("[work] could not apply optimistic workstream group update", error);
      }
    },
  }));

  /** The chats of a group change once each, with the group their row shows and the one it gets. */
  const workGroupTargets = useCallback(
    (
      origin: WorkGroupWriteOrigin,
      members: ReadonlyArray<WorkGroupMember>,
      nextOf: (current: SessionWorkGroup | null) => SessionWorkGroup | null,
    ): WorkGroupWriteTarget[] => {
      const shownRow = (sessionId: string, binding: OpenProjectBinding | null) => {
        const machine = machineOutsideTab(origin, binding);
        if (machine) {
          return machineEntryForBinding(rootAppStoreApi.getState(), machine)?.sessions.find((row) => row.id === sessionId);
        }
        return sessionsRef.current.find((row) => row.id === sessionId)
          ?? hydratedLocalSessionsRef.current.get(sessionId)
          ?? olderLocalRowsRef.current.get(sessionId);
      };
      return [...new Map(members.map((member) => [member.sessionId, member])).values()]
        .map(({ sessionId, binding, currentGroup }) => {
          const current = currentGroup === undefined ? shownRow(sessionId, binding)?.workGroup ?? null : currentGroup;
          return { sessionId, binding, current, next: nextOf(current) };
        });
    },
    [],
  );

  /** A launch whose real chat row is not listed in the roster yet (still booting or awaiting first listing). */
  const unlistedLaunchForSession = useCallback(
    (sessionId: string) => {
      if (listedChatSessionIds.has(sessionId)) return null;
      const entry = getChatLaunchEntry(sessionId);
      return entry && entry.snapshot.phase !== "cancelled" ? entry : null;
    },
    [listedChatSessionIds],
  );

  const writeWorkGroupAssignments = useCallback(
    async (members: ReadonlyArray<WorkGroupMember>, nextGroup: SessionWorkGroup | null): Promise<boolean> => {
      if (members.length === 0) return false;
      const origin = workGroupWriteOrigin(appStore.getState());
      const targets = workGroupTargets(origin, members, () => nextGroup);
      let landedAny = false;
      await workGroupWriter.write(origin, targets, async ({ landed }) => {
        await setWorkGroupOnEach(origin, targets, nextGroup, landed);
        landedAny = landed.size > 0;
      });
      refreshForeignWorkGroups(origin, targets);
      return landedAny;
    },
    [appStore, workGroupTargets, workGroupWriter],
  );

  const assignWorkGroupSessions = useCallback(
    async (members: ReadonlyArray<WorkGroupMember>, nextGroup: SessionWorkGroup | null): Promise<void> => {
      if (members.length === 0) return;
      const persistedMembers: WorkGroupMember[] = [];
      for (const member of members) {
        const pendingLaunch = unlistedLaunchForSession(member.sessionId);
        if (pendingLaunch) {
          setChatLaunchPendingWorkGroup(pendingLaunch.launchId, nextGroup);
        } else {
          persistedMembers.push(member);
        }
      }
      if (persistedMembers.length === 0) return;
      await writeWorkGroupAssignments(persistedMembers, nextGroup);
    },
    [unlistedLaunchForSession, writeWorkGroupAssignments],
  );

  const dissolveWorkGroupSessions = useCallback(
    async (args: {
      groupIds: ReadonlyArray<string>;
      members: ReadonlyArray<WorkGroupMember>;
      ownerBindings: ReadonlyArray<OpenProjectBinding | null>;
    }): Promise<void> => {
      const groupIds = Array.from(new Set(args.groupIds.filter((id) => id.trim().length > 0)));
      if (groupIds.length === 0) return;
      const origin = workGroupWriteOrigin(appStore.getState());
      const persistedMembers: WorkGroupMember[] = [];
      for (const member of args.members) {
        const pendingLaunch = unlistedLaunchForSession(member.sessionId);
        if (pendingLaunch) {
          setChatLaunchPendingWorkGroup(pendingLaunch.launchId, null);
        } else {
          persistedMembers.push(member);
        }
      }
      if (persistedMembers.length === 0 && args.ownerBindings.length === 0) return;
      const targets = workGroupTargets(origin, persistedMembers, () => null);
      const api = window.ade?.sessions?.dissolveWorkGroup;
      await workGroupWriter.write(origin, targets, ({ confirmed, landed }) => changeWorkGroupsOnMachines({
        origin,
        groupIds,
        chats: targets,
        confirmed,
        landed,
        ownerBindings: args.ownerBindings,
        actionLabel: "dissolve workstream group",
        errorTitle: "Could not ungroup workstream group",
        errorFallback: "Couldn't ungroup that workstream group.",
        treatNotFoundAsSuccess: true,
        invoke: async (groupId, pin) => {
          if (!api) throw new Error("Sessions API is unavailable.");
          await api(groupId, pin);
          return true;
        },
        changed: () => null,
      }));
      refreshForeignWorkGroups(origin, targets, args.ownerBindings);
    },
    [appStore, unlistedLaunchForSession, workGroupTargets, workGroupWriter],
  );

  const updateWorkGroupSessions = useCallback(
    async (args: {
      groupIds: ReadonlyArray<string>;
      updated: SessionWorkGroup;
      members: ReadonlyArray<WorkGroupMember>;
      ownerBindings: ReadonlyArray<OpenProjectBinding | null>;
      selfHealSplitIds?: boolean;
    }): Promise<void> => {
      const groupIds = Array.from(new Set(args.groupIds.filter((id) => id.trim().length > 0)));
      if (groupIds.length === 0) return;
      const origin = workGroupWriteOrigin(appStore.getState());
      const { updated } = args;
      const patch = { name: updated.name, icon: updated.icon ?? null, color: updated.color ?? null };
      const persistedMembers: WorkGroupMember[] = [];
      for (const member of args.members) {
        const pendingLaunch = unlistedLaunchForSession(member.sessionId);
        if (pendingLaunch) {
          const current = member.currentGroup === undefined
            ? (getChatLaunchPendingWorkGroup(pendingLaunch.launchId)?.workGroup ?? pendingLaunch.snapshot.workGroup ?? null)
            : member.currentGroup;
          const nextId = args.selfHealSplitIds ? updated.id : (current?.id ?? updated.id);
          setChatLaunchPendingWorkGroup(pendingLaunch.launchId, { id: nextId, ...patch });
        } else {
          persistedMembers.push(member);
        }
      }
      if (persistedMembers.length === 0 && args.ownerBindings.length === 0) return;
      // Each chat keeps showing the id it has: an ungroup made before this lands
      // names the ids on screen.
      const targets = workGroupTargets(origin, persistedMembers, (current) => ({ id: current?.id ?? updated.id, ...patch }));
      const api = window.ade?.sessions?.updateWorkGroup;
      await workGroupWriter.write(origin, targets, async ({ confirmed, landed, signal }) => {
        await changeWorkGroupsOnMachines({
          origin,
          groupIds,
          chats: targets,
          confirmed,
          landed,
          ownerBindings: args.ownerBindings,
          actionLabel: "update workstream group",
          errorTitle: "Could not update workstream group",
          errorFallback: "Couldn't update that workstream group.",
          invoke: async (groupId, pin) => {
            if (!api) throw new Error("Sessions API is unavailable.");
            const res = await api(groupId, patch, pin);
            return (res?.updated ?? 0) > 0;
          },
          changed: (id) => ({ id, ...patch }),
        });
        if (!args.selfHealSplitIds || signal.aborted) return;
        // One group made on several machines has an id from each. Its chats get
        // one id here, before a change that waits for this one names the group.
        const split = targets.filter(({ sessionId }) => (landed.get(sessionId)?.id ?? updated.id) !== updated.id);
        await setWorkGroupOnEach(origin, split, { id: updated.id, ...patch }, landed);
      });
      refreshForeignWorkGroups(origin, targets, args.ownerBindings);
    },
    [appStore, unlistedLaunchForSession, workGroupTargets, workGroupWriter],
  );

  // Flush any Workstream Group edit queued while a launch was booting as soon
  // as its real chat row appears in the local roster, a cross-machine slice, or
  // an off-page lookup. Every open project tab runs this, so each sends only its
  // own project's launches, and one tab at a time sends an edit.
  useEffect(() => {
    for (const source of selectProjectChatLaunches(chatLaunchRowSources, activeChatLaunchBindingKey, crossMachineBindingKeys)) {
      const { launchId, sessionId } = source.snapshot;
      if (!source.pendingWorkGroup || !sessionId) continue;
      let realRow = hostSessions.find((row) => row.id === sessionId) ?? null;
      let targetBinding: OpenProjectBinding | null = null;
      if (!realRow) {
        for (const machine of retainedCrossMachineSlices) {
          const laneIds = new Set(machine.lanes.map((lane) => lane.id));
          const found = machine.sessions.find((row) => row.id === sessionId && laneIds.has(row.laneId)) ?? null;
          if (found) {
            realRow = found;
            targetBinding = machine.binding ?? source.binding;
            break;
          }
        }
      }
      if (!realRow && source.hostRow) {
        realRow = source.hostRow;
        targetBinding = source.binding;
      }
      if (!realRow) continue;
      const currentGroup = realRow.workGroup ?? null;
      const flush = claimChatLaunchWorkGroupFlush(launchId, currentGroup);
      if (!flush) continue;
      void writeWorkGroupAssignments([{ sessionId, binding: targetBinding, currentGroup }], flush.workGroup).then(
        (landed) => settleChatLaunchWorkGroupFlush(flush, landed),
        () => settleChatLaunchWorkGroupFlush(flush, false),
      );
    }
  }, [
    activeChatLaunchBindingKey,
    chatLaunchRowSources,
    crossMachineBindingKeys,
    hostSessions,
    retainedCrossMachineSlices,
    writeWorkGroupAssignments,
  ]);
  const togglePinnedSession = useCallback(
    (sessionId: string) => {
      const session = sessionsById.get(sessionId);
      if (!session) return;
      void setSessionsPinned([session], !session.pinned);
    },
    [sessionsById, setSessionsPinned],
  );

  // Move pins made before pins synced. Each legacy pin is written to its row
  // once that row is in the roster (another machine's rows load later), and
  // only a pin that was written leaves the local list, so a later unpin
  // elsewhere is not undone from here and a failed write is retried next start.
  const legacyPinAttemptedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (legacyPinnedSessionIds.length === 0) return;
    const attempted = legacyPinAttemptedRef.current;
    const ready = legacyPinnedSessionIds
      .filter((id) => !attempted.has(id))
      .map((id) => sessionsById.get(id))
      .filter((session): session is TerminalSessionSummary => session != null);
    if (ready.length === 0) return;
    for (const session of ready) attempted.add(session.id);
    void setSessionsPinned(ready, true)
      .then((doneIds) => {
        if (!doneIds.length) return;
        const done = new Set(doneIds);
        setProjectViewState((prev) => ({
          ...prev,
          pinnedSessionIds: (prev.pinnedSessionIds ?? []).filter((id) => !done.has(id)),
        }));
      })
      .catch((error) => console.warn("[work] legacy pin migration failed", error));
  }, [legacyPinnedSessionIds, sessionsById, setProjectViewState, setSessionsPinned]);


  const setWorkSidebarOpen = useCallback(
    (open: boolean) => {
      setProjectViewState({ workSidebarOpen: open });
    },
    [setProjectViewState],
  );

  const setWorkSidebarWidthPct = useCallback(
    (widthPct: number) => {
      // Mirror normalizeWorkSidebarWidthPct: a non-finite drag value would otherwise poison
      // the persisted layout — fall back to the default rather than persisting NaN/Infinity.
      const safeWidth = Number.isFinite(widthPct) ? widthPct : 36;
      setProjectViewState({ workSidebarWidthPct: Math.max(26, Math.min(55, safeWidth)) });
    },
    [setProjectViewState],
  );

  const setQ = useCallback(
    (search: string) => {
      setProjectViewState({ search });
    },
    [setProjectViewState],
  );

  const stripUrlFilterParams = useCallback(() => {
    if (!isWorkRoute) return;
    const nextParams = new URLSearchParams(searchParams);
    for (const key of ["laneId", "lane", "status", "sessionId", "event", "offset", "call", LAUNCH_URL_OPEN_PARAM]) {
      nextParams.delete(key);
    }
    // Use URLSearchParams.toString() as the stable comparison anchor: if stripping
    // the filter keys yields the same query string, no-op. This makes the effect
    // self-stabilizing — even if `searchParams` re-references on every render,
    // navigate() only fires when there's an actual URL change.
    const currentSearch = searchParams.toString();
    const nextSearch = nextParams.toString();
    if (currentSearch === nextSearch) return;
    navigate(
      `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash ?? ""}`,
      { replace: true },
    );
  }, [isWorkRoute, location.hash, location.pathname, navigate, searchParams]);

  const setSelectedSessionId = useCallback(
    (sessionId: string | null) => {
      selectLaneForActiveTab(sessionId);
      setProjectViewState((prev) => {
        const nextOpen =
          sessionId && !prev.openItemIds.includes(sessionId)
            ? [...prev.openItemIds, sessionId]
            : prev.openItemIds;
        return {
          ...prev,
          openItemIds: nextOpen,
          selectedItemId: sessionId,
          activeItemId: sessionId ?? prev.activeItemId,
        };
      });
    },
    [selectLaneForActiveTab, setProjectViewState],
  );

  const setActiveItemId = useCallback(
    (sessionId: string | null) => {
      if (sessionId && scoutOpen) navigate("/work");
      selectLaneForActiveTab(sessionId);
      setProjectViewState((prev) => {
        if (!sessionId) {
          return {
            ...prev,
            activeItemId: null,
            selectedItemId: null,
          };
        }
        const nextOpen = prev.openItemIds.includes(sessionId)
          ? prev.openItemIds
          : [...prev.openItemIds, sessionId];
        return {
          ...prev,
          openItemIds: nextOpen,
          activeItemId: sessionId,
          selectedItemId: sessionId,
        };
      });
    },
    [navigate, scoutOpen, selectLaneForActiveTab, setProjectViewState],
  );

  const openSessionTab = useCallback(
    (sessionId: string) => {
      if (scoutOpen) navigate("/work");
      selectLaneForActiveTab(sessionId);
      setProjectViewState((prev) => {
        const nextOpen = prev.openItemIds.includes(sessionId)
          ? prev.openItemIds
          : [...prev.openItemIds, sessionId];
        return {
          ...prev,
          openItemIds: nextOpen,
          activeItemId: sessionId,
          selectedItemId: sessionId,
        };
      });
    },
    [navigate, scoutOpen, selectLaneForActiveTab, setProjectViewState],
  );

  /**
   * How to put back what opening `sessionId` replaces: the active and the
   * selected item, the lane, the open list without `sessionId` when it was not
   * in it, and the seen stamps of the two rows. Take it before the open. A row
   * opens on the press of the mouse, and a press that becomes a drag of that
   * row must leave nothing opened and nothing marked as visited.
   */
  const selectionRestorer = useCallback(
    (sessionId: string): (() => void) => {
      const before = {
        activeItemId,
        selectedItemId: selectedSessionId,
        wasOpen: openItemIds.includes(sessionId),
        laneId: appStore.getState().selectedLaneId,
        seen: {
          [sessionId]: workSeenAtBySessionId[sessionId],
          ...(selectedSessionId ? { [selectedSessionId]: workSeenAtBySessionId[selectedSessionId] } : {}),
        },
      };
      return () => {
        // A press on the row that was selected already changed no selection,
        // so no stamp was made and none is due.
        if (sessionId !== before.selectedItemId) {
          undonePressSeenRef.current = { pressedId: sessionId, seenBefore: before.seen };
        }
        if (appStore.getState().selectedLaneId !== before.laneId) selectLane(before.laneId);
        setProjectViewState((prev) => ({
          ...prev,
          openItemIds: before.wasOpen ? prev.openItemIds : prev.openItemIds.filter((id) => id !== sessionId),
          activeItemId: before.activeItemId,
          selectedItemId: before.selectedItemId,
        }));
      };
    },
    [activeItemId, appStore, openItemIds, selectLane, selectedSessionId, setProjectViewState, workSeenAtBySessionId],
  );

  const closeTab = useCallback(
    (sessionId: string) => {
      setProjectViewState((prev) => {
        const idx = tabVisibleSessionIds.indexOf(sessionId);
        if (idx < 0) return prev;
        const nextOpen = prev.openItemIds.filter((id) => id !== sessionId);
        const nextRendered = tabVisibleSessionIds.filter((id) => id !== sessionId);
        const fallbackActive = nextRendered.length > 0
          ? nextRendered[Math.min(idx, nextRendered.length - 1)] ?? nextRendered[0] ?? null
          : null;
        const nextActive = prev.activeItemId === sessionId ? fallbackActive : prev.activeItemId;
        const nextSelected = prev.selectedItemId === sessionId ? nextActive : prev.selectedItemId;
        return {
          ...prev,
          openItemIds: nextOpen,
          activeItemId: nextActive,
          selectedItemId: nextSelected,
          draftKind: prev.draftKind,
        };
      });
    },
    [setProjectViewState, tabVisibleSessionIds],
  );

  const refresh = useCallback(async (options: { showLoading?: boolean; force?: boolean } = {}) => {
    const requestedProjectRoot = projectRootRef.current;
    if (!requestedProjectRoot) {
      setHostSessions([]);
      setLoading(false);
      hasLoadedOnceRef.current = false;
      hasAuthoritativeSessionsRef.current = false;
      return;
    }
    const hostPin = tabCopyPinRef.current;
    if (!hostPin) {
      // No address for the tab's computer. A short "not connected" keeps the
      // address (the pin hold in `useTabCopyPin`), so a null pin here means the
      // machine cannot be read: an empty list is not its answer either, so the
      // chats the tab has open stay open.
      hasAuthoritativeSessionsRef.current = false;
      if (tabMachineReconnectingRef.current && hasLoadedOnceRef.current) {
        // A dropped link ADE is bringing back: the rows it last sent stay on
        // screen, read-only under the "Reconnecting" line, and nothing asks
        // the machine until its address returns (the pin change refreshes the
        // list then).
        setLoading(false);
        return;
      }
      // A Disconnect, or a machine that is off or removed: its rows cannot be
      // read, so they go and the list shows "No computer connected" with Connect.
      setHostSessions([]);
      setLoading(false);
      return;
    }
    // The copy this read is for. Two bindings can share a root (one repository
    // on two machines): only the state key and the pin tell their rows apart.
    const requestedStateKey = projectStateKeyRef.current;
    const requestedPinKey = hostPin.key;
    // Another machine's rows belong to the account they were read under.
    const requestedAccount = accountReadStamp();
    const showLoading = options.showLoading ?? true;
    if (refreshInFlightRef.current) {
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current.showLoading = refreshQueuedRef.current.showLoading || showLoading;
        refreshQueuedRef.current.force = refreshQueuedRef.current.force || Boolean(options.force);
        return refreshQueuedRef.current.deferred.promise;
      }
      let resolve!: () => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<void>((nextResolve, nextReject) => {
        resolve = nextResolve;
        reject = nextReject;
      });
      refreshQueuedRef.current = {
        showLoading,
        force: Boolean(options.force),
        deferred: { promise, resolve, reject },
      };
      return promise;
    }
    refreshInFlightRef.current = true;
    const startedMutationRev = hostSessionMutationRevRef.current;
    let supersededBySingleRowMutation = false;
    if (showLoading) setLoading(true);
    try {
      // A started chat's bridge ends on reads that began after its start
      // (`noteChatLaunchSourceRead`). The list cache can answer with a read that began
      // earlier, so while such a bridge waits on this binding the read goes to the host.
      const bindingKey = activeChatLaunchBindingKeyRef.current;
      const awaitingHostRow = chatLaunchAwaitingHostRowOn(bindingKey);
      const readStartedAtMs = Date.now();
      // `sessions.list` leaves archived rows to the caller. Work shows live work
      // only: a lane's archive archives its shells and CLIs too.
      // A read that timed out may still be the cache's in-flight one: the next
      // read goes to the machine instead of waiting on it again.
      const forceRead = options.force || awaitingHostRow || listReadTimedOutRef.current;
      listReadTimedOutRef.current = false;
      let readTimer: ReturnType<typeof setTimeout> | null = null;
      const listed = await Promise.race([
        listSessionsCached(
          WORK_SESSION_LIST_QUERY,
          { force: forceRead, allowSaved: true },
          hostPin,
        ),
        new Promise<never>((_, reject) => {
          readTimer = setTimeout(() => {
            listReadTimedOutRef.current = true;
            reject(new SessionListReadDeadlineError("The session list read timed out."));
          }, SESSION_LIST_READ_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (readTimer) clearTimeout(readTimer);
      });
      if (
        projectRootRef.current !== requestedProjectRoot
        || projectStateKeyRef.current !== requestedStateKey
        || (tabCopyPinRef.current?.key ?? null) !== requestedPinKey
      ) {
        return;
      }
      // Read through another machine's copy before an account change: that
      // account's rows are not shown. This is no answer, so the list is read
      // again (queued behind this read) and the caller awaits that read: a
      // first load never takes the dropped read for an empty list.
      if (!isReadStillOwned(requestedPinKey, requestedAccount)) {
        return refresh(options);
      }
      // If a single-row patch or delete landed while this full list read was
      // in flight, discard this pre-mutation snapshot instead of overwriting
      // newer row state or resurrecting a deleted session, and follow up with
      // a fresh read once this one clears.
      if (hostSessionMutationRevRef.current !== startedMutationRev) {
        supersededBySingleRowMutation = true;
        return;
      }
      const rows = listed.filter((session) => !session.archivedAt);
      const firstPageSettledCount = rows.reduce((count, session) => count + (session.settledAt ? 1 : 0), 0);
      const firstPageUnsettledCount = rows.length - firstPageSettledCount;
      const expectedSettledRoom = settledRoomFor(
        LOCAL_SETTLED_PAGE_SIZE,
        LOCAL_SESSION_LIST_LIMIT,
        firstPageUnsettledCount,
      );
      const legacyBrainIgnoredSettledLimit = firstPageSettledCount > LOCAL_SETTLED_PAGE_SIZE;
      const saturated = listed.length >= LOCAL_SESSION_LIST_LIMIT;
      const pageWasFull = !legacyBrainIgnoredSettledLimit
        && expectedSettledRoom > 0
        && firstPageSettledCount >= expectedSettledRoom;
      if ((saturated && !historyUnsupportedRef.current) || historyBeforeRef.current !== undefined) {
        if (historyBeforeRef.current === undefined) {
          // Supersede an in-flight older-settled request on this transition.
          localSettledPagingEpochRef.current += 1;
          historyBeforeRef.current = null;
          localSettledCursorRef.current ??= pageWasFull ? oldestSettledSessionCursor(rows) : null;
          localSettledExhaustedRef.current = false;
        }
        setHasMoreLocalSettled(!localSettledExhaustedRef.current);
      } else if (!pageWasFull) {
        localSettledExhaustedRef.current = false;
        localSettledCursorRef.current = null;
        setHasMoreLocalSettled(false);
      } else {
        const firstPageCursor = oldestSettledSessionCursor(rows);
        if ((olderLocalRowsRef.current.size === 0 || !localSettledCursorRef.current) && !localSettledExhaustedRef.current) {
          localSettledCursorRef.current = firstPageCursor;
          setHasMoreLocalSettled(firstPageCursor != null);
        } else {
          setHasMoreLocalSettled(!localSettledExhaustedRef.current && localSettledCursorRef.current != null);
        }
      }
      logTerminalRowsEndedByListRead(sessionsByIdRef.current, rows, requestedPinKey);
      // Counted before the optimistic rows below join `rows`: only what the host listed counts.
      if (awaitingHostRow) noteChatLaunchSourceRead(bindingKey, readStartedAtMs, new Set(rows.map((session) => session.id)));
      const pending = pendingOptimisticSessionsRef.current;
      if (pending.size > 0) {
        const now = Date.now();
        const rowIndexById = new Map(rows.map((session, index) => [session.id, index] as const));
        for (const [sessionId, entry] of [...pending.entries()]) {
          const expired = now - entry.createdAtMs > OPTIMISTIC_PTY_SESSION_TTL_MS;
          const existingIndex = rowIndexById.get(sessionId);
          if (existingIndex != null) {
            const persisted = rows[existingIndex];
            if (expired || !persisted) {
              pending.delete(sessionId);
              continue;
            }
            const merged = mergePendingOptimisticSession(persisted, entry.session);
            rows[existingIndex] = merged.session;
            if (!merged.keepPending) pending.delete(sessionId);
            continue;
          }
          if (expired) {
            pending.delete(sessionId);
            continue;
          }
          rows.push(entry.session);
          rowIndexById.set(sessionId, rows.length - 1);
        }
        rows.sort(compareSessionsByStartedAtDesc);
      }
      const hydratedLocal = hydratedLocalSessionsRef.current;
      const olderLocal = olderLocalRowsRef.current;
      // Roll-up can omit an open subagent even on a short page. Verify before pruning.
      const prevHostById = new Map(sessionsRef.current.map((session) => [session.id, session] as const));
      const openState = requestedStateKey ? appStore.getState().workViewByProject[requestedStateKey] : undefined;
      const openTabIdsToVerify: string[] = [];
      if (openState) {
        const pageIds = new Set(rows.map((session) => session.id));
        const openCandidates = new Set<string>(openState.openItemIds);
        if (openState.activeItemId) openCandidates.add(openState.activeItemId);
        if (openState.selectedItemId) openCandidates.add(openState.selectedItemId);
        for (const openId of openCandidates) {
          if (pageIds.has(openId) || hydratedLocal.has(openId) || olderLocal.has(openId)) continue;
          const prevRow = prevHostById.get(openId);
          if (!prevRow || prevRow.archivedAt) continue;
          if (prevRow.spawnKind !== "subagent" && !saturated && !(pageWasFull && prevRow.settledAt)) continue;
          touchLruMapEntry(hydratedLocal, openId, prevRow, MAX_HYDRATED_SESSIONS_PER_SCOPE);
          openTabIdsToVerify.push(openId);
        }
      }
      const pendingRevalidations = pendingHydratedRevalidationIdsRef.current;
      const pageIds = new Set(rows.map((session) => session.id));
      for (const presentId of pageIds) {
        retainedLocalVerifyAtMsRef.current.delete(presentId);
        // Invalidate any in-flight retained-row verification so an older verify
        // reply cannot overwrite the fresher row just delivered by sessions.list.
        if (sessionHydrationGenRef.current.has(presentId)) {
          bumpSessionHydrationGen(presentId);
        }
      }
      if (pendingRevalidations.size > 0) {
        for (const hydratedId of [...pendingRevalidations]) {
          if (pageIds.has(hydratedId) || !hydratedLocal.has(hydratedId)) {
            pendingRevalidations.delete(hydratedId);
          } else if (!openTabIdsToVerify.includes(hydratedId)) {
            openTabIdsToVerify.push(hydratedId);
          }
        }
      }
      // Revalidate missing Leads / live / unsettled rows in hydratedLocal or olderLocal
      // (and missing settled hydratedLocal rows on a slower cooldown) so a missed
      // delete event can never resurrect a deleted chat across full list refreshes.
      if (hydratedLocal.size > 0 || olderLocal.size > 0) {
        const nowMs = Date.now();
        const queued = new Set(openTabIdsToVerify);
        const missingCandidates: Array<{ id: string; urgent: boolean; verifiedAtMs: number }> = [];
        const considerMissing = (entry: TerminalSessionSummary, includeSettled: boolean) => {
          if (pageIds.has(entry.id) || queued.has(entry.id)) return;
          const urgent = entry.lead != null
            || entry.runtimeState === "running"
            || entry.runtimeState === "waiting-input"
            || Boolean(entry.pendingInputItemId)
            || !entry.settledAt;
          if (!urgent && !includeSettled) return;
          const verifiedAtMs = retainedLocalVerifyAtMsRef.current.get(entry.id) ?? 0;
          const cooldownMs = urgent ? 30_000 : 60_000;
          if (verifiedAtMs > 0 && nowMs - verifiedAtMs < cooldownMs) return;
          queued.add(entry.id);
          missingCandidates.push({ id: entry.id, urgent, verifiedAtMs });
        };
        for (const entry of hydratedLocal.values()) considerMissing(entry, true);
        for (const entry of olderLocal.values()) considerMissing(entry, false);
        const urgentMissing = missingCandidates.filter((c) => c.urgent).sort((a, b) => a.verifiedAtMs - b.verifiedAtMs);
        const settledMissing = missingCandidates.filter((c) => !c.urgent).sort((a, b) => a.verifiedAtMs - b.verifiedAtMs);
        const settledReserve = settledMissing.length > 0 ? Math.min(2, settledMissing.length) : 0;
        const urgentTake = Math.min(urgentMissing.length, 6 - settledReserve);
        const settledTake = Math.min(settledMissing.length, 6 - urgentTake);
        const selected = [
          ...urgentMissing.slice(0, urgentTake),
          ...settledMissing.slice(0, settledTake),
        ];
        // Stamp cooldown only for candidates actually queued so slow links don't
        // re-queue and supersede in-flight reads without starving skipped rows.
        for (const item of selected) {
          retainedLocalVerifyAtMsRef.current.set(item.id, nowMs);
          openTabIdsToVerify.push(item.id);
        }
      }
      if (hydratedLocal.size > 0 || olderLocal.size > 0) {
        const rowById = new Map(rows.map((session) => [session.id, session] as const));
        let appended = false;
        for (const [sessionId, entry] of hydratedLocal) {
          const persisted = rowById.get(sessionId);
          if (persisted) {
            hydratedLocal.set(sessionId, persisted);
          } else {
            rows.push(entry);
            rowById.set(sessionId, entry);
            appended = true;
          }
        }
        for (const [sessionId, entry] of olderLocal) {
          const refreshed = rowById.get(sessionId);
          if (refreshed) {
            // Either cursor may already have passed this row. Retain the
            // current version if it moves outside the head again.
            olderLocal.set(sessionId, refreshed);
          } else {
            rows.push(entry);
            rowById.set(sessionId, entry);
            appended = true;
          }
        }
        if (appended) rows.sort(compareSessionsByStartedAtDesc);
      }
      if (openTabIdsToVerify.length > 0 && typeof window.ade?.sessions?.get === "function" && tabCopyPinRef.current) {
        const verifyPin = tabCopyPinRef.current;
        for (const verifyId of openTabIdsToVerify) {
          // Bump per-session generation so an older out-of-order verify read
          // can never overwrite a newer verify or delete result.
          const verifyGen = bumpSessionHydrationGen(verifyId);
          void getSessionAuthoritativeCoalesced(verifyId, verifyPin)
            .then((fresh) => {
              if (
                projectStateKeyRef.current !== requestedStateKey
                || (tabCopyPinRef.current?.key ?? null) !== requestedPinKey
                || !isReadStillOwned(requestedPinKey, requestedAccount)
                || (sessionHydrationGenRef.current.get(verifyId) ?? 0) !== verifyGen
              ) {
                return;
              }
              pendingHydratedRevalidationIdsRef.current.delete(verifyId);
              retainedLocalVerifyAtMsRef.current.set(verifyId, Date.now());
              const verified = fresh && !fresh.archivedAt ? applyPendingLocalWorkGroupToRow(fresh, Date.now()) : null;
              updateRetainedRow(verifyId, verified);
              if (!verified) {
                hydratedLocalSessionsRef.current.delete(verifyId);
                retainedLocalVerifyAtMsRef.current.delete(verifyId);
                setHostSessions((prev) => prev.filter((item) => item.id !== verifyId));
              } else {
                if (hydratedLocalSessionsRef.current.has(verifyId)) {
                  touchLruMapEntry(hydratedLocalSessionsRef.current, verified.id, verified, MAX_HYDRATED_SESSIONS_PER_SCOPE);
                }
                setHostSessions((prev) => upsertSessionByStartedAt(prev, verified));
              }
            })
            .catch(() => {
              retainedLocalVerifyAtMsRef.current.set(verifyId, Date.now());
              // Keep open tab and keep ID in pendingHydratedRevalidationIdsRef for retry on next refresh.
            });
        }
      }
      const pendingPins = pendingPinsRef.current;
      if (pendingPins.size > 0) {
        const now = Date.now();
        for (const [sessionId, pending] of [...pendingPins.entries()]) {
          if (pending.expiresAtMs <= now && !pinWritesRef.current.has(sessionId)) pendingPins.delete(sessionId);
        }
        for (let index = 0; index < rows.length; index += 1) {
          const row = rows[index];
          const pending = row ? pendingPins.get(row.id) : undefined;
          if (!row || !pending) continue;
          if (Boolean(row.pinned) === pending.pinned) {
            if (!pinWritesRef.current.has(row.id)) pendingPins.delete(row.id);
            continue;
          }
          rows[index] = { ...row, pinned: pending.pinned };
        }
      }
      if (pendingWorkGroupsRef.current.size > 0) {
        const now = Date.now();
        for (let index = 0; index < rows.length; index += 1) {
          const row = rows[index];
          if (!row) continue;
          const patched = applyPendingLocalWorkGroupToRow(row, now);
          if (patched !== row) rows[index] = patched;
        }
      }
      const stoppedRuntimeSessions = stoppedRuntimeSessionsRef.current;
      if (stoppedRuntimeSessions.size > 0) {
        const now = Date.now();
        for (const [sessionId, stopped] of [...stoppedRuntimeSessions.entries()]) {
          if (stopped.expiresAtMs <= now) stoppedRuntimeSessions.delete(sessionId);
        }
        if (stoppedRuntimeSessions.size > 0) {
          for (let index = 0; index < rows.length; index += 1) {
            const row = rows[index];
            if (!row) continue;
            const stopped = stoppedRuntimeSessions.get(row.id);
            if (!stopped) continue;
            if (row.status !== "running") {
              stoppedRuntimeSessions.delete(row.id);
              continue;
            }
            if (row.ptyId && row.ptyId !== stopped.ptyId) {
              stoppedRuntimeSessions.delete(row.id);
              continue;
            }
            rows[index] = {
              ...row,
              ptyId: null,
              status: "disposed",
              runtimeState: "killed",
              endedAt: row.endedAt ?? stopped.endedAt,
              exitCode: null,
            };
          }
        }
      }
      // Every refresh is a fresh IPC read; unchanged rows keep their objects so
      // session cards, the Work view and the chat pane do not all re-render.
      setHostSessions((prev) => reconcileRowsById(prev, rows));
      hasLoadedOnceRef.current = true;
      hasAuthoritativeSessionsRef.current = true;
      setFirstLoadFailure(null);
      setFirstLoadRetrying(false);
      // The guard holds a state key, not a root: on a tab on another machine
      // the two differ (`remote:<target>:<project>`), and only the key lowers
      // it, so the rows are mirrored into the project's cache.
      if (pendingProjectSwitchRef.current != null && pendingProjectSwitchRef.current === projectStateKeyRef.current) {
        pendingProjectSwitchRef.current = null;
      }
    } finally {
      if (showLoading) setLoading(false);
      refreshInFlightRef.current = false;
      const queued = refreshQueuedRef.current;
      refreshQueuedRef.current = null;
      if (queued) {
        void refresh({ showLoading: queued.showLoading, force: queued.force || supersededBySingleRowMutation })
          .then(queued.deferred.resolve, queued.deferred.reject);
      } else if (supersededBySingleRowMutation) {
        void refresh({ showLoading: false, force: true }).catch(() => {});
      }
    }
  }, [appStore, bumpSessionHydrationGen, updateRetainedRow]);

  const upsertOptimisticChatSession = useCallback((session: AgentChatSession) => {
    const laneName = lanes.find((lane) => lane.id === session.laneId)?.name ?? session.laneId;
    const optimistic = buildOptimisticChatSessionSummary({
      session,
      laneName,
    });
    pendingOptimisticSessionsRef.current.set(optimistic.id, {
      session: optimistic,
      createdAtMs: Date.now(),
    });
    setHostSessions((prev) => upsertSessionByStartedAt(prev, optimistic));
  }, [lanes]);

  // Used by the CLI continuation flow to flip a stopped session straight to
  // the freshly-resumed snapshot returned by pty.sendToSession, so the Work
  // view swaps the closed snapshot for the live TerminalView without
  // waiting for the next list refresh.
  const upsertSessionSnapshot = useCallback((session: TerminalSessionSummary) => {
    setHostSessions((prev) => upsertSessionByStartedAt(prev, session));
  }, []);

  /**
   * Take a request for a chat Work never lists to where that chat lives: the
   * CTO's page, the scout's, or a side chat's main chat. Call it before the
   * request opens a tab, and the function it returns once the chat is known:
   * that closes the tab, selects again what it replaced and goes there, unless
   * the person has opened something else or left Work since.
   */
  const hiddenChatRedirect = useCallback((sessionId: string) => {
    const stateKey = projectStateKeyRef.current;
    const askedWhileShown = shownRef.current;
    const shownBefore = timesShownRef.current;
    const before = stateKey ? appStore.getState().workViewByProject[stateKey] : undefined;
    return (chat: HiddenChatMarker, foreignPin: OpenProjectBinding | null): void => {
      if (!stateKey) return;
      const inUrl = shownRef.current
        && new URLSearchParams(locationRef.current.search).get("sessionId")?.trim() === sessionId;
      const asked = inUrl || appStore.getState().workViewByProject[stateKey]?.selectedItemId === sessionId;
      appStore.getState().setWorkViewState(stateKey, (prev) => {
        const openItemIds = prev.openItemIds.filter((id) => id !== sessionId);
        const putBack = (current: string | null, previous: string | null | undefined): string | null => {
          if (current !== sessionId) return current;
          return previous === sessionId ? openItemIds[0] ?? null : previous ?? null;
        };
        return {
          ...prev,
          openItemIds,
          activeItemId: putBack(prev.activeItemId, before?.activeItemId),
          selectedItemId: putBack(prev.selectedItemId, before?.selectedItemId),
        };
      });
      // Asked from another page and answered before Work came up: Work is where
      // the person is going. Once it has been up, being off it means they left.
      const stillHere = shownRef.current
        || (!askedWhileShown && timesShownRef.current === shownBefore
          && selectActiveProjectStateKey(rootAppStoreApi.getState()) === stateKey);
      if (!asked || !stillHere) return;
      if (chat.sideChatParentSessionId) {
        focusWorkSession(chat.sideChatParentSessionId, null, foreignPin);
        return;
      }
      if (inUrl) redirectedUrlSessionIdRef.current = sessionId;
      navigate(chat.botId ? scoutRoute(chat.botId) : "/cto", { replace: inUrl });
    };
  }, [appStore, navigate]);

  /**
   * Fetch a single session by id when a navigation target (Lanes tab chat row,
   * "Open parent thread", or deeplink) falls outside the bounded list window.
   * Marks the id as hydrating synchronously so the open-tab pruner waits for
   * the answer instead of bouncing selection to `openItemIds[0]`.
   *
   * This read finds the chats the list leaves out too. Those never become a
   * row here (every later refresh would keep it): the request goes to the
   * chat's own page instead, and the answer is null.
   */
  const ensureSessionLoaded = useCallback((
    rawSessionId: string,
    binding?: OpenProjectBinding | null,
    laneHint?: string | null,
    purpose: "navigate" | "restore" = "navigate",
  ): Promise<TerminalSessionSummary | null> => {
    const sessionId = rawSessionId.trim();
    if (!sessionId) return Promise.resolve(null);
    const existing = sessionsByIdRef.current.get(sessionId);
    // A CLI's stand-in row only holds its place until the terminal starts: then the real row is read.
    const launch = existing ? getChatLaunchEntry(sessionId)?.snapshot : null;
    if (existing && !(launch?.sessionCreated && isCliLaunchStandIn(existing, launch))) return Promise.resolve(existing);
    const inFlight = inFlightHydrationRef.current.get(sessionId);
    if (inFlight) return inFlight;
    const redirect = purpose === "restore" ? () => undefined : hiddenChatRedirect(sessionId);
    // A chat the CTO or a scout started names what its parent is, so that
    // parent needs no read. It also covers a machine whose build answers the
    // read without saying so.
    const child = [...sessionsByIdRef.current.values()].find((row) => (
      row.parentIdentityKey && parentChatRowId(row.orchestrationParentSessionId) === sessionId
    ));
    if (child) {
      return Promise.resolve().then(() => {
        redirect({ identityKey: child.parentIdentityKey, botId: child.parentBotId }, null);
        return null;
      });
    }
    const getSession = window.ade?.sessions?.get;
    if (typeof getSession !== "function") return Promise.resolve(null);

    const requestedStateKey = projectStateKeyRef.current;
    const requestedAccount = accountReadStamp();
    const requestedSavedChatsGen = currentSavedChatsAccountGeneration();
    const savedRead = beginSavedChatRead();
    const requestedGen = sessionHydrationGenRef.current.get(sessionId) ?? 0;
    const activePin = tabCopyPinRef.current;
    const resolvedHintPin = binding
      ?? machineRouter.pinForSession({ id: sessionId, sessionId, laneId: laneHint ?? null });
    const targetPin = resolvedHintPin ?? activePin;
    if (!targetPin) {
      savedRead.end();
      return Promise.resolve(null);
    }
    const isForeignTarget = !sameBindingKey(targetPin.key, activePin?.key);
    // When no explicit binding or lane hint resolved the owner, fall back to
    // probing online foreign machines if the active checkout returns null.
    const shouldProbeForeignFallback = !resolvedHintPin;
    const targetCloudKeyAtRest = cloudMachineKeyAtRest(targetPin);
    const targetPinIsAccountOrResting = isAccountAnsweredPin(targetPin) || targetCloudKeyAtRest != null;

    setHydratingSessionIds((prev) => {
      if (prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });

    type HydrationHit =
      | { kind: "live"; detail: TerminalSessionSummary; ownerPin: OpenProjectBinding; foreign: boolean }
      | { kind: "saved"; row: CloudSavedChatRow; computerGone?: boolean; ownerPin: OpenProjectBinding }
      | { kind: "redirect-scout"; scoutId: string; ownerPin: OpenProjectBinding };

    const savedLookupAbort = new AbortController();
    let cancelHydrationRace: (() => void) | null = null;
    const cancelHydration = () => {
      savedLookupAbort.abort();
      cancelHydrationRace?.();
      cancelHydrationRace = null;
    };
    inFlightHydrationCancelsRef.current.add(cancelHydration);
    const requestStartedAtMs = Date.now();
    let targetPinUnsupported = false;
    let resolveTargetUnsupported: ((unsupported: boolean) => void) | null = null;
    const targetUnsupportedPromise = new Promise<boolean>((resolve) => {
      resolveTargetUnsupported = resolve;
    });
    const probeGetSession = (
      pin: OpenProjectBinding,
      foreign: boolean,
      isTarget: boolean,
    ): Promise<TerminalSessionSummary | null> => {
      // Account-answered pins (`adeCloudSyncClient`) and resting cloud pins
      // cannot answer `work.getSession` without waking; skip live RPC.
      if (isAccountAnsweredPin(pin) || cloudMachineKeyAtRest(pin) != null) {
        return Promise.resolve(null);
      }
      return Promise.resolve(getSession(sessionId, pin, { authoritative: true })).catch((error) => {
        if (isUnsupportedGetSessionError(error)) {
          if (isTarget) {
            targetPinUnsupported = true;
            resolveTargetUnsupported?.(true);
            resolveTargetUnsupported = null;
          }
          return null;
        }
        captureError(error, {
          level: "warning",
          handled: true,
          fingerprint: ["work", "ensure-session-loaded"],
          extra: { sessionId, foreign },
        });
        return null;
      });
    };

    const probeSavedCloudChat = async (): Promise<HydrationHit | null> => {
      const projectOrigin = projectOriginForSavedLookup(targetPin) ?? projectOriginForSavedLookup(activePin);
      const projectId = (targetPin.kind === "remote" && !isAdeCloudBinding(targetPin) ? targetPin.projectId : null)
        ?? (activePin?.kind === "remote" && !isAdeCloudBinding(activePin) ? activePin.projectId : null);
      // Never hydrate an unscoped saved chat when neither repository origin nor
      // a non-Cloud remote projectId identifies this tab's project.
      if (!projectOrigin && !projectId) return null;

      const existing = savedChatLocation(targetPin, sessionId, () => false);
      let saved: { row: CloudSavedChatRow; computerGone?: boolean } | null = null;
      if (
        existing
        && !isNativeSubagentCopy(existing.sourceRow ?? existing.row)
        && savedRowMatchesProjectScope(existing.row, { projectOrigin, projectId, searchedByProjectOrigin: false })
      ) {
        saved = { row: existing.sourceRow ?? existing.row, computerGone: existing.computerGone };
      } else {
        const accountMachineKey = targetCloudKeyAtRest
          ?? (targetPin.kind === "remote"
            ? (savedChatsMachineKey(targetPin.targetId) ?? cloudConnectionMachineKey(targetPin.targetId))
            : null);
        let hit: Awaited<ReturnType<typeof lookupSavedCopyForSession>> = null;
        let searchedByProjectOrigin = false;
        if (accountMachineKey) {
          hit = await lookupSavedCopyForSession({
            sessionId,
            accountMachineKey,
            signal: savedLookupAbort.signal,
          }).catch(() => null);
        }
        // A chat continued onto a new computer is re-keyed under the new
        // machine key: fall back to a repo-scoped lookup when the old machine
        // key has no copy.
        if (!hit && projectOrigin && !savedLookupAbort.signal.aborted) {
          searchedByProjectOrigin = true;
          hit = await lookupSavedCopyForSession({
            sessionId,
            repoOrigin: projectOrigin,
            signal: savedLookupAbort.signal,
          }).catch(() => null);
        }
        if (
          hit
          && !isNativeSubagentCopy(hit.row)
          && savedRowMatchesProjectScope(hit.row, { projectOrigin, projectId, searchedByProjectOrigin })
        ) {
          saved = { row: hit.row };
        }
      }
      if (!saved || savedLookupAbort.signal.aborted) return null;
      const scoutId = (await scoutsByChatId().catch(() => new Map<string, string>())).get(sessionId);
      if (scoutId) return { kind: "redirect-scout", scoutId, ownerPin: targetPin };
      return { kind: "saved", row: saved.row, computerGone: saved.computerGone, ownerPin: targetPin };
    };

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let liveGraceTimerId: ReturnType<typeof setTimeout> | null = null;
    const request = Promise.race<HydrationHit | null>([
      (async (): Promise<HydrationHit | null> => {
        if (!shouldProbeForeignFallback) {
          if (targetPinIsAccountOrResting) return await probeSavedCloudChat();
          const primary = await probeGetSession(targetPin, isForeignTarget, true);
          if (primary && !primary.archivedAt) {
            return { kind: "live", detail: primary, ownerPin: targetPin, foreign: isForeignTarget };
          }
          return targetPinUnsupported ? await probeSavedCloudChat() : null;
        }
        const foreignBindings = Object.values(rootAppStoreApi.getState().crossMachineLanesByMachineId)
          .filter((slice): slice is typeof slice & { binding: OpenProjectBinding } =>
            slice.online === true
            && slice.binding != null
            && !sameBindingKey(slice.binding.key, targetPin.key)
            && !isAccountAnsweredPin(slice.binding)
            && cloudMachineKeyAtRest(slice.binding) == null,
          )
          .map((slice) => slice.binding);
        const liveCandidates: Array<{ pin: OpenProjectBinding; foreign: boolean; isTarget: boolean }> = [
          ...(targetPinIsAccountOrResting ? [] : [{ pin: targetPin, foreign: isForeignTarget, isTarget: true }]),
          ...foreignBindings.map((pin) => ({ pin, foreign: true, isTarget: false })),
        ];
        if (liveCandidates.length === 0) {
          return targetPinIsAccountOrResting ? await probeSavedCloudChat() : null;
        }
        const livePromise = new Promise<HydrationHit | null>((resolve) => {
          let pending = liveCandidates.length;
          let settled = false;
          for (const candidate of liveCandidates) {
            void probeGetSession(candidate.pin, candidate.foreign, candidate.isTarget).then((detail) => {
              if (settled) return;
              if (detail && !detail.archivedAt) {
                settled = true;
                savedLookupAbort.abort();
                resolve({ kind: "live", detail, ownerPin: candidate.pin, foreign: candidate.foreign });
                return;
              }
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolveTargetUnsupported?.(false);
                resolveTargetUnsupported = null;
                resolve(null);
              }
            });
          }
        });
        // Start saved-cloud lookup in parallel when the active tab is ADE Cloud
        // or a resting cloud computer (or as soon as `targetPin` itself reports
        // `work.getSession` unsupported), so one stalled foreign machine cannot
        // exhaust the 15 s hydration budget while a healthy live machine still
        // wins within the preference grace window measured from request start.
        const savedPromise = targetPinIsAccountOrResting
          ? probeSavedCloudChat()
          : targetUnsupportedPromise.then((unsupported) => (unsupported ? probeSavedCloudChat() : null));
        const savedAfterGrace = savedPromise.then((savedHit) => {
          if (!savedHit || savedLookupAbort.signal.aborted) return null;
          const remainingGraceMs = Math.max(0, LIVE_PROBE_PREFERENCE_MS - (Date.now() - requestStartedAtMs));
          if (remainingGraceMs === 0) return savedHit;
          return new Promise<HydrationHit | null>((resolve) => {
            liveGraceTimerId = setTimeout(() => resolve(savedHit), remainingGraceMs);
          });
        });
        const raced = await Promise.race([
          livePromise.then((hit) => ({ source: "live" as const, hit })),
          savedAfterGrace.then((hit) => (hit ? { source: "saved" as const, hit } : new Promise<never>(() => {}))),
        ]);
        if (raced.source === "live") {
          return raced.hit ?? await savedPromise;
        }
        return raced.hit;
      })(),
      new Promise<null>((resolve) => {
        cancelHydrationRace = () => resolve(null);
        timeoutId = setTimeout(() => resolve(null), SESSION_HYDRATION_TIMEOUT_MS);
      }),
    ])
      .then((found) => {
        if (
          !found
          || projectStateKeyRef.current !== requestedStateKey
          || !isReadStillOwned(found.ownerPin.key, requestedAccount)
          || (sessionHydrationGenRef.current.get(sessionId) ?? 0) !== requestedGen
        ) {
          return null;
        }
        if (found.kind === "redirect-scout") {
          if (!isAccountReadCurrent(requestedAccount)) return null;
          redirect({ botId: found.scoutId }, null);
          return null;
        }
        if (found.kind === "saved") {
          if (!isAccountReadCurrent(requestedAccount)) return null;
          return hydrateSavedChatRowInUnion(found.row, {
            accountGeneration: requestedSavedChatsGen,
            startDeleteTick: savedRead.tick,
            computerGone: found.computerGone,
          });
        }
        if (found.detail.archivedAt) return null;
        // A terminal such a chat opened does get its tab: the chat's own page
        // opens it here. It is no sidebar row (`buildWorkNesting`).
        if (isHiddenFromWork(found.detail) && isChatToolType(found.detail.toolType)) {
          redirect(found.detail, found.foreign ? found.ownerPin : null);
          return null;
        }
        if (found.foreign) {
          retainCrossMachineHydratedSession(found.detail, found.ownerPin);
        } else {
          touchLruMapEntry(hydratedLocalSessionsRef.current, found.detail.id, found.detail, MAX_HYDRATED_SESSIONS_PER_SCOPE);
          setHostSessions((prev) => upsertSessionByStartedAt(prev, found.detail));
        }
        return found.detail;
      })
      .finally(() => {
        inFlightHydrationCancelsRef.current.delete(cancelHydration);
        cancelHydrationRace = null;
        savedRead.end();
        savedLookupAbort.abort();
        resolveTargetUnsupported?.(false);
        resolveTargetUnsupported = null;
        if (timeoutId != null) clearTimeout(timeoutId);
        if (liveGraceTimerId != null) clearTimeout(liveGraceTimerId);
        const isCurrent = inFlightHydrationRef.current.get(sessionId) === request;
        if (isCurrent) {
          inFlightHydrationRef.current.delete(sessionId);
          setHydratingSessionIds((prev) => {
            if (!prev.has(sessionId)) return prev;
            const next = new Set(prev);
            next.delete(sessionId);
            return next;
          });
        }
      });

    inFlightHydrationRef.current.set(sessionId, request);
    return request;
  }, [hiddenChatRedirect, machineRouter]);

  const scheduleBackgroundRefresh = useCallback((delayMs = 450) => {
    if (!listShown) return;
    if (backgroundRefreshTimerRef.current != null) return;
    backgroundRefreshTimerRef.current = window.setTimeout(() => {
      backgroundRefreshTimerRef.current = null;
      if (document.visibilityState !== "visible") {
        pendingHiddenSessionRefreshRef.current = true;
        return;
      }
      void refresh({ showLoading: false }).catch(() => {});
    }, delayMs);
  }, [listShown, refresh]);

  const markSessionListDirtyOrRefresh = useCallback((delayMs: number) => {
    invalidateSessionListCache();
    if (document.visibilityState !== "visible") {
      pendingHiddenSessionRefreshRef.current = true;
      return;
    }
    scheduleBackgroundRefresh(delayMs);
  }, [scheduleBackgroundRefresh]);

  useEffect(() => {
    if (!active) return undefined;
    return subscribeWorkChatSessionCreated((detail) => {
      if (detail.projectRoot !== projectRootRef.current) return;
      upsertOptimisticChatSession(detail.session);
      scheduleBackgroundRefresh(80);
    });
  }, [active, scheduleBackgroundRefresh, upsertOptimisticChatSession]);

  useEffect(() => {
    // Apply the per-project sessions cache immediately so switching back to a
    // warm project does NOT blank the chat tabs / terminal grid. Without this
    // we wipe `sessions` to `[]`, which unmounts every chat and terminal pane
    // until the IPC refresh returns — that's the "page goes blank for a
    // couple seconds" the user sees. The underlying IPC cache
    // (sessionListCache) is already keyed per project, so DON'T invalidate it
    // either — leave each project's hot cache alone.
    //
    // The rows on screen are already this project's (the effect ran again for
    // the same project: a new store object for its surface): nothing to reset.
    // Seeding again from a store that has not mirrored them yet emptied a warm
    // tab's list and refilled it from the next read, every card mounted anew.
    if (projectStateKey != null && hostSessionsKeyRef.current === projectStateKey) return;
    hostSessionsKeyRef.current = projectStateKey;
    const cachedSessions =
      (projectStateKey
        ? appStore.getState().sessionsCacheByProject[projectStateKey]
          // A surface made again (LRU) starts from what the root kept of it.
          ?? rootAppStoreApi.getState().sessionsCacheByProject[projectStateKey]
        : undefined) ?? null;
    pendingProjectSwitchRef.current = projectStateKey;
    hasAuthoritativeSessionsRef.current = false;
    setHostSessions(cachedSessions ?? []);
    // No rows kept for this project: the list has not answered yet, so it reads
    // as loading (not "No chats yet") until the first read lands.
    setLoading(cachedSessions == null);
    if (refreshQueuedRef.current) {
      refreshQueuedRef.current.deferred.reject(new Error("projectRoot changed"));
      refreshQueuedRef.current = null;
    }
    // If we already have cached sessions, treat this as a "loaded" state so the
    // upcoming refresh runs silently in the background (no spinner).
    hasLoadedOnceRef.current = cachedSessions != null;
    hasRunningSessionsRef.current = (cachedSessions ?? []).some(sessionKeepsBackstopRefresh);
    laneRecoveryRefreshKeyRef.current = null;
    appliedQuerySessionIdRef.current = null;
    supersededUrlSearchRef.current = null;
    appliedUrlFilterKeyRef.current = null;
    partiallyAppliedUrlFilterKeyRef.current = null;
    pendingOptimisticSessionsRef.current.clear();
    pendingWorkGroupsRef.current.clear();
    hydratedLocalSessionsRef.current.clear();
    pendingHydratedRevalidationIdsRef.current.clear();
    retainedLocalVerifyAtMsRef.current.clear();
    olderLocalRowsRef.current.clear();
    boundRestingRowsRef.current = null;
    localSettledPagingEpochRef.current += 1;
    historyBeforeRef.current = undefined;
    historyUnsupportedRef.current = false;
    historyRequestRef.current = null;
    localSettledCursorRef.current = null;
    localSettledExhaustedRef.current = false;
    setHasMoreLocalSettled(false);
    setLoadingMoreLocalSettled(false);
    clearInFlightHydrations();
    sessionHydrationGenRef.current.clear();
    attemptedUrlHydrationKeyRef.current = null;
    setHydratingSessionIds((prev) => (prev.size === 0 ? prev : new Set()));
    pendingHiddenSessionRefreshRef.current = false;
  }, [appStore, clearInFlightHydrations, projectStateKey]);

  useEffect(() => () => clearInFlightHydrations(), [clearInFlightHydrations]);

  // After the reset above, which drops the last project's holds.
  useEffect(() => workGroupWriter.attach(), [workGroupWriter, projectStateKey]);

  useLayoutEffect(() => {
    if (pendingProjectSwitchRef.current !== projectStateKey) return;
    // `sessions` has caught up after hydrate's setState — safe to mirror again.
    pendingProjectSwitchRef.current = null;
  }, [projectStateKey, sessions]);

  // Mirror the locally-fetched sessions into the per-project cache in the
  // global store. The next time the user switches BACK to this project the
  // effect above can render these sessions instantly instead of blanking.
  useEffect(() => {
    if (!projectStateKey) return;
    // During a project switch, `sessions` can still be the previous project's list
    // for one render; mirroring it into the new project's cache poisons warm reload.
    if (pendingProjectSwitchRef.current != null) return;
    appStore.setState((prev) => (prev.sessionsCacheByProject[projectStateKey] === hostSessions
      ? prev
      : {
          sessionsCacheByProject: {
            ...prev.sessionsCacheByProject,
            [projectStateKey]: hostSessions,
          },
        }));
  }, [appStore, hostSessions, projectStateKey]);

  useEffect(() => {
    if (!projectRoot || !listShown) return;
    if (pendingProjectSwitchRef.current != null) return;
    if (!missingSessionLaneIdsSignature) {
      laneRecoveryRefreshKeyRef.current = null;
      return;
    }
    const recoveryKey = `${projectStateKey}:${missingSessionLaneIdsSignature}`;
    if (laneRecoveryRefreshKeyRef.current === recoveryKey) return;
    laneRecoveryRefreshKeyRef.current = recoveryKey;
    // Fresh: this runs once per missing set, and a read already on its way
    // may predate the lane (a CTO spawn makes the lane, then its chat).
    void refreshLanes({
      includeStatus: false,
      includeSnapshots: false,
      includeConflictStatus: false,
      fresh: true,
    }).catch(() => {});
  }, [
    listShown,
    missingSessionLaneIdsSignature,
    projectRoot,
    projectStateKey,
    refreshLanes,
  ]);

  // A sign-out or another account: another machine's rows on screen go (its
  // cached rows went with `accountOwnedCaches.ts`), and the list below reads
  // that copy again under the new account, as a first load.
  const accountDropEpoch = useAccountOwnedReadEpoch(projectStateKey);
  useOnAccountOwnedDrop(projectStateKey, () => {
    hasLoadedOnceRef.current = false;
    hasAuthoritativeSessionsRef.current = false;
    pendingWorkGroupsRef.current.clear();
    hydratedLocalSessionsRef.current.clear();
    pendingHydratedRevalidationIdsRef.current.clear();
    retainedLocalVerifyAtMsRef.current.clear();
    olderLocalRowsRef.current.clear();
    boundRestingRowsRef.current = null;
    localSettledPagingEpochRef.current += 1;
    historyBeforeRef.current = undefined;
    historyUnsupportedRef.current = false;
    historyRequestRef.current = null;
    localSettledCursorRef.current = null;
    localSettledExhaustedRef.current = false;
    setHasMoreLocalSettled(false);
    setLoadingMoreLocalSettled(false);
    clearInFlightHydrations();
    sessionHydrationGenRef.current.clear();
    attemptedUrlHydrationKeyRef.current = null;
    setHydratingSessionIds((prev) => (prev.size === 0 ? prev : new Set()));
    setHostSessions([]);
  });

  useEffect(() => {
    if (!projectRoot || !projectStateKey || !isWorkRoute) return;
    const isInitialLoad = !hasLoadedOnceRef.current;
    if (hasAuthoritativeSessionsRef.current) {
      refresh({ showLoading: isInitialLoad, force: isInitialLoad }).catch(() => {});
      return;
    }
    return runFirstLoadWithRetry({
      surface: "sessions",
      targetId: remoteTargetId,
      load: (attempt) => refresh({ showLoading: attempt === 1 && isInitialLoad, force: isInitialLoad || attempt > 1 }),
      onRetryingChange: setFirstLoadRetrying,
      onStatusChange: setFirstLoadFailure,
      onRetryReady: (retry) => { retryFirstLoadRef.current = retry; },
    });
  }, [accountDropEpoch, isWorkRoute, projectRoot, projectStateKey, refresh, remoteTargetId, tabCopyPinKey, tabMachineReconnecting]);

  // Held in the sidebar: load it once, or it reads "No sessions" when the app
  // opens straight onto CTO.
  useEffect(() => {
    if (!projectRoot || !projectStateKey || isWorkRoute || !sidebarHeld || !isVisibleProject) return;
    if (hasLoadedOnceRef.current) return;
    return runFirstLoadWithRetry({
      surface: "sessions",
      targetId: remoteTargetId,
      load: (attempt) => refresh({ showLoading: attempt === 1, force: true }),
      onRetryingChange: setFirstLoadRetrying,
      onStatusChange: setFirstLoadFailure,
      onRetryReady: (retry) => { retryFirstLoadRef.current = retry; },
    });
  }, [isVisibleProject, isWorkRoute, projectRoot, projectStateKey, refresh, remoteTargetId, sidebarHeld]);

  useEffect(() => {
    if (listShown) return;
    if (backgroundRefreshTimerRef.current != null) {
      window.clearTimeout(backgroundRefreshTimerRef.current);
      backgroundRefreshTimerRef.current = null;
    }
    // `sessions.onChanged` unsubscribes while the Work list is hidden, so clear
    // older paged rows and queue hydrated rows for revalidation when Work returns.
    localSettledPagingEpochRef.current += 1;
    historyBeforeRef.current = undefined;
    historyUnsupportedRef.current = false;
    historyRequestRef.current = null;
    for (const hydratedId of hydratedLocalSessionsRef.current.keys()) {
      pendingHydratedRevalidationIdsRef.current.add(hydratedId);
    }
    retainedLocalVerifyAtMsRef.current.clear();
    olderLocalRowsRef.current.clear();
    localSettledCursorRef.current = null;
    localSettledExhaustedRef.current = false;
    setHasMoreLocalSettled(false);
    setLoadingMoreLocalSettled(false);
  }, [listShown]);

  useEffect(() => {
    // Refresh scheduling is active-binding-only; foreign slices have their own
    // cross-machine sync cadence and must not drive this project's IPC polling.
    sessionsRef.current = hostSessions;
    hasRunningSessionsRef.current = hostSessions.some(sessionKeepsBackstopRefresh);
  }, [hostSessions]);

  useEffect(() => {
    const sessionParam = isWorkRoute ? (searchParams.get("sessionId") ?? "").trim() : "";
    // One lookup per request, not per id: a chat that lives elsewhere never gets
    // a row, so a later link to it has to be looked up again.
    if (!sessionParam) {
      attemptedUrlHydrationKeyRef.current = null;
      redirectedUrlSessionIdRef.current = null;
      supersededUrlSearchRef.current = null;
    }
    if (!isWorkRoute) return;
    // A render from before the new page has the old address: tidying it up here
    // would come back to Work over the page that is opening.
    if (sessionParam && redirectedUrlSessionIdRef.current === sessionParam) return;
    if (isWebClientMode() && sessionParam && supersededUrlSearchRef.current !== null) {
      if (searchParams.toString() === supersededUrlSearchRef.current) return;
      supersededUrlSearchRef.current = null;
    }
    const laneParam = (searchParams.get("laneId") ?? searchParams.get("lane") ?? "").trim();
    const statusParam = (searchParams.get("status") ?? "").trim();
    if (pendingProjectSwitchRef.current != null) return;
    // When a sessionId is requested, only skip the lane/status navigation hint if
    // that session actually exists. If it's stale/missing (after the first
    // load completes) we fall through so the URL's laneId/status hints still
    // narrow the view instead of dumping the user into an unrelated context.
    if (sessionParam) {
      const sessionExists = sessionsById.has(sessionParam);
      if (sessionExists) {
        appliedUrlFilterKeyRef.current = `${sessionParam}|${laneParam}|${statusParam}`;
        partiallyAppliedUrlFilterKeyRef.current = null;
        stripUrlFilterParams();
        return;
      }
      if (!hasLoadedOnceRef.current || hydratingSessionIds.has(sessionParam)) return;
      const attemptKey = `${projectStateKey ?? ""}|${sessionParam}`;
      if (attemptedUrlHydrationKeyRef.current !== attemptKey) {
        attemptedUrlHydrationKeyRef.current = attemptKey;
        const canHydrate = typeof window.ade?.sessions?.get === "function"
          && Boolean(
            machineRouter.pinForSession({ id: sessionParam, sessionId: sessionParam, laneId: laneParam || null })
            ?? tabCopyPinRef.current,
          );
        if (canHydrate) {
          void ensureSessionLoaded(sessionParam, null, laneParam || null);
          return;
        }
      }
    }
    // Apply URL-derived navigation at most once per URL signature so later
    // session-list refreshes don't stomp on the user's lane/grouping choices.
    const urlKey = `${sessionParam}|${laneParam}|${statusParam}`;
    if (appliedUrlFilterKeyRef.current === urlKey) {
      stripUrlFilterParams();
      return;
    }
    const laneExists = laneParam && lanes.some((lane) => lane.id === laneParam);
    const status = mapUrlStatusFilter(statusParam);
    if (!laneExists && !status) {
      appliedUrlFilterKeyRef.current = null;
      partiallyAppliedUrlFilterKeyRef.current = null;
      if (sessionParam || laneParam || statusParam) stripUrlFilterParams();
      return;
    }
    // When the URL specifies a laneId but lanes haven't populated yet (e.g. on
    // project open/switch the store resets lanes to [] then repopulates async),
    // we can't tell whether the lane is missing-for-good or just-not-yet-loaded.
    // In that case, apply any status navigation hint but don't cache the URL signature —
    // come back once lanes populate so the lane portion can apply too. We only
    // mark the key applied when the lane portion was definitively applied, or
    // when lanes are loaded (non-empty) so "not found" is an authoritative
    // negative signal.
    const laneDeterminable = !laneParam || laneExists || lanes.length > 0;
    const wasPartiallyApplied = partiallyAppliedUrlFilterKeyRef.current === urlKey;
    if (!laneDeterminable && wasPartiallyApplied) return;
    if (laneDeterminable) {
      appliedUrlFilterKeyRef.current = urlKey;
      partiallyAppliedUrlFilterKeyRef.current = null;
    } else {
      partiallyAppliedUrlFilterKeyRef.current = urlKey;
    }
    const shouldApplyStatus = Boolean(status && !wasPartiallyApplied);
    const targetSectionId = status ? statusSectionId(status) : null;
    setDeeplinkViewOverride((prev) => ({
      laneFilter: laneExists ? laneParam : prev?.laneFilter ?? null,
      // Status hints are navigation, not an invisible filter: show the
      // complete Status grouping and expand the requested section.
      sessionListOrganization: shouldApplyStatus
        ? "all-lanes-by-status"
        : prev?.sessionListOrganization ?? null,
      expandSectionId: shouldApplyStatus && targetSectionId
        ? targetSectionId
        : prev?.expandSectionId ?? null,
    }));
    if (laneDeterminable) stripUrlFilterParams();
  }, [ensureSessionLoaded, hydratingSessionIds, isWorkRoute, lanes, machineRouter, projectStateKey, searchParams, sessionsById, setProjectViewState, stripUrlFilterParams]);

  // Migrate legacy org modes to supported modes
  useEffect(() => {
    if (
      sessionListOrganization !== "all-lanes-by-status" &&
      sessionListOrganization !== "by-lane" &&
      sessionListOrganization !== "by-time"
    ) {
      setProjectViewState({ sessionListOrganization: "by-lane" });
    }
  }, [sessionListOrganization, setProjectViewState]);

  // Reset stale lane filter when the selected lane no longer exists
  useEffect(() => {
    if (filterLaneId === "all" || lanes.length === 0) return;
    if (!lanes.some((l) => l.id === filterLaneId)) {
      setProjectViewState({ laneFilter: "all" });
    }
  }, [filterLaneId, lanes, setProjectViewState]);

  useEffect(() => {
    if (!isWorkRoute) return;
    const sessionParam = (searchParams.get("sessionId") ?? "").trim();
    if (!sessionParam) {
      appliedQuerySessionIdRef.current = null;
      supersededUrlSearchRef.current = null;
      return;
    }
    if (isWebClientMode() && supersededUrlSearchRef.current !== null) {
      if (searchParams.toString() === supersededUrlSearchRef.current) return;
      supersededUrlSearchRef.current = null;
    }
    // Key the apply-once guard by session AND anchor: re-opening the same
    // session at a different event/offset must set a fresh pending anchor.
    const eventRaw = (searchParams.get("event") ?? "").trim();
    const offsetRaw = (searchParams.get("offset") ?? "").trim();
    const callRaw = (searchParams.get("call") ?? "").trim();
    if (callRaw === "1" && callLinkSeenRef.current?.key !== location.key) {
      callLinkSeenRef.current = { key: location.key, at: Date.now() };
    }
    const applyKey = `${sessionParam}|${eventRaw}|${offsetRaw}|${callRaw}`;
    if (appliedQuerySessionIdRef.current === applyKey) return;
    if (pendingProjectSwitchRef.current != null) return;

    const session = sessionsById.get(sessionParam);
    if (!session) return;

    appliedQuerySessionIdRef.current = applyKey;
    // A launch's open that a new draft has overtaken (`noteLaunchUrlOpen`):
    // the draft keeps the screen, and the chat stays a row in the list.
    if (searchParams.get(LAUNCH_URL_OPEN_PARAM) === "1" && !takeLaunchUrlOpenAllowed(session.id)) {
      stripUrlFilterParams();
      return;
    }
    // Deeplink anchors (?event=<seq> for chat, ?offset=<bytes> for terminal
    // scrollback) are handed off one-shot to the session's content surface.
    setPendingSessionAnchor(session.id, {
      event: /^\d+$/.test(eventRaw) ? Number(eventRaw) : undefined,
      offset: /^\d+$/.test(offsetRaw) ? Number(offsetRaw) : undefined,
    });
    if (callRaw === "1") {
      const seenAt = callLinkSeenRef.current?.at ?? Date.now();
      if (Date.now() - seenAt > PENDING_VOICE_CALL_TTL_MS) showCallNotStarted("slow");
      else requestPendingVoiceCall({ kind: "session", sessionId: session.id }, seenAt);
      // Transiently leave board mode and focus grid so the session's chat
      // composer mounts and consumes the pending voice call without overwriting
      // the user's persisted view preferences.
      setDeeplinkViewOverride((prev) => ({
        laneFilter: prev?.laneFilter ?? null,
        sessionListOrganization: prev?.sessionListOrganization ?? null,
        expandSectionId: prev?.expandSectionId ?? null,
        workViewMode: "list",
        workFocusGrid: false,
      }));
    }
    selectLaneForActiveTab(session.id);
    focusSession(session.id);
    setProjectViewState((prev) => {
      const nextOpen = prev.openItemIds.includes(session.id)
        ? prev.openItemIds
        : [...prev.openItemIds, session.id];
      if (
        arraysEqual(prev.openItemIds, nextOpen)
        && prev.activeItemId === session.id
        && prev.selectedItemId === session.id
      ) {
        return prev;
      }
      return {
        ...prev,
        openItemIds: nextOpen,
        activeItemId: session.id,
        selectedItemId: session.id,
      };
    });
  }, [focusSession, isWorkRoute, location.key, searchParams, selectLaneForActiveTab, sessionsById, setProjectViewState, stripUrlFilterParams]);

  useEffect(() => {
    const hostPin = tabCopyPinRef.current;
    if (!listShown || !hostPin) return;
    const unsubExit = window.ade.pty.onExit((event) => {
      const currentProjectRoot = projectRootRef.current;
      if (event.projectRoot && event.projectRoot !== currentProjectRoot) return;
      markSessionListDirtyOrRefresh(120);
    }, hostPin);
    const intervalMs = isRemoteProject
      ? REMOTE_RUNNING_SESSION_REFRESH_INTERVAL_MS
      : LOCAL_RUNNING_SESSION_REFRESH_INTERVAL_MS;
    const t = setInterval(() => {
      // On macOS, `document.visibilityState` stays "visible" when the window is
      // covered by another app. Pause the fallback poll while blurred; push
      // listeners remain active and focus triggers an immediate catch-up.
      if (!isWindowActive()) return;
      if (!hasRunningSessionsRef.current) return;
      scheduleBackgroundRefresh(180);
    }, intervalMs);
    return () => {
      try {
        unsubExit();
      } catch {
        // ignore
      }
      clearInterval(t);
    };
  }, [isRemoteProject, listShown, markSessionListDirtyOrRefresh, projectRoot, scheduleBackgroundRefresh, tabCopyPinKey]);

  useEffect(() => {
    const hostPin = tabCopyPinRef.current;
    if (!listShown || !hostPin) return;
    const unsubscribe = window.ade.agentChat.onEvent((payload) => {
      if (!shouldRefreshSessionListForChatEvent(payload)) return;
      markSessionListDirtyOrRefresh(220);
    }, hostPin, { mode: "lifecycle" });
    return unsubscribe;
  }, [bumpSessionHydrationGen, listShown, markSessionListDirtyOrRefresh, tabCopyPinKey]);

  useEffect(() => {
    const hostPin = tabCopyPinRef.current;
    if (!listShown || !hostPin) return;
    const MAX_SINGLE_ROW_PATCH_BURST = 6;
    const SINGLE_ROW_BURST_WINDOW_MS = 120;
    const burstIds = new Set<string>();
    let burstResetTimer: number | null = null;
    const decorateSingleRow = (row: TerminalSessionSummary): TerminalSessionSummary => {
      let decorated = row;
      const now = Date.now();
      const pendingPin = pendingPinsRef.current.get(decorated.id);
      if (pendingPin) {
        if (pendingPin.expiresAtMs <= now && !pinWritesRef.current.has(decorated.id)) {
          pendingPinsRef.current.delete(decorated.id);
        } else if (Boolean(decorated.pinned) !== pendingPin.pinned) {
          decorated = { ...decorated, pinned: pendingPin.pinned };
        } else if (!pinWritesRef.current.has(decorated.id)) {
          pendingPinsRef.current.delete(decorated.id);
        }
      }
      decorated = applyPendingLocalWorkGroupToRow(decorated, now);
      const stopped = stoppedRuntimeSessionsRef.current.get(decorated.id);
      if (stopped) {
        if (stopped.expiresAtMs <= now || decorated.status !== "running" || (decorated.ptyId && decorated.ptyId !== stopped.ptyId)) {
          stoppedRuntimeSessionsRef.current.delete(decorated.id);
        } else {
          decorated = {
            ...decorated,
            ptyId: null,
            status: "disposed",
            runtimeState: "killed",
            endedAt: decorated.endedAt ?? stopped.endedAt,
            exitCode: null,
          };
        }
      }
      return decorated;
    };

    const findKnownRow = (id: string): TerminalSessionSummary | undefined => (
      sessionsRef.current.find((session) => session.id === id)
      ?? hydratedLocalSessionsRef.current.get(id)
      ?? olderLocalRowsRef.current.get(id)
    );
    const removalNeedsListRefresh = (row: TerminalSessionSummary | undefined): boolean => Boolean(
      row && (row.rolledUpSubagent || (row.rolledUpSubagentCount ?? 0) > 0
        || (row.settledSubagentCount ?? 0) > 0 || (row.spawnKind === "subagent" && Boolean(row.settledAt))),
    );

    const unsubscribe = window.ade.sessions.onChanged((event) => {
      const changedId = event?.sessionId?.trim();
      const previousKnown = changedId ? findKnownRow(changedId) : undefined;
      const inHydrated = Boolean(changedId && hydratedLocalSessionsRef.current.has(changedId));
      const inOlderPage = Boolean(changedId && olderLocalRowsRef.current.has(changedId));
      const knownInHost = Boolean(previousKnown);
      if (changedId && event.reason === "deleted") {
        bumpSessionHydrationGen(changedId);
        updateRetainedRow(changedId, null);
      }
      if (changedId) {
        burstIds.add(changedId);
        if (burstResetTimer == null) {
          burstResetTimer = window.setTimeout(() => {
            burstResetTimer = null;
            burstIds.clear();
          }, SINGLE_ROW_BURST_WINDOW_MS);
        }
      }
      const canPatchSingleRow = Boolean(
        changedId
        && knownInHost
        && burstIds.size <= MAX_SINGLE_ROW_PATCH_BURST
        && (
          event.reason === "deleted"
          || (event.reason === "meta-updated" && typeof window.ade?.sessions?.get === "function")
        ),
      );
      if (canPatchSingleRow && changedId) {
        if (event.reason === "deleted") {
          hostSessionMutationRevRef.current += 1;
          hydratedLocalSessionsRef.current.delete(changedId);
          removeSessionListCacheRow(hostPin, changedId);
          setHostSessions((prev) => prev.filter((session) => session.id !== changedId));
          if (removalNeedsListRefresh(previousKnown)) {
            markSessionListDirtyOrRefresh(80);
          }
          return;
        }
        const requestedStateKey = projectStateKeyRef.current;
        const requestedAccount = accountReadStamp();
        const requestedGen = bumpSessionHydrationGen(changedId);
        void getSessionAuthoritativeCoalesced(changedId, hostPin)
          .then((fresh) => {
            if (
              projectStateKeyRef.current !== requestedStateKey
              || !isReadStillOwned(hostPin.key, requestedAccount)
              || (sessionHydrationGenRef.current.get(changedId) ?? 0) !== requestedGen
            ) {
              return;
            }
            hostSessionMutationRevRef.current += 1;
            const previous = findKnownRow(changedId) ?? previousKnown;
            if (!fresh || fresh.archivedAt || isDisposedWorkShell(fresh)) {
              hydratedLocalSessionsRef.current.delete(changedId);
              updateRetainedRow(changedId, null);
              removeSessionListCacheRow(hostPin, changedId);
              setHostSessions((prev) => prev.filter((session) => session.id !== changedId));
              if (removalNeedsListRefresh(previous)) {
                markSessionListDirtyOrRefresh(80);
              }
              return;
            }
            const refreshAncestors = fresh.rolledUpSubagent || previous?.rolledUpSubagent
              || fresh.rolledUpSubagentCount !== previous?.rolledUpSubagentCount || Boolean(
              (fresh.spawnKind === "subagent" || previous?.spawnKind === "subagent")
              && Boolean(fresh.settledAt) !== Boolean(previous?.settledAt),
            );
            const decorated = decorateSingleRow(fresh);
            if (inHydrated && hydratedLocalSessionsRef.current.has(changedId)) {
              touchLruMapEntry(hydratedLocalSessionsRef.current, decorated.id, decorated, MAX_HYDRATED_SESSIONS_PER_SCOPE);
            }
            updateRetainedRow(changedId, decorated);
            patchSessionListCacheRow(hostPin, fresh);
            setHostSessions((prev) => reconcileRowsById(prev, upsertSessionByStartedAt(prev, decorated)));
            if (refreshAncestors) {
              markSessionListDirtyOrRefresh(80);
            }
          })
          .catch((error) => {
            if (!isUnsupportedGetSessionError(error)) {
              captureError(error, {
                level: "warning",
                handled: true,
                fingerprint: ["work", "revalidate-hydrated-local-session"],
                extra: { sessionId: changedId },
              });
            }
            markSessionListDirtyOrRefresh(80);
          });
        return;
      }
      if (changedId && (inHydrated || inOlderPage)) {
        if (event.reason === "deleted") {
          hostSessionMutationRevRef.current += 1;
          hydratedLocalSessionsRef.current.delete(changedId);
          setHostSessions((prev) => prev.filter((session) => session.id !== changedId));
        } else if (typeof window.ade?.sessions?.get === "function") {
          const requestedStateKey = projectStateKeyRef.current;
          const requestedAccount = accountReadStamp();
          const requestedGen = bumpSessionHydrationGen(changedId);
          void getSessionAuthoritativeCoalesced(changedId, hostPin)
            .then((fresh) => {
              if (
                projectStateKeyRef.current !== requestedStateKey
                || !isReadStillOwned(hostPin.key, requestedAccount)
                || (sessionHydrationGenRef.current.get(changedId) ?? 0) !== requestedGen
              ) {
                return;
              }
              hostSessionMutationRevRef.current += 1;
              if (!fresh || fresh.archivedAt) {
                hydratedLocalSessionsRef.current.delete(changedId);
                updateRetainedRow(changedId, null);
                setHostSessions((prev) => prev.filter((session) => session.id !== changedId));
                return;
              }
              const decorated = decorateSingleRow(fresh);
              if (inHydrated && hydratedLocalSessionsRef.current.has(changedId)) {
                touchLruMapEntry(hydratedLocalSessionsRef.current, decorated.id, decorated, MAX_HYDRATED_SESSIONS_PER_SCOPE);
              }
              updateRetainedRow(changedId, decorated);
              setHostSessions((prev) => reconcileRowsById(prev, upsertSessionByStartedAt(prev, decorated)));
            })
            .catch((error) => {
              if (!isUnsupportedGetSessionError(error)) {
                captureError(error, {
                  level: "warning",
                  handled: true,
                  fingerprint: ["work", "revalidate-hydrated-local-session"],
                  extra: { sessionId: changedId },
                });
              }
            });
        }
      }
      markSessionListDirtyOrRefresh(80);
    }, hostPin);
    return () => {
      if (burstResetTimer != null) window.clearTimeout(burstResetTimer);
      unsubscribe();
    };
  }, [bumpSessionHydrationGen, listShown, markSessionListDirtyOrRefresh, tabCopyPinKey, updateRetainedRow]);

  useEffect(() => {
    return () => {
      if (backgroundRefreshTimerRef.current != null) {
        window.clearTimeout(backgroundRefreshTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!listShown) return;
    const refreshVisibleWork = () => {
      if (document.visibilityState !== "visible") return;
      const hadHiddenChanges = pendingHiddenSessionRefreshRef.current;
      pendingHiddenSessionRefreshRef.current = false;
      if (isRemoteProject && !hadHiddenChanges) return;
      invalidateSessionListCache();
      scheduleBackgroundRefresh(hadHiddenChanges ? 20 : 120);
    };
    const unsubscribeActive = subscribeWindowActive(() => {
      if (isWindowActive()) refreshVisibleWork();
    });
    return () => {
      unsubscribeActive();
    };
  }, [isRemoteProject, listShown, scheduleBackgroundRefresh]);

  // Cancel/Delete (or a fallback to the legacy launch path) removed a launch:
  // close its tab and, if it was on screen, go back to the draft of that kind so
  // the restored prompt is right there.
  useEffect(() => subscribeChatLaunchClosed((detail) => {
    const scopeMatches = matchesChatLaunchProjectScope(detail, { bindingKey: activeBindingKey, projectRoot })
      || (Boolean(detail.bindingKey) && crossMachineBindingKeys.has(detail.bindingKey!));
    const itemId = detail.sessionId ?? detail.launchId;
    setProjectViewState((prev) => {
      const hasTabOpen = prev.openItemIds.includes(itemId)
        || prev.activeItemId === itemId
        || prev.selectedItemId === itemId;
      // Ignore notices from other projects unless this tab actually holds the launch open
      // (e.g., a cross-machine launch cancelled from another device).
      if (!scopeMatches && !hasTabOpen) return prev;
      const nextOpen = prev.openItemIds.filter((id) => id !== itemId);
      const wasShown = prev.activeItemId === itemId || prev.selectedItemId === itemId;
      // A prompt coming back goes to the draft of its kind; a launch cancelled
      // elsewhere only closes its tab and leaves the draft the user is on alone.
      const toDraft = wasShown || (scopeMatches && prev.activeItemId == null && detail.restoresPrompt === true);
      if (!toDraft && nextOpen.length === prev.openItemIds.length) return prev;
      return {
        ...prev,
        openItemIds: nextOpen,
        // A lane launch has no draft of its own (it starts nothing): the chat draft.
        ...(toDraft ? { activeItemId: null, selectedItemId: null, draftKind: detail.kind === "cli" ? "cli" as const : "chat" as const } : {}),
      };
    });
  }), [activeBindingKey, crossMachineBindingKeys, projectRoot, setProjectViewState]);

  // The launch-pin registry keeps the machine after the launch itself is gone.
  useEffect(() => {
    if (!launchPins) return;
    for (const [sessionId, pin] of launchPins) machineRouter.rememberSessionPin({ sessionId }, pin);
  }, [launchPins, machineRouter]);

  const filtered = useMemo(() => {
    // Filtering here is active-binding-only: SessionListPane applies the same
    // controls to its separately rendered cross-machine rows.
    const parsedQuery = parseWorkSearchQuery(q);
    const nowMs = Date.now();
    return listSessions.filter((session) => {
      if (filterLaneId !== "all" && session.laneId !== filterLaneId) return false;
      if (parsedQuery.tracked === "yes" || parsedQuery.tracked === "true") {
        if (!session.tracked) return false;
      } else if (parsedQuery.tracked === "no" || parsedQuery.tracked === "false") {
        if (session.tracked) return false;
      }
      if (!matchesWorkSearchTerms(parsedQuery.terms, [
        session.goal,
        session.title,
        session.laneName,
        sessionLaneDisplayName(session),
        session.toolType,
        session.lastOutputPreview,
        session.summary,
        session.claudeTag,
        session.resumeCommand,
      ])) return false;

      // Keep the inline Work search and Cmd-K's typed facets on the same
      // vocabulary. The machine facet is resolved by the palette's cross-
      // machine index; this active-binding list has no machine dimension.
      return matchesWorkSearchFilters(parsedQuery.filters, {
        lane: [session.laneName, sessionLaneDisplayName(session)],
        provider: [session.toolType ?? ""],
        status: [effectiveFilingBuckets.get(session.id) ?? sessionFilingBucket(session, nowMs)],
        type: [
          session.toolType ?? "",
          isChatToolType(session.toolType) ? "chat" : "terminal",
        ],
      });
    });
  }, [effectiveFilingBuckets, listSessions, filterLaneId, q]);

  const prsByLaneId = useLanePrsByLaneId();
  const laneStatusById = useMemo(() => {
    const map = new Map<string, LaneSummary>();
    for (const lane of lanes) map.set(lane.id, lane);
    return map;
  }, [lanes]);

  /**
   * The chip-filtered view. Deliberately a SEPARATE memo layered on top of
   * `filtered` rather than an extra clause inside it: `filtered` is exported and
   * drives counts elsewhere, and the snooze-deadline effect below must keep
   * seeing rows a chip is hiding — otherwise a snoozed row filtered off screen
   * stops scheduling its own wake and never comes back.
   *
   * With no chips set this returns `filtered` BY REFERENCE, so every downstream
   * memo stays referentially stable and the feature costs nothing when unused.
   */
  const adeCloudIndex = useAdeCloudLaneComputers();
  const chipFiltered = useMemo(() => {
    if (isWorkSessionFilterEmpty(workSessionFilters)) return filtered;
    // Every ADE Cloud computer is one "ADE Cloud" machine choice, as in the pane's filter options.
    const filterMachineIdOf = (binding: OpenProjectBinding | null | undefined): string =>
      workFilterMachineId(machineIdForBinding(binding ?? null), binding, adeCloudIndex);
    const activeMachineId = filterMachineIdOf(projectBinding);
    // A pending-launch stand-in for a chat whose lane lives on another machine
    // is listed in this active-binding roster (that machine's slice does not
    // have its chat yet), so the machine filter must judge it by its OWN
    // binding — otherwise selecting the foreign machine hides it and selecting
    // this machine wrongly shows it. Once the real row lands it appears in the
    // pane's foreign rows, which the pane filters by the same machine id.
    const launchMachineIdBySessionId = new Map<string, string>();
    for (const source of chatLaunchRowSources) {
      if (source.snapshot.kind === "lane" || !source.binding) continue;
      // A launch that copied the project first is listed in this tab, but its chat runs on the other computer.
      const hostKey = source.snapshot.cloud ? source.bindingKey : chatLaunchBindingKey(source.binding);
      if (hostKey === activeChatLaunchBindingKey) continue;
      launchMachineIdBySessionId.set(chatLaunchRowId(source.snapshot), filterMachineIdOf(source.binding));
    }
    const ctx = {
      nowMs: Date.now(),
      // Union answer on purpose: the chip asks "does this lane have a PR at
      // all", and a filtered session row carries no machine to key on. Badges
      // use the machine-scoped lookups instead — see `lanePrsForMachine`.
      laneHasPr: (laneId: string) => laneHasAnyPr(prsByLaneId, laneId),
      laneIsDirty: (laneId: string) => laneStatusById.get(laneId)?.status.dirty === true,
      // This roster is the tab's own machine; other machines filter in the pane.
      machineId: activeMachineId,
      effectiveFilingBuckets,
    };
    return filtered.filter((session) => matchesWorkSessionFilters(session, workSessionFilters, {
      ...ctx,
      machineId: launchMachineIdBySessionId.get(session.id) ?? activeMachineId,
    }));
  }, [
    activeChatLaunchBindingKey,
    adeCloudIndex,
    chatLaunchRowSources,
    effectiveFilingBuckets,
    filtered,
    workSessionFilters,
    prsByLaneId,
    laneStatusById,
    projectBinding,
  ]);

  const {
    runningFiltered,
    awaitingInputFiltered,
    needsYouFiltered,
    restingFiltered,
    endedFiltered,
    settledFiltered,
    snoozedFiltered,
  } = useMemo(
    () => partitionRosterForBoard(chipFiltered, effectiveFilingBuckets, filingNowMs),
    [chipFiltered, effectiveFilingBuckets, filingNowMs],
  );

  /**
   * The board's four columns, layered on the list's buckets in the same style
   * as `chipFiltered` is layered on `filtered`: one memo, one derivation, and
   * the board can never disagree with the list about what is running.
   *
   * The PR lookup is the BOUND machine's, not the union: this hook only ever
   * describes the active binding's roster (foreign rows are the pane's own
   * cross-machine subscription), so a foreign lane's CI must not be able to
   * park a local row in Waiting.
   */
  const workBoardModel = useMemo(
    () => buildWorkBoardModel({
      runningFiltered,
      needsYouFiltered,
      restingFiltered,
      endedFiltered,
      settledFiltered,
      snoozedFiltered,
      laneWaitingReason: (laneId) => lanePrWaitingReason(boundMachineLanePrs(prsByLaneId, laneId)),
      busySubagentParentIds: parentsWithAnyBusySubagents(allKnownSessions, filingNowMs),
      nowMs: filingNowMs,
    }),
    [
      allKnownSessions,
      filingNowMs,
      endedFiltered,
      needsYouFiltered,
      prsByLaneId,
      restingFiltered,
      runningFiltered,
      settledFiltered,
      snoozedFiltered,
    ],
  );

  // Exactly one timer, armed only while something is snoozed, parked on a
  // scheduled wake, mid-turn with a turn-stall deadline, or approaching the 3h
  // stale bar (`SESSION_STALE_AFTER_MS`), firing at the soonest deadline
  // (clamped so a 100-year "until I'm asked" snooze can't overflow setTimeout).
  // A wake's overdue deadline and a subagent's turn-stall / stale deadlines
  // move the affected card out of Waiting. No polling and no document-level
  // listener.
  //
  // Reads the complete Work roster, NOT a filtered view, on purpose: a snoozed
  // row or stalled/stale subagent hidden by search, lane, status chips, or a
  // foreign-machine slice must still schedule its own wake so its filing
  // bucket and Board Waiting column stay fresh when visible.
  useEffect(() => {
    if (!listShown) return undefined;
    const deadlines = [
      nextSnoozeDeadlineMs(allKnownSessions, filingNowMs),
      nextScheduledWakeDeadlineMs(allKnownSessions, filingNowMs),
      nextTurnStallDeadlineMs(allKnownSessions, filingNowMs),
      nextSessionStaleDeadlineMs(allKnownSessions, filingNowMs),
    ].filter((value): value is number => value != null);
    if (deadlines.length === 0) return undefined;
    const deadlineMs = Math.min(...deadlines);
    const delay = Math.min(Math.max(deadlineMs - Date.now() + 50, 250), SNOOZE_TICK_MAX_DELAY_MS);
    const timer = window.setTimeout(() => setSnoozeEpoch((value) => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [allKnownSessions, filingNowMs, listShown, snoozeEpoch]);

  const sessionsGroupedByLane = useMemo(() => {
    if (sessionListOrganization !== "by-lane") return null;
    const map = new Map<string, TerminalSessionSummary[]>();
    for (const s of chipFiltered) {
      const list = map.get(s.laneId) ?? [];
      list.push(s);
      map.set(s.laneId, list);
    }
    // A pinned chat leads its lane.
    for (const [laneId, list] of map) map.set(laneId, pinnedFirst(list));
    return map;
  }, [sessionListOrganization, chipFiltered]);

  const runningSessions = useMemo(
    () => [...sessionsById.values()].filter((session) => session.status === "running"),
    [sessionsById],
  );

  const gridLayoutId = useMemo(
    () => `work:grid:tiling:v1:${projectStateKey ?? "global"}`,
    [projectStateKey],
  );

  const selectedSession = useMemo(
    () => (selectedSessionId ? sessionsById.get(selectedSessionId) ?? null : null),
    [selectedSessionId, sessionsById],
  );
  // Rows this page has listed since the project opened. Until the grace ends,
  // an open row never listed yet is still loading, not gone.
  const seenSessionIdsRef = useRef(new Set<string>());
  const restoredTabsCheckedRef = useRef(false);
  const [unseenOpenRowGraceOver, setUnseenOpenRowGraceOver] = useState(false);
  useEffect(() => {
    seenSessionIdsRef.current = new Set();
    restoredTabsCheckedRef.current = false;
    setUnseenOpenRowGraceOver(false);
    const timer = window.setTimeout(() => setUnseenOpenRowGraceOver(true), UNSEEN_OPEN_ROW_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [projectStateKey]);
  const wakeCarryPendingRef = useRef(false);
  const canPruneSessionIndex = useCallback(
    () => pendingProjectSwitchRef.current == null && hasAuthoritativeSessionsRef.current && !wakeCarryPendingRef.current,
    [],
  );

  const previousTerminalRosterRef = useRef<{
    projectStateKey: string;
    accountStamp: ReturnType<typeof accountReadStamp>;
    roster: TerminalRoster;
    missingOwners: Map<string, string>;
  } | null>(null);
  const boundRestingRowsRef = useRef<{
    projectStateKey: string;
    targetId: string;
    accountStamp: ReturnType<typeof accountReadStamp>;
    rows: Map<string, TerminalSessionSummary>;
  } | null>(null);
  const boundRemoteTargetId = projectBinding?.kind === "remote" ? projectBinding.targetId : null;

  useEffect(() => {
    if (!projectStateKey) return;
    // Don't prune open tabs until sessions have been fetched at least once for
    // this project. On remount or warm cache hydration, `sessions` can briefly
    // reflect the previous project — pruning then drops the destination tabs.
    if (pendingProjectSwitchRef.current != null) return;
    // When the active remote cloud tab wakes up, `crossMachineLanes.ts` drops
    // its resting saved-copy slice so live RPCs take over immediately. Carry any
    // open/active/grid saved chat from that dropped slice into local hydrated rows
    // (and remap open/grid saved terminal tabs to their live session ID) and
    // revalidate against the woken computer so older settled rows outside
    // page 1 are never closed on wake.
    wakeCarryPendingRef.current = false;
    const wakeProtectedIds = new Set<string>();
    const view = appStore.getState().workViewByProject[projectStateKey];
    const candidates = new Set([...(view?.openItemIds ?? []), view?.activeItemId, view?.selectedItemId,
      ...(view?.gridSets ?? []).flatMap((grid) => grid.sessionIds)]);
    const roster = { sessionsById, slices: retainedCrossMachineSlices, boundRemoteTargetId };
    const last = previousTerminalRosterRef.current;
    const previous = last?.projectStateKey === projectStateKey && isAccountReadCurrent(last.accountStamp) ? last : null;
    const missingOwners = previous?.missingOwners ?? new Map<string, string>();
    const terminalSwaps = terminalTabSwaps(
      candidates,
      roster,
      previous?.roster ?? null,
      (target) => accountMachineKeyForTargetId(target) ?? savedChatsMachineKey(target),
      machineOnline,
      missingOwners,
    );
    previousTerminalRosterRef.current = { projectStateKey, accountStamp: accountReadStamp(), roster, missingOwners };
    const boundRestingSlice = boundRemoteTargetId
      ? retainedCrossMachineSlices.find((machine) => machine.machineId === boundRemoteTargetId) ?? null
      : null;
    if (boundRemoteTargetId && boundRestingSlice && boundRestingSlice.computerGone !== true) {
      boundRestingRowsRef.current = {
        projectStateKey,
        targetId: boundRemoteTargetId,
        accountStamp: accountReadStamp(),
        rows: new Map(boundRestingSlice.sessions.map((row) => [row.id, row])),
      };
    } else if (
      boundRemoteTargetId
      && !boundRestingSlice
      && boundRestingRowsRef.current?.projectStateKey === projectStateKey
      && boundRestingRowsRef.current.targetId === boundRemoteTargetId
      && isAccountReadCurrent(boundRestingRowsRef.current.accountStamp)
      && machineOnline(boundRemoteTargetId)
    ) {
      const droppedRows = boundRestingRowsRef.current.rows;
      boundRestingRowsRef.current = null;
      const openState = appStore.getState().workViewByProject[projectStateKey];
      if (openState && droppedRows.size > 0) {
        // Add selected/active tabs last so LRU eviction keeps them protected.
        const seenCandidateIds = new Set<string>();
        const orderedOpenIds: string[] = [];
        const addCandidate = (id: string | null | undefined) => {
          if (!id || seenCandidateIds.has(id)) return;
          seenCandidateIds.add(id);
          orderedOpenIds.push(id);
        };
        for (const id of openState.openItemIds) {
          if (id !== openState.activeItemId && id !== openState.selectedItemId) addCandidate(id);
        }
        for (const set of openState.gridSets ?? []) {
          for (const id of set.sessionIds) {
            if (id !== openState.activeItemId && id !== openState.selectedItemId) addCandidate(id);
          }
        }
        if (openState.selectedItemId && openState.selectedItemId !== openState.activeItemId) {
          addCandidate(openState.selectedItemId);
        }
        addCandidate(openState.activeItemId);
        const carriedRows: TerminalSessionSummary[] = [];
        for (const id of orderedOpenIds) {
          if (sessionsById.has(id)) continue;
          const dropped = droppedRows.get(id);
          if (!dropped || dropped.archivedAt) continue;
          const savedTerminal = isSavedTerminalSession(dropped) ? savedTerminalAddress(id) : null;
          const targetId = savedTerminal?.sessionId ?? id;
          if (savedTerminal) terminalSwaps.set(id, targetId);
          wakeProtectedIds.add(targetId);
          if (sessionsById.has(targetId)) continue;
          const { cloudSavedCopy: _saved, ...carriedBase } = dropped;
          const carried = targetId === id ? carriedBase : { ...carriedBase, id: targetId };
          touchLruMapEntry(hydratedLocalSessionsRef.current, targetId, carried, MAX_HYDRATED_SESSIONS_PER_SCOPE);
          pendingHydratedRevalidationIdsRef.current.add(targetId);
          carriedRows.push(carried);
        }
        if (carriedRows.length > 0) {
          // Hold downstream grid pruning in this same commit until the carried
          // rows land in `sessionsById` on the next render (which re-runs this
          // effect and clears the hold).
          wakeCarryPendingRef.current = true;
          setHostSessions((prev) => carriedRows.reduce((acc, row) => upsertSessionByStartedAt(acc, row), prev));
          scheduleBackgroundRefresh(20);
        }
      }
    } else if (
      !boundRemoteTargetId
      || boundRestingSlice?.computerGone === true
      || boundRestingRowsRef.current?.projectStateKey !== projectStateKey
      || boundRestingRowsRef.current.targetId !== boundRemoteTargetId
      || !isAccountReadCurrent(boundRestingRowsRef.current.accountStamp)
    ) {
      boundRestingRowsRef.current = null;
    } else if (!boundRestingSlice) {
      // The connection snapshot can lag removal of the resting slice.
      for (const id of candidates) {
        if (id && boundRestingRowsRef.current.rows.has(id)) wakeProtectedIds.add(id);
      }
    }
    // Record every session already observed for this project before gating on
    // the local authoritative fetch, so a foreign session that arrived first
    // and later leaves is not misclassified as an unseen row in its grace window.
    const seen = seenSessionIdsRef.current;
    for (const sessionId of sessionsById.keys()) seen.add(sessionId);
    if (!hasAuthoritativeSessionsRef.current) {
      if (terminalSwaps.size) setProjectViewState((prev) => remapTerminalTabs(prev, terminalSwaps));
      return;
    }
    // Open Work tabs are the cross-machine union, not just the active
    // project's refresh result. A foreign chat can stay open while the local
    // session list refreshes, so prune against the same combined index used to
    // render tabs instead of silently dropping every foreign tab.
    // Pending optimistic rows are also live: launchPtySession opens the tab
    // before React flushes setHostSessions, and a concurrent refresh can re-render
    // with a stale sessionsById in between. Dropping those ids makes the new
    // terminal exist in the roster but never appear as a tab.
    const validIds = new Set(sessionsById.keys());
    for (const sessionId of wakeProtectedIds) {
      validIds.add(sessionId);
    }
    for (const sessionId of pendingOptimisticSessionsRef.current.keys()) {
      validIds.add(sessionId);
    }
    // A live launch's reserved session stays valid through the hand-off to the
    // host's own row; dropping it here moved the active tab (see above).
    for (const sessionId of knownLaunchSessionIds) {
      validIds.add(sessionId);
    }
    // A session currently being hydrated on demand (`ensureSessionLoaded`) stays
    // valid until its `sessions.get` settles, so opening an older settled chat
    // does not immediately prune and fall back to `openItemIds[0]`.
    for (const sessionId of hydratingSessionIds) {
      validIds.add(sessionId);
    }

    // A cold start has no previous row to retain. Check restored tabs once
    // against the same live/saved sources as navigation, without redirecting.
    if (!restoredTabsCheckedRef.current && view && tabCopyPinRef.current) {
      restoredTabsCheckedRef.current = true;
      const restored = new Set([...view.openItemIds, view.activeItemId, view.selectedItemId]);
      for (const id of restored) {
        if (!id || seen.has(id) || validIds.has(id) || terminalSwaps.has(id)) continue;
        void ensureSessionLoaded(id, null, null, "restore");
        // The hydratingSessionIds state update takes effect on the next render.
        if (inFlightHydrationRef.current.has(id)) validIds.add(id);
      }
    }

    setProjectViewState((prev) => {
      const {
        openItemIds: mappedOpen,
        activeItemId: mappedActive,
        selectedItemId: mappedSelected,
        gridSets: nextGridSets,
      } = remapTerminalTabs(prev, terminalSwaps);
      if (!unseenOpenRowGraceOver) {
        for (const id of mappedOpen) if (!seen.has(id)) validIds.add(id);
        if (mappedSelected && !seen.has(mappedSelected)) validIds.add(mappedSelected);
      }
      const nextOpen = mappedOpen.filter((id) => validIds.has(id));
      const userIsViewingDraft = mappedActive == null && mappedSelected == null;
      const nextActive =
        userIsViewingDraft
          ? null
          : mappedActive && validIds.has(mappedActive) && nextOpen.includes(mappedActive)
            ? mappedActive
            : nextOpen[0] ?? null;
      const nextSelected =
        userIsViewingDraft
          ? null
          : mappedSelected && validIds.has(mappedSelected)
            ? mappedSelected
            : nextActive;

      if (
        arraysEqual(prev.openItemIds, nextOpen) &&
        prev.activeItemId === nextActive &&
        prev.selectedItemId === nextSelected &&
        nextGridSets === prev.gridSets
      ) {
        return prev;
      }

      return {
        ...prev,
        openItemIds: nextOpen,
        activeItemId: nextActive,
        selectedItemId: nextSelected,
        ...(nextGridSets !== prev.gridSets ? { gridSets: nextGridSets } : {}),
      };
    });
  }, [appStore, boundRemoteTargetId, ensureSessionLoaded, hydratingSessionIds, knownLaunchSessionIds, projectStateKey, retainedCrossMachineSlices, scheduleBackgroundRefresh, sessionsById, setProjectViewState, unseenOpenRowGraceOver]);

  const rememberStoppedRuntime = (ptyId: string, sessionId: string | undefined, endedAt: string) => {
    if (!sessionId) return;
    stoppedRuntimeSessionsRef.current.set(sessionId, {
      ptyId,
      endedAt,
      expiresAtMs: Date.now() + STOPPED_RUNTIME_GUARD_TTL_MS,
    });
  };

  const forgetStoppedRuntime = (sessionId: string | undefined) => {
    if (!sessionId) return;
    stoppedRuntimeSessionsRef.current.delete(sessionId);
  };

  const restorePtyClosed = (previousSessions: readonly TerminalSessionSummary[]) => {
    if (previousSessions.length === 0) return;
    const previousById = new Map(previousSessions.map((session) => [session.id, session] as const));
    setHostSessions((prev) => prev.map((session) => previousById.get(session.id) ?? session));
  };

  const markPtyClosed = (ptyId: string, sessionId?: string): string => {
    const endedAt = new Date().toISOString();
    setHostSessions((prev) =>
      prev.map((session) =>
        session.ptyId === ptyId || (sessionId != null && session.id === sessionId)
          ? {
              ...session,
              ptyId: null,
              status: "disposed" as const,
              runtimeState: "killed" as const,
              endedAt,
              exitCode: null,
            }
          : session,
      ),
    );
    return endedAt;
  };

  const stopRuntime = useCallback(
    async (ptyId: string, sessionId?: string) => {
      const previousSessions = sessionsRef.current.filter((session) =>
        session.ptyId === ptyId || (sessionId != null && session.id === sessionId),
      );
      setClosingPtyIds((prev) => {
        const next = new Set(prev);
        next.add(ptyId);
        return next;
      });
      invalidateSessionListCache();
      const endedAt = markPtyClosed(ptyId, sessionId);
      const session = sessionId
        ? sessionsByIdRef.current.get(sessionId)
        : [...sessionsByIdRef.current.values()].find((candidate) => candidate.ptyId === ptyId);
      const pin = machineRouter.pinForSession(session ?? { ptyId, sessionId });

      let disposeError: unknown = null;
      try {
        const disposeArgs = { ptyId, ...(sessionId ? { sessionId } : {}) };
        // No machine for the session: the stop cannot reach it.
        if (!pin) throw noChatMachineError();
        const result = await window.ade.pty.dispose(disposeArgs, pin);
        if (result?.disposed === false) {
          if (result.reason === "owned-by-peer" || result.reason === "session-mismatch") {
            forgetStoppedRuntime(sessionId);
            restorePtyClosed(previousSessions);
          } else {
            rememberStoppedRuntime(ptyId, sessionId, endedAt);
            machineRouter.forgetSessionPin({ ptyId, sessionId });
          }
        } else {
          rememberStoppedRuntime(ptyId, sessionId, endedAt);
          machineRouter.forgetSessionPin({ ptyId, sessionId });
        }
      } catch (error) {
        disposeError = error;
        forgetStoppedRuntime(sessionId);
        restorePtyClosed(previousSessions);
      } finally {
        setClosingPtyIds((prev) => {
          const next = new Set(prev);
          next.delete(ptyId);
          return next;
        });
        invalidateSessionListCache();
        // Reconcile with the real backend state using a forced read; otherwise
        // an older in-flight session list can briefly resurrect the stopped PTY.
        void refresh({ showLoading: false, force: true }).catch(() => {});
      }
      if (disposeError) throw disposeError;
    },
    [machineRouter, refresh],
  );

  const stopAllRuntimes = useCallback(async () => {
    // "Stop all" spans the combined Work union, including foreign rows. Each
    // stop goes through the same session resolver as an individual stop, so a
    // foreign PTY is disposed on its owning binding while local PTYs keep the
    // unpinned fast path. Chat rows without a PTY are intentionally skipped.
    await Promise.allSettled([
      ...[...sessionsByIdRef.current.values()]
        .filter((session) => Boolean(session.ptyId))
        .filter((session) => session.status === "running")
        .map((session) => stopRuntime(session.ptyId as string, session.id)),
    ]);
  }, [stopRuntime]);

  const launchPtySession = useCallback(
    async (args: WorkPtyLaunchArgs): Promise<WorkPtyLaunchResult> => {
      // A cloud lane's machine is its cloud. A shell there is a shell on the
      // cloud VM — Devin's, through `devin ssh` into the lane's latest session —
      // has no shell to open at all.
      if (args.profile === "shell" && args.command === undefined && args.startupCommand === undefined) {
        const cloud = laneCloudProvider(lanes.find((lane) => lane.id === args.laneId));
        if (cloud === "devin") {
          const lanePin = args.pin ?? machineRouter.pinForSession({ laneId: args.laneId });
          const chats = lanePin
            ? await window.ade.agentChat.list({ laneId: args.laneId }, lanePin).catch(() => [])
            : [];
          const latest = chats
            .filter((chat) => Boolean(chat.devinSessionId))
            .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt))[0];
          if (!latest?.devinSessionId) {
            throw new Error("This lane lives on Devin Cloud. Start a Devin chat here first; the shell opens on its VM.");
          }
          args = {
            ...args,
            title: args.title ?? "Devin VM",
            command: "devin",
            args: ["ssh", normalizeDevinCloudSessionId(latest.devinSessionId), "-o", "StrictHostKeyChecking=accept-new"],
          };
        }
      }
      // The lane's machine starts the shell. A lane with no known machine has
      // nowhere to start it.
      const createPin = args.pin ?? machineRouter.pinForSession({ laneId: args.laneId });
      if (!createPin) throw noChatMachineError();
      // Claude Code exits at once when told to skip permissions as root. On a
      // root machine that hasn't allowed it, ask once for the machine; a no
      // starts the terminal in Accept edits instead of a dead one.
      const claudeFullAccess = args.runtimeCliLaunch
        ? args.runtimeCliLaunch.provider === "claude" && args.runtimeCliLaunch.permissionMode === "full-auto"
        : args.profile === "claude" && args.permissionMode === "full-auto"
          && args.startupCommand === undefined && args.command === undefined && args.args === undefined;
      if (claudeFullAccess && !(await ensureRootFullAccessFor(createPin))) {
        args = args.runtimeCliLaunch
          ? { ...args, runtimeCliLaunch: { ...args.runtimeCliLaunch, permissionMode: "edit" } }
          : { ...args, permissionMode: "edit" };
      }
      // resolveLaunchFields preserves caller intent: any caller-supplied
      // startupCommand/command/args is used as-is, never mixed with defaults
      // from the other fields. Only when the caller passes none of them do
      // we substitute the profile's default launch.
      const launchFields = args.runtimeCliLaunch ? {} : resolveLaunchFields({
        profile: args.profile,
        ...(args.permissionMode !== undefined ? { permissionMode: args.permissionMode } : {}),
        ...(args.startupCommand !== undefined ? { startupCommand: args.startupCommand } : {}),
        ...(args.command !== undefined ? { command: args.command } : {}),
        ...(args.args !== undefined ? { args: args.args } : {}),
        ...(args.env !== undefined ? { env: args.env } : {}),
        ...(args.initialInput !== undefined ? { initialInput: args.initialInput } : {}),
        ...(args.initialInputDelayMs !== undefined ? { initialInputDelayMs: args.initialInputDelayMs } : {}),
      });
      const createArgs = {
        laneId: args.laneId,
        cols: 100,
        rows: 30,
        title: args.title ?? LAUNCH_PROFILE_TITLE[args.profile],
        tracked: args.tracked ?? true,
        toolType: LAUNCH_PROFILE_TOOL_TYPE[args.profile],
        ...(args.startupDelayMs !== undefined ? { startupDelayMs: args.startupDelayMs } : {}),
        ...(launchFields.initialInput !== undefined ? { initialInput: launchFields.initialInput } : {}),
        ...(launchFields.initialInputDelayMs !== undefined ? { initialInputDelayMs: launchFields.initialInputDelayMs } : {}),
        ...(args.linearIssues?.length ? { linearIssues: args.linearIssues } : {}),
        ...(args.runtimeCliLaunch ? { runtimeCliLaunch: args.runtimeCliLaunch } : {}),
        ...launchFields,
      };
      // A CLI launch on a saved Custom provider resolves in the runtime that
      // owns the lane, out of the same account-settings copy the renderer
      // syncs. Make sure that copy holds the preset before the spawn, or the
      // CLI starts on the harness's own sign-in and reports the preset gone.
      await ensureHarnessPresetOnBrain(args.runtimeCliLaunch?.presetId, {
        targetsAnotherMachine: createPin.kind === "remote",
      });
      const result = await window.ade.pty.create(createArgs, createPin);
      machineRouter.rememberSessionPin(result, args.pin);
      if (!canMutatePinnedProjectUi(args.pin)) {
        return result;
      }
      const startedAt = new Date().toISOString();
      const optimisticSession: TerminalSessionSummary = {
        id: result.sessionId,
        laneId: args.laneId,
        laneName: lanes.find((lane) => lane.id === args.laneId)?.name ?? args.laneId,
        ptyId: result.ptyId,
        tracked: args.tracked ?? true,
        pinned: false,
        manuallyNamed: false,
        goal: null,
        toolType: LAUNCH_PROFILE_TOOL_TYPE[args.profile],
        title: args.title ?? LAUNCH_PROFILE_TITLE[args.profile],
        status: "running",
        startedAt,
        endedAt: null,
        archivedAt: null,
        exitCode: null,
        transcriptPath: "",
        headShaStart: null,
        headShaEnd: null,
        lastOutputPreview: null,
        lastActivityAt: null,
        summary: null,
        runtimeState: "running",
        resumeCommand: null,
        resumeMetadata: null,
        chatSessionId: null,
      };
      // A launch pinned to another machine is already owned by the cross-machine
      // union, so its optimistic row belongs in that machine's slice — the same
      // split `TerminalsPage.handleOpenChatSession` makes for chats. Filing it in
      // the active binding's roster instead names it by a lane id only the
      // OTHER machine can resolve, and the sidebar renders it as a loose,
      // laneless "orphaned session" row; since #1013 the union also treats the
      // active roster's ids as claimed, so the same row is suppressed from the
      // foreign lane group where it does belong.
      const runtimePin = args.pin ?? null;
      const belongsToActiveBinding = !runtimePin || sameBindingKey(runtimePin.key, activeBindingKey);
      if (belongsToActiveBinding) {
        pendingOptimisticSessionsRef.current.set(result.sessionId, {
          session: optimisticSession,
          createdAtMs: Date.now(),
        });
        setHostSessions((prev) => upsertSessionByStartedAt(prev, optimisticSession));
      } else {
        seedCrossMachineOptimisticSession(optimisticSession, runtimePin);
      }
      // Invalidate all cache entries so other views (e.g. Lanes tab) pick up
      // the new session on their next refresh.
      invalidateSessionListCache();
      // A launch sent from the new-chat box does not take the screen from a
      // draft asked for while it started; it shows in the list instead.
      if (args.disposition !== "background" && launchMayOpenItsSession(args.newDraftMarkAtSend)) {
        // Lane selection is the active binding's own cursor; pointing it at a
        // lane that lives on another machine selects nothing.
        if (belongsToActiveBinding) selectLane(args.laneId);
        focusSession(result.sessionId);
        openSessionTab(result.sessionId);
      }
      // Reconcile with persisted backend state in the background. The
      // optimistic row already has the returned pty/session ids. Foreground
      // launches open it immediately so TerminalView subscribes before fast
      // TUIs draw their initial frame; background launches leave focus alone.
      void refresh({ showLoading: false, force: true }).catch(() => {});
      return result;
    },
    [
      activeBindingKey,
      canMutatePinnedProjectUi,
      focusSession,
      lanes,
      machineRouter,
      openSessionTab,
      refresh,
      selectLane,
    ],
  );

  const removeSessionFromList = useCallback((sessionId: string) => {
    // Every caller is a delete: the session record is gone for good, so its
    // companion UI record goes with it rather than accumulating until the
    // storage prune evicts a live chat's state instead.
    clearChatCompanionUiState(sessionId);
    bumpSessionHydrationGen(sessionId);
    hydratedLocalSessionsRef.current.delete(sessionId);
    updateRetainedRow(sessionId, null);
    setHostSessions((prev) => prev.filter((session) => session.id !== sessionId));
  }, [bumpSessionHydrationGen, updateRetainedRow]);

  /**
   * Route an imported external session into the Work surface. Mirrors the
   * optimistic-inject + focus path of {@link launchPtySession} for the CLI
   * case (the backend already created the session/pty, so we skip pty.create
   * and adopt the returned ids) and the {@link upsertOptimisticChatSession}
   * focus path for the chat case.
   */
  const adoptImportedSession = useCallback(
    (
      summary: ExternalSessionSummary,
      result: ExternalSessionImportResult,
      source?: ImportedSessionOwner,
    ) => {
      const runtimePin = source?.binding ?? null;
      machineRouter.rememberSessionPin(
        result.kind === "cli"
          ? { sessionId: result.sessionId, ptyId: result.ptyId, laneId: result.laneId }
          : { sessionId: result.chatSessionId, laneId: result.laneId },
        runtimePin,
      );
      if (!canMutatePinnedProjectUi(runtimePin)) return;
      const belongsToActiveBinding = !runtimePin || sameBindingKey(runtimePin.key, activeBindingKey);
      invalidateSessionListCache();
      if (result.kind === "cli") {
        const startedAt = new Date().toISOString();
        const optimisticSession: TerminalSessionSummary = result.session ?? {
          id: result.sessionId,
          laneId: result.laneId,
          laneName: lanes.find((lane) => lane.id === result.laneId)?.name ?? result.laneId,
          ptyId: result.ptyId,
          tracked: true,
          pinned: false,
          manuallyNamed: false,
          goal: null,
          toolType: PROVIDER_TOOL_TYPE[summary.provider],
          title: summary.title || "Imported session",
          status: "running",
          startedAt,
          endedAt: null,
          archivedAt: null,
          exitCode: null,
          transcriptPath: "",
          headShaStart: null,
          headShaEnd: null,
          lastOutputPreview: null,
          lastActivityAt: null,
          summary: null,
          runtimeState: "running",
          resumeCommand: null,
          resumeMetadata: null,
          chatSessionId: null,
        };
        if (belongsToActiveBinding) {
          pendingOptimisticSessionsRef.current.set(result.sessionId, {
            session: optimisticSession,
            createdAtMs: Date.now(),
          });
          setHostSessions((prev) => upsertSessionByStartedAt(prev, optimisticSession));
        } else if (runtimePin) {
          seedCrossMachineOptimisticSession(optimisticSession, runtimePin);
        }
        if (belongsToActiveBinding) selectLane(result.laneId);
        focusSession(result.sessionId);
        openSessionTab(result.sessionId);
      } else {
        if (result.chatSummary) {
          const chat = result.chatSummary;
          const optimistic = buildOptimisticChatSessionSummary({
            session: {
              id: chat.sessionId,
              laneId: chat.laneId,
              provider: chat.provider,
              status: chat.status,
              createdAt: chat.startedAt,
              lastActivityAt: chat.lastActivityAt,
              idleSinceAt: chat.idleSinceAt,
              promptCache: chat.promptCache,
            },
            laneName: lanes.find((lane) => lane.id === chat.laneId)?.name ?? chat.laneId,
          });
          const chatSession = {
            ...optimistic,
            goal: chat.goal ?? null,
            title: chat.title ?? optimistic.title,
            endedAt: chat.endedAt,
            archivedAt: chat.archivedAt ?? null,
            lastOutputPreview: chat.lastOutputPreview,
            summary: chat.summary,
          };
          if (belongsToActiveBinding) {
            setHostSessions((prev) => upsertSessionByStartedAt(prev, chatSession));
          } else if (runtimePin) {
            seedCrossMachineOptimisticSession(chatSession, runtimePin);
          }
        }
        if (belongsToActiveBinding) selectLane(result.laneId);
        focusSession(result.chatSessionId);
        openSessionTab(result.chatSessionId);
        setSelectedSessionId(result.chatSessionId);
      }
      void refresh({ showLoading: false, force: true }).catch(() => {});
    },
    [
      activeBindingKey,
      canMutatePinnedProjectUi,
      focusSession,
      lanes,
      machineRouter,
      openSessionTab,
      refresh,
      selectLane,
      setSelectedSessionId,
    ],
  );

  /**
   * Focus an already-imported session (chat or CLI) that lives in the Work
   * surface, without re-importing. Mirrors the focus path of
   * {@link adoptImportedSession}; the session already exists, so we only load,
   * select and open its tab. Lane selection is resolved from the session id by
   * {@link openSessionTab}.
   */
  const openExistingImportedSession = useCallback(
    (
      ref: { kind: "chat" | "cli"; sessionId: string },
      source?: ImportedSessionOwner,
    ) => {
      machineRouter.rememberSessionPin(
        { sessionId: ref.sessionId },
        source?.binding ?? null,
      );
      // Before the focus: an old session outside the list page is not a row
      // yet, and the tab cleanup closes a tab that has no row and no load.
      void ensureSessionLoaded(ref.sessionId, source?.binding ?? null);
      focusSession(ref.sessionId);
      openSessionTab(ref.sessionId);
      if (ref.kind === "chat") setSelectedSessionId(ref.sessionId);
    },
    [ensureSessionLoaded, focusSession, machineRouter, openSessionTab, setSelectedSessionId],
  );

  /** A launched CLI's terminal started: read its row, so its open tab shows the terminal. It opens and focuses nothing. */
  const loadStartedCli = useCallback((sessionId: string, binding: OpenProjectBinding | null, launchId: string) => {
    if (binding) machineRouter.rememberSessionPin({ sessionId }, binding);
    // Only an older computer gives the terminal an id of its own.
    if (sessionId !== launchId) setProjectViewState((prev) => remapTerminalTabs(prev, new Map([[launchId, sessionId]])));
    void ensureSessionLoaded(sessionId, binding);
  }, [ensureSessionLoaded, machineRouter, setProjectViewState]);

  const loadMoreSettled = useCallback(async () => {
    const tasks: Array<Promise<void>> = [];
    const hostPin = tabCopyPinRef.current;
    const cursor = localSettledCursorRef.current;
    const before = historyBeforeRef.current;
    if (hostPin && (cursor || before !== undefined) && hasMoreLocalSettled && !historyRequestRef.current
      && !loadingMoreLocalSettled && !localSettledExhaustedRef.current) {
      const requestedStateKey = projectStateKeyRef.current;
      const requestedPinKey = hostPin.key;
      const requestedAccount = accountReadStamp();
      const startedPagingEpoch = localSettledPagingEpochRef.current;
      const changes = new Map<string, TerminalSessionSummary | null>();
      historyRequestRef.current = changes;
      setLoadingMoreLocalSettled(true);
      const stillCurrent = () => projectStateKeyRef.current === requestedStateKey
        && tabCopyPinRef.current?.key === requestedPinKey
        && localSettledPagingEpochRef.current === startedPagingEpoch
        && isReadStillOwned(requestedPinKey, requestedAccount);
      const read = async (args: ListSessionsArgs) => {
        if (!stillCurrent()) return [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            window.ade.sessions.list(args, hostPin, { authoritative: true }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Loading older sessions timed out.")), SESSION_LIST_READ_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      tasks.push((async () => {
        const knownIds = new Set(sessionsRef.current.map((row) => row.id));
        let rows: TerminalSessionSummary[];
        let exhausted: boolean;
        if (before !== undefined) {
          const page = await readWorkHistoryPage({ before, knownIds, read });
          if (!stillCurrent()) return;
          if (page.repeated) {
            historyBeforeRef.current = undefined;
            historyUnsupportedRef.current = true;
            setHasMoreLocalSettled(cursor != null);
            return;
          }
          rows = [...page.overlap, ...page.rows];
          historyBeforeRef.current = page.next;
          exhausted = !page.next;
        } else if (cursor) {
          const page = await read({
            limit: LOCAL_SETTLED_PAGE_SIZE, settledLimit: LOCAL_SETTLED_PAGE_SIZE,
            includeArchived: false, excludeSettledSubagents: true, rollUpFinishedSubagents: true, settledOnly: true, settledBefore: cursor,
          });
          if (!stillCurrent()) return;
          rows = page.filter((row) => !row.archivedAt && Boolean(row.settledAt));
          const next = oldestSettledSessionCursor(rows);
          exhausted = !isSettledCursorStrictlyOlder(next, cursor) || rows.length < LOCAL_SETTLED_PAGE_SIZE;
          localSettledCursorRef.current = next;
        } else return;

        const currentById = new Map(sessionsRef.current.map((row) => [row.id, row]));
        const now = Date.now();
        const added: TerminalSessionSummary[] = [];
        for (const row of rows) {
          const current = currentById.get(row.id);
          const candidate = changes.has(row.id) ? changes.get(row.id) : current ?? row;
          if (!candidate || candidate.archivedAt) continue;
          const latest = applyPendingLocalWorkGroupToRow(candidate, now);
          olderLocalRowsRef.current.set(row.id, latest);
          if (!current) added.push(latest);
        }
        if (added.length) {
          // A refresh or event may have delivered a newer copy during the read.
          setHostSessions((prev) => mergeSessionsByStartedAtDesc(added, prev));
        }
        localSettledExhaustedRef.current = exhausted;
        setHasMoreLocalSettled(!exhausted);
      })().catch((error) => {
        if (stillCurrent()) captureError(error, {
          level: "warning", handled: true, fingerprint: ["work", "load-more-local-settled-sessions"],
        });
      }).finally(() => {
        if (historyRequestRef.current === changes) {
          historyRequestRef.current = null;
          setLoadingMoreLocalSettled(false);
        }
      }));
    }
    if (foreignSettledPaging.hasMore && !foreignSettledPaging.loading) {
      tasks.push(loadMoreForeignSettledSessions());
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }, [foreignSettledPaging.hasMore, foreignSettledPaging.loading, hasMoreLocalSettled, loadingMoreLocalSettled]);

  return {
    /** The list is on screen: on Work, or held in the sidebar under CTO or History. */
    listShown,
    projectCliLaunchIds,
    // Raw active-binding inventory; SessionListPane layers foreign rows from
    // the cross-machine store rather than treating them as local refresh data.
    sessions,
    listSessions,
    withSendStarts,
    sessionsById,
    canPruneSessionIndex,
    lanes,
    filtered,
    runningFiltered,
    awaitingInputFiltered,
    endedFiltered,
    settledFiltered,
    hasMoreSettled: hasMoreLocalSettled || foreignSettledPaging.hasMore,
    loadingMoreSettled: loadingMoreLocalSettled || foreignSettledPaging.loading,
    loadMoreSettled,
    snoozedFiltered,
    effectiveFilingBuckets,
    runningSessions,
    visibleSessions,
    gridLayoutId,
    gridSets,
    setGridSets,
    selectedSession,
    loading,
    firstLoadRetrying,
    firstLoadFailure,
    retryFirstLoad,

    filterLaneId,
    setFilterLaneId,

    workSessionFilters,
    setWorkSessionFilters,
    workPinnedLaneIds,
    toggleWorkLanePinned,
    workLaneSortMode,
    setWorkLaneSortMode,
    workFoldBusyLanes,
    setWorkFoldBusyLanes,
    workFocusGrid,
    setWorkFocusGrid,
    workSeenAtBySessionId,
    workLaneOrder,
    reorderWorkLanes,
    q,
    setQ,

    sessionListOrganization,
    setSessionListOrganization,
    workViewMode,
    setWorkViewMode,
    workBoardBuckets: workBoardModel.buckets,
    workBoardWaitingReasons: workBoardModel.waitingReasonBySessionId,
    workCollapsedLaneIds,
    toggleWorkLaneCollapsed,
    workCollapsedTabGroupIds,
    toggleWorkTabGroupCollapsed,
    workCollapsedSectionIds,
    toggleWorkSectionCollapsed,
    sessionsGroupedByLane,
    tabGroups: tabGroupModel.groups,
    tabVisibleSessionIds,
    laneSessionOrder,
    pinnedSessionIds,
    reorderLaneSessions,
    togglePinnedSession,
    setSessionsPinned,
    assignWorkGroupSessions,
    dissolveWorkGroupSessions,
    updateWorkGroupSessions,

    workSidebarOpen,
    setWorkSidebarOpen,
    workSidebarWidthPct,
    setWorkSidebarWidthPct,

    selectedSessionId,
    setSelectedSessionId,

    openItemIds,
    activeItemId,
    setActiveItemId,
    draftKind,
    draftLaneId,
    setDraftLaneId,
    draftMachineId,
    setDraftMachineId,
    showDraftKind,
    openSessionTab,
    selectionRestorer,
    closeTab,

    closingPtyIds,
    refresh,
    ensureSessionLoaded,
    upsertOptimisticChatSession,
    upsertSessionSnapshot,
    removeSessionFromList,
    stopRuntime,
    stopAllRuntimes,
    launchPtySession,
    adoptImportedSession,
    openExistingImportedSession,
    loadStartedCli,

    navigate,
    selectLane,
    focusSession,
    machineRouter,
    resolveSessionRuntimePin: machineRouter.pinForSession,
  };
}

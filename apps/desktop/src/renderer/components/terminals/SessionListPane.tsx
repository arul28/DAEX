import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { Archive, ArrowClockwise, CaretDown, CaretRight, Circle, CircleDashed, CircleNotch, Desktop, Funnel, Kanban, ListBullets, MagnifyingGlass, Moon, NotePencil, PushPin, Square, Terminal, Trash, UsersThree, WarningCircle, X } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { BranchIcon, LaneIcon } from "../ui/vcsIcons";
import { parentChatRowId } from "../../../shared/runtimeClientNames";
import { isTrackedAgentCliToolType, type LaneSummary, type OpenProjectBinding, type PrSummary, type TerminalSessionSummary } from "../../../shared/types";
import { isHiddenFromWork } from "../../../shared/types/sessions";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { openLanePr, selectPrimaryLanePr } from "../../lib/lanePrBadge";
import { LanePrBadge } from "./LanePrBadge";
import type { SessionContextMenuLaneActions, SessionContextMenuOpenIn } from "./SessionContextMenu";
import { boundMachineLanePrs, laneHasAnyPr, lanePrsForMachine, NO_LANE_PRS, useLanePrsByLaneId } from "./useLanePrs";
import { useArchivedMissingLaneIds } from "./useArchivedMissingLanes";
import {
  canonicalInputFromSummary,
  effectiveSessionFilingBuckets,
  sessionCanonicalUiState,
  sessionNeedsYou,
  sessionStatusBucket,
  type SessionFilingBucket,
} from "../../lib/terminalAttention";
import { nextSnoozeDeadlineMs } from "../../lib/sessionSnooze";
import { rootAppStoreApi, selectActiveProjectRoot, useAppStore, useRootAppStore } from "../../state/appStore";
import { isSavedTerminalSession } from "../../state/cloudSavedTerminals";
import { foreignLaneKey, machineBlockedReason } from "../../state/laneMachineRouting";
import { firstRowPerMachine, reconnectingRowNote, sliceUpdatedAtMs, useCrossMachineFreshness } from "../../state/crossMachineLaneMemory";
import { machineIdForBinding, machineIdOfSlot } from "../../../shared/machineIdentity";
import { describeMachineUpdatingShort } from "../../../shared/machineUpdating";
import { useMachinesUpdating, useMachineUpdatingVerdict } from "../remoteTargets/useMachineUpdatingState";
import { machineLabelForBinding, useAdeCloudLaneComputers, useMachineLabelForBinding } from "../../state/adeCloudLaneIndex";
import { workFilterMachineId } from "../../state/workFilterMachine";
import { ADE_CLOUD_MACHINE_ID, ADE_CLOUD_NAME } from "../../../shared/adeCloud/binding";
import { useLaneNamePending } from "../../state/sessionMetadataGeneratingStore";
import { machineShowsConnected, rowShowsConnected } from "../../state/cloudRestingRows";
import {
  MACHINE_READ_FAILURE_NOTICE_THRESHOLD,
  requestCrossMachineLanesForMachine,
  useCloudViewOnScreen,
  useCrossMachineLaneUnion,
  type CrossMachineLaneMarker,
  type CrossMachineLaneRow,
} from "../../state/crossMachineLanes";
import { SupersededLifecycleWriteError, withOptimisticLifecycle } from "../../state/sessionLifecycleOptimism";
import { settleLifecyclePatch, unsettleLifecyclePatch } from "../../lib/sessionLifecycleOverlay";
import { cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { PartialSavedChatsSettleError, settleSavedCloudChats } from "../../state/cloudSavedSessionEdits";
import { resolveLaneAccentColor } from "../../../shared/laneColorPalette";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import { LaneCloudMarker } from "./LaneMachineMarker";
import { isCloudConnectionTarget, isSavedChatsMachineId } from "../../state/cloudSavedChats";
import { laneCloudProvider } from "../../../shared/cloudLanes";
import { SessionCard, SessionListProjectContext } from "./SessionCard";
import { SessionListViewportProvider, VirtualizedSessionChunk } from "./SessionListVirtualizer";
import type { PressUndo } from "../../lib/pressActivation";
import { ToolLogo } from "./ToolLogos";
import { LaneNamingLabel } from "./LaneNamingLabel";
import {
  UNAVAILABLE_MACHINE_NAME,
  WORK_FILTER_FOCUS_CLASS,
  WorkFilterPanel,
  type WorkFilterMachineOption,
} from "./WorkFilterPanel";
import {
  orderWorkLanes,
  workLaneTier,
  WORK_LANE_SORT_MODES,
  type WorkLaneSortMode,
} from "./workLaneOrder";
import {
  applySharedBranchAdjacency,
  applyStackAdjacency,
  consecutiveSharedBranchRuns,
  inboxIdsKeptForSharedBranch,
  sharedBranchClusterKey,
} from "./workLaneBranchClusters";
import { useWorkLaneReorder } from "./useWorkLaneReorder";
import { WorkStackRail } from "./WorkStackRail";
import { LaneFocusStatusDot } from "./LaneFocusStatusDot";
import {
  EMPTY_WORK_SEEN_AT,
  appendFocusQueueSlices,
  collectOwnedOutsideLaneIds,
  countDoneAgentSessions,
  floatReturnedLanes,
  isWorkRowSeen,
  selectFocusQueueSlices,
  workFocusQueueBuckets,
  workRowFocus,
  type WorkFocusQueueBuckets,
  type WorkLaneFocus,
  type WorkLaneFocusStatus,
} from "./workLaneFocus";
import {
  filterRosterStable,
  laneFocusRowsCached,
  lastActivityMsForSessions,
  parseIsoTimestampCached,
  summarizeLaneFocusCached,
} from "./sessionListPerfHelpers";
import { memoWithLatestHandlers } from "../../lib/stableIdentity";
import { useWorkLaneReturnState } from "./useWorkLaneReturnState";
import {
  EMPTY_WORK_SESSION_FILTERS,
  activeWorkSessionFilterLabels,
  isWorkSessionFilterEmpty,
  matchesWorkSessionFilters,
  workToolFamily,
  type WorkSessionFilters,
} from "./workSessionFilters";
import type { WorkDraftKind, WorkGridSet, WorkSessionListOrganization, WorkViewMode } from "../../state/appStore";
import { WorkKanbanBoard, WORK_BOARD_COLUMNS } from "./WorkKanbanBoard";
import { WorkFocusPill, WorkFocusToolbarPager, type WorkFocusPagerModel } from "./WorkFocusGrid";
import { useWorkFocusQueueReport, type WorkFocusQueueItem } from "./useWorkFocusQueueReport";
import type { WorkFocusCardMark } from "./SessionCard";
import { useTurnStallClock } from "../../lib/useTurnStallClock";
import {
  appendForeignMachinesToBoard,
  lanePrWaitingReason,
  pinnedFirst,
  type WorkBoardWaitingReason,
} from "./useWorkSessions";
import {
  isWorkBoardMoveTarget,
  type WorkBoardColumn,
} from "../../../shared/types/chat";
import { moveSessionOnBoard } from "./sessionBoardMoveUi";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { useRemoteTargetPersonFixFailure, useRemoteTargetPhase, useSlowLinkActive } from "../../state/projectMachines";
import { REMOTE_PENDING_SILENCE_CHECK_MS } from "../../../shared/remoteConnectionPhase";
import { findGridSetForSession } from "../../lib/workGrid";
import { LaneEmojiGlyph } from "../lanes/LaneEmojiGlyph";
import { useShowHeldPage } from "../app/projectSidebar/ProjectSidebarSlot";
import { SmartTooltip } from "../ui/SmartTooltip";
import { cn } from "../ui/cn";
import { LaneShareGuestShelfRows, useLaneShareGuestShelfShares, useLaneShareGuestWaitingCount } from "../laneShare/guest/LaneShareGuestShelf";
import { branchNameFromRef } from "../prs/shared/laneBranchTargets";
import { buildPrsRouteSearch } from "../prs/prsRouteState";
import { bindingChipLabel, fireBinding, getEffectiveBinding } from "../../lib/keybindings";
import { laneRailTint, laneSurfaceTint, toneText, fgTint } from "../lanes/laneDesignTokens";
import { canBulkDeleteSession, canBulkStopSession, isChatToolType, primarySessionLabel } from "../../lib/sessions";
import { useWorkLaneContextMenu } from "./useWorkLaneContextMenu";
import { extractError, relativeTimeCompact } from "../../lib/format";
import { getLaneDeleteStatusLabel } from "../../lib/laneDeleteProgress";
import {
  handoffJobLikelyMaterialized,
  handoffLaunchMatchesQuery,
  handoffLaunchStatusMessage,
  handoffLaunchTitle,
  type HandoffLaunchJob,
} from "../../lib/handoffLaunchJobs";
import {
  attachedShellNestParentId,
  nestedSubagentMark,
  parentsWithAnyBusySubagents,
  sessionParentOrLauncherId,
  buildWorkNesting,
  unwrapParentSessionId,
  type NestedSubagentMark,
  type WorkNesting,
} from "../../../shared/sessionSpawnNesting";
import { WorkLeadsShelf, type WorkLeadShelfItem } from "../leads/WorkLeadsShelf";
import { managedChildrenByParent, resolveEffectiveLead, summarizeLeadCrew, useOptimisticLeadVersion } from "../leads/leadApi";
import { QUIET_LABEL_CLASS } from "./sessionListStyles";
import { usePendingChatLaunchLaneIds } from "../../state/chatLaunchStore";
import { openPrInChatToolsPane } from "../chat/chatPrPaneRequests";
import { useMachineLabelForMachine } from "../cloudLane/useMachineLabelForMachine";
import { groupByMachine, useTabCopyPin } from "../../state/repositoryScope";
import { withChatPin } from "../chat/chatMachinePin";
import {
  COMPUTER_DELETED_ROW_NOTE,
  useCloudLaneRowNotes,
  useCloudLanesWithoutComputerRows,
  type CloudLaneRowNote,
} from "../cloudLane/cloudLanesWithoutComputer";
import { useCloudLanePriceNotes } from "../cloudLane/cloudLanePriceNotes";
import { openDraftAndFocusWorkInput } from "../work/workShortcuts";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import {
  UNGROUPED_WORK_GROUP_KEY,
  collectWorkGroups,
  compareWorkGroupLaneClusterOrder,
  compareWorkGroupMemberOrder,
  compareWorkGroupOrder,
  resolveWorkGroupAccentColor,
  sameWorkGroup,
  workGroupCanonicalKey,
  workGroupFolds,
  workGroupKey,
  type SessionWorkGroup,
  type WorkGroupMemberFocusInput,
} from "../../../shared/workGroups";
import {
  WORK_GROUP_LANE_DND_MIME,
  WorkGroupEditDialog,
  WorkGroupGlyph,
  WorkGroupHeaderContextMenu,
  clearWorkGroupDrag,
  getActiveWorkGroupDrag,
  hasWorkGroupDragMime,
  readWorkGroupDropPayload,
  resolveWorkGroupDropKind,
  startWorkGroupDrag,
  useHasDraggedGroupedSession,
  type WorkGroupLaneDragPayload,
} from "./WorkGroupUi";


const EMPTY_GRID_SETS: WorkGridSet[] = [];
const EMPTY_SESSIONS: TerminalSessionSummary[] = [];
const EMPTY_LANE_IDS: string[] = [];
const EMPTY_FOCUS_BUCKETS: WorkFocusQueueBuckets = { urgent: [], done: [] };
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_BOOLEAN_MAP: ReadonlyMap<string, boolean> = new Map();
const EMPTY_SUBAGENTS_MAP: ReadonlyMap<string, TerminalSessionSummary[]> = new Map();
const EMPTY_WORK_GROUP_FOCUS: {
  foldsByGroupKey: ReadonlyMap<string, boolean>;
  foldedSessionIds: ReadonlySet<string>;
  unfoldedSessionIds: ReadonlySet<string>;
  waitingSessionIds: ReadonlySet<string>;
} = {
  foldsByGroupKey: EMPTY_BOOLEAN_MAP,
  foldedSessionIds: EMPTY_STRING_SET,
  unfoldedSessionIds: EMPTY_STRING_SET,
  waitingSessionIds: EMPTY_STRING_SET,
};

type UnfilteredWorkGroupMeta = {
  hasLive: boolean;
  snoozedCount: number;
  settledCount: number;
  createdMs: number | null;
  latestMs: number | null;
  hasPinnedLiveLane: boolean;
  hasPinnedAnyLane: boolean;
  /** Each lane cluster's sort times, by `WorkGroupMember.laneKey`: its live chats only. */
  liveLaneTimes: Map<string, { createdMs: number | null; latestMs: number | null }>;
};

const EMPTY_WORK_GROUP_META_MAP: ReadonlyMap<string, UnfilteredWorkGroupMeta> = new Map();

function parseFiniteMs(iso: string | null | undefined): number | null {
  const parsed = parseIsoTimestampCached(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxFiniteMs(current: number | null, candidate: number | null): number | null {
  if (candidate === null) return current;
  return current === null || candidate > current ? candidate : current;
}
const WORK_GROUP_DRAG_OVER_CLASS =
  "bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--color-accent)_50%,transparent)]";
const WORK_GROUP_MOVE_HERE_BADGE = (
  <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] px-1.5 py-px text-[9.5px] font-medium text-[var(--color-accent)]">
    Move here
  </span>
);

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function isWorkAgentSession(session: TerminalSessionSummary): boolean {
  return isChatToolType(session.toolType) || isTrackedAgentCliToolType(session.toolType);
}

function buildNestedSubagentBriefItems(
  children: readonly TerminalSessionSummary[] | undefined,
): Array<{
  id: string;
  title: string;
  tone: "running" | "needs_you" | "done" | "muted";
  note: string | null;
}> | undefined {
  if (!children?.length) return undefined;
  return children.map((child) => {
    const childBucket = sessionStatusBucket(child);
    const tone: "running" | "needs_you" | "done" | "muted" =
      childBucket === "awaiting-input" || sessionNeedsYou(child)
        ? "needs_you"
        : childBucket === "running"
          ? "running"
          : child.settledAt || childBucket === "ended"
            ? "done"
            : "muted";
    return {
      id: child.id,
      title: primarySessionLabel(child),
      tone,
      note: child.statusNote ?? null,
    };
  });
}

function WorkUngroupDropHint({ highlighted }: { highlighted: boolean }) {
  const hasDraggedGrouped = useHasDraggedGroupedSession();
  if (!hasDraggedGrouped) return null;
  return (
    <div
      data-testid="work-ungroup-drop-zone"
      className={cn(
        "mx-1 flex items-center justify-center rounded-lg border border-dashed px-2 py-1.5 text-[10.5px] font-medium transition-colors",
        highlighted
          ? "border-[color-mix(in_srgb,var(--color-accent)_60%,transparent)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] text-fg"
          : "border-fg/[0.14] bg-fg/[0.02] text-muted-fg/75",
      )}
    >
      Drop here to ungroup
    </div>
  );
}

const WORK_LANE_SORT_LABELS: Record<WorkLaneSortMode, string> = {
  activity: "Recent",
  name: "Name",
  created: "Newest",
  manual: "Manual",
};
const EMPTY_FOREIGN_ROWS: CrossMachineLaneRow[] = [];
const EMPTY_FOREIGN_SESSION_ROWS: ReadonlyMap<string, CrossMachineLaneRow> = new Map();
const EMPTY_BOARD_WAITING_REASONS: ReadonlyMap<string, WorkBoardWaitingReason> = new Map();
/** Virtualize the sidebar once a project exceeds this many sessions across machines. */
const SESSION_LIST_VIRTUALIZE_THRESHOLD = 48;
/** Number of cards grouped per `VirtualizedSessionChunk` placeholder. */
const SESSION_LIST_VIRTUAL_CHUNK_SIZE = 10;
/** Upper bound on the foreign-row snooze-expiry timer. */
const FOREIGN_SNOOZE_TICK_MAX_DELAY_MS = 10 * 60 * 1000;
/**
 * One button idiom, top and bottom of the column: no border, no fill, no accent
 * outline — just a muted glyph that picks up a surface on hover, exactly like
 * the group headers between them.
 */
const SIDEBAR_BARE_BUTTON_CLASS =
  "inline-flex items-center gap-1.5 rounded-md text-muted-fg transition-colors hover:bg-fg/[0.04] hover:text-fg";
const BULK_ACTION_BUTTON_CLASS =
  "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10px] font-medium text-muted-fg transition-colors hover:bg-fg/[0.04] hover:text-fg";
const BULK_DESTRUCTIVE_BUTTON_CLASS =
  "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[10px] font-medium text-red-300/75 transition-colors hover:bg-red-500/10 hover:text-red-200";

/**
 * Proximity, the only grouping cue left once the borders came off.
 *
 * Everything used to sit on one uniform `gap-2`, which is most of why the column
 * read as a single undifferentiated stream with headers floating in it: a
 * singleton lane's card and a card *inside* an expanded group were the same
 * distance apart, so nothing said which rows belonged together.
 *
 * Two gaps now, and the ratio between them is the whole point — rows inside a
 * group sit ~4px apart, groups sit ~18px apart, so a gap you can see is always a
 * boundary and a gap you can't is always membership.
 */
const GROUP_STACK_CLASS = "flex flex-col gap-[18px]";
const ROW_STACK_CLASS = "flex flex-col gap-1";
/** Hairline around two-or-more worktree lanes that share a feature branch. */
const SHARED_BRANCH_CLUSTER_CLASS = "rounded-lg border border-dashed border-fg/[0.18] py-1";
/**
 * A card's hover fill bleeds past the pane's gutter so the row reaches the edge;
 * it defaults to 12px, which is the by-lane inset (scroll `px-1` + stack `px-2`).
 * Every stack now uses a 4px inset and the scroll pane contributes another 2px,
 * for a 6px outer gutter. Keeping the value explicit pins the real ancestry
 * rather than letting a future padding change quietly shorten the hover fill.
 */
const SESSION_LIST_BLEED_CLASS = "[--session-row-bleed:6px]";
/** The two shelves are one zone, so they sit closer to each other than to it. */
const QUIET_ZONE_STACK_CLASS = "flex flex-col gap-2";
/**
 * A shelf's INTERIOR is not a stack of groups, even though its children are
 * lane groups. A shelved lane is collapsed by default, so it renders as a
 * single header row — and two one-line rows 18px apart read as two sections
 * rather than one list, which is exactly the "spacing looks weird" report. So
 * the shelf body carries the ROW gap, and only a lane that is actually
 * EXPANDED (it has a body of cards under it) buys the group gap back.
 *
 * Half the difference goes on each side of an expanded child, so the rhythm
 * stays symmetric: 4 + 7 + 7 = 18px between two expanded groups (the same as
 * `GROUP_STACK_CLASS` elsewhere), 4 + 7 = 11px where a collapsed row meets an
 * expanded group, and a flat 4px between collapsed rows — identical to sibling
 * cards in a lane group, which is the point.
 *
 * `first:`/`last:` zero it at the ends so an expanded child never pushes the
 * first row off its shelf label or leaves dead space above the footer.
 */
const SHELF_BODY_STACK_CLASS = ROW_STACK_CLASS;
const SHELF_EXPANDED_ROW_CLASS = "my-[7px] first:mt-0 last:mb-0";


/**
 * The palette's own binding, for the search button: what it prints and what it
 * re-plays both come from `lib/keybindings`, so this pane and every other
 * surface cannot disagree about a chord. `shortcutChipLabel` is the name the
 * pane's tests know it by.
 */
export const shortcutChipLabel = bindingChipLabel;

function bucketByTime(sessions: TerminalSessionSummary[]) {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86400000;
  const today: TerminalSessionSummary[] = [];
  const yesterday: TerminalSessionSummary[] = [];
  const older: TerminalSessionSummary[] = [];
  const stamped = sessions.map((s) => ({ s, t: new Date(s.startedAt).getTime() }));
  stamped.sort((a, b) => b.t - a.t);
  for (const { s, t } of stamped) {
    if (t >= todayStart) today.push(s);
    else if (t >= yesterdayStart) yesterday.push(s);
    else older.push(s);
  }
  return { today, yesterday, older };
}

function bucketHandoffJobsByTime(jobs: HandoffLaunchJob[]) {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86400000;
  const today: HandoffLaunchJob[] = [];
  const yesterday: HandoffLaunchJob[] = [];
  const older: HandoffLaunchJob[] = [];
  const sorted = [...jobs].sort((a, b) => b.createdAtMs - a.createdAtMs);
  for (const job of sorted) {
    if (job.createdAtMs >= todayStart) today.push(job);
    else if (job.createdAtMs >= yesterdayStart) yesterday.push(job);
    else older.push(job);
  }
  return { today, yesterday, older };
}

/**
 * Whether a foreign lane has work actually in flight. An offline machine's chats
 * can still read as running — that is only the last thing it reported — so both
 * the collapse default and the auto-collapse effect must ask this, not the
 * partition alone, or expanding a dropped machine's group slams it shut again.
 * A machine still being redialled (`reconnecting`) is not offline: its lanes
 * keep the fold they had when it dropped.
 */
function resolveSessionMenuReadOnlyReason(args: {
  disabledReason: string | null;
  reconnectingMachineName: string | null;
  foreignRow?: CrossMachineLaneRow;
}): string | null {
  if (args.disabledReason) return args.disabledReason;
  const { foreignRow } = args;
  if (!foreignRow) {
    return args.reconnectingMachineName != null ? `Reconnecting to ${args.reconnectingMachineName}…` : null;
  }
  if (foreignRow.online && foreignRow.binding != null) return null;
  return `${foreignRow.machineName} is unavailable`;
}

function foreignRowHasLiveWork(
  row: CrossMachineLaneRow,
  active: readonly TerminalSessionSummary[],
  reconnecting = false,
): boolean {
  return (row.online || reconnecting) && active.length > 0;
}

/**
 * A cross-machine lane row resolved for rendering: its composite id, its quiet
 * partition, and the shelf it files into (null = stays in the inbox). Bundled
 * so the main list and the two shelves render foreign lanes through ONE
 * function, the way local lanes go through `renderLaneGroup`.
 */
type ForeignLaneEntry = {
  row: CrossMachineLaneRow;
  compositeLaneId: string;
  quiet: ReturnType<typeof partitionQuietSessions>;
  /** Full-row partition used for stable shelving and collapse shape. */
  fullQuiet: ReturnType<typeof partitionQuietSessions>;
  nesting: WorkNesting<TerminalSessionSummary>;
  /** Filing over the full row, for the parents' subagent marks. */
  fullNesting: WorkNesting<TerminalSessionSummary>;
  shelf: WorkLaneShelf | null;
  /** Unfiltered Focus fold state, invariant under active filters (mirrors local `foldedLaneIds`). */
  foldedBusy: boolean;
  /** Rolled-up lane status for the header dot; null when nothing is live. */
  focusStatus: WorkLaneFocusStatus | null;
  focusFailed: boolean;
};

/**
 * Where a lane files below the inbox. Working only exists while "Fold busy
 * lanes" is on; Snoozed and Settled are the quiet zone.
 */
type WorkLaneShelf = "working" | "snoozed" | "settled";

/** Snoozed and Settled: their lanes render flat, because the shelf names the tier. */
function isQuietLaneShelf(shelf: WorkLaneShelf | null): shelf is "snoozed" | "settled" {
  return shelf === "snoozed" || shelf === "settled";
}

/**
 * Reconcile an ungrouped lane's shelf with the ungrouped rows actually visible
 * while a search, chip, or lane filter is active (mirroring Workstream Group
 * shelving):
 * - Visible active hits (including untucked Lead children or pending handoffs)
 *   never file under Snoozed/Settled: keep `"working"` when Focus folded the
 *   lane there, else lift to Active (`null`).
 * - Quiet-only visible hits file under Settled/Snoozed — never under Working
 *   or buried in a nested tail.
 * - Lanes with zero visible ungrouped rows keep their unfiltered shelf.
 */
function resolveFilteredLaneShelf(args: {
  unfilteredShelf: WorkLaneShelf | null;
  visibleActiveCount: number;
  visibleSnoozedCount: number;
  visibleSettledCount: number;
  unfilteredSnoozedCount: number;
  unfilteredSettledCount: number;
}): WorkLaneShelf | null {
  const {
    unfilteredShelf,
    visibleActiveCount,
    visibleSnoozedCount,
    visibleSettledCount,
    unfilteredSnoozedCount,
    unfilteredSettledCount,
  } = args;
  if (visibleActiveCount > 0) {
    return unfilteredShelf === "working" ? "working" : null;
  }
  if (visibleSnoozedCount + visibleSettledCount > 0) {
    if (visibleSettledCount > 0 && visibleSnoozedCount === 0) return "settled";
    if (visibleSnoozedCount > 0 && visibleSettledCount === 0) return "snoozed";
    if (unfilteredSnoozedCount + unfilteredSettledCount > 0) {
      return unfilteredSettledCount > unfilteredSnoozedCount ? "settled" : "snoozed";
    }
    return visibleSettledCount > visibleSnoozedCount ? "settled" : "snoozed";
  }
  return unfilteredShelf;
}

type ClusterableLaneItem =
  | { id: string; kind: "local"; lane: LaneSummary }
  | { id: string; kind: "foreign"; entry: ForeignLaneEntry };

function clusterKeyForLaneItem(item: ClusterableLaneItem): string | null {
  switch (item.kind) {
    case "local":
      return sharedBranchClusterKey({ branchRef: item.lane.branchRef, laneType: item.lane.laneType });
    case "foreign":
      return sharedBranchClusterKey({
        branchRef: item.entry.row.lane.branchRef,
        laneType: item.entry.row.lane.laneType,
      });
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

function renderSharedBranchClusters(
  items: { id: string; clusterKey: string | null; stackKey?: string | null; node: React.ReactNode }[],
  innerStackClass: string,
): React.ReactNode[] {
  const runNodes: { id: string; stackKey: string | null; node: React.ReactNode }[] = [];
  // Some callers can provide a node that intentionally renders nothing. Exclude
  // those records before deciding whether a run has multiple members; otherwise
  // an empty sibling can leave a dashed wrapper around the one visible lane.
  const visibleItems = items.filter((item) => (
    item.node !== null && item.node !== undefined && item.node !== false
  ));
  for (const run of consecutiveSharedBranchRuns(visibleItems)) {
    const first = run[0];
    if (!first) continue;
    const stackKey = first.stackKey ?? null;
    if (run.length === 1 || !first.clusterKey) {
      runNodes.push({ id: first.id, stackKey, node: first.node });
      continue;
    }
    const id = `shared-branch:${first.clusterKey}:${run.map((item) => item.id).join("|")}`;
    runNodes.push({
      id,
      stackKey,
      node: (
        <div
          className={cn(innerStackClass, SHARED_BRANCH_CLUSTER_CLASS)}
          data-testid="shared-branch-cluster"
          data-branch-cluster={first.clusterKey}
        >
          {run.map((item) => (
            <React.Fragment key={item.id}>{item.node}</React.Fragment>
          ))}
        </div>
      ),
    });
  }
  // Consecutive lanes of one GitHub stack share a rail on the left.
  const nodes: React.ReactNode[] = [];
  for (let index = 0; index < runNodes.length; ) {
    const head = runNodes[index];
    if (!head) break;
    let end = index + 1;
    while (head.stackKey && runNodes[end]?.stackKey === head.stackKey) end += 1;
    const group = runNodes.slice(index, end);
    if (head.stackKey && group.length > 1) {
      nodes.push(
        <WorkStackRail
          key={`github-stack:${head.stackKey}:${group.map((item) => item.id).join("|")}`}
          stackKey={head.stackKey}
          className={innerStackClass}
          members={group}
        />,
      );
    } else {
      for (const item of group) nodes.push(<React.Fragment key={item.id}>{item.node}</React.Fragment>);
    }
    index = end;
  }
  return nodes;
}

function countUnexcluded(
  sessions: readonly TerminalSessionSummary[],
  excluded: ReadonlySet<string>,
): number {
  let count = 0;
  for (const session of sessions) {
    if (!excluded.has(session.id)) count += 1;
  }
  return count;
}

/**
 * A lane's own top-level rows: neither nested under a parent, nor owned
 * outside this lane (active Leads on the top Leads shelf, Workstream Group
 * members, or cross-lane/group tucked children). Feed it the unfiltered
 * roster, so a search never changes the count.
 */
function countLaneOwnRows(
  sessions: readonly TerminalSessionSummary[],
  excluded: ReadonlySet<string>,
  ownedOutsideLaneIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const session of sessions) {
    if (!session.workGroup && !excluded.has(session.id) && !ownedOutsideLaneIds.has(session.id)) count += 1;
  }
  return count;
}

/**
 * Which quiet shelf a fully quiet lane files into, by its own rows. A lane
 * whose rows are all in groups draws nothing itself, but it still needs a
 * shelf: with none it would count as an inbox lane and hold its same-branch
 * siblings there. That lane alone is filed by its grouped rows.
 */
function quietShelfForRows(
  snoozed: readonly TerminalSessionSummary[],
  settled: readonly TerminalSessionSummary[],
  excluded: ReadonlySet<string>,
  ownedOutsideLaneIds: ReadonlySet<string>,
): "snoozed" | "settled" | null {
  let snoozedRows = countLaneOwnRows(snoozed, excluded, ownedOutsideLaneIds);
  let settledRows = countLaneOwnRows(settled, excluded, ownedOutsideLaneIds);
  if (snoozedRows + settledRows === 0) {
    snoozedRows = countUnexcluded(snoozed, excluded);
    settledRows = countUnexcluded(settled, excluded);
  }
  if (snoozedRows + settledRows === 0) return null;
  return settledRows > snoozedRows ? "settled" : "snoozed";
}

/**
 * Whether a row files on the Settled shelf. A pin outranks settling, as it
 * does for a lane: a pinned chat stays up in the active run.
 */
function filesAsSettled(bucket: SessionFilingBucket | null, session: TerminalSessionSummary): boolean {
  return bucket === "settled" && !session.pinned;
}

function partitionQuietSessions(
  sessions: readonly TerminalSessionSummary[],
  effectiveFilingBuckets?: ReadonlyMap<string, SessionFilingBucket>,
): {
  active: TerminalSessionSummary[];
  snoozed: TerminalSessionSummary[];
  settled: TerminalSessionSummary[];
} {
  const active: TerminalSessionSummary[] = [];
  const snoozed: TerminalSessionSummary[] = [];
  const settled: TerminalSessionSummary[] = [];
  const buckets = effectiveFilingBuckets ?? effectiveSessionFilingBuckets(sessions);
  for (const session of sessions) {
    const bucket = buckets.get(session.id) ?? null;
    if (bucket === "snoozed") {
      snoozed.push(session);
    } else if (filesAsSettled(bucket, session)) {
      settled.push(session);
    } else {
      active.push(session);
    }
  }
  return { active: pinnedFirst(active), snoozed, settled };
}

function HandoffCardsList({
  jobs,
  laneById,
  showLaneIdentity,
}: {
  jobs: HandoffLaunchJob[];
  laneById: ReadonlyMap<string, LaneSummary>;
  showLaneIdentity: boolean;
}) {
  const [seenJobs, setSeenJobs] = useState(() => jobs.length > 0);
  if (!seenJobs && jobs.length > 0) {
    setSeenJobs(true);
  }
  if (!seenJobs) return null;
  return (
    <AnimatePresence initial={false}>
      {jobs.map((job) => (
        <HandoffSessionPlaceholderCard
          key={job.id}
          job={job}
          lane={laneById.get(job.laneId) ?? null}
          showLaneIdentity={showLaneIdentity}
        />
      ))}
    </AnimatePresence>
  );
}

function HandoffSessionPlaceholderCard({ job, lane, showLaneIdentity }: {
  job: HandoffLaunchJob;
  lane: LaneSummary | null;
  showLaneIdentity: boolean;
}) {
  const title = handoffLaunchTitle(job);
  const status = handoffLaunchStatusMessage(job.status);
  const laneAccent = lane ? resolveLaneAccentColor(lane) : null;
  return (
    <motion.div
      key={job.id}
      layout
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="group relative"
      data-testid="handoff-launch-placeholder"
    >
      <div
        className="relative w-full overflow-hidden rounded-lg text-left"
        style={{
          border: `1px solid ${fgTint(8)}`,
          background: fgTint(3.5),
        }}
        aria-label={`${title}: ${status}`}
      >
        <motion.div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          animate={{ opacity: [0.2, 0.42, 0.2] }}
          transition={{ duration: 1.8, repeat: Infinity, ease: "easeInOut" }}
          style={{
            background: `linear-gradient(90deg, transparent, ${fgTint(8)}, transparent)`,
          }}
        />
        <div className="relative flex items-stretch gap-2.5 px-2.5 py-2">
          <div className="flex shrink-0 self-stretch items-center justify-center">
            <ToolLogo toolType={job.targetToolType} size={26} className="opacity-90" />
          </div>
          <div className="min-w-0 flex-1">
            {showLaneIdentity ? (
              <span className="inline-flex max-w-full items-center gap-1.5 text-[12px] font-semibold"
                style={{ color: laneAccent ? toneText(laneAccent) : undefined }}>
                <LaneIcon size={12} weight="regular" className="shrink-0" />
                <span className="min-w-0 truncate"><LaneNamingLabel laneName={lane ? laneDisplayName(lane) : job.laneName} naming={false} /></span>
              </span>
            ) : null}
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg/90" title={title}>
                {title}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <CircleNotch size={11} className="animate-spin text-muted-fg/55" />
                <span className="shrink-0 text-[10px] tabular-nums text-muted-fg/45">
                  {relativeTimeCompact(new Date(job.createdAtMs).toISOString())}
                </span>
              </div>
            </div>
            <div className="mt-0.5 min-w-0">
              <span className="block truncate text-[10px] leading-snug text-muted-fg/55">
                {status}
              </span>
            </div>
            <div className="mt-0.5 min-w-0">
              <span className="block truncate text-[10px] leading-snug text-muted-fg/40">
                First message: Chat handoff from previous session
              </span>
            </div>
          </div>
        </div>
      </div>
    </motion.div>
  );
}

/**
 * Non-lane shelf tones: Snoozed is blue
 * (hidden for now, still yours), Settled is muted (done, out of the way), and
 * Working carries the board's Working accent on its label only. Everything else
 * is the neutral hairline.
 */
type GroupShelfTone = "default" | "working" | "snoozed" | "settled";

const SHELF_TONE_LABEL_CLASS: Record<GroupShelfTone, string> = {
  default: "text-fg/75",
  working: "text-[var(--color-info)]",
  snoozed: "text-blue-400",
  settled: "text-muted-fg/50",
};

/**
 * The rule that replaces the old bordered pill. It carries the shelf's colour
 * at a fraction of the label's strength, so the hue is legible without the row
 * ever painting a surface.
 */
const SHELF_TONE_RULE_CLASS: Record<GroupShelfTone, string> = {
  default: "bg-fg/[0.06]",
  working: "bg-fg/[0.06]",
  snoozed: "bg-blue-400/15",
  settled: "bg-fg/[0.06]",
};

/**
 * The quiet shelves — Snoozed and Settled, as `status:*` in the by-status and
 * by-time columns and as `lane-shelf:*` in the by-lane one. They are the only
 * sections in this pane whose DEFAULT is collapsed: the whole point of snoozing
 * or settling a row is to stop looking at it, so a freshly opened sidebar that
 * greets you with the rows you told it to hide has undone the gesture that put
 * them there. Every other section keeps the plain default (expanded).
 *
 * `workCollapsedSectionIds` is a list of sections that ARE collapsed, so absence
 * means expanded — a shape that cannot express "closed until you say
 * otherwise". The quiet shelves therefore record the OPPOSITE fact: an explicit
 * expand writes `shelf-open:<sectionId>`, exactly like the per-lane `lane-open:`
 * and `snoozed-open:` markers further down. That keeps three states apart where
 * the plain list only had two — never touched (no marker, closed), explicitly
 * opened (marker present, and it survives a reload), explicitly closed again
 * (marker removed). A legacy `status:settled` entry left over from when the
 * shelf defaulted to open is inert now: it said "collapsed", which is what the
 * shelf does anyway.
 */
function quietShelfOpenMarker(sectionId: string): string {
  return `shelf-open:${sectionId}`;
}

function isQuietShelfCollapsed(collapsedSectionIds: string[], sectionId: string): boolean {
  return !collapsedSectionIds.includes(quietShelfOpenMarker(sectionId));
}

type StickyGroupHeaderProps = {
  sectionId: string;
  icon: React.ReactNode;
  label: string;
  /** Local lane whose fallback identity should be masked while auto naming. */
  namingLaneId?: string;
  count: number;
  countSuffix?: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onContextMenu?: (e: React.MouseEvent<HTMLElement>) => void;
  accentColor?: string | null;
  children: React.ReactNode;
  /**
   * Expose the row as a real section heading with an explicit "<label> (<count>)"
   * accessible name, so a screen reader can navigate to the group rather than
   * inferring it from a bare toggle button.
   */
  heading?: boolean;
  /** Branch label shown on the right for `variant="lane"` (e.g. from `branchNameFromRef`). */
  subLabel?: string | null;
  /** Compact PR badge shown left of the count for `variant="lane"`. */
  prBadge?: React.ReactNode;
  /**
   * Cross-machine marker for `variant="lane"`. Present only when the lane is NOT
   * on this machine, so local-only setups never render one.
   */
  machineMarker?: React.ReactNode;
  /** Dims the whole group — used for lanes on a machine that has gone offline. */
  dimmed?: boolean;
  /** Compact action shown next to the count for non-lane headers. */
  headerAction?: React.ReactNode;
  /**
   * `lane` carries the lane accent on its name and indents its nested session
   * list behind a lane-tinted rail. `quiet-shelf` is the Snoozed/Settled zone at
   * the foot of the column: a grey uppercase label with no rule at all, so it
   * cannot be mistaken for a lane divider.
   */
  variant?: "default" | "lane" | "quiet-shelf";
  /** Shelf colour for non-lane headers (Snoozed blue, Settled muted). */
  tone?: GroupShelfTone;
  /** Disables the lane group and overlays lifecycle progress. */
  busyLabel?: string | null;
  /** Set while the busy work can still stop; adds a Stop button to the overlay. */
  onStopBusy?: (() => void) | null;
  /** Quiet-lane mode plus inline `☾n ○n` counts replacing the total pill. */
  quietCounts?: { snoozed: number; settled: number } | null;
  /**
   * Pinned lanes sort to the top AND opt out of the quiet treatment entirely —
   * a 24px dimmed row above a stack of 32px bright ones reads as broken, so a
   * pin keeps the full-height header and adds a glyph instead.
   */
  pinned?: boolean;
  /**
   * Render the group WITHOUT its divider — the singleton form. The body still
   * renders (and the group still files into whatever shelf holds it); only the
   * header is gone, because a divider describing a group of one is pure chrome
   * and the lone card carries the lane identity instead.
   */
  headerless?: boolean;
  /** Native drag wiring for manual reorder; null disables dragging this row. */
  dragProps?: React.HTMLAttributes<HTMLDivElement> | null;
  /** Which side of this lane a pending drop would land on. */
  dropIndicatorEdge?: "before" | "after" | null;
  /** Highlight this lane header as a drop target that will create a new Workstream Group. */
  groupDropActive?: boolean;
  /**
   * Order signature. `layout` re-measures on every render and this list
   * re-renders on every session tick, so measurement is pinned to actual order
   * changes. When undefined, the row does not animate at all.
   */
  layoutDependency?: string;
  /**
   * The lane's rolled-up status (`workLaneFocus.ts`), drawn as one dot in the
   * board column's accent. Null when every row is snoozed or settled.
   */
  laneStatus?: WorkLaneFocusStatus | null;
  /** A chat in the lane failed: the collapsed dot turns red. */
  laneFailed?: boolean;
  /**
   * One quiet word about the lane's ADE Cloud computer for `variant="lane"`
   * ("Computer deleted", "Deleting soon"), with its tooltip. Muted text, the
   * same weight as the quiet counts.
   */
  laneNote?: { label: string; title: string } | null;
};

const StickyGroupHeader = memoWithLatestHandlers<StickyGroupHeaderProps>(function StickyGroupHeader({
  sectionId,
  icon,
  label,
  namingLaneId,
  count,
  countSuffix = "",
  collapsed,
  onToggleCollapsed,
  onContextMenu,
  accentColor,
  children,
  subLabel,
  prBadge = null,
  machineMarker = null,
  headerAction = null,
  variant = "default",
  tone = "default",
  busyLabel = null,
  onStopBusy = null,
  heading = false,
  dimmed = false,
  quietCounts = null,
  pinned = false,
  headerless = false,
  dragProps = null,
  dropIndicatorEdge = null,
  groupDropActive = false,
  layoutDependency,
  laneStatus = null,
  laneFailed = false,
  laneNote = null,
}: StickyGroupHeaderProps) {
  const namingLane = useLaneNamePending(namingLaneId);
  if (count === 0) return null;
  const isLane = variant === "lane";
  const isQuietShelf = variant === "quiet-shelf";
  const isQuietLane = isLane && quietCounts != null && !pinned;
  const branchText = subLabel?.trim() ?? "";
  // The lane header no longer renders the branch. The lane name is already
  // derived from the branch (CreateLaneDialog seeds one from the other), so
  // showing both spent a whole column on a duplicate — and, worse, put two
  // flexible text nodes in one row competing for width, which is what pushed the
  // PR badge off the edge. Non-lane group headers keep their sub-label.
  const showBranchCluster = !isLane && branchText.length > 0;
  const resolvedLabel = namingLane ? "Naming lane…" : label;
  // Count placement. Every disclosure follows the same rule: collapsed folds
  // the hidden item count into the label (`Settled (12)`, `Lane name (3)`),
  // expanded shows the bare label because the rows themselves are visible.
  const showInlineCount = collapsed;
  const baseHeaderTitle = branchText ? `${resolvedLabel} · ${branchText}` : resolvedLabel;
  // Fold `countSuffix` into the hover title while collapsed so narrow truncated
  // headers (e.g. Working shelf with `· N done`) still expose the done count.
  const laneHeaderTitle = showInlineCount && countSuffix
    ? `${baseHeaderTitle} (${count}${countSuffix})`
    : baseHeaderTitle;
  // `laneSurfaceTint` is now consulted for its TEXT channel only. The background,
  // border, and left-accent it also returns are deliberately unused here: surface
  // is reserved for interaction, so the lane accent moved onto the lane NAME.
  // Lane = accent colour + LaneIcon, branch = muted + BranchIcon, never crossed.
  const laneTint = laneSurfaceTint(accentColor, "pastel");
  const laneLabelColor = isLane ? laneTint.text ?? accentColor ?? undefined : undefined;
  // The chevron is a second hit target for the SAME toggle, never decoration —
  // it looks like the control, so it has to behave like it. It cannot live
  // inside the label button: it sits at the far end of the trailing cluster,
  // right of the PR badge, and the row deliberately is not one big <button>
  // (see below — the badge is itself interactive). So it gets its own button
  // wired to the same handler.
  //
  // Hidden from assistive tech and out of the tab order on purpose: the label
  // button already carries this group's accessible name and `aria-expanded`,
  // and a second stop announcing the same state twice is noise, not access.
  const chevron = (
    <button
      type="button"
      aria-hidden
      tabIndex={-1}
      data-testid={`section-chevron-${sectionId}`}
      className="flex shrink-0 cursor-pointer items-center rounded-sm p-0.5 transition-colors hover:bg-fg/[0.06] disabled:cursor-not-allowed"
      onClick={onToggleCollapsed}
      disabled={Boolean(busyLabel)}
    >
      <CaretDown
        size={11}
        aria-hidden
        // One glyph that rotates, not two glyphs that swap: the rotation reads as
        // the same control changing state instead of the row re-rendering.
        className={cn(
          "shrink-0 transition-transform",
          isLane ? "text-muted-fg/35" : "text-muted-fg/30",
          !collapsed && "rotate-180",
        )}
      />
    </button>
  );
  return (
    // One rhythm: the gap between groups belongs to the list container, not to
    // per-variant margins here. Mixing `space-y-1` with `mb-1.5` / `mb-px` gave
    // active lanes a 10px gap and quiet ones 5px, which is what made the column
    // read as broken wherever the two met.
    <motion.div
      // A lane that goes quiet sinks immediately; `layout="position"` makes it
      // slide there. NOT full `layout` — size correction fights the collapse
      // body's height animation below and squashes the row.
      //
      // The same transition carries the singleton threshold: a lane gaining its
      // second session gains a header, and every group below it slides down on
      // this 0.24s ease instead of snapping (the caller folds headerlessness
      // into `layoutDependency` so the measurement actually happens).
      layout={layoutDependency ? "position" : false}
      layoutDependency={layoutDependency}
      transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
      className={cn("relative", dimmed && "opacity-55")}
      data-dimmed={dimmed ? "true" : undefined}
      /* Addresses the GROUP, headerless or not. `data-section-id` lives on the
         header row, so a singleton — which draws no header — could not be found
         at all: fine when only local lanes could be headerless, wrong now that
         foreign ones can be shelved in that shape too. */
      data-group-id={sectionId}
    >
      {dropIndicatorEdge ? (
        <div
          aria-hidden
          data-testid={`lane-drop-indicator-${dropIndicatorEdge}`}
          // `pointer-events-none` is load-bearing: an indicator that swallows
          // dragover makes the drop target flicker between neighbours.
          className="pointer-events-none absolute inset-x-0 z-20 h-0.5 rounded-full"
          style={{
            background: "var(--color-accent)",
            ...(dropIndicatorEdge === "before" ? { top: -3 } : { bottom: -3 }),
          }}
        />
      ) : null}
      {headerless ? null : (
        // ONE header shape for every group in this column — active lane, quiet
        // lane, and Snoozed/Settled/time/status shelf alike. Two row heights in
        // one list is most of why the sidebar used to read as two lists stitched
        // together; the quiet variant now differs from the active one by opacity
        // and its inline counts, nothing else.
        //
        // Headers scroll with the list; none of them pins to the top. The inner
        // row paints the only surface this header ever has: hover.
        //
        // It is a flex row, NOT one big <button>: the PR badge is itself
        // interactive, and nesting interactive elements inside a native button is
        // invalid HTML (breaks focus order / assistive tech). The collapse toggle
        // spans everything left of the badge cluster, hairline included.
        <div
          className={cn(
            "ade-lane-group-header relative w-full rounded-md select-none transition-colors",
            isQuietLane && "opacity-60",
            busyLabel && "opacity-70",
            groupDropActive && "bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] ring-1 ring-[color-mix(in_srgb,var(--color-accent)_65%,transparent)]",
          )}
          data-section-id={sectionId}
          data-lane-quiet={isQuietLane ? "true" : undefined}
          data-group-drop-target={groupDropActive ? "create" : undefined}
          aria-busy={busyLabel ? "true" : undefined}
          onContextMenu={onContextMenu}
          // Drag lives on the header, NOT the wrapper: the wrapper is an
          // ancestor of every SessionCard, which is itself draggable for the
          // work-grid drop. The header is a sibling of the collapse body, so the
          // two drag sources never nest.
          {...(busyLabel ? {} : isLane ? dragProps ?? {} : {})}
          {...(heading
            ? { role: "heading" as const, "aria-level": 3, "aria-label": `${resolvedLabel} (${count}${showInlineCount ? countSuffix : ""})` }
            : {})}
        >
          {groupDropActive ? (
            <div
              aria-hidden
              data-testid="lane-group-drop-hint"
              className="pointer-events-none absolute right-1.5 top-1/2 z-20 -translate-y-1/2 rounded-md border border-[color-mix(in_srgb,var(--color-accent)_55%,transparent)] bg-[var(--color-surface)]/95 px-1.5 py-0.5 text-[10px] font-medium text-fg shadow-sm"
            >
              + New group
            </div>
          ) : null}
          <div className="relative flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-fg/[0.03]">
            <button
              type="button"
              // `overflow-hidden` is load-bearing: without it, unshrinkable
              // children spill past the button's box and render on top of the
              // trailing PR badge / count cluster, which the sidebar then clips.
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden text-left"
              onClick={onToggleCollapsed}
              disabled={Boolean(busyLabel)}
              // Every variant of this row is a disclosure, so every variant says
              // so — the chevron beside it is deliberately silent to assistive
              // tech, which leaves this button as the only place the state is
              // announced.
              aria-expanded={!collapsed}
              {...(isQuietLane
                ? { "aria-label": `${resolvedLabel} (${count} quiet)` }
                : heading
                  ? { "aria-label": `${resolvedLabel} (${count}${showInlineCount ? countSuffix : ""})` }
                  : {})}
            >
              {icon}
              <span
                className={cn(
                  "min-w-0 shrink truncate leading-tight",
                  isLane
                    ? "ade-lane-group-header-lane ade-lane-branch-inline-lane text-[12px] font-semibold text-fg/85"
                    // A quiet shelf ignores the shelf tone on purpose: colour is
                    // the lane divider's channel, and the whole reason Snoozed
                    // stopped being blue is that a coloured folding label with a
                    // rule was indistinguishable from a lane.
                    : isQuietShelf
                      ? cn("text-[10px]", QUIET_LABEL_CLASS)
                      : cn("text-[11px] font-medium", SHELF_TONE_LABEL_CLASS[tone]),
                )}
                style={laneLabelColor ? { color: laneLabelColor } : undefined}
                title={laneHeaderTitle}
              >
                <LaneNamingLabel laneName={label} naming={namingLane} />
                {showInlineCount ? ` (${count}${countSuffix})` : null}
              </span>
              {/* Branch sits immediately right of the label and expands to fill
                  whatever space is free, truncating only when it runs out. */}
              {showBranchCluster ? (
                <div
                  className="ade-lane-group-header-branch ade-lane-branch-inline-branch flex min-w-0 items-center gap-0.5 overflow-hidden"
                  style={{ color: "var(--color-muted-fg)" }}
                >
                  <BranchIcon size={10} weight="regular" className="shrink-0 opacity-55" />
                  <span className="min-w-0 truncate text-[10px] font-medium leading-tight text-muted-fg/70" title={branchText}>
                    {branchText}
                  </span>
                </div>
              ) : null}
              {/* The divider itself. It replaces the pill's border and fill: the
                  rule separates, the label names, and nothing paints a box.
                  A quiet shelf gets NO rule — it is already fenced off by the
                  heavier separator above the zone, and a second hairline here is
                  precisely what made it read as one more lane. */}
              {isQuietShelf ? (
                <span aria-hidden className="min-w-2 flex-1" />
              ) : (
                <span aria-hidden className={cn("h-px min-w-2 flex-1", SHELF_TONE_RULE_CLASS[tone])} />
              )}
            </button>
            {/* Trailing cluster. The machine marker and PR badge survive EVERY
                form of this row — quiet, collapsed, shelf — because "there is an
                open PR on this" is not redundant with the lane name. Counts live
                only in collapsed labels, never as a separate trailing element. */}
            <div className="flex shrink-0 items-center gap-1.5">
              {pinned ? (
                <PushPin
                  size={11}
                  weight="fill"
                  aria-label="Pinned lane"
                  className="shrink-0 text-muted-fg/45"
                />
              ) : null}
              {/* Only a collapsed lane needs the summary; an open one shows its chats. */}
              {isLane && collapsed && laneStatus ? <LaneFocusStatusDot status={laneStatus} failed={laneFailed} /> : null}
              {isLane && laneNote ? (
                <span
                  className="shrink-0 whitespace-nowrap text-[10px] font-medium leading-tight text-muted-fg/55"
                  title={laneNote.title}
                  data-testid="work-lane-note"
                >
                  {laneNote.label}
                </span>
              ) : null}
              {machineMarker}
              {prBadge}
              {headerAction}
              {quietCounts && isQuietLane && quietCounts.snoozed > 0 ? (
                <span
                  className="flex items-center gap-0.5 text-[9px] font-medium tabular-nums text-muted-fg/40"
                  title={`${quietCounts.snoozed} snoozed`}
                >
                  <Moon size={9} weight="fill" aria-hidden />
                  {quietCounts.snoozed}
                </span>
              ) : null}
              {quietCounts && isQuietLane && quietCounts.settled > 0 ? (
                <span
                  className="flex items-center gap-0.5 text-[9px] font-medium tabular-nums text-muted-fg/40"
                  title={`${quietCounts.settled} settled`}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full border bg-transparent"
                    style={{ borderColor: "rgba(255,255,255,0.3)" }}
                    aria-hidden
                  />
                  {quietCounts.settled}
                </span>
              ) : null}
              {chevron}
            </div>
            {busyLabel ? (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1.5 rounded-md bg-bg/75 text-[11px] font-medium text-muted-fg backdrop-blur-[1px]">
                <CircleNotch size={12} className="animate-spin" />
                {busyLabel}
                {onStopBusy ? (
                  <button
                    type="button"
                    className="pointer-events-auto rounded px-1.5 py-0.5 text-fg/85 hover:bg-fg/[0.08]"
                    title="Stop the delete. The lane stays, and part of its folder may already be gone."
                    data-testid="work-lane-stop-delete"
                    onClick={(event) => {
                      event.stopPropagation();
                      onStopBusy();
                    }}
                  >
                    Stop
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
      {/* Children slide out/retract smoothly; the header stays put (no reflow jump).
          A headerless group has no toggle to collapse it with, so it is always open. */}
      <AnimatePresence initial={false}>
        {(!collapsed || headerless) && count > 0 ? (
          <motion.div
            key="lane-group-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: "hidden" }}
          >
            {/* The hierarchy cue. A grouped child is INDENTED and sits beside a
                rail running the full height of the group; a singleton's card
                stays flush-left with no rail at all. Without this the two were
                identical — same indent, same size — and the only thing telling
                them apart was a coloured dot in a header floating above.
                Indentation is the clearest cue available and the rail binds the
                rows into one object; a headerless group gets neither, because
                with no divider above it the lone card IS the group and inset
                rows under nothing would read as orphaned. */}
            <div
              className={cn(
                "relative",
                ROW_STACK_CLASS,
                isLane && !headerless && "mt-1 pl-2",
                // A shelf label is a section heading, not a peer of the rows
                // under it — but it had no gap at all, so the first row sat
                // flush against it. One row-gap (4px) is enough: the label is
                // already set apart by being uppercase, grey and letter-spaced,
                // and anything larger detaches it from what it labels.
                isQuietShelf && "mt-1",
                busyLabel && "pointer-events-none opacity-50",
              )}
              data-lane-group-body={sectionId}
              data-indented={isLane && !headerless ? "true" : undefined}
            >
              {isLane && !headerless ? (
                <span
                  aria-hidden
                  data-testid={`lane-group-rail-${sectionId}`}
                  // 4px keeps the rail centred in the tighter 8px
                  // child indent while staying visually tied to the glyph.
                  // tracks the lane glyph closely, so the group reads as
                  // hanging off its own header rather than off the pane edge.
                  className="pointer-events-none absolute bottom-0 left-1 top-0 w-px rounded-full"
                  style={{ background: laneRailTint(accentColor) }}
                />
              ) : null}
              {children}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );
});

/*
 * The lane divider's PR badge is `LanePrBadge` (./LanePrBadge) — shared with
 * the singleton lane's card, which has no divider to hang it on.
 *
 * (`useLanePrsByLaneId` moved to ./useLanePrs so the Work session hook can
 * answer the "Has PR" chip filter from the same PR data that badge renders.)
 */

/** The selected rows that live on one machine, and how to reach it. */
type SettleMachineGroup = {
  /** The machine the rows live on; the tab's own copy has a pin too. */
  pin: OpenProjectBinding;
  machineName: string;
  ids: string[];
};

/** The machine a settle toast names: this computer, or the other one by name. */
function settleMachineName(pin: OpenProjectBinding): string {
  // A DAEX Cloud computer reads "DAEX Cloud", never the name it was made with.
  return pin.kind === "remote" ? machineLabelForBinding(pin) || pin.runtimeName || "another computer" : "this computer";
}

type PartialSettleFailure = { group: SettleMachineGroup; error: PartialSavedChatsSettleError };

/** One error toast naming every machine a bulk settle (or its undo) did not reach. */
function reportSettleFailures(
  action: string,
  groups: SettleMachineGroup[],
  results: PromiseSettledResult<unknown>[],
  partial: readonly PartialSettleFailure[] = [],
): void {
  // A machine whose rows the user acted on again mid-write did not fail; the
  // rows show that later action (`SupersededLifecycleWriteError`).
  const isFailure = (result: PromiseSettledResult<unknown> | undefined): result is PromiseRejectedResult =>
    result?.status === "rejected" && !(result.reason instanceof SupersededLifecycleWriteError);
  const failed = groups.filter((_, index) => isFailure(results[index]));
  // Batches that reached the account before a later one failed: the rows the
  // server changed stay changed, and the machine still needs a failure notice.
  // Count every partial group; two cloud computers are both named "DAEX Cloud".
  const partialGroups = [...new Map(partial.map((entry) => [entry.group.machineName, entry])).values()];
  if (!failed.length && !partialGroups.length) return;
  const firstError = (results.find(isFailure) as PromiseRejectedResult | undefined)?.reason ?? partialGroups[0]?.error;
  const failedGroups = [...failed, ...partialGroups.map((entry) => entry.group)];
  const partialCount = partial.reduce((total, entry) => total + entry.error.failed.length, 0);
  console.error(`[SessionListPane] ${action} failed`, {
    machines: failedGroups.map((group) => group.machineName),
    error: firstError,
  });
  showToast({
    // Several DAEX Cloud computers are one "DAEX Cloud": each name once.
    title: `${action} failed on ${[...new Set(failedGroups.map((group) => group.machineName))].join(", ")}`,
    message: partialGroups.length > 0 && !failed.length
      ? `${partialCount} chat${partialCount === 1 ? "" : "s"} couldn't be ${action === "Settle" ? "settled" : "unsettled"}; the rest were.`
      : plainErrorText(firstError, `${BRAND.NAME} couldn't finish that.`),
    tone: "error",
  });
}

export const SessionListPane = React.memo(function SessionListPane({
  lanes: lanesProp,
  runningFiltered,
  awaitingInputFiltered,
  endedFiltered,
  settledFiltered,
  snoozedFiltered = EMPTY_SESSIONS,
  effectiveFilingBuckets: effectiveFilingBucketsProp,
  allSessionsUnfiltered,
  withSendStarts,
  loading,
  filterLaneId,
  setFilterLaneId,
  q,
  // The inline input is gone (search now opens the command palette), but the
  // query itself still drives every filter in this file and the setter stays in
  // the contract so the parent can keep restoring/clearing it.
  setQ: _setQ,
  selectedSessionId,
  selectedSessionIds,
  draftKind: _draftKind,
  showingDraft: _showingDraft,
  onShowDraftKind,
  onSelectSession,
  selectOnPress = false,
  onSelectGuestSession,
  onSelectForeignRuntimeSession,
  onClearSelection,
  onBulkClose,
  onBulkDelete,
  onBulkStopAndDelete,
  onRefreshOrphanSessions,
  onContextMenu,
  sessionListOrganization,
  setSessionListOrganization,
  workViewMode = "list",
  setWorkViewMode,
  workBoardBuckets,
  workBoardWaitingReasons = EMPTY_BOARD_WAITING_REASONS,
  boardHost,
  workCollapsedLaneIds,
  toggleWorkLaneCollapsed,
  workCollapsedSectionIds,
  toggleWorkSectionCollapsed,
  sessionsGroupedByLane,
  workSessionFilters = EMPTY_WORK_SESSION_FILTERS,
  setWorkSessionFilters,
  workPinnedLaneIds = EMPTY_LANE_IDS,
  toggleWorkLanePinned,
  workLaneSortMode = "created",
  setWorkLaneSortMode,
  workFoldBusyLanes = false,
  setWorkFoldBusyLanes,
  workFocusGrid = false,
  setWorkFocusGrid,
  onFocusQueueChange,
  focusMarks,
  focusPager,
  workSeenAtBySessionId = EMPTY_WORK_SEEN_AT,
  workLaneOrder = EMPTY_LANE_IDS,
  reorderWorkLanes,
  gridSets = EMPTY_GRID_SETS,
  activeItemId = null,
  handoffJobs = [],
  crossMachineSyncActive = true,
  firstLoadRetrying = false,
  firstLoadFailure = null,
  onRetryFirstLoad,
  hasMoreSettled = false,
  loadingMoreSettled = false,
  onLoadMoreSettled,
  resolveSessionRuntimePin,
  onNewLead,
  onAssignWorkGroupSessions,
  onDissolveWorkGroupSessions,
  onUpdateWorkGroupSessions,
}: {
  lanes: LaneSummary[];
  runningFiltered: TerminalSessionSummary[];
  awaitingInputFiltered: TerminalSessionSummary[];
  endedFiltered: TerminalSessionSummary[];
  settledFiltered: TerminalSessionSummary[];
  /**
   * Rows currently under a snooze, already pulled out of every other partition
   * by `useWorkSessions` (snooze is a visibility overlay, not a status).
   */
  snoozedFiltered?: TerminalSessionSummary[];
  /** Relationship-aware filing map for the complete Work roster. */
  effectiveFilingBuckets?: ReadonlyMap<string, SessionFilingBucket>;
  /** All sessions before the search/lane filter — the live-children badge counts
   * from this so a filtered-out running child doesn't undercount its parent. */
  allSessionsUnfiltered: TerminalSessionSummary[];
  withSendStarts: (rows: TerminalSessionSummary[]) => TerminalSessionSummary[];
  loading: boolean;
  filterLaneId: string;
  setFilterLaneId: (v: string) => void;
  q: string;
  setQ: (v: string) => void;
  selectedSessionId: string | null;
  selectedSessionIds?: Set<string>;
  gridSets?: WorkGridSet[];
  activeItemId?: string | null;
  draftKind: WorkDraftKind;
  showingDraft: boolean;
  onShowDraftKind: (kind: WorkDraftKind) => void;
  onSelectSession: (
    id: string,
    /** Absent for a programmatic select (a PR pill), which never multi-selects. */
    event: React.MouseEvent | undefined,
    visibleSessionIds: string[],
    binding?: OpenProjectBinding | null,
  ) => void | PressUndo;
  /** Rows open on the press. See `SessionCard`'s `selectOnPress`. */
  selectOnPress?: boolean;
  onSelectGuestSession?: (grantId: string, sessionId: string | null) => void;
  /**
   * A CLI/shell row on another machine. Same in-place open as a chat — the page
   * carries `binding` as a per-session runtime pin and leaves the project tab
   * alone. Only when that binding is not open in this window (nothing to pin to)
   * does the page fall back to rebinding the tab; deciding that needs the open
   * bindings, which live on the page, not here.
   */
  onSelectForeignRuntimeSession?: (
    session: TerminalSessionSummary,
    binding: OpenProjectBinding,
    event: React.MouseEvent | undefined,
    visibleSessionIds: string[],
  ) => void | PressUndo;
  onClearSelection?: () => void;
  onBulkClose?: () => void;
  onBulkDelete?: () => void;
  onBulkStopAndDelete?: () => void;
  onRefreshOrphanSessions?: () => void;
  onContextMenu: (
    session: TerminalSessionSummary,
    e: React.MouseEvent,
    binding?: OpenProjectBinding | null,
    machineName?: string | null,
    /**
     * Set only for a singleton lane's card. That row has no lane divider above
     * it, so its session menu is the only surface left that can reach lane
     * management — the menu appends a lane section when this is present.
    */
    laneActions?: SessionContextMenuLaneActions | null,
    openIn?: SessionContextMenuOpenIn | null,
    laneType?: LaneSummary["laneType"] | null,
    /** Why the board files this row under Waiting, foreign machines included. */
    waitingReason?: WorkBoardWaitingReason | null,
    /**
     * When set, live-machine mutations are unavailable (computer asleep,
     * reconnecting, offline, or lane deleting) so the menu renders only safe
     * local actions like Copy session ID, Copy deep link, Pin, and Open in web.
     */
    readOnlyReason?: string | null,
    /** Owning foreign machine slot id when right-clicked from another machine's slice. */
    machineId?: string | null,
  ) => void;
  sessionListOrganization: WorkSessionListOrganization;
  setSessionListOrganization: (v: WorkSessionListOrganization) => void;
  /**
   * List vs board. Optional with a "list" default so every standalone caller of
   * this pane (tests, ADE Web) keeps compiling and keeps its current shape.
   */
  workViewMode?: WorkViewMode;
  setWorkViewMode?: (mode: WorkViewMode) => void;
  /**
   * The board's four columns, derived once by `useWorkSessions` from the same
   * filtered buckets the list renders. Absent means the toggle is not offered
   * at all — a pane that cannot be handed board data must not advertise a board.
   */
  workBoardBuckets?: Record<WorkBoardColumn, TerminalSessionSummary[]>;
  /** Why each Waiting row is waiting. Keyed by session id; empty is valid. */
  workBoardWaitingReasons?: ReadonlyMap<string, WorkBoardWaitingReason>;
  /**
   * Where the board draws. Left out, the board replaces the list inside this
   * pane. Given, the pane stays a list and the board is portaled into this
   * element (the page's main area); null means that element is still mounting.
   */
  boardHost?: HTMLElement | null;
  workCollapsedLaneIds: string[];
  toggleWorkLaneCollapsed: (laneId: string) => void;
  workCollapsedSectionIds: string[];
  toggleWorkSectionCollapsed: (
    sectionId: string,
    options?: { preserveDeeplink?: boolean },
  ) => void;
  sessionsGroupedByLane: Map<string, TerminalSessionSummary[]> | null;
  /** Funnel-panel chip selections. OR within an axis, AND across axes. */
  workSessionFilters?: WorkSessionFilters;
  setWorkSessionFilters?: (
    next: WorkSessionFilters | ((prev: WorkSessionFilters) => WorkSessionFilters),
  ) => void;
  /** Lanes pinned to the top of the Work sidebar (not the Lanes tab's pins). */
  workPinnedLaneIds?: string[];
  toggleWorkLanePinned?: (laneId: string) => void;
  workLaneSortMode?: WorkLaneSortMode;
  setWorkLaneSortMode?: (mode: WorkLaneSortMode) => void;
  /** By-lane only: fold lanes with nothing waiting on the user into a Working shelf. */
  workFoldBusyLanes?: boolean;
  setWorkFoldBusyLanes?: (enabled: boolean) => void;
  /** Focus grid: the work area shows every unsettled, unsnoozed, non-working agent chat. */
  workFocusGrid?: boolean;
  setWorkFocusGrid?: (enabled: boolean) => void;
  /**
   * Every unsettled, unsnoozed, non-working agent chat in lanes Focus left
   * unfolded (`workFocusQueueBuckets`). Reported up so the Focus grid shows
   * the same set as the Focus count and unfolded sidebar, with urgent rows first.
   */
  onFocusQueueChange?: (items: readonly WorkFocusQueueItem[], workingCount: number) => void;
  /** Focus grid with the sidebar open: each waiting chat's page mark. */
  focusMarks?: ReadonlyMap<string, WorkFocusCardMark> | null;
  /** Focus grid with the sidebar open and several pages: the toolbar's pager. */
  focusPager?: WorkFocusPagerModel | null;
  /** When each session was last looked at; see `summarizeLaneFocus`. */
  workSeenAtBySessionId?: Readonly<Record<string, string>>;
  workLaneOrder?: string[];
  reorderWorkLanes?: (args: {
    movedLaneId: string;
    targetLaneId: string;
    edge: "before" | "after";
    renderedLaneIds: readonly string[];
  }) => void;
  handoffJobs?: HandoffLaunchJob[];
  crossMachineSyncActive?: boolean;
  /** The list has never loaded and is still trying, so an empty list says nothing yet. */
  /** True when local or connected machines have older top-level settled rows beyond the initial page. */
  hasMoreSettled?: boolean;
  loadingMoreSettled?: boolean;
  onLoadMoreSettled?: () => void;
  firstLoadRetrying?: boolean;
  firstLoadFailure?: { kind: "waiting" | "error"; detail: string } | null;
  onRetryFirstLoad?: () => void;
  /**
   * The machine a chat runs on: the tab's copy for its own lanes, `null` when
   * no machine is known. Asks which machine owns a chat whose lane is missing,
   * so the archived-lane read goes to that machine rather than the tab's.
   */
  resolveSessionRuntimePin: (session: TerminalSessionSummary) => OpenProjectBinding | null;
  /** Opens a new Work draft in Lead mode from the Leads shelf `+` button. */
  onNewLead?: () => void;
  onAssignWorkGroupSessions: (
    targets: ReadonlyArray<{
      sessionId: string;
      binding: OpenProjectBinding | null;
      currentGroup?: SessionWorkGroup | null;
    }>,
    nextGroup: SessionWorkGroup | null,
  ) => Promise<void>;
  onDissolveWorkGroupSessions: (args: {
    groupIds: ReadonlyArray<string>;
    members: ReadonlyArray<{
      sessionId: string;
      binding: OpenProjectBinding | null;
      currentGroup?: SessionWorkGroup | null;
    }>;
    ownerBindings: ReadonlyArray<OpenProjectBinding | null>;
  }) => Promise<void>;
  onUpdateWorkGroupSessions: (args: {
    groupIds: ReadonlyArray<string>;
    updated: SessionWorkGroup;
    members: ReadonlyArray<{
      sessionId: string;
      binding: OpenProjectBinding | null;
      currentGroup?: SessionWorkGroup | null;
    }>;
    ownerBindings: ReadonlyArray<OpenProjectBinding | null>;
    selfHealSplitIds?: boolean;
  }) => Promise<void>;
}) {
  const navigate = useNavigate();
  /**
   * Primary's accent is locked to ADE purple here, once, rather than at each of
   * the half-dozen places a lane colour is read: the header, the singleton
   * card's lane identity, the lane combobox and the shelves all take it from
   * this list, and a primary lane created before the colour was reserved still
   * stores null.
   */
  // Held under CTO or History: the page this list belongs to.
  const showHeldPage = useShowHeldPage();
  const lanes = useMemo(
    () => (lanesProp.some((lane) => lane.laneType === "primary")
      ? lanesProp.map((lane) => (
        lane.laneType === "primary" && lane.color !== resolveLaneAccentColor(lane)
          ? { ...lane, color: resolveLaneAccentColor(lane) }
          : lane
      ))
      : lanesProp),
    [lanesProp],
  );
  const activeProjectRoot = useAppStore(selectActiveProjectRoot);
  const projectBinding = useAppStore((state) => state.projectBinding);
  const sessionListProjectContext = useMemo(
    () => ({ activeProjectRoot, projectBinding }),
    [activeProjectRoot, projectBinding],
  );
  const prsByLaneId = useLanePrsByLaneId();
  const deleteProgressByLaneId = useAppStore((state) => state.laneDeleteProgressByLaneId);
  const keybindings = useAppStore((state) => state.keybindings);
  const commandPaletteBinding = useMemo(
    () => getEffectiveBinding(keybindings, "commandPalette.open", "Mod+K"),
    [keybindings],
  );
  const commandPaletteShortcut = useMemo(
    () => shortcutChipLabel(commandPaletteBinding),
    [commandPaletteBinding],
  );
  /**
   * The palette's `open` state lives in `AppShell`'s local state and has no
   * programmatic entry point — the only way in is the global `keydown` listener
   * AppShell installs for `commandPalette.open`. So the search button re-plays
   * exactly that key rather than reaching across the tree, and it plays the
   * user's OWN binding, so a rebound palette still opens from here.
   */
  const openCommandPalette = useCallback(() => {
    fireBinding(commandPaletteBinding);
  }, [commandPaletteBinding]);
  // The Work sidebar is a union across every connected machine, always —
  // independent of which machine this tab is bound to. That is the whole point:
  // you see work in flight anywhere without switching tabs.
  //
  // The roster goes in so the union can suppress sessions this tab already
  // renders itself; one session must never appear as two rows. The UNFILTERED
  // roster on purpose: ownership is a shape question, not a visibility one, and
  // passing the visible rows would make a chip-filtered session reappear as a
  // foreign row.
  const isByLane = sessionListOrganization === "by-lane";
  const foldBusyLanesActive = workFoldBusyLanes && isByLane;
  const { foreignRows: unionForeignRows, markersByLaneId } = useCrossMachineLaneUnion(
    crossMachineSyncActive,
    allSessionsUnfiltered,
    workLaneSortMode,
    workLaneOrder,
  );
  // A machine that is offline after its short reconnect window is not listed
  // at all; it comes back with its rows when it reconnects. An ADE Cloud
  // computer that is only asleep stays listed, and so does one that was
  // deleted (`computerGone`): its lane and saved chats look like an asleep
  // computer's, with one "Computer deleted" mark (`rowShowsConnected`).
  // A machine this app still redials (inside its 3-minute window,
  // `applyReachability`) is not offline: its rows stay, dimmed and inert, as
  // on Lanes.
  const { reconnectingMachineIds } = useCrossMachineFreshness();
  // A machine installing an update is not offline either: its rows stay, as
  // for a redial, and its actions say "Updating <machine>…".
  const foreignTargetIds = useMemo(
    () => unionForeignRows.flatMap((row) => (rowShowsConnected(row) ? [] : [machineIdOfSlot(row.machineId)])),
    [unionForeignRows],
  );
  const updatingMachines = useMachinesUpdating(foreignTargetIds);
  const foreignRows = useMemo(
    () => unionForeignRows.filter((row) =>
      rowShowsConnected(row)
      || reconnectingMachineIds.includes(row.machineId)
      || updatingMachines.has(machineIdOfSlot(row.machineId))).map((row) => {
        const sessions = withSendStarts(row.sessions);
        return sessions === row.sessions ? row : { ...row, sessions };
      }),
    [reconnectingMachineIds, unionForeignRows, updatingMachines, withSendStarts],
  );
  // The one visible line of a machine being redialled, on its first lane:
  // when its list was last read, worked out now (nothing ticks; the next
  // snapshot or read renders it again). Keyed `machineId:laneId`.
  // Subscribe only to the referentially-stable metadata slice (never volatile
  // foreign `sessions`/`lastSyncedAtMs`) so routine remote agent updates never
  // wake up the 6.7k-line SessionListPane selector or re-render it.
  const crossMachineMetaByMachineId = useRootAppStore((state) => state.crossMachineMetaByMachineId);
  const reconnectUpdatedKey = useRootAppStore((state) => {
    if (reconnectingMachineIds.length === 0) return "";
    const slices = state.crossMachineLanesByMachineId;
    const parts: string[] = [];
    for (const id of reconnectingMachineIds) {
      parts.push(`r:${id}:${sliceUpdatedAtMs(slices?.[id]) ?? ""}`);
    }
    return parts.join("|");
  });
  const crossMachineSummaryKey = useMemo(() => {
    const parts: string[] = reconnectUpdatedKey ? [reconnectUpdatedKey] : [];
    for (const entry of Object.values(crossMachineMetaByMachineId)) {
      const readFailed = entry.online
        && Boolean(entry.error)
        && !entry.hasSessions
        && (entry.failedReads ?? 0) >= MACHINE_READ_FAILURE_NOTICE_THRESHOLD;
      parts.push(
        `m:${entry.machineId}:${entry.computerGone ? 1 : 0}:${machineShowsConnected(entry) ? 1 : 0}:${entry.online ? 1 : 0}:${entry.binding?.key ?? ""}:${entry.machineName ?? ""}:${readFailed ? entry.error ?? "1" : ""}`,
      );
    }
    return parts.join("|");
  }, [crossMachineMetaByMachineId, reconnectUpdatedKey]);
  const reconnectNoteByLaneKey = useMemo(() => {
    const notes = new Map<string, CloudLaneRowNote>();
    if (reconnectingMachineIds.length === 0 && updatingMachines.size === 0) return notes;
    const reconnectSlices = useAppStore.getState().crossMachineLanesByMachineId;
    const firstRows = firstRowPerMachine(
      foreignRows,
      (row) => row.machineId,
      (machineId) => reconnectingMachineIds.includes(machineId) || updatingMachines.has(machineIdOfSlot(machineId)),
    );
    for (const [machineId, row] of firstRows) {
      const updating = updatingMachines.get(machineIdOfSlot(machineId)) ?? null;
      notes.set(
        foreignLaneKey(machineId, row.lane.id),
        updating
          ? {
              label: "Updating",
              title: `${describeMachineUpdatingShort(row.machineName, updating)} Actions work again when the update finishes.`,
            }
          : reconnectingRowNote(row.machineName, sliceUpdatedAtMs(reconnectSlices?.[machineId]), "chats"),
      );
    }
    return notes;
    // `crossMachineSummaryKey` tracks reconnect timestamps without subscribing to the raw record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crossMachineSummaryKey, foreignRows, reconnectingMachineIds, updatingMachines]);
  // A listed ADE Cloud computer is watched for its sleep and its wake. A
  // deleted one has neither.
  useCloudViewOnScreen(foreignRows.some((row) => !row.computerGone && (isCloudConnectionTarget(row.machineId) || isSavedChatsMachineId(row.machineId))));
  // The quiet marks of ADE Cloud lanes: "Computer deleted" (what happened as
  // its tooltip) and "Deleting soon" (the day). From the stores this list
  // already follows and the account's warning list; one read for the list,
  // never one per row, and each map keeps its identity while its marks hold.
  const cloudLanesWithoutComputer = useCloudLanesWithoutComputerRows();
  const { deletedByLaneId, deletingSoonByLaneId } = useCloudLaneRowNotes(cloudLanesWithoutComputer);
  // Pricing v3: what an awake cloud lane's computer costs now, when no mark above says more.
  const priceByLaneId = useCloudLanePriceNotes();
  const laneMarkOf = useCallback(
    (row: Pick<CrossMachineLaneRow, "computerGone" | "machineId"> | null | undefined, laneId: string): CloudLaneRowNote | null => (
      row?.computerGone
        ? deletedByLaneId.get(laneId) ?? COMPUTER_DELETED_ROW_NOTE
        : (row ? reconnectNoteByLaneKey.get(foreignLaneKey(row.machineId, laneId)) : undefined)
          ?? deletingSoonByLaneId.get(laneId) ?? null
    ),
    [deletedByLaneId, deletingSoonByLaneId, reconnectNoteByLaneKey],
  );
  // Lane headers only: a session card that names its lane carries the marks, never the price.
  const laneNoteOf = useCallback(
    (row: Pick<CrossMachineLaneRow, "computerGone" | "machineId"> | null | undefined, laneId: string): CloudLaneRowNote | null => (
      laneMarkOf(row, laneId) ?? (row?.computerGone ? null : priceByLaneId.get(laneId) ?? null)
    ),
    [laneMarkOf, priceByLaneId],
  );
  // No copy of the repository online: the list reads nothing and says so.
  const tabCopyPin = useTabCopyPin();
  // The phase of the tab machine's link (`shared/remoteConnectionPhase.ts`).
  const tabBinding = useAppStore((state) => state.projectBinding);
  const tabPhase = useRemoteTargetPhase(tabBinding?.kind === "remote" ? tabBinding.targetId : null);
  const tabMachineName = tabBinding?.kind === "remote" ? tabBinding.runtimeName || "the machine" : null;
  // The tab has no address and ADE is dialing its machine again: its rows are
  // what it last sent and read-only, and the list says "reconnecting", not "no
  // computer". Only `redialing` gates rows: calls made while `held` still go
  // out (main holds them for the redial).
  const reconnectingMachineName = !tabCopyPin && tabPhase === "redialing" ? tabMachineName : null;
  // The calm line says so earlier: from the moment the link is declared down
  // (`held` or `redialing`), or once the tab's open has waited long. A line
  // only; it gates nothing.
  const tabOpenWaitingLong = useTabOpenWaitingLong(tabBinding?.kind === "remote" ? tabBinding.key : null);
  const reconnectingBannerName = reconnectingMachineName != null || tabPhase === "held" || tabPhase === "redialing" || tabOpenWaitingLong
    ? tabMachineName
    : null;
  // The tab's machine is installing an update: the same calm line says
  // "Updating <machine>…" instead (`resolveMachineUpdatingState`, fail-closed).
  const tabUpdatingVerdict = useMachineUpdatingVerdict(tabBinding?.kind === "remote" ? { targetId: tabBinding.targetId } : null);
  const tabUpdatingTitle = tabMachineName && tabUpdatingVerdict.updating && (reconnectingBannerName != null || !tabCopyPin)
    ? describeMachineUpdatingShort(tabMachineName, tabUpdatingVerdict)
    : null;
  const machineWaitTitle = tabUpdatingTitle ?? (reconnectingBannerName ? `Reconnecting to ${reconnectingBannerName}…` : null);
  // The tab's machine turned this device away (its pairing is out of date, or
  // the account would not vouch for it): no redial fixes that, so the list
  // says what happened and offers the step that does.
  const tabFixFailure = useRemoteTargetPersonFixFailure(tabBinding?.kind === "remote" ? tabBinding.targetId : null);
  const tabFix = !tabCopyPin && !reconnectingMachineName && tabFixFailure && tabBinding?.kind === "remote"
    ? {
      title: `Can't reach ${tabBinding.runtimeName || "the machine"}`,
      detail: tabFixFailure.message,
      actionLabel: tabFixFailure.failure === "pairing" ? "Pair again" : "Show machine",
      open: () => openConnectionsPanel({ tab: "machines", machineId: tabBinding.targetId }),
    }
    : null;
  // Standalone callers can omit the hook's full-roster filing map, so keep the
  // foreign slice fresh here as well. The normal Work path supplies the map and
  // its own timer; this fallback timer prevents a foreign snooze from staying
  // visible until an unrelated store update when the pane is rendered alone.
  const foreignSessionsForFiling = useMemo(() => {
    const seen = new Set<string>();
    const sessions: TerminalSessionSummary[] = [];
    for (const session of allSessionsUnfiltered) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      sessions.push(session);
    }
    for (const row of foreignRows) {
      for (const session of row.sessions) {
        if (seen.has(session.id)) continue;
        seen.add(session.id);
        sessions.push(session);
      }
    }
    return sessions;
  }, [allSessionsUnfiltered, foreignRows]);
  const [foreignFilingEpoch, setForeignFilingEpoch] = useState(0);
  const foreignFilingNowMs = useMemo(() => {
    // Epoch covers the standalone fallback timer. The Work path supplies a
    // complete filing map and never arms that timer, so reading the map here
    // is what lets nesting share the same tick that moved a parent out of
    // snoozedFiltered — otherwise nowMs stays at mount time and a lapsed
    // snooze still looks live to quiet-parent pull-up.
    void foreignFilingEpoch;
    void effectiveFilingBucketsProp;
    return Date.now();
  }, [effectiveFilingBucketsProp, foreignFilingEpoch]);
  useEffect(() => {
    // The normal Work hook already arms the complete-roster timer and supplies
    // its refreshed map. This local timer is only the standalone-pane fallback.
    if (
      effectiveFilingBucketsProp
      && foreignSessionsForFiling.every((session) => effectiveFilingBucketsProp.has(session.id))
    ) return undefined;
    const deadlineMs = nextSnoozeDeadlineMs(foreignSessionsForFiling);
    if (deadlineMs == null) return undefined;
    const delay = Math.min(
      Math.max(deadlineMs - Date.now(), 250),
      FOREIGN_SNOOZE_TICK_MAX_DELAY_MS,
    );
    const timer = window.setTimeout(() => setForeignFilingEpoch((value) => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [effectiveFilingBucketsProp, foreignFilingEpoch, foreignSessionsForFiling]);
  const filingBucketsForForeignSessions = useCallback(
    (sessions: readonly TerminalSessionSummary[]) => {
      // The Work hook's map covers the retained cross-machine roster. If a
      // standalone caller supplies only a partial map, derive this row from its
      // complete snapshot so parent/child relationships are still visible.
      if (
        effectiveFilingBucketsProp
        && sessions.every((session) => effectiveFilingBucketsProp.has(session.id))
      ) {
        return effectiveFilingBucketsProp;
      }
      return effectiveSessionFilingBuckets(sessions, foreignFilingNowMs);
    },
    [effectiveFilingBucketsProp, foreignFilingNowMs],
  );
  const [settleUndo, setSettleUndo] = useState<{ groups: SettleMachineGroup[]; count: number } | null>(null);
  const {
    trigger: triggerLaneContextMenu,
    triggerForeign: triggerForeignLaneContextMenu,
    menu: laneContextMenuPortal,
  } = useWorkLaneContextMenu({
    onToggleWorkPin: toggleWorkLanePinned,
    workPinnedLaneIds,
  });

  const isByTime = sessionListOrganization === "by-time";
  // The board is only reachable when the caller actually supplied its columns:
  // a persisted `workViewMode: "board"` on a pane wired without board data must
  // fall back to the list rather than render four empty columns.
  const boardAvailable = Boolean(workBoardBuckets && setWorkViewMode);
  const isBoard = boardAvailable && workViewMode === "board";
  // True when the board takes this pane's own list area. With a `boardHost`
  // the board draws elsewhere and this pane keeps behaving as a list.
  const boardReplacesList = isBoard && boardHost === undefined;
  const guestShares = useLaneShareGuestShelfShares();
  const guestWaitingCount = useLaneShareGuestWaitingCount();
  const guestShelfCount = guestShares.length + guestWaitingCount;
  const normalizedFilterLaneId = filterLaneId.trim();
  const laneFilterActive = normalizedFilterLaneId.length > 0 && normalizedFilterLaneId !== "all";
  const chipFiltersActive = !isWorkSessionFilterEmpty(workSessionFilters);
  const activeFilterCount = activeWorkSessionFilterLabels(workSessionFilters).length + (laneFilterActive ? 1 : 0);
  const [filterOpen, setFilterOpen] = useState(false);
  // The tab's own machine owns the local roster; every other machine that
  // reports this repo contributes union rows. Those are the machine choices.
  const activeMachineId = machineIdForBinding(projectBinding);
  // An ADE Cloud computer reads "ADE Cloud" in the machine filter.
  const machineLabelOf = useMachineLabelForMachine();
  const activeMachineLabel = useMachineLabelForBinding(projectBinding);
  // Every ADE Cloud computer is one "ADE Cloud" choice in the filter: the
  // person has no single cloud computers to pick from.
  const adeCloudIndex = useAdeCloudLaneComputers();
  const filterMachineIdOf = useCallback(
    (machineId: string, binding?: OpenProjectBinding | null): string => workFilterMachineId(machineId, binding, adeCloudIndex),
    [adeCloudIndex],
  );
  const activeFilterMachineId = filterMachineIdOf(activeMachineId, projectBinding);
  const selectedFilterMachineIds = workSessionFilters.machine;
  const machineFilterOptions = useMemo<WorkFilterMachineOption[]>(() => {
    const crossMachineEntries = useAppStore.getState().crossMachineLanesByMachineId;
    // A computer with two checkouts has two slices; the filter lists the computer once.
    const byMachine = new Map<string, WorkFilterMachineOption>();
    for (const entry of Object.values(crossMachineEntries)) {
      // A deleted cloud computer's lanes are ADE Cloud lanes, as an asleep one's are.
      const machineId = entry.computerGone === true
        ? ADE_CLOUD_MACHINE_ID
        : filterMachineIdOf(machineIdOfSlot(entry.machineId), entry.binding);
      if (machineId === activeFilterMachineId) continue;
      const online = machineShowsConnected(entry);
      const known = byMachine.get(machineId);
      if (known) {
        known.online ||= online;
        continue;
      }
      // A sleeping cloud computer is not listed as offline: a send wakes it.
      byMachine.set(machineId, {
        id: machineId,
        name: machineId === ADE_CLOUD_MACHINE_ID
          ? ADE_CLOUD_NAME
          : machineLabelOf({ machineId, binding: entry.binding, name: entry.machineName }),
        online: machineId === ADE_CLOUD_MACHINE_ID ? true : online,
      });
    }
    // An own computer that is offline is not a choice: its work cannot open
    // from here. It stays while the filter still picks it, so it can be cleared.
    const others = [...byMachine.values()]
      .filter((option) => option.online || selectedFilterMachineIds.includes(option.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    return [
      {
        id: activeFilterMachineId,
        name: activeFilterMachineId === ADE_CLOUD_MACHINE_ID ? ADE_CLOUD_NAME : activeMachineLabel,
        online: activeFilterMachineId === ADE_CLOUD_MACHINE_ID ? true : crossMachineEntries[activeMachineId]?.online ?? true,
      },
      ...others,
    ];
    // `crossMachineSummaryKey` tracks machine presence/online/name without subscribing to the raw record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilterMachineId, activeMachineId, activeMachineLabel, crossMachineSummaryKey, filterMachineIdOf, machineLabelOf, selectedFilterMachineIds]);
  // A machine that answers the connection but refuses the chat read would
  // otherwise just contribute nothing, which reads as "no chats there". Only
  // when it has nothing retained to show: a blip on a machine whose chats are
  // still listed is not worth a notice.
  // Machines whose failure notice the person closed. It stays closed until that
  // machine reads cleanly again, so the next failure is news and shows.
  const [dismissedMachineReadFailureIds, setDismissedMachineReadFailureIds] = useState<ReadonlySet<string>>(() => new Set());
  const [groupContextMenu, setGroupContextMenu] = useState<{
    group: SessionWorkGroup;
    x: number;
    y: number;
    activeCount: number;
    settledCount?: number;
  } | null>(null);
  const [editingWorkGroup, setEditingWorkGroup] = useState<SessionWorkGroup | null>(null);
  const [pendingNewGroupDraft, setPendingNewGroupDraft] = useState<{
    sessionIds: string[];
    memberLabels: string[];
    suggestedName: string;
  } | null>(null);
  const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
  const [dragOverLaneKey, setDragOverLaneKey] = useState<string | null>(null);
  useEffect(() => {
    if (dragOverGroupId === null && dragOverLaneKey === null) return undefined;
    const clear = () => {
      setDragOverGroupId(null);
      setDragOverLaneKey(null);
    };
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [dragOverGroupId, dragOverLaneKey]);
  const failingMachineReads = useMemo(
    // Only while this pane shows other machines' chats at all: entries can
    // outlive the sync that filled them. One failed read is usually a machine
    // still waking after a reconnect; the notice waits for a second.
    () => {
      if (!crossMachineSyncActive) return [];
      const crossMachineEntries = useAppStore.getState().crossMachineLanesByMachineId;
      return Object.values(crossMachineEntries).flatMap((entry) =>
        entry.machineId !== activeMachineId
          && entry.online
          && entry.error
          && entry.sessions.length === 0
          && (entry.failedReads ?? 0) >= MACHINE_READ_FAILURE_NOTICE_THRESHOLD
          ? [{
            machineId: entry.machineId,
            machineName: entry.machineName,
            targetId: entry.targetId,
            // This computer's folders are read with no connection; name the folder.
            folderName: entry.binding?.kind === "local" ? entry.binding.displayName?.trim() || null : null,
            error: entry.error,
          }]
          : []);
    },
    // `crossMachineSummaryKey` tracks failure threshold transitions without subscribing to the raw record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeMachineId, crossMachineSummaryKey, crossMachineSyncActive],
  );
  useEffect(() => {
    setDismissedMachineReadFailureIds((prev) => {
      if (prev.size === 0) return prev;
      const failing = new Set(failingMachineReads.map((failure) => failure.machineId));
      const next = new Set([...prev].filter((machineId) => failing.has(machineId)));
      return next.size === prev.size ? prev : next;
    });
  }, [failingMachineReads]);
  const machineReadFailures = useMemo(
    () => failingMachineReads.filter((failure) => !dismissedMachineReadFailureIds.has(failure.machineId)),
    [dismissedMachineReadFailureIds, failingMachineReads],
  );
  const localMachineFilteredOut = workSessionFilters.machine.length > 0
    && !workSessionFilters.machine.includes(activeFilterMachineId);

  const filteredHandoffJobs = useMemo(() => {
    const filtered = handoffJobs.filter((job) => {
      // Once the real session this job is creating is visible in the list, the
      // placeholder must go — otherwise a handoff briefly reads as two new
      // sessions with one vanishing when the RPC settles (ADE-122).
      if (allSessionsUnfiltered.some((session) => handoffJobLikelyMaterialized(job, session))) {
        return false;
      }
      if (laneFilterActive && job.laneId !== normalizedFilterLaneId) return false;
      if (localMachineFilteredOut) return false;
      if (!handoffLaunchMatchesQuery(job, q)) return false;
      // A pending handoff is work in flight, so it belongs to the Running chip
      // and its target tool family. Apply lane-scoped chips too so placeholders
      // never escape a filter that hides the session they are about to become.
      if (workSessionFilters.status.length > 0 && !workSessionFilters.status.includes("running")) {
        return false;
      }
      if (
        workSessionFilters.tool.length > 0
        && !workSessionFilters.tool.includes(workToolFamily(job.targetToolType))
      ) return false;
      if (workSessionFilters.hasPr && !laneHasAnyPr(prsByLaneId, job.laneId)) return false;
      if (workSessionFilters.dirtyLane && !lanes.find((lane) => lane.id === job.laneId)?.status.dirty) {
        return false;
      }
      return true;
    });
    return filtered.sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [
    allSessionsUnfiltered,
    handoffJobs,
    laneFilterActive,
    lanes,
    localMachineFilteredOut,
    normalizedFilterLaneId,
    prsByLaneId,
    q,
    workSessionFilters,
  ]);

  // A pin outranks settling, as it does for a lane: a pinned chat that was
  // settled stays in the active run (and in the Pinned group), not the shelf.
  const pinnedSettled = useMemo(
    () => (settledFiltered.some((session) => session.pinned) ? settledFiltered.filter((session) => session.pinned) : EMPTY_SESSIONS),
    [settledFiltered],
  );
  const visibleSettled = useMemo(
    () => (pinnedSettled.length > 0 ? settledFiltered.filter((session) => !session.pinned) : settledFiltered),
    [pinnedSettled, settledFiltered],
  );
  const visibleSnoozed = snoozedFiltered;
  const hasAnySessions =
    runningFiltered.length + awaitingInputFiltered.length + endedFiltered.length + pinnedSettled.length
      + visibleSettled.length + visibleSnoozed.length + filteredHandoffJobs.length > 0;

  const allSessions = useMemo(
    () => [...runningFiltered, ...awaitingInputFiltered, ...endedFiltered, ...pinnedSettled, ...visibleSnoozed, ...visibleSettled],
    [runningFiltered, awaitingInputFiltered, endedFiltered, pinnedSettled, visibleSnoozed, visibleSettled],
  );
  // Settled rows live in their own quiet tier: excluded from lane folders' main
  // run and from time buckets, rendered in a per-group settled tail instead.
  const settledIdSet = useMemo(
    () => new Set(visibleSettled.map((session) => session.id)),
    [visibleSettled],
  );
  // Snoozed rows get the same treatment one tier above settled: out of the main
  // run, into their own group/tail, so a snooze actually removes noise.
  const snoozedIdSet = useMemo(
    () => new Set(snoozedFiltered.map((session) => session.id)),
    [snoozedFiltered],
  );
  const quietIdSet = useMemo(() => {
    if (snoozedIdSet.size === 0) return settledIdSet;
    return new Set([...settledIdSet, ...snoozedIdSet]);
  }, [settledIdSet, snoozedIdSet]);
  // Quietness is a property of the full lane roster, not the search/filter
  // subset. Otherwise a filtered-out needs-you row can disappear from this
  // check and let the lane fold into a thin quiet header.
  //
  // Split per bucket, not just unioned: deciding WHICH bottom shelf a fully
  // quiet lane files into needs "all snoozed" and "all settled" separately.
  // Both come from `effectiveSessionFilingBuckets` (whose base rule is
  // `sessionFilingBucket` and which also folds settled-chat children) — so a
  // lane where everything is snoozed but one
  // row has raised its hand is not snoozed here either, for free.
  const localEffectiveFilingBuckets = useMemo(
    () => effectiveFilingBucketsProp ?? effectiveSessionFilingBuckets(allSessionsUnfiltered),
    [allSessionsUnfiltered, effectiveFilingBucketsProp],
  );
  const unfilteredQuietBuckets = useMemo(() => {
    const snoozed = new Set<string>();
    const settled = new Set<string>();
    const all = new Set<string>();
    for (const session of allSessionsUnfiltered) {
      const bucket = localEffectiveFilingBuckets.get(session.id) ?? null;
      if (bucket === "snoozed") {
        snoozed.add(session.id);
        all.add(session.id);
      } else if (filesAsSettled(bucket, session)) {
        settled.add(session.id);
        all.add(session.id);
      }
    }
    return { snoozed, settled, all };
  }, [allSessionsUnfiltered, localEffectiveFilingBuckets]);
  const unfilteredQuietIdSet = unfilteredQuietBuckets.all;
  /** The part of its Workstream Group that a chat of this tab files into. */
  const quietTierOf = useCallback((sessionId: string): "active" | "snoozed" | "settled" => (
    unfilteredQuietBuckets.settled.has(sessionId)
      ? "settled"
      : unfilteredQuietBuckets.snoozed.has(sessionId) ? "snoozed" : "active"
  ), [unfilteredQuietBuckets]);
  const prevUnfilteredSessionsByLaneRef = useRef<Map<string, TerminalSessionSummary[]>>(new Map());
  const unfilteredSessionsByLane = useMemo(() => {
    const map = new Map<string, TerminalSessionSummary[]>();
    for (const session of allSessionsUnfiltered) {
      const list = map.get(session.laneId);
      if (list) list.push(session);
      else map.set(session.laneId, [session]);
    }
    // Preserve array identity for lanes whose session list did not change so
    // per-lane WeakMap caches (`summarizeLaneFocusCached`, `lastActivityMsForSessions`)
    // hit in O(1) across the 29 untouched lanes on every session tick.
    const prev = prevUnfilteredSessionsByLaneRef.current;
    for (const [laneId, nextList] of map) {
      const prevList = prev.get(laneId);
      if (
        prevList
        && prevList.length === nextList.length
        && prevList.every((item, idx) => item === nextList[idx])
      ) {
        map.set(laneId, prevList);
      }
    }
    prevUnfilteredSessionsByLaneRef.current = map;
    return map;
  }, [allSessionsUnfiltered]);
  // Cross-machine unfiltered roster (local + every foreign lane): used for
  // turn-stall clocks, busy-subagent parent discovery, and cross-machine /
  // cross-lane Lead parent resolution during Work sidebar nesting.
  const clockSessions = useMemo(
    () => (foreignRows.length === 0
      ? allSessionsUnfiltered
      : [...allSessionsUnfiltered, ...foreignRows.flatMap((row) => row.sessions)]),
    [allSessionsUnfiltered, foreignRows],
  );
  const clockSessionById = useMemo(
    () => new Map(clockSessions.map((session) => [session.id, session] as const)),
    [clockSessions],
  );
  // Foreign lanes worth a row: ones with chats, after the same search, lane, and
  // chip filters the local list applies. Lanes elsewhere with nothing running
  // stay out of the sidebar — the union is about work in flight, not an inventory.
  //
  // This is the RENDER list. Anything deciding a lane's SHAPE rather than its
  // visibility must read `foreignRows` instead, so the column does not reshape
  // as the user types (see `headerlessLaneIds`).
  const visibleForeignRows = useMemo(() => {
    if (foreignRows.length === 0) return EMPTY_FOREIGN_ROWS;
    const query = q.trim().toLowerCase();
    const nowMs = foreignFilingNowMs;
    const rows: CrossMachineLaneRow[] = [];
    for (const row of foreignRows) {
      if (laneFilterActive && row.lane.id !== normalizedFilterLaneId) continue;
      const effectiveFilingBuckets = filingBucketsForForeignSessions(row.sessions);
      const matched = query || chipFiltersActive
        ? row.sessions.filter((session) => {
            if (query && !`${primarySessionLabel(session)} ${row.lane.name} ${laneDisplayName(row.lane)}`.toLowerCase().includes(query)) {
              return false;
            }
            return !chipFiltersActive || matchesWorkSessionFilters(session, workSessionFilters, {
              nowMs,
              // PR summaries are local to the active runtime. Fail closed for a
              // remote lane instead of incorrectly treating an unknown PR as open.
              laneHasPr: () => false,
              laneIsDirty: (laneId) => laneId === row.lane.id && row.lane.status.dirty,
              machineId: row.computerGone ? ADE_CLOUD_MACHINE_ID : filterMachineIdOf(machineIdOfSlot(row.machineId), row.binding),
              effectiveFilingBuckets,
            });
          })
        : row.sessions;
      // A filter that removed nothing keeps the original array, so the row below
      // stays referentially identical instead of being rebuilt every keystroke.
      const sessions = matched.length === row.sessions.length ? row.sessions : matched;
      if (sessions.length === 0) continue;
      // Another machine's Primary is still a Primary: it takes the same reserved
      // purple as this machine's, which is what makes "purple = Primary" hold
      // across the whole union.
      const lane = row.lane.laneType === "primary" && row.lane.color !== resolveLaneAccentColor(row.lane)
        ? { ...row.lane, color: resolveLaneAccentColor(row.lane) }
        : row.lane;
      rows.push(sessions === row.sessions && lane === row.lane ? row : { ...row, lane, sessions });
    }
    return rows.length > 0 ? rows : EMPTY_FOREIGN_ROWS;
  }, [chipFiltersActive, filingBucketsForForeignSessions, filterMachineIdOf, foreignFilingNowMs, foreignRows, laneFilterActive, normalizedFilterLaneId, q, workSessionFilters]);
  // Every session id currently visible in the sidebar across local and foreign
  // machines so a Lead on one machine can tuck its managed children on another
  // machine while visible, yet release them if a filter hides the Lead itself.
  const visibleAllSessionIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const session of allSessions) ids.add(session.id);
    for (const row of visibleForeignRows) {
      for (const session of row.sessions) ids.add(session.id);
    }
    return ids;
  }, [allSessions, visibleForeignRows]);

  const optimisticLeadVersion = useOptimisticLeadVersion();
  const isEffectiveLead = useCallback((session: TerminalSessionSummary) => {
    void optimisticLeadVersion;
    return Boolean(resolveEffectiveLead(session.id, session.lead));
  }, [optimisticLeadVersion]);

  /**
   * Leads that sit on the top Leads shelf, read from the unfiltered roster. A
   * lane or group never lists them, so they must not decide its quietness,
   * focus shelf, or place — also while a search or chip hides the Lead itself.
   */
  const unfilteredActiveLeadIdSet = useMemo<ReadonlySet<string>>(() => {
    void optimisticLeadVersion;
    const ids = new Set<string>();
    const add = (session: TerminalSessionSummary) => {
      if (!session.archivedAt && resolveEffectiveLead(session.id, session.lead)) ids.add(session.id);
    };
    for (const session of allSessionsUnfiltered) {
      if (!unfilteredQuietIdSet.has(session.id)) add(session);
    }
    for (const row of foreignRows) {
      const buckets = filingBucketsForForeignSessions(row.sessions);
      for (const session of row.sessions) {
        const bucket = buckets.get(session.id) ?? null;
        if (bucket !== "snoozed" && !filesAsSettled(bucket, session)) add(session);
      }
    }
    return ids.size > 0 ? ids : EMPTY_STRING_SET;
  }, [allSessionsUnfiltered, filingBucketsForForeignSessions, foreignRows, optimisticLeadVersion, unfilteredQuietIdSet]);

  // Same-lane `spawnKind: "subagent"` chats (and Lead cross-lane / cross-machine
  // managed children) nest under the parent in by-lane list mode only. When a
  // search query is active, disable nesting so matching hidden managed children
  // stay discoverable in search results.
  const searchActive = q.trim().length > 0;
  // While any search, chip, or lane filter is active, matching shelves,
  // Workstream Groups, lanes, and quiet tails transiently expand without
  // mutating persisted collapse preferences; clearing all filters restores them.
  const autoExpandMatchesActive = searchActive || chipFiltersActive || laneFilterActive;
  const anyListFilterActive = autoExpandMatchesActive;
  const baseAutoExpandFilterKey = autoExpandMatchesActive
    ? `${q.trim().toLowerCase()}\0${JSON.stringify(workSessionFilters)}\0${normalizedFilterLaneId}`
    : "";
  // Increment a filter-session epoch whenever the active filter key changes so
  // clearing a filter (or editing and reverting it) and re-applying the exact
  // same filter always starts freshly expanded without an extra commit.
  const prevBaseAutoExpandFilterKeyRef = useRef(baseAutoExpandFilterKey);
  const filterSessionEpochRef = useRef(0);
  const autoExpandFilterKey = useMemo(() => {
    if (baseAutoExpandFilterKey !== prevBaseAutoExpandFilterKeyRef.current) {
      prevBaseAutoExpandFilterKeyRef.current = baseAutoExpandFilterKey;
      if (baseAutoExpandFilterKey !== "") {
        filterSessionEpochRef.current += 1;
      }
    }
    return baseAutoExpandFilterKey
      ? `${filterSessionEpochRef.current}\0${baseAutoExpandFilterKey}`
      : "";
  }, [baseAutoExpandFilterKey]);
  const [transientCollapseState, setTransientCollapseState] = useState<{
    key: string;
    collapsedKeys: ReadonlySet<string>;
  }>({ key: "", collapsedKeys: EMPTY_STRING_SET });
  const activeTransientCollapsedKeys =
    autoExpandMatchesActive && transientCollapseState.key === autoExpandFilterKey
      ? transientCollapseState.collapsedKeys
      : EMPTY_STRING_SET;
  const toggleTransientCollapsed = useCallback((key: string) => {
    setTransientCollapseState((prev) => {
      const base = prev.key === autoExpandFilterKey ? prev.collapsedKeys : EMPTY_STRING_SET;
      const next = new Set(base);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return { key: autoExpandFilterKey, collapsedKeys: next };
    });
  }, [autoExpandFilterKey]);
  const isShelfCollapsed = useCallback((sectionId: string): boolean => (
    autoExpandMatchesActive
      ? activeTransientCollapsedKeys.has(sectionId)
      : isQuietShelfCollapsed(workCollapsedSectionIds, sectionId)
  ), [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedSectionIds]);
  const toggleShelfCollapsed = useCallback((sectionId: string) => {
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(sectionId);
      return;
    }
    toggleWorkSectionCollapsed(quietShelfOpenMarker(sectionId));
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkSectionCollapsed]);
  const isRegularSectionCollapsed = useCallback((sectionId: string): boolean => (
    autoExpandMatchesActive
      ? activeTransientCollapsedKeys.has(sectionId)
      : workCollapsedSectionIds.includes(sectionId)
  ), [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedSectionIds]);
  const toggleRegularSectionCollapsed = useCallback((sectionId: string) => {
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(sectionId);
      return;
    }
    toggleWorkSectionCollapsed(sectionId);
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkSectionCollapsed]);
  const isWorkGroupCollapsed = useCallback((canonicalKey: string, legacyGroupId: string): boolean => {
    const sectionKey = `work-group:${canonicalKey}`;
    if (autoExpandMatchesActive) return activeTransientCollapsedKeys.has(sectionKey);
    return workCollapsedSectionIds.includes(sectionKey)
      || workCollapsedSectionIds.includes(`work-group:${legacyGroupId}`);
  }, [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedSectionIds]);
  const toggleWorkGroupCollapsed = useCallback((canonicalKey: string, legacyGroupId: string) => {
    const sectionKey = `work-group:${canonicalKey}`;
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(sectionKey);
      return;
    }
    const legacySectionKey = `work-group:${legacyGroupId}`;
    if (workCollapsedSectionIds.includes(legacySectionKey) && legacySectionKey !== sectionKey) {
      toggleWorkSectionCollapsed(legacySectionKey);
    } else {
      toggleWorkSectionCollapsed(sectionKey);
    }
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkSectionCollapsed, workCollapsedSectionIds]);
  const isQuietWorkGroupExpanded = useCallback((canonicalKey: string): boolean => {
    if (autoExpandMatchesActive) return !activeTransientCollapsedKeys.has(`work-group:${canonicalKey}`);
    return workCollapsedSectionIds.includes(`work-group-open:${canonicalKey}`);
  }, [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedSectionIds]);
  const toggleQuietWorkGroupExpanded = useCallback((canonicalKey: string) => {
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(`work-group:${canonicalKey}`);
      return;
    }
    toggleWorkSectionCollapsed(`work-group-open:${canonicalKey}`);
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkSectionCollapsed]);
  const isLaneSectionCollapsed = useCallback((laneKey: string, laneQuiet: boolean): boolean => {
    if (autoExpandMatchesActive) {
      return activeTransientCollapsedKeys.has(`lane:${laneKey}`);
    }
    const laneOpenMarker = `lane-open:${laneKey}`;
    return laneQuiet
      ? !workCollapsedSectionIds.includes(laneOpenMarker)
      : workCollapsedLaneIds.includes(laneKey);
  }, [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedLaneIds, workCollapsedSectionIds]);
  const toggleLaneSectionCollapsed = useCallback((laneKey: string, laneQuiet: boolean) => {
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(`lane:${laneKey}`);
      return;
    }
    const laneOpenMarker = `lane-open:${laneKey}`;
    if (laneQuiet) toggleWorkSectionCollapsed(laneOpenMarker);
    else toggleWorkLaneCollapsed(laneKey);
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkLaneCollapsed, toggleWorkSectionCollapsed]);
  const isQuietTailCollapsed = useCallback((openMarker: string, forceOpen = false): boolean => {
    if (forceOpen) return false;
    if (autoExpandMatchesActive) return activeTransientCollapsedKeys.has(openMarker);
    return !workCollapsedSectionIds.includes(openMarker);
  }, [activeTransientCollapsedKeys, autoExpandMatchesActive, workCollapsedSectionIds]);
  const toggleQuietTailCollapsed = useCallback((openMarker: string) => {
    if (autoExpandMatchesActive) {
      toggleTransientCollapsed(openMarker);
      return;
    }
    toggleWorkSectionCollapsed(openMarker);
  }, [autoExpandMatchesActive, toggleTransientCollapsed, toggleWorkSectionCollapsed]);

  const nestSubagentsUnfiltered = isByLane && !boardReplacesList;
  const nestSubagents = nestSubagentsUnfiltered && !searchActive;
  // One filing pass for the local by-lane list: filed subagents, attached
  // shells, and the ids that must not also render as top-level cards.
  const workNesting = useMemo(
    () => buildWorkNesting(allSessions, {
      parentSessions: clockSessionById,
      visibleParentIds: visibleAllSessionIdSet,
      nestSubagents,
      nowMs: foreignFilingNowMs,
      isLead: isEffectiveLead,
    }),
    [allSessions, clockSessionById, visibleAllSessionIdSet, nestSubagents, foreignFilingNowMs, isEffectiveLead],
  );
  // Shelves, Focus folding and sort anchors read this one, so it must not follow
  // the search box: typing would otherwise move lanes and groups between shelves.
  const unfilteredNesting = useMemo(
    () => buildWorkNesting(allSessionsUnfiltered, {
      parentSessions: clockSessionById,
      nestSubagents: nestSubagentsUnfiltered,
      nowMs: foreignFilingNowMs,
      isLead: isEffectiveLead,
    }),
    [allSessionsUnfiltered, clockSessionById, nestSubagentsUnfiltered, foreignFilingNowMs, isEffectiveLead],
  );
  const unfilteredForeignNestingByCompositeId = useMemo(() => {
    const map = new Map<string, WorkNesting<TerminalSessionSummary>>();
    for (const row of foreignRows) {
      map.set(
        `${row.machineId}:${row.lane.id}`,
        buildWorkNesting(row.sessions, {
          parentSessions: clockSessionById,
          nestSubagents: nestSubagentsUnfiltered,
          nowMs: foreignFilingNowMs,
          isLead: isEffectiveLead,
        }),
      );
    }
    return map;
  }, [clockSessionById, foreignRows, nestSubagentsUnfiltered, foreignFilingNowMs, isEffectiveLead]);
  /**
   * Sessions drawn outside their ungrouped lane in By-Lane mode: active Leads
   * on the top Leads shelf, top-level Workstream Group members, and every
   * nested subagent or attached shell filed under either one. Evaluated from
   * the unfiltered roster so ungrouped lane quietness, Working folding, and
   * Focus queue never leak Workstream Group or Lead activity into the lane.
   */
  const prevUnfilteredOwnedOutsideLaneIdsRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const unfilteredOwnedOutsideLaneIds = useMemo<ReadonlySet<string>>(() => {
    const owned = new Set<string>();
    const collectOwned = (
      sessions: readonly TerminalSessionSummary[],
      nesting: WorkNesting<TerminalSessionSummary> | undefined,
    ) => collectOwnedOutsideLaneIds({
      sessions,
      nesting,
      activeLeadIds: unfilteredActiveLeadIdSet,
      sessionById: clockSessionById,
      into: owned,
    });
    collectOwned(allSessionsUnfiltered, unfilteredNesting);
    for (const row of foreignRows) {
      collectOwned(row.sessions, unfilteredForeignNestingByCompositeId.get(`${row.machineId}:${row.lane.id}`));
    }
    const next: ReadonlySet<string> = owned.size > 0 ? owned : EMPTY_STRING_SET;
    if (sameStringSet(prevUnfilteredOwnedOutsideLaneIdsRef.current, next)) {
      return prevUnfilteredOwnedOutsideLaneIdsRef.current;
    }
    prevUnfilteredOwnedOutsideLaneIdsRef.current = next;
    return next;
  }, [
    allSessionsUnfiltered,
    clockSessionById,
    foreignRows,
    unfilteredActiveLeadIdSet,
    unfilteredForeignNestingByCompositeId,
    unfilteredNesting,
  ]);
  // Live-children badge: count, per spawner id, its still-running spawned chats.
  // Counts from the UNFILTERED session list (not `allSessions`, which is already
  // search/lane-filtered) so hiding a running child by filter does not undercount
  // its visible parent's badge. No extra fetch; clears as children go terminal.
  // "Running" is the child row's own status (its turn is under way), not an
  // open session: a child whose row reads Done is not still running.
  const liveChildrenByParentId = useMemo(() => {
    const map = new Map<string, number>();
    for (const session of allSessionsUnfiltered) {
      const parentId = session.orchestrationParentSessionId;
      if (!parentId || parentId === session.id) continue;
      if (sessionStatusBucket(canonicalInputFromSummary(session)) !== "running") continue;
      map.set(parentId, (map.get(parentId) ?? 0) + 1);
    }
    return map;
  }, [allSessionsUnfiltered]);
  // Parent-title lookup for the sidebar lineage glyph tooltip. Keyed off the
  // UNFILTERED list so a spawned child can still name its parent even when the
  // parent is hidden by the current search/lane filter.
  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessionsUnfiltered) {
      map.set(session.id, primarySessionLabel(session));
    }
    return map;
  }, [allSessionsUnfiltered]);
  const handoffTimeBuckets = useMemo(() => bucketHandoffJobsByTime(filteredHandoffJobs), [filteredHandoffJobs]);
  const selectedCount = selectedSessionIds?.size ?? 0;
  const selectedSessions = useMemo(
    () => {
      if (!selectedSessionIds?.size) return [];
      const selected = allSessions.filter((session) => selectedSessionIds.has(session.id));
      // Foreign rows are selectable exactly like local ones, so the bulk button
      // counts have to see them too. Reading only `allSessions` (the active
      // binding's roster) made a selection of another machine's rows report
      // zero deletable sessions, so the header offered no Delete button at all.
      const seen = new Set(selected.map((session) => session.id));
      for (const row of foreignRows) {
        for (const session of row.sessions) {
          if (selectedSessionIds.has(session.id) && !seen.has(session.id)) {
            seen.add(session.id);
            selected.push(session);
          }
        }
      }
      return selected;
    },
    [allSessions, foreignRows, selectedSessionIds],
  );
  const selectedRunningCount = selectedSessions.filter(canBulkStopSession).length;
  const selectedDeletableCount = selectedSessions.filter(canBulkDeleteSession).length;
  // Bulk settle targets at-rest rows only — actively working sessions are not
  // "done" merely because they lack a settled marker.
  // Which machine each selected row lives on, for the bulk settle: the tab's
  // own roster takes the unpinned route (pin null); another machine's row goes
  // to that machine through its `foreignRow.binding`. A foreign row with no
  // binding cannot be reached at all, so it is left out of the settle.
  const foreignRowBySessionId = useMemo(() => {
    const map = new Map<string, CrossMachineLaneRow>();
    for (const row of foreignRows) {
      for (const session of row.sessions) map.set(session.id, row);
    }
    return map;
  }, [foreignRows]);
  // The same parent-title lookup for another machine's rows: a child names
  // its parent from that machine's own chats, in any of its lanes.
  const foreignSessionTitleByMachine = useMemo(() => {
    const byMachine = new Map<string, Map<string, string>>();
    for (const row of foreignRows) {
      let titles = byMachine.get(row.machineId);
      if (!titles) {
        titles = new Map<string, string>();
        byMachine.set(row.machineId, titles);
      }
      for (const session of row.sessions) titles.set(session.id, primarySessionLabel(session));
    }
    return byMachine;
  }, [foreignRows]);
  // The parent's name for a child row: from the child's own machine, or, for a
  // parent on another computer (`remote:<device>:<chat>`), from whichever
  // machine lists that chat.
  const parentTitleFor = useCallback((parentId: string | null | undefined, machineId: string | null): string | null => {
    const id = parentChatRowId(parentId);
    if (!id) return null;
    const own = machineId ? foreignSessionTitleByMachine.get(machineId)?.get(id) : sessionTitleById.get(id);
    if (own || id === parentId?.trim()) return own ?? null;
    const local = sessionTitleById.get(id);
    if (local) return local;
    for (const titles of foreignSessionTitleByMachine.values()) {
      const title = titles.get(id);
      if (title) return title;
    }
    return null;
  }, [foreignSessionTitleByMachine, sessionTitleById]);
  const selectedSettleableSessions = useMemo(() => {
    // Bulk settle stays scoped to the host roster's rows; each machine's
    // share goes to that machine (see `settleSessions`).
    const localIds = new Set(allSessions.map((session) => session.id));
    return selectedSessions.filter((session) =>
      (localIds.has(session.id) || foreignRowBySessionId.get(session.id)?.binding != null)
      && !session.settledAt
      && sessionStatusBucket(canonicalInputFromSummary(session)) !== "running"
      && !sessionNeedsYou(canonicalInputFromSummary(session)));
  }, [allSessions, foreignRowBySessionId, selectedSessions]);
  const quietlyAwaitingSessions = useMemo(
    () => awaitingInputFiltered.filter(
      (session) => !sessionNeedsYou(canonicalInputFromSummary(session)),
    ),
    [awaitingInputFiltered],
  );
  const selectedSettleCount = selectedSettleableSessions.length;
  // `settleMany` takes the ids of one machine, so the selection is split by
  // the machine each row lives on, and every machine gets its call at once. A
  // machine that fails does not stop the others; the toast names it. A row
  // with no known machine is not sent.
  // Another machine's rows come from the cross-machine union, which re-reads
  // on its own slow cadence. Ask it for those machines now, so a settled row
  // moves at once and not on the next poll.
  const rereadForeignMachines = useCallback((groups: readonly SettleMachineGroup[]) => {
    const machineIds = new Set<string>();
    for (const group of groups) {
      for (const id of group.ids) {
        const machineId = foreignRowBySessionId.get(id)?.machineId;
        if (machineId) machineIds.add(machineId);
      }
    }
    for (const machineId of machineIds) requestCrossMachineLanesForMachine(machineId);
  }, [foreignRowBySessionId]);
  const settleSessions = useCallback(async (sessions: readonly TerminalSessionSummary[]) => {
    const { groups: byMachine, unrouted } = groupByMachine(sessions, resolveSessionRuntimePin);
    if (unrouted.length > 0) {
      console.warn("[SessionListPane] bulk settle skipped rows with no machine", { count: unrouted.length });
    }
    const groups: SettleMachineGroup[] = byMachine.map(({ pin, items }) => ({
      pin,
      machineName: settleMachineName(pin),
      ids: items.map((session) => session.id),
    }));
    // Each row shows settled at once; a machine that refuses a row (or fails)
    // puts it back. `settleMany` answers with the ids it changed.
    const partialFailures: PartialSettleFailure[] = [];
    const results = await Promise.allSettled(groups.map((group) => withOptimisticLifecycle(
      group.ids,
      settleLifecyclePatch(),
      async () => {
        const savedMachineKey = cloudMachineKeyAtRest(group.pin);
        if (!savedMachineKey) return window.ade.sessions.settleMany(group.ids, group.pin);
        try {
          return await settleSavedCloudChats(savedMachineKey, group.ids, true, group.pin);
        } catch (error) {
          // Earlier batches reached the account; keep those rows settled and
          // let Undo cover them, while the later rows roll back.
          if (error instanceof PartialSavedChatsSettleError) {
            partialFailures.push({ group, error });
            return [...error.changed];
          }
          throw error;
        }
      },
      { action: "settle", applied: (changed) => changed },
    )));
    const settledGroups: SettleMachineGroup[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled" && result.value.length > 0) {
        settledGroups.push({ ...groups[index]!, ids: result.value });
      }
    });
    const count = settledGroups.reduce((total, group) => total + group.ids.length, 0);
    if (count > 0) setSettleUndo({ groups: settledGroups, count });
    rereadForeignMachines(settledGroups);
    reportSettleFailures("Settle", groups, results, partialFailures);
  }, [rereadForeignMachines, resolveSessionRuntimePin]);
  const unsettleMachineGroups = useCallback(async (groups: SettleMachineGroup[], actionLabel: string) => {
    if (!groups.length) return;
    const partialFailures: PartialSettleFailure[] = [];
    const results = await Promise.allSettled(groups.map((group) => withOptimisticLifecycle(
      group.ids,
      unsettleLifecyclePatch(),
      async (): Promise<string[]> => {
        const savedMachineKey = cloudMachineKeyAtRest(group.pin);
        if (savedMachineKey) {
          try {
            return await settleSavedCloudChats(savedMachineKey, group.ids, false, group.pin);
          } catch (error) {
            if (error instanceof PartialSavedChatsSettleError) {
              partialFailures.push({ group, error });
              return [...error.changed];
            }
            throw error;
          }
        }
        await window.ade.sessions.unsettleMany(group.ids, group.pin);
        return [...group.ids];
      },
      { action: "unsettle", applied: (changed) => changed },
    )));
    rereadForeignMachines(groups);
    reportSettleFailures(actionLabel, groups, results, partialFailures);
  }, [rereadForeignMachines]);
  const unsettleSessions = useCallback(async (sessions: readonly TerminalSessionSummary[]) => {
    const { groups: byMachine, unrouted } = groupByMachine(sessions, resolveSessionRuntimePin);
    if (unrouted.length > 0) {
      console.warn("[SessionListPane] bulk unsettle skipped rows with no machine", { count: unrouted.length });
      showToast({
        title: "Could not unsettle chat",
        message: "That computer is currently unreachable.",
        tone: "error",
      });
    }
    const groups: SettleMachineGroup[] = byMachine.map(({ pin, items }) => ({
      pin,
      machineName: settleMachineName(pin),
      ids: items.map((session) => session.id),
    }));
    await unsettleMachineGroups(groups, "Unsettle");
  }, [resolveSessionRuntimePin, unsettleMachineGroups]);
  const undoSettle = useCallback(async () => {
    const groups = settleUndo?.groups ?? [];
    if (!groups.length) return;
    setSettleUndo(null);
    await unsettleMachineGroups(groups, "Undo settle");
  }, [settleUndo, unsettleMachineGroups]);
  useEffect(() => {
    if (!settleUndo) return;
    const timeout = window.setTimeout(() => setSettleUndo(null), 8_000);
    return () => window.clearTimeout(timeout);
  }, [settleUndo]);
  const laneById = useMemo(() => {
    const map = new Map<string, LaneSummary>();
    for (const lane of lanes) map.set(lane.id, lane);
    return map;
  }, [lanes]);
  const handoffJobsByLaneId = useMemo(() => {
    const map = new Map<string, HandoffLaunchJob[]>();
    for (const job of filteredHandoffJobs) {
      const list = map.get(job.laneId) ?? [];
      list.push(job);
      map.set(job.laneId, list);
    }
    return map;
  }, [filteredHandoffJobs]);
  const unfilteredHandoffCountByLaneId = useMemo(() => {
    const map = new Map<string, number>();
    for (const job of handoffJobs) {
      if (allSessionsUnfiltered.some((session) => handoffJobLikelyMaterialized(job, session))) continue;
      map.set(job.laneId, (map.get(job.laneId) ?? 0) + 1);
    }
    return map;
  }, [allSessionsUnfiltered, handoffJobs]);

  /**
   * A lane whose every session is snoozed or settled. The relationship-aware
   * `effectiveSessionFilingBuckets` wrapper uses `sessionFilingBucket` for each
   * row and yields to `needs_you`, so a lane can never read as quiet while
   * something in it is waiting on the user.
   *
   * Deliberately computed from the UNFILTERED roster: quietness describes the
   * lane, not the current search/chip view, or a filtered-out needs-you row
   * would let a busy lane collapse into a thin quiet header.
   */
  const isLaneQuiet = useCallback((
    laneId: string,
    visibleActiveFallback?: readonly TerminalSessionSummary[],
  ) => {
    const fullList = unfilteredSessionsByLane.get(laneId) ?? [];
    if (fullList.length === 0 || (unfilteredHandoffCountByLaneId.get(laneId) ?? 0) > 0) return false;
    const excluded = unfilteredNesting.excludedTopLevelIds;
    let topLevelCount = 0;
    for (const session of fullList) {
      // Active Leads and Workstream Group members (plus their tucked children)
      // render outside this ungrouped lane, so they must not trap a quiet lane
      // in Active.
      if (unfilteredOwnedOutsideLaneIds.has(session.id)) continue;
      if (excluded.has(session.id)) {
        if (
          !isHiddenFromWork(session)
          && sessionNeedsYou(canonicalInputFromSummary(session))
        ) return false;
        continue;
      }
      topLevelCount += 1;
      if (!unfilteredQuietIdSet.has(session.id)) return false;
    }
    // When a local lane has no unfiltered own active rows (e.g. its running
    // chats are tucked under a Lead) and a filter hides the parent Lead so live
    // children untuck into `visibleActiveFallback`, keep the lane active so it
    // stays bright over matching live hits (matching `isForeignLaneQuiet`).
    if (visibleActiveFallback && visibleActiveFallback.length > 0) return false;
    return topLevelCount > 0;
  }, [
    unfilteredHandoffCountByLaneId,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredQuietIdSet,
    unfilteredSessionsByLane,
  ]);

  const workPinnedLaneIdSet = useMemo(
    () => new Set(workPinnedLaneIds),
    [workPinnedLaneIds],
  );

  // The stall and wake rules depend on time passing, not on new data. Foreign
  // rows count too: a missed wake on another machine must unfold its lane here.
  const stallNowMs = useTurnStallClock(clockSessions);

  /**
   * Chats kept open by a busy subagent across same-lane, cross-lane, AND
   * cross-machine (`remote:<deviceId>:<chatId>`) boundaries, so a coordinator
   * waiting on running subagents in other lanes/machines reads Waiting instead
   * of Done and folds cleanly under Focus mode. Stabilized by set contents so
   * routine session ticks with unchanged parent ids do not invalidate memos.
   */
  const prevBusySubagentParentIdsRef = useRef<Set<string>>(new Set());
  const busySubagentParentIds = useMemo(() => {
    const next = parentsWithAnyBusySubagents(clockSessions, stallNowMs);
    if (sameStringSet(prevBusySubagentParentIdsRef.current, next)) {
      return prevBusySubagentParentIdsRef.current;
    }
    prevBusySubagentParentIdsRef.current = next;
    return next;
  }, [clockSessions, stallNowMs]);

  /**
   * Each local lane's rolled-up focus status and whether it folds into the
   * Working shelf (`summarizeLaneFocus`). Read from the unfiltered roster for
   * the same reason `isLaneQuiet` is: a lane must not change shelves as the
   * user types in search.
   */
  const laneFocusByLaneId = useMemo(() => {
    const map = new Map<string, WorkLaneFocus>();
    for (const [laneId, roster] of unfilteredSessionsByLane) {
      // Active Leads and Workstream Group members (plus children filed under
      // them) live outside this ungrouped lane; skip them here so a running
      // grouped chat or Lead cannot falsely fold ungrouped Done chats to Working.
      const focusRoster = unfilteredOwnedOutsideLaneIds.size > 0
        ? filterRosterStable(roster, (session) => !unfilteredOwnedOutsideLaneIds.has(session.id))
        : roster;
      map.set(laneId, summarizeLaneFocusCached({
        sessions: focusRoster,
        filingBuckets: localEffectiveFilingBuckets,
        laneWaiting: lanePrWaitingReason(boundMachineLanePrs(prsByLaneId, laneId)) !== null,
        seenAtBySessionId: workSeenAtBySessionId,
        nestedSessionIds: unfilteredNesting.excludedTopLevelIds,
        busySubagentParentIds,
        launching: unfilteredHandoffCountByLaneId.get(laneId) ?? 0,
        nowMs: stallNowMs,
      }));
    }
    return map;
  }, [
    busySubagentParentIds,
    localEffectiveFilingBuckets,
    prsByLaneId,
    stallNowMs,
    unfilteredHandoffCountByLaneId,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredSessionsByLane,
    workSeenAtBySessionId,
  ]);
  const focusPagerShown = Boolean(focusPager && foldBusyLanesActive && workFocusGrid);
  /**
   * Local lanes in the Working shelf. Pins never fold: a pin is the user's
   * "keep this on screen". The primary lane folds like any other lane.
   */
  const foldedLaneIds = useMemo(() => {
    const set = new Set<string>();
    if (!foldBusyLanesActive) return set;
    for (const [laneId, focus] of laneFocusByLaneId) {
      if (!focus.folds || workPinnedLaneIdSet.has(laneId)) continue;
      set.add(laneId);
    }
    return set;
  }, [foldBusyLanesActive, laneFocusByLaneId, workPinnedLaneIdSet]);

  /**
   * Unfiltered Workstream Group Focus folding (matches normal-lane folding in
   * `summarizeLaneFocus`): evaluated on the full local + foreign rosters so
   * search queries and chip filters can never teleport a group into Working
   * mid-search. Nested children (subagents and attached shells) that hold out
   * (Needs you, stale/stalled, overdue wake) and live members in pinned lanes
   * hold their group upstairs; resting agents with busy subagents, pending
   * scheduled wakes, or `awaitingOwnWorkAt` coordinators with a busy launched
   * agent lift to Waiting.
   */
  const unfilteredWorkGroupFocus = useMemo(() => {
    if (!foldBusyLanesActive) return EMPTY_WORK_GROUP_FOCUS;
    const hasAnyGroup = clockSessions.some((session) => Boolean(session.workGroup));
    if (!hasAnyGroup) return EMPTY_WORK_GROUP_FOCUS;

    const nestedChildHoldsOut = (
      child: TerminalSessionSummary,
      filingBucket: SessionFilingBucket | undefined,
    ): boolean => {
      if (isHiddenFromWork(child)) return false;
      const childRow = workRowFocus({
        session: child,
        filingBucket,
        seen: true,
        nowMs: stallNowMs,
      });
      // Matches `workLaneFocus.ts` (`laneRowFocus`): nested rows can raise a hand,
      // stall, or miss a scheduled wake, but a nested failure never holds out.
      return Boolean(childRow?.holdsOut && !childRow.failed);
    };

    type EvaluatedSessionFocus = WorkGroupMemberFocusInput & {
      id: string;
      launcherId: string | null;
      sessionHoldsOut: boolean;
      canLiftAwaitingOwnWork: boolean;
    };

    const evaluateSessionFocus = (
      session: TerminalSessionSummary,
      filingBuckets: ReadonlyMap<string, SessionFilingBucket>,
      lanePinned: boolean,
      subagentsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>,
      attachedShellsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>,
    ): EvaluatedSessionFocus => {
      const row = workRowFocus({
        session,
        filingBucket: filingBuckets.get(session.id),
        seen: isWorkRowSeen(session, workSeenAtBySessionId[session.id]),
        nowMs: stallNowMs,
      });
      const nestedSubagents = subagentsByParentId.get(session.id);
      const nestedShells = attachedShellsByParentId.get(session.id);
      const anyNestedHoldsOut =
        Boolean(nestedSubagents?.some((child) => nestedChildHoldsOut(child, filingBuckets.get(child.id))))
        || Boolean(nestedShells?.some((child) => nestedChildHoldsOut(child, filingBuckets.get(child.id))));
      const sessionHoldsOut = Boolean(row?.holdsOut) || anyNestedHoldsOut;
      const agent = isWorkAgentSession(session);
      const isRunning = !sessionHoldsOut && agent && row?.status === "working";
      const isWaiting =
        !sessionHoldsOut
        && !isRunning
        && agent
        && (row?.status === "waiting" || (Boolean(row?.resting) && busySubagentParentIds.has(session.id)));
      const canLiftAwaitingOwnWork =
        !sessionHoldsOut
        && !isRunning
        && !isWaiting
        && agent
        && Boolean(row?.resting)
        && Boolean(session.awaitingOwnWorkAt);
      return {
        id: session.id,
        launcherId: sessionParentOrLauncherId(session),
        isRunning,
        isWaiting,
        holdsOut: sessionHoldsOut || lanePinned,
        sessionHoldsOut,
        canLiftAwaitingOwnWork,
      };
    };

    const membersByKey = new Map<string, EvaluatedSessionFocus[]>();
    const busyLauncherIds = new Set<string>();
    const awaitingCandidates: EvaluatedSessionFocus[] = [];
    const recordSession = (
      session: TerminalSessionSummary,
      filingBuckets: ReadonlyMap<string, SessionFilingBucket>,
      lanePinned: boolean,
      excludedIds: ReadonlySet<string>,
      subagentsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>,
      attachedShellsByParentId: ReadonlyMap<string, TerminalSessionSummary[]>,
    ) => {
      if (isHiddenFromWork(session)) return;
      const evaluated = evaluateSessionFocus(
        session,
        filingBuckets,
        lanePinned,
        subagentsByParentId,
        attachedShellsByParentId,
      );
      if (!evaluated.sessionHoldsOut && (evaluated.isRunning || evaluated.isWaiting)) {
        if (evaluated.launcherId && evaluated.launcherId !== session.id) {
          busyLauncherIds.add(evaluated.launcherId);
        }
      } else if (evaluated.canLiftAwaitingOwnWork) {
        awaitingCandidates.push(evaluated);
      }
      if (!session.workGroup || excludedIds.has(session.id) || unfilteredActiveLeadIdSet.has(session.id)) return;
      const key = workGroupKey(session.workGroup);
      let list = membersByKey.get(key);
      if (!list) {
        list = [];
        membersByKey.set(key, list);
      }
      list.push(evaluated);
    };

    for (const session of allSessionsUnfiltered) {
      if (unfilteredQuietBuckets.settled.has(session.id) || unfilteredQuietBuckets.snoozed.has(session.id)) continue;
      recordSession(
        session,
        localEffectiveFilingBuckets,
        workPinnedLaneIdSet.has(session.laneId),
        unfilteredNesting.excludedTopLevelIds,
        unfilteredNesting.subagentsByParentId,
        unfilteredNesting.attachedShellsByParentId,
      );
    }
    for (const row of foreignRows) {
      const compositeLaneId = `${row.machineId}:${row.lane.id}`;
      const nesting = unfilteredForeignNestingByCompositeId.get(compositeLaneId);
      const foreignBuckets = filingBucketsForForeignSessions(row.sessions);
      const lanePinned = workPinnedLaneIdSet.has(compositeLaneId);
      for (const session of row.sessions) {
        const bucket = foreignBuckets.get(session.id) ?? null;
        if (bucket === "snoozed" || filesAsSettled(bucket, session)) continue;
        recordSession(
          session,
          foreignBuckets,
          lanePinned,
          nesting?.excludedTopLevelIds ?? EMPTY_STRING_SET,
          nesting?.subagentsByParentId ?? EMPTY_SUBAGENTS_MAP,
          nesting?.attachedShellsByParentId ?? EMPTY_SUBAGENTS_MAP,
        );
      }
    }

    // Lift resting `awaitingOwnWorkAt` coordinators whose launched agent is busy
    // (propagating across chained coordinators without cycles).
    if (awaitingCandidates.length > 0 && busyLauncherIds.size > 0) {
      let liftedAny = true;
      while (liftedAny) {
        liftedAny = false;
        for (const candidate of awaitingCandidates) {
          if (candidate.isWaiting) continue;
          if (!busyLauncherIds.has(candidate.id)) continue;
          candidate.isWaiting = true;
          if (candidate.launcherId && candidate.launcherId !== candidate.id) {
            busyLauncherIds.add(candidate.launcherId);
          }
          liftedAny = true;
        }
      }
    }

    const foldsByGroupKey = new Map<string, boolean>();
    const foldedSessionIds = new Set<string>();
    const unfoldedSessionIds = new Set<string>();
    const waitingSessionIds = new Set<string>();
    for (const [key, list] of membersByKey) {
      const folds = workGroupFolds(list);
      foldsByGroupKey.set(key, folds);
      for (const member of list) {
        if (folds) foldedSessionIds.add(member.id);
        else unfoldedSessionIds.add(member.id);
        if (member.isWaiting) waitingSessionIds.add(member.id);
      }
    }
    return { foldsByGroupKey, foldedSessionIds, unfoldedSessionIds, waitingSessionIds };
  }, [
    allSessionsUnfiltered,
    busySubagentParentIds,
    clockSessions,
    filingBucketsForForeignSessions,
    foldBusyLanesActive,
    foreignRows,
    localEffectiveFilingBuckets,
    stallNowMs,
    unfilteredActiveLeadIdSet,
    unfilteredForeignNestingByCompositeId,
    unfilteredNesting.attachedShellsByParentId,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredNesting.subagentsByParentId,
    unfilteredQuietBuckets.settled,
    unfilteredQuietBuckets.snoozed,
    workPinnedLaneIdSet,
    workSeenAtBySessionId,
  ]);

  /**
   * Sessions belonging to unfolded Workstream Groups (including nested
   * subagents/shells filed under them) so Focus Queue evaluates them
   * independently of their underlying ungrouped lanes.
   */
  const prevUnfoldedGroupOwnedIdsRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const unfilteredUnfoldedGroupOwnedIds = useMemo<ReadonlySet<string>>(() => {
    const unfoldedRoots = unfilteredWorkGroupFocus.unfoldedSessionIds;
    if (unfoldedRoots.size === 0) {
      prevUnfoldedGroupOwnedIdsRef.current = EMPTY_STRING_SET;
      return EMPTY_STRING_SET;
    }
    const owned = new Set<string>(unfoldedRoots);
    const collectNested = (
      sessions: readonly TerminalSessionSummary[],
      nesting: WorkNesting<TerminalSessionSummary> | undefined,
    ) => {
      const excluded = nesting?.excludedTopLevelIds;
      const nestedToRoot = nesting?.nestedChildToRootParentId;
      if (!excluded || excluded.size === 0 || !nestedToRoot) return;
      for (const session of sessions) {
        if (!excluded.has(session.id) || unfilteredActiveLeadIdSet.has(session.id)) continue;
        const rootParentId = unwrapParentSessionId(
          nestedToRoot.get(session.id) ?? attachedShellNestParentId(session, nestedToRoot),
        );
        if (rootParentId && unfoldedRoots.has(rootParentId)) owned.add(session.id);
      }
    };
    collectNested(allSessionsUnfiltered, unfilteredNesting);
    for (const row of foreignRows) {
      collectNested(row.sessions, unfilteredForeignNestingByCompositeId.get(`${row.machineId}:${row.lane.id}`));
    }
    if (sameStringSet(prevUnfoldedGroupOwnedIdsRef.current, owned)) {
      return prevUnfoldedGroupOwnedIdsRef.current;
    }
    prevUnfoldedGroupOwnedIdsRef.current = owned;
    return owned;
  }, [
    allSessionsUnfiltered,
    foreignRows,
    unfilteredActiveLeadIdSet,
    unfilteredForeignNestingByCompositeId,
    unfilteredNesting,
    unfilteredWorkGroupFocus.unfoldedSessionIds,
  ]);

  /**
   * Active Leads on the top Leads shelf plus every nested subagent and
   * attached shell whose root parent is an active Lead, so Focus Queue
   * evaluates both the Leads and any asking/overdue-wake children tucked under
   * them independently of their origin lanes.
   */
  const prevActiveLeadOwnedIdsRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const unfilteredActiveLeadOwnedIds = useMemo<ReadonlySet<string>>(() => {
    if (unfilteredActiveLeadIdSet.size === 0) {
      prevActiveLeadOwnedIdsRef.current = EMPTY_STRING_SET;
      return EMPTY_STRING_SET;
    }
    const owned = new Set<string>(unfilteredActiveLeadIdSet);
    const collectNested = (
      sessions: readonly TerminalSessionSummary[],
      nesting: WorkNesting<TerminalSessionSummary> | undefined,
    ) => {
      const excluded = nesting?.excludedTopLevelIds;
      const nestedToRoot = nesting?.nestedChildToRootParentId;
      if (!excluded || excluded.size === 0 || !nestedToRoot) return;
      for (const session of sessions) {
        if (!excluded.has(session.id) || owned.has(session.id)) continue;
        const rootParentId = unwrapParentSessionId(
          nestedToRoot.get(session.id) ?? attachedShellNestParentId(session, nestedToRoot),
        );
        if (rootParentId && unfilteredActiveLeadIdSet.has(rootParentId)) owned.add(session.id);
      }
    };
    collectNested(allSessionsUnfiltered, unfilteredNesting);
    for (const row of foreignRows) {
      collectNested(row.sessions, unfilteredForeignNestingByCompositeId.get(`${row.machineId}:${row.lane.id}`));
    }
    if (sameStringSet(prevActiveLeadOwnedIdsRef.current, owned)) {
      return prevActiveLeadOwnedIdsRef.current;
    }
    prevActiveLeadOwnedIdsRef.current = owned;
    return owned;
  }, [
    allSessionsUnfiltered,
    foreignRows,
    unfilteredActiveLeadIdSet,
    unfilteredForeignNestingByCompositeId,
    unfilteredNesting,
  ]);

  /**
   * The Focus grid's chats: every unsettled, unsnoozed, non-working agent chat
   * in ungrouped lanes Focus left unfolded (evaluated without Workstream Group
   * or active Lead interference), plus active chats anchored upstairs inside an
   * unfolded Workstream Group and active Leads (with their tucked children) on
   * the top Leads shelf (rescued even when an unrelated chat in their origin
   * lane folded into Working), partitioned into urgent rows and Done rows after
   * the user's own filters. Empty while Focus is off.
   */
  const focusQueueBuckets = useMemo(() => {
    if (!foldBusyLanesActive) return EMPTY_FOCUS_BUCKETS;
    const laneWaiting = (laneId: string) => lanePrWaitingReason(boundMachineLanePrs(prsByLaneId, laneId)) !== null;
    const { ungrouped, unfoldedGroup, leads } = selectFocusQueueSlices({
      sessions: allSessions,
      excludedFromUngroupedIds: unfilteredOwnedOutsideLaneIds,
      unfoldedGroupIds: unfilteredUnfoldedGroupOwnedIds,
      activeLeadOwnedIds: unfilteredActiveLeadOwnedIds,
    });
    if (ungrouped.length + unfoldedGroup.length + leads.length === 0) return EMPTY_FOCUS_BUCKETS;
    const base = ungrouped.length > 0
      ? workFocusQueueBuckets({
          sessions: ungrouped,
          filingBuckets: localEffectiveFilingBuckets,
          foldedLaneIds,
          laneWaiting,
          seenAtBySessionId: workSeenAtBySessionId,
          nestedSessionIds: unfilteredNesting.excludedTopLevelIds,
          busySubagentParentIds,
          nowMs: stallNowMs,
        })
      : EMPTY_FOCUS_BUCKETS;
    return appendFocusQueueSlices({
      base,
      slices: [unfoldedGroup, leads],
      filingBuckets: localEffectiveFilingBuckets,
      laneWaiting,
      seenAtBySessionId: workSeenAtBySessionId,
      nestedSessionIds: unfilteredNesting.excludedTopLevelIds,
      busySubagentParentIds,
      nowMs: stallNowMs,
    });
  }, [
    stallNowMs,
    allSessions,
    localEffectiveFilingBuckets,
    foldBusyLanesActive,
    foldedLaneIds,
    prsByLaneId,
    unfilteredActiveLeadOwnedIds,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredUnfoldedGroupOwnedIds,
    busySubagentParentIds,
    workSeenAtBySessionId,
  ]);

  // Partition active (non-archived, non-settled, not snoozed) Leads into the top `WorkLeadsShelf`.
  // Snoozed, settled and archived Leads stay out of the shelf and flow into their own sections.
  const { activeLeadShelfItems, activeLeadIdSet } = useMemo(() => {
    void optimisticLeadVersion;
    const items: WorkLeadShelfItem[] = [];
    const seenIds = new Set<string>();
    const childrenByLead = managedChildrenByParent(clockSessions);
    const laneMachineBySessionId = new Map<string, string | null>();
    for (const row of foreignRows) {
      for (const s of row.sessions) laneMachineBySessionId.set(s.id, row.machineId);
    }

    const buildItem = (
      session: TerminalSessionSummary,
      meta?: { binding?: OpenProjectBinding | null; machineName?: string | null; machineId?: string | null },
    ): WorkLeadShelfItem | null => {
      if (seenIds.has(session.id) || session.archivedAt) return null;
      const lead = resolveEffectiveLead(session.id, session.lead);
      if (!lead) return null;
      seenIds.add(session.id);

      const children = childrenByLead.get(session.id) ?? EMPTY_SESSIONS;
      const prIds = new Set<string>();

      const addLanePrs = (laneId: string, machineId: string | null) => {
        const list = machineId
          ? lanePrsForMachine(prsByLaneId, machineId, laneId)
          : boundMachineLanePrs(prsByLaneId, laneId);
        for (const pr of list) prIds.add(pr.id);
      };
      addLanePrs(session.laneId, meta?.machineId ?? null);

      for (const child of children) addLanePrs(child.laneId, laneMachineBySessionId.get(child.id) ?? null);

      return {
        ...summarizeLeadCrew(session, children, stallNowMs),
        session,
        lead,
        binding: meta?.binding ?? null,
        machineName: meta?.machineName ?? null,
        machineId: meta?.machineId ?? null,
        prCount: prIds.size,
      };
    };

    for (const session of allSessions) {
      if (settledIdSet.has(session.id) || snoozedIdSet.has(session.id)) continue;
      const built = buildItem(session);
      if (built) items.push(built);
    }

    for (const row of visibleForeignRows) {
      const quiet = partitionQuietSessions(row.sessions, filingBucketsForForeignSessions(row.sessions));
      for (const session of quiet.active) {
        const built = buildItem(session, {
          binding: row.binding ?? null,
          // A row names its computer only when that is not this one (`rowMachineChip`).
          machineName: row.isThisMachine ? null : row.machineName,
          machineId: row.machineId,
        });
        if (built) items.push(built);
      }
    }

    items.sort((a, b) => {
      if (Boolean(a.session.pinned) !== Boolean(b.session.pinned)) return a.session.pinned ? -1 : 1;
      const aTs = parseIsoTimestampCached(a.session.startedAt) || 0;
      const bTs = parseIsoTimestampCached(b.session.startedAt) || 0;
      if (aTs !== bTs) return bTs - aTs;
      return a.session.id.localeCompare(b.session.id);
    });

    const idSet: ReadonlySet<string> = items.length > 0 ? new Set(items.map((item) => item.session.id)) : EMPTY_STRING_SET;
    return { activeLeadShelfItems: items, activeLeadIdSet: idSet };
  }, [
    allSessions,
    clockSessions,
    filingBucketsForForeignSessions,
    foreignRows,
    optimisticLeadVersion,
    prsByLaneId,
    settledIdSet,
    snoozedIdSet,
    stallNowMs,
    visibleForeignRows,
  ]);

  // Flat organizations use the same loaded roster as the lane view. Keep
  // each foreign row's owner so selection and actions remain machine-scoped.
  const flatLists = useMemo(() => {
    const rows = new Map<string, CrossMachineLaneRow>();
    const result = {
      pinned: EMPTY_SESSIONS,
      running: [...runningFiltered], awaiting: [...awaitingInputFiltered], ended: [...endedFiltered],
      snoozed: [...visibleSnoozed], settled: [...visibleSettled], rows,
    };
    if (isByLane) return result;
    const seen = new Set(allSessionsUnfiltered.map((session) => session.id));
    const fullRows = new Map(foreignRows.map((row) => [foreignLaneKey(row.machineId, row.lane.id), row]));
    for (const row of visibleForeignRows) {
      const key = foreignLaneKey(row.machineId, row.lane.id);
      const fullRow = fullRows.get(key) ?? row;
      const fullNesting = unfilteredForeignNestingByCompositeId.get(key);
      const nesting = row.sessions === fullRow.sessions && fullNesting
        ? fullNesting
        : buildWorkNesting(row.sessions, { nestSubagents: false, nowMs: foreignFilingNowMs });
      // File against the complete roster even when search hides a parent;
      // attached shells stay in that chat's actions pane while it is visible.
      const quiet = partitionQuietSessions(row.sessions, filingBucketsForForeignSessions(fullRow.sessions));
      for (const [bucket, sessions] of [["active", quiet.active], ["snoozed", quiet.snoozed], ["settled", quiet.settled]] as const) {
        for (const session of sessions) {
          if (seen.has(session.id) || nesting.excludedTopLevelIds.has(session.id)) continue;
          seen.add(session.id);
          rows.set(session.id, row);
          if (bucket !== "active") result[bucket].push(session);
          else {
            const status = sessionStatusBucket(canonicalInputFromSummary(session));
            result[status === "running" ? "running" : status === "awaiting-input" ? "awaiting" : "ended"].push(session);
          }
        }
      }
    }
    // Pinned chats, from every machine, lead the list in their own group.
    // Snoozed ones stay snoozed: the snooze is the newer, explicit choice.
    const pinned = [...result.running, ...result.awaiting, ...result.ended, ...pinnedSettled]
      .filter((session) => session.pinned);
    if (pinned.length > 0) {
      result.pinned = pinned;
      result.running = result.running.filter((session) => !session.pinned);
      result.awaiting = result.awaiting.filter((session) => !session.pinned);
      result.ended = result.ended.filter((session) => !session.pinned);
    }
    if (activeLeadIdSet.size > 0) {
      result.pinned = result.pinned.filter((session) => !activeLeadIdSet.has(session.id));
      result.running = result.running.filter((session) => !activeLeadIdSet.has(session.id));
      result.awaiting = result.awaiting.filter((session) => !activeLeadIdSet.has(session.id));
      result.ended = result.ended.filter((session) => !activeLeadIdSet.has(session.id));
      result.snoozed = result.snoozed.filter((session) => !activeLeadIdSet.has(session.id));
    }
    return result;
  }, [runningFiltered, awaitingInputFiltered, endedFiltered, pinnedSettled, visibleSnoozed, visibleSettled,
    isByLane, allSessionsUnfiltered, foreignRows, visibleForeignRows, unfilteredForeignNestingByCompositeId,
    foreignFilingNowMs, filingBucketsForForeignSessions, activeLeadIdSet]);
  const timeBuckets = useMemo(
    () => bucketByTime([...flatLists.running, ...flatLists.awaiting, ...flatLists.ended]),
    [flatLists],
  );

  /**
   * The board shows the same union the sidebar does. The hook's buckets stay
   * the bound machine only — a foreign lane's CI must not park a local row —
   * and each other machine is filed with `partitionRosterForBoard` against
   * that machine's own PRs, then appended in sidebar order.
   */
  const boardUnion = useMemo(() => {
    if (!workBoardBuckets) {
      return {
        buckets: null,
        waitingReasons: workBoardWaitingReasons,
        sessionRow: EMPTY_FOREIGN_SESSION_ROWS,
      };
    }
    const sessionRow = new Map<string, CrossMachineLaneRow>();
    const localIds = new Set<string>();
    for (const column of WORK_BOARD_COLUMNS) {
      for (const session of workBoardBuckets[column.key]) localIds.add(session.id);
    }
    for (const row of visibleForeignRows) {
      for (const session of row.sessions) {
        if (localIds.has(session.id) || sessionRow.has(session.id)) continue;
        sessionRow.set(session.id, row);
      }
    }
    if (sessionRow.size === 0) {
      return {
        buckets: workBoardBuckets,
        waitingReasons: workBoardWaitingReasons,
        sessionRow: EMPTY_FOREIGN_SESSION_ROWS,
      };
    }
    const sessionsByMachine = new Map<string, TerminalSessionSummary[]>();
    for (const row of visibleForeignRows) {
      const list = sessionsByMachine.get(row.machineId) ?? [];
      if (!sessionsByMachine.has(row.machineId)) sessionsByMachine.set(row.machineId, list);
      for (const session of row.sessions) {
        if (sessionRow.get(session.id) === row) list.push(session);
      }
    }
    const fullSessionsByMachine = new Map<string, TerminalSessionSummary[]>();
    for (const row of foreignRows) {
      const list = fullSessionsByMachine.get(row.machineId) ?? [];
      if (!fullSessionsByMachine.has(row.machineId)) fullSessionsByMachine.set(row.machineId, list);
      list.push(...row.sessions);
    }
    const { buckets, waitingReasons } = appendForeignMachinesToBoard({
      buckets: workBoardBuckets,
      waitingReasons: workBoardWaitingReasons,
      busySubagentParentIds,
      nowMs: foreignFilingNowMs,
      machines: [...sessionsByMachine.entries()].map(([machineId, sessions]) => ({
        sessions,
        rosterSessions: fullSessionsByMachine.get(machineId) ?? sessions,
        filingBuckets: filingBucketsForForeignSessions(fullSessionsByMachine.get(machineId) ?? sessions),
        laneWaitingReason: (laneId) => lanePrWaitingReason(
          lanePrsForMachine(prsByLaneId, machineId, laneId),
        ),
      })),
    });
    return { buckets, waitingReasons, sessionRow };
  }, [
    busySubagentParentIds,
    filingBucketsForForeignSessions,
    foreignFilingNowMs,
    foreignRows,
    prsByLaneId,
    visibleForeignRows,
    workBoardBuckets,
    workBoardWaitingReasons,
  ]);

  /**
   * Which shelf a CROSS-MACHINE lane files into, or null to stay in the inbox.
   *
   * The shelving rule has to be one rule — "a lane whose sessions are all quiet
   * goes to the shelf" — or it silently becomes "…unless the work happens to
   * live on another machine", which is exactly the bug this fixes. So the quiet
   * test is not re-implemented here: `partitionQuietSessions` runs the same
   * relationship-aware `effectiveSessionFilingBuckets` derivation the local
   * path runs through, which gives foreign lanes the yield-to-`needs_you`,
   * settled-beats-ended, and settled-chat-child precedence for free.
   *
   * Offline is deliberately NOT consulted. A dropped machine's rows can still
   * report "running" — that is only the last thing that machine said before it
   * went away — so reachability is orthogonal to whether the work is done.
   * Both halves of that:
   *   - offline must not BLOCK a demotion: if every row is quiet the lane files
   *     exactly as it would with the machine awake, because the sleeping Mac
   *     has no opinion about work already settled;
   *   - offline must not FORCE one either: a row last reported as running keeps
   *     its lane upstairs. Hence this reads `fullQuiet.active` rather than
   *     `foreignRowHasLiveWork`, which folds `online` in on purpose — but only
   *     for the COLLAPSE default, where "unreachable" really does mean "not
   *     live right now".
   *
   * Memoized against timer-backed `foreignFilingNowMs` and `stallNowMs` (which
   * wake on snooze/grace expiry), so verdicts update on expiry without
   * rebuilding the shelving array or re-running O(L^2) lookups on every render.
   */
  const foreignRowByCompositeId = useMemo(() => {
    const map = new Map<string, CrossMachineLaneRow>();
    for (const candidate of foreignRows) {
      map.set(`${candidate.machineId}:${candidate.lane.id}`, candidate);
    }
    return map;
  }, [foreignRows]);

  const foreignLaneShelving: ForeignLaneEntry[] = useMemo(() => visibleForeignRows.map((row) => {
    const compositeLaneId = `${row.machineId}:${row.lane.id}`;
    // Search and chip filters can hide the parent that makes an attached child
    // settled. Resolve relationships against the complete foreign row first,
    // then partition the visible slice with that same map. This keeps both the
    // shelf decision and the rendered child card on the sidebar's filing rule.
    const fullRow = foreignRowByCompositeId.get(compositeLaneId) ?? row;
    const effectiveFilingBuckets = filingBucketsForForeignSessions(fullRow.sessions);
    const fullQuiet = partitionQuietSessions(fullRow.sessions, effectiveFilingBuckets);
    const nowMs = foreignFilingNowMs;
    const fullNesting = unfilteredForeignNestingByCompositeId.get(compositeLaneId)
      ?? buildWorkNesting(fullRow.sessions, {
        parentSessions: clockSessionById,
        nestSubagents: nestSubagentsUnfiltered,
        nowMs,
        isLead: isEffectiveLead,
      });
    // File from the visible slice so a search- or filter-hidden parent (local
    // or foreign) cannot keep a still-visible child filed away. Shelf from the
    // full row so nested settled helpers cannot flip a snoozed parent into Settled.
    const nesting = !anyListFilterActive && row.sessions === fullRow.sessions && nestSubagents === nestSubagentsUnfiltered
      ? fullNesting
      : buildWorkNesting(row.sessions, {
          parentSessions: clockSessionById,
          visibleParentIds: visibleAllSessionIdSet,
          nestSubagents,
          nowMs,
          isLead: isEffectiveLead,
        });
    const quiet = row.sessions === fullRow.sessions
      ? fullQuiet
      : partitionQuietSessions(row.sessions, effectiveFilingBuckets);
    const excluded = fullNesting.excludedTopLevelIds;
    const focusSessions = unfilteredOwnedOutsideLaneIds.size > 0
      ? filterRosterStable(fullRow.sessions, (session) => !unfilteredOwnedOutsideLaneIds.has(session.id))
      : fullRow.sessions;
    // A foreign lane has no local PR snapshot, so its running rows read
    // Working rather than Waiting; both fold alike.
    const focus = summarizeLaneFocusCached({
      sessions: focusSessions,
      filingBuckets: effectiveFilingBuckets,
      laneWaiting: false,
      seenAtBySessionId: workSeenAtBySessionId,
      nestedSessionIds: excluded,
      busySubagentParentIds,
      nowMs: stallNowMs,
    });
    const unfilteredShelf = ((): WorkLaneShelf | null => {
      if (workPinnedLaneIdSet.has(compositeLaneId)) return null;
      if (row.sessions.length === 0) return null;
      const hasExcludedNeedsYou = fullRow.sessions.some(
        (session) => excluded.has(session.id)
          && !unfilteredOwnedOutsideLaneIds.has(session.id)
          && !isHiddenFromWork(session)
          && sessionNeedsYou(canonicalInputFromSummary(session)),
      );
      if (countLaneOwnRows(fullQuiet.active, excluded, unfilteredOwnedOutsideLaneIds) > 0 || hasExcludedNeedsYou) {
        return foldBusyLanesActive && focus.folds && !hasExcludedNeedsYou ? "working" : null;
      }
      // The primary lane folds like any lane, but never moves to a quiet shelf.
      if (row.lane.laneType === "primary") return null;
      return quietShelfForRows(fullQuiet.snoozed, fullQuiet.settled, excluded, unfilteredOwnedOutsideLaneIds);
    })();
    const foldedBusy = unfilteredShelf === "working";
    const shelf = ((): WorkLaneShelf | null => {
      if (!anyListFilterActive || workPinnedLaneIdSet.has(compositeLaneId)) return unfilteredShelf;
      const visibleExcluded = nesting.excludedTopLevelIds;
      const isVisibleOwn = (session: TerminalSessionSummary): boolean => (
        !visibleExcluded.has(session.id) && !activeLeadIdSet.has(session.id) && !session.workGroup
      );
      let visibleActiveCount = 0;
      for (const session of quiet.active) if (isVisibleOwn(session)) visibleActiveCount += 1;
      let visibleSnoozedCount = 0;
      for (const session of quiet.snoozed) if (isVisibleOwn(session)) visibleSnoozedCount += 1;
      let visibleSettledCount = 0;
      for (const session of quiet.settled) if (isVisibleOwn(session)) visibleSettledCount += 1;
      return resolveFilteredLaneShelf({
        unfilteredShelf,
        visibleActiveCount,
        visibleSnoozedCount,
        visibleSettledCount,
        unfilteredSnoozedCount: countLaneOwnRows(fullQuiet.snoozed, excluded, unfilteredOwnedOutsideLaneIds),
        unfilteredSettledCount: countLaneOwnRows(fullQuiet.settled, excluded, unfilteredOwnedOutsideLaneIds),
      });
    })();
    return { row, compositeLaneId, quiet, fullQuiet, nesting, fullNesting, shelf, foldedBusy, focusStatus: focus.status, focusFailed: focus.failed };
  }), [
    activeLeadIdSet,
    anyListFilterActive,
    busySubagentParentIds,
    clockSessionById,
    filingBucketsForForeignSessions,
    foldBusyLanesActive,
    foreignFilingNowMs,
    foreignRowByCompositeId,
    isEffectiveLead,
    nestSubagents,
    nestSubagentsUnfiltered,
    stallNowMs,
    unfilteredForeignNestingByCompositeId,
    unfilteredOwnedOutsideLaneIds,
    visibleAllSessionIdSet,
    visibleForeignRows,
    workPinnedLaneIdSet,
    workSeenAtBySessionId,
  ]);

  // Foreign composite ids fold and return exactly like local lane ids: a
  // cross-machine lane parked on the Working shelf must come back to the front
  // of the inbox when it needs the user, not stay buried below unrelated work.
  const foldedForeignLaneSignature = useMemo(() => (
    foreignLaneShelving
      .filter((entry) => entry.foldedBusy)
      .map((entry) => entry.compositeLaneId)
      .sort()
      .join("\n")
  ), [foreignLaneShelving]);
  const foldedForeignLaneIds = useMemo(
    () => new Set(foldedForeignLaneSignature ? foldedForeignLaneSignature.split("\n") : []),
    [foldedForeignLaneSignature],
  );
  const allFoldedLaneIds = useMemo(() => {
    const set = new Set(foldedLaneIds);
    for (const id of foldedForeignLaneSignature ? foldedForeignLaneSignature.split("\n") : []) {
      set.add(id);
    }
    return set;
  }, [foldedForeignLaneSignature, foldedLaneIds]);
  const presentForeignLaneSignature = useMemo(() => (
    foreignLaneShelving
      .map((entry) => entry.compositeLaneId)
      .sort()
      .join("\n")
  ), [foreignLaneShelving]);
  const presentLaneIds = useMemo(
    () => [
      ...lanes.map((lane) => lane.id),
      ...(presentForeignLaneSignature ? presentForeignLaneSignature.split("\n") : []),
    ],
    [lanes, presentForeignLaneSignature],
  );
  const laneReturnState = useWorkLaneReturnState(foldBusyLanesActive, allFoldedLaneIds, presentLaneIds);

  /**
   * Render order for the by-lane list: primary first, then pinned → active →
   * quiet, with the chosen sort mode applied inside each tier.
   *
   * This is also the order the visible-id walk below uses, so shift-range
   * selection follows what is actually on screen.
   */
  const orderedLanes = useMemo(() => {
    const needActivityMs = workLaneSortMode === "activity";
    const ordered = orderWorkLanes(
      lanes.map((lane) => {
        const roster = unfilteredSessionsByLane.get(lane.id);
        const ownRoster = needActivityMs && roster && unfilteredOwnedOutsideLaneIds.size > 0
          ? filterRosterStable(roster, (session) => !unfilteredOwnedOutsideLaneIds.has(session.id))
          : roster;
        return {
          id: lane.id,
          name: lane.name,
          laneType: lane.laneType,
          createdAt: lane.createdAt,
          lastActivityMs: needActivityMs
            ? lastActivityMsForSessions(ownRoster)
            : null,
          quiet: isLaneQuiet(lane.id),
          pinned: workPinnedLaneIdSet.has(lane.id),
          lane,
        };
      }),
      workLaneSortMode,
      workLaneOrder,
    );
    // Lanes that just came back out of the Working shelf lead the active tier,
    // newest return first, so "it needs you now" lands where the eye starts.
    // Not in Manual: there the user's own order is the point, and a float would
    // undo every drag of a returned lane.
    if (workLaneSortMode === "manual") return ordered.map((entry) => entry.lane);
    return floatReturnedLanes(
      ordered,
      laneReturnState.returnedAtMs,
      (entry) => entry.laneType !== "primary" && !entry.pinned && !entry.quiet,
    ).map((entry) => entry.lane);
  }, [isLaneQuiet, laneReturnState, lanes, unfilteredOwnedOutsideLaneIds, unfilteredSessionsByLane, workLaneOrder, workLaneSortMode, workPinnedLaneIdSet]);

  const renderedLaneIds = useMemo(() => orderedLanes.map((lane) => lane.id), [orderedLanes]);

  /* Two Primaries on screen used to need a parallel badge mechanism here: every
     ADE machine has a Primary, so two of them are two lanes with the same name
     in the same purple, and the LOCAL one had no marker to tell them apart.
     Under the physical-machine rule that mechanism is redundant. Exactly one
     Primary can ever be unbadged — the one on the Mac you are sitting at — so
     presence versus absence separates the pair on its own, and a run of foreign
     Primaries separates on hover like every other foreign lane. */

  /**
   * Which bottom shelf a fully-quiet lane files into, or null to stay in place.
   *
   * A lane whose rows are ALL settled belongs under Settled; one whose rows are
   * ALL snoozed belongs under Snoozed, which sits above it. A lane mixing the
   * two quiet kinds files by the DOMINANT kind rather than staying upstairs:
   * it is fully quiet either way, so leaving it in the inbox spends a prime row
   * on work nobody is waiting for, and the shelf is only a filing decision —
   * its rows render flat (see `renderLaneSessionLists`) and each one still
   * states its own status, so the minority kind is never mislabelled. A tie
   * goes to Snoozed, the more visible of the two shelves.
   *
   * A lane that is quiet only in part is untouched here: `isLaneQuiet` gates
   * every demotion, so anything holding live or asking work keeps its place and
   * its in-lane tails.
   *
   * Read from the unfiltered roster for the same reason `isLaneQuiet` is: the
   * shelf a lane lives on must not change as the user types in search.
   */
  // Memoized rather than recomputed per call: this list re-renders on every
  // session tick, and the shelf split is read once per lane per section.
  const laneShelfByLaneId = useMemo(() => {
    const map = new Map<string, WorkLaneShelf>();
    for (const [laneId, roster] of unfilteredSessionsByLane) {
      // A pin is an explicit "keep this where I can see it", which outranks
      // every automatic demotion — the same exemption the quiet header grants.
      if (workPinnedLaneIdSet.has(laneId)) continue;
      // Folding is decided (pins exempt) in `foldedLaneIds`; a folded lane is
      // never also quiet unfiltered, because folding needs live work.
      let unfilteredShelf: WorkLaneShelf | null = null;
      if (foldedLaneIds.has(laneId)) {
        unfilteredShelf = "working";
      } else if (
        // Primary is pinned to the very top of the column, above every tier. A
        // quiet shelf demotion unfiltered would move it to the bottom on a
        // quiet afternoon, which is exactly the fixed landmark it should be.
        laneById.get(laneId)?.laneType !== "primary"
        && roster.length > 0
        && isLaneQuiet(laneId)
      ) {
        unfilteredShelf = quietShelfForRows(
          roster.filter((session) => unfilteredQuietBuckets.snoozed.has(session.id)),
          roster.filter((session) => unfilteredQuietBuckets.settled.has(session.id)),
          unfilteredNesting.excludedTopLevelIds,
          unfilteredOwnedOutsideLaneIds,
        );
      }
      if (!anyListFilterActive) {
        if (unfilteredShelf) map.set(laneId, unfilteredShelf);
        continue;
      }
      const visibleRaw = sessionsGroupedByLane?.get(laneId) ?? EMPTY_SESSIONS;
      let visibleActiveCount = handoffJobsByLaneId.get(laneId)?.length ?? 0;
      let visibleSnoozedCount = 0;
      let visibleSettledCount = 0;
      for (const session of visibleRaw) {
        if (
          workNesting.excludedTopLevelIds.has(session.id)
          || activeLeadIdSet.has(session.id)
          || session.workGroup
        ) continue;
        if (unfilteredQuietBuckets.snoozed.has(session.id)) visibleSnoozedCount += 1;
        else if (unfilteredQuietBuckets.settled.has(session.id)) visibleSettledCount += 1;
        else visibleActiveCount += 1;
      }
      let unfilteredSnoozedCount = 0;
      let unfilteredSettledCount = 0;
      if (visibleActiveCount === 0 && visibleSnoozedCount > 0 && visibleSettledCount > 0) {
        for (const session of roster) {
          if (
            session.workGroup
            || unfilteredNesting.excludedTopLevelIds.has(session.id)
            || unfilteredOwnedOutsideLaneIds.has(session.id)
          ) continue;
          if (unfilteredQuietBuckets.snoozed.has(session.id)) unfilteredSnoozedCount += 1;
          else if (unfilteredQuietBuckets.settled.has(session.id)) unfilteredSettledCount += 1;
        }
      }
      const shelf = resolveFilteredLaneShelf({
        unfilteredShelf,
        visibleActiveCount,
        visibleSnoozedCount,
        visibleSettledCount,
        unfilteredSnoozedCount,
        unfilteredSettledCount,
      });
      if (shelf) map.set(laneId, shelf);
    }
    return map;
  }, [
    activeLeadIdSet,
    anyListFilterActive,
    foldedLaneIds,
    handoffJobsByLaneId,
    isLaneQuiet,
    laneById,
    sessionsGroupedByLane,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredQuietBuckets,
    unfilteredSessionsByLane,
    workNesting.excludedTopLevelIds,
    workPinnedLaneIdSet,
  ]);
  const laneShelfFor = useCallback(
    (laneId: string): WorkLaneShelf | null => laneShelfByLaneId.get(laneId) ?? null,
    [laneShelfByLaneId],
  );

  /**
   * Lanes a same-branch sibling keeps in the inbox even though their own rows
   * would shelve them (`inboxIdsKeptForSharedBranch`). Stabilized with
   * `sameStringSet` so downstream memos stay quiet across session ticks.
   */
  const prevSharedBranchInboxKeepIdsRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  const sharedBranchInboxKeepIds = useMemo<ReadonlySet<string>>(() => {
    const next = inboxIdsKeptForSharedBranch([
      ...orderedLanes
        .filter((lane) => (
          anyListFilterActive
            ? (
                (handoffJobsByLaneId.get(lane.id)?.length ?? 0) > 0
                || (sessionsGroupedByLane?.get(lane.id) ?? EMPTY_SESSIONS).some(
                  (session) => !workNesting.excludedTopLevelIds.has(session.id) && !activeLeadIdSet.has(session.id) && !session.workGroup,
                )
              )
            : (
                (unfilteredHandoffCountByLaneId.get(lane.id) ?? 0) > 0
                || (unfilteredSessionsByLane.get(lane.id) ?? EMPTY_SESSIONS).some(
                  (session) => !unfilteredNesting.excludedTopLevelIds.has(session.id) && !unfilteredOwnedOutsideLaneIds.has(session.id),
                )
              )
        ))
        .map((lane) => ({
          id: lane.id,
          clusterKey: sharedBranchClusterKey({ branchRef: lane.branchRef, laneType: lane.laneType }),
          shelf: laneShelfFor(lane.id),
        })),
      ...foreignLaneShelving
        .filter((entry) => (
          anyListFilterActive
            ? entry.row.sessions.some(
                (session) => !entry.nesting.excludedTopLevelIds.has(session.id) && !activeLeadIdSet.has(session.id) && !session.workGroup,
              )
            : (foreignRowByCompositeId.get(entry.compositeLaneId) ?? entry.row).sessions.some(
                (session) => !entry.fullNesting.excludedTopLevelIds.has(session.id) && !unfilteredOwnedOutsideLaneIds.has(session.id),
              )
        ))
        .map((entry) => ({
          id: entry.compositeLaneId,
          clusterKey: sharedBranchClusterKey({
            branchRef: entry.row.lane.branchRef,
            laneType: entry.row.lane.laneType,
          }),
          shelf: entry.shelf,
        })),
    ]);
    if (sameStringSet(prevSharedBranchInboxKeepIdsRef.current, next)) {
      return prevSharedBranchInboxKeepIdsRef.current;
    }
    prevSharedBranchInboxKeepIdsRef.current = next;
    return next;
  }, [
    activeLeadIdSet,
    anyListFilterActive,
    foreignLaneShelving,
    foreignRowByCompositeId,
    handoffJobsByLaneId,
    laneShelfFor,
    orderedLanes,
    sessionsGroupedByLane,
    unfilteredHandoffCountByLaneId,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredSessionsByLane,
    workNesting.excludedTopLevelIds,
  ]);

  /**
   * Lanes that render their group WITHOUT a divider — the singleton form.
   *
   * One chat per lane is the common workflow, and it used to produce
   * divider/card/divider/card with the lane name usually duplicating the chat
   * title. The lone card carries the lane identity instead (`showLaneIdentity`).
   *
   * Five rules keep the threshold from jittering:
   *   1. It reads the UNFILTERED roster, so the column does not reshape while
   *      the user types in search — same precedent as `isLaneQuiet`.
   *   2. It counts TOP-LEVEL rows only. A chat with filed shells or subagents is
   *      one unit and must not summon a divider.
   *   3. Manual sort opts out entirely: a singleton has no header to grab, and
   *      the card's drag gesture is already claimed by the work-grid DnD.
   *   4. A pending handoff placeholder counts as a second row, so a lane does
   *      not lose its header for the second it takes the real session to land.
   *   5. A chat in a Workstream Group is drawn in the group, not here, so it
   *      does not count. Read from `session.workGroup`, never from the filtered
   *      `groupedSessionIds`, for the same reason as rule 1.
   * A pinned lane also keeps its header — the pin glyph lives there — and so
   * does a lane on an unreachable machine, whose folded-shut group treatment has
   * nowhere else to live. The lane's machine does NOT force a header: rows
   * show no machine, and each card's hover card names it.
   *
   * This covers BOTH sides of the cross-machine union. Local lanes are keyed by
   * lane id and foreign ones by `machineId:laneId`, which is how every other
   * per-lane map in this pane is keyed, so callers look up with the same id they
   * already hold. Foreign lanes were previously excluded outright, which is why
   * a one-chat lane kept its divider on whichever machine the tab was not bound
   * to — and why the sidebar visibly reshaped when you switched machines.
   */
  const headerlessLaneIds = useMemo(() => {
    const ids = new Set<string>();
    // A singleton has no header to grab, and its card's drag gesture is already
    // claimed by the work-grid DnD.
    if (workLaneSortMode === "manual") return ids;
    const isHeaderlessRoster = (
      roster: readonly TerminalSessionSummary[],
      excluded: ReadonlySet<string>,
    ): boolean => countLaneOwnRows(roster, excluded, unfilteredOwnedOutsideLaneIds) === 1;
    for (const lane of orderedLanes) {
      if (workPinnedLaneIdSet.has(lane.id)) continue;
      if ((unfilteredHandoffCountByLaneId.get(lane.id) ?? 0) > 0) continue;
      if (isHeaderlessRoster(
        unfilteredSessionsByLane.get(lane.id) ?? [],
        unfilteredNesting.excludedTopLevelIds,
      )) ids.add(lane.id);
    }
    // `foreignRows`, NOT `visibleForeignRows`: the latter is already search- and
    // chip-filtered, so reading it here would let a three-chat lane collapse to
    // the headerless form the moment a query narrowed it to one — the column
    // reshaping under the cursor, which is precisely what rule 1 forbids.
    for (const row of foreignRows) {
      const compositeLaneId = `${row.machineId}:${row.lane.id}`;
      // An unreachable machine's lane keeps its header, singleton or not. The
      // header is the only thing that can carry the dimmed, folded-shut group
      // treatment an offline machine is supposed to get — a headerless lane has
      // no toggle and is always open — and "that machine is gone" is precisely
      // when its work should stop occupying a prime row. Same shape of exemption
      // as a pinned lane: an explicit reason to keep the header wins.
      if (!rowShowsConnected(row)) continue;
      // Foreign lanes pin under their composite id `${machineId}:${laneId}` so
      // a local lane pin never collides with another machine's bare lane id.
      if (workPinnedLaneIdSet.has(compositeLaneId)) continue;
      // Handoff jobs are local-runtime records, so a foreign group never has one
      // — asserted by reading the same map rather than assumed, so this stays
      // correct if foreign handoffs ever land.
      if ((unfilteredHandoffCountByLaneId.get(compositeLaneId) ?? 0) > 0) continue;
      const nesting = unfilteredForeignNestingByCompositeId.get(compositeLaneId);
      if (!nesting) continue;
      if (isHeaderlessRoster(row.sessions, nesting.excludedTopLevelIds)) ids.add(compositeLaneId);
    }
    return ids;
  }, [
    orderedLanes,
    foreignRows,
    unfilteredHandoffCountByLaneId,
    unfilteredSessionsByLane,
    workLaneSortMode,
    workPinnedLaneIdSet,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredForeignNestingByCompositeId,
    unfilteredOwnedOutsideLaneIds,
  ]);

  // Cheap order signature for the sink animation: without it `layout` would
  // re-measure every lane on every session tick, and this list ticks constantly.
  // Headerlessness is part of the signature because gaining a header is exactly
  // the moment the rows below must slide rather than snap.
  const laneOrderSignature = useMemo(
    () => orderedLanes
      .map((lane) => `${lane.id}${headerlessLaneIds.has(lane.id) ? "~" : ""}`)
      .join(","),
    [headerlessLaneIds, orderedLanes],
  );
  const canStartLaneDrag = useCallback(
    (laneId: string) => laneById.get(laneId)?.laneType !== "primary",
    [laneById],
  );
  const canDropLane = useCallback((movedLaneId: string, targetLaneId: string) => {
    const movedLane = laneById.get(movedLaneId);
    const targetLane = laneById.get(targetLaneId);
    if (!movedLane || !targetLane) return false;
    if (movedLane.laneType === "primary" || targetLane.laneType === "primary") return false;
    const tierFor = (lane: LaneSummary) => workLaneTier({
      pinned: workPinnedLaneIdSet.has(lane.id),
      quiet: isLaneQuiet(lane.id),
    });
    // Pins stay at the top and quiet lanes stay in their compact tail. Manual
    // order applies within those visible tiers, so every accepted drop moves.
    return tierFor(movedLane) === tierFor(targetLane);
  }, [isLaneQuiet, laneById, workPinnedLaneIdSet]);
  const { listScrollRef, laneDrop, laneDragProps } = useWorkLaneReorder(
    reorderWorkLanes,
    renderedLaneIds,
    canDropLane,
    canStartLaneDrag,
  );
  // The session rows on screen, top to bottom: local and other machines' alike.
  // Includes off-screen virtualized chunk placeholders so Shift+click range
  // selection spans the full list in exact DOM order.
  const onScreenSessionIds = (): string[] | null => {
    const nodes = listScrollRef.current?.querySelectorAll<HTMLElement>(
      "[data-session-row][data-session-id], [data-virtual-session-ids]",
    );
    if (!nodes?.length) return null;
    const ids: string[] = [];
    for (const node of nodes) {
      if (node.dataset.sessionId) {
        ids.push(node.dataset.sessionId);
      } else if (node.dataset.virtualSessionIds) {
        for (const id of node.dataset.virtualSessionIds.split("\n")) {
          if (id) ids.push(id);
        }
      }
    }
    return ids.length ? [...new Set(ids)] : null;
  };

  const pendingLaunchLaneIds = usePendingChatLaunchLaneIds();
  type LaneGroup = [string, TerminalSessionSummary[]];
  // Groups whose lane the lane list does not have. Split below into lanes a
  // new-lane launch is still setting up, lanes that are archived (their chats
  // are kept, and the lane list leaves them out), and genuinely orphaned sessions.
  const missingLaneSessionGroups = useMemo((): LaneGroup[] => {
    if (!sessionsGroupedByLane) return [];
    const knownLaneIds = new Set(lanes.map((lane) => lane.id));
    const latestStartedAt = (sessions: TerminalSessionSummary[]): number => {
      const times = sessions
        .map((session) => new Date(session.startedAt).getTime())
        .filter(Number.isFinite);
      return times.length > 0 ? Math.max(...times) : -Infinity;
    };
    const orphanLabel = (name: string | null | undefined, fallback: string): string => {
      const trimmed = (name ?? "").trim();
      return trimmed.length > 0 ? trimmed : fallback;
    };
    return [...sessionsGroupedByLane.entries()]
      .filter(([laneId, sessions]) => !knownLaneIds.has(laneId) && sessions.length > 0)
      .sort(([leftLaneId, leftSessions], [rightLaneId, rightSessions]) => {
        const leftLatest = latestStartedAt(leftSessions);
        const rightLatest = latestStartedAt(rightSessions);
        if (leftLatest !== rightLatest) return rightLatest - leftLatest;
        const leftName = orphanLabel(leftSessions[0]?.laneName, leftLaneId);
        const rightName = orphanLabel(rightSessions[0]?.laneName, rightLaneId);
        return leftName.localeCompare(rightName);
      });
  }, [lanes, sessionsGroupedByLane]);
  // The tab's key scopes a chat with a null pin (the tab's own machine), so a
  // project switch asks again instead of keeping the previous project's answer.
  const archivedLaneIds = useArchivedMissingLaneIds(
    missingLaneSessionGroups,
    resolveSessionRuntimePin,
    projectBinding?.key ?? null,
  );
  const { launchingLaneGroups, archivedLaneGroups, orphanLaneGroups } = useMemo(() => {
    const launching: LaneGroup[] = [];
    const archived: LaneGroup[] = [];
    const orphaned: LaneGroup[] = [];
    for (const group of missingLaneSessionGroups) {
      if (pendingLaunchLaneIds.has(group[0])) launching.push(group);
      else if (archivedLaneIds.has(group[0])) archived.push(group);
      else orphaned.push(group);
    }
    return { launchingLaneGroups: launching, archivedLaneGroups: archived, orphanLaneGroups: orphaned };
  }, [archivedLaneIds, missingLaneSessionGroups, pendingLaunchLaneIds]);
  const handoffOnlyMissingLaneGroups = useMemo(() => {
    const knownLaneIds = new Set(lanes.map((lane) => lane.id));
    const missingSessionLaneIds = new Set(missingLaneSessionGroups.map(([laneId]) => laneId));
    return [...handoffJobsByLaneId.entries()]
      .filter(([laneId, jobs]) => !knownLaneIds.has(laneId) && !missingSessionLaneIds.has(laneId) && jobs.length > 0)
      .sort(([leftLaneId, leftJobs], [rightLaneId, rightJobs]) => {
        const leftLatest = Math.max(...leftJobs.map((job) => job.createdAtMs));
        const rightLatest = Math.max(...rightJobs.map((job) => job.createdAtMs));
        if (leftLatest !== rightLatest) return rightLatest - leftLatest;
        const leftName = leftJobs[0]?.laneName ?? leftLaneId;
        const rightName = rightJobs[0]?.laneName ?? rightLaneId;
        return leftName.localeCompare(rightName);
      });
  }, [handoffJobsByLaneId, lanes, missingLaneSessionGroups]);
  // A filed subagent is not a row of the list (its parent's actions pane lists
  // it), so the visible ids are the top-level rows alone.
  const collectVisibleIdsFrom = useCallback((
    sessions: TerminalSessionSummary[],
    nesting: WorkNesting<TerminalSessionSummary>,
  ): string[] => sessions
    .filter((session) => !nesting.excludedTopLevelIds.has(session.id))
    .map((session) => session.id), []);
  const collectVisibleIds = useCallback(
    (sessions: TerminalSessionSummary[]): string[] => collectVisibleIdsFrom(sessions, workNesting),
    [collectVisibleIdsFrom, workNesting],
  );
  // The board's reading order — columns left to right, cards top to bottom.
  // Range selection on a board card walks this, not the list's order.
  const boardSessionIds = useMemo(() => {
    if (!isBoard || !boardUnion.buckets) return null;
    const ids: string[] = [];
    for (const column of WORK_BOARD_COLUMNS) {
      ids.push(...collectVisibleIds(boardUnion.buckets[column.key]));
    }
    return ids;
  }, [boardUnion.buckets, collectVisibleIds, isBoard]);

  // First-rendered card carries a stable automation anchor at a real session.
  // We track whether we've already emitted it across the whole list (not per-section).
  let sessionItemAnchorEmitted = false;
  // The "active" grid is the set containing the focused session; its members'
  // badges are highlighted, members of other grids are greyed.
  const activeGridSetId = findGridSetForSession(gridSets, activeItemId)?.id ?? null;
  const gridBadgeFor = (sessionId: string): "active" | "inactive" | null => {
    const set = findGridSetForSession(gridSets, sessionId);
    if (!set) return null;
    return set.id === activeGridSetId ? "active" : "inactive";
  };

  type RenderCardOptions = {
    compact?: boolean;
    foreignRow?: CrossMachineLaneRow;
    visibleSessionIds?: string[];
    /**
     * Set only where the lane's divider was omitted (the singleton form). The
     * card then leads its "where" slot with the lane accent + name, so the lane
     * identity the header used to carry is not simply lost.
     */
    showLaneIdentity?: boolean;
    /**
     * The other two things the omitted divider used to carry: its PR badge and
     * its context menu. Both ride along with `showLaneIdentity` so a singleton
     * lane loses no capability, only chrome.
     */
    lanePr?: PrSummary | null;
    lanePrs?: PrSummary[];
    onOpenLanePrs?: () => void;
    laneActions?: SessionContextMenuLaneActions | null;
    /**
     * The lane's machine. The row shows no machine; its hover card names it.
     * Handed down so every card in a lane resolves the machine the same way.
     */
    machineMarker?: CrossMachineLaneMarker | null;
    /** The headerless lane lives on a cloud; its card shows the mark. */
    laneCloud?: "devin" | "cursor" | null;
    /** Board cards only: the column states the status, so the card must not. */
    suppressStatusLabel?: boolean;
    /** A board card: shift-ranges walk the board's columns, not the sidebar. */
    boardCard?: boolean;
    /** The row's filed subagents, as one mark on the row. */
    subagentMark?: NestedSubagentMark | null;
    nesting?: WorkNesting<TerminalSessionSummary>;
    /**
     * Filing over the unfiltered roster, for the marks only: a search or chip
     * that hides a child must not shrink its parent's mark, which has to agree
     * with the actions pane. Rows still hide by `nesting`.
     */
    markNesting?: WorkNesting<TerminalSessionSummary>;
  };
  // A PR pill on a card or a lane divider opens the PR in that session's PR
  // tool: select the session, then hand the PR to its pane. Only PR lists go to
  // the PRs tab.
  const openLanePrInSession = (session: TerminalSessionSummary, pr: PrSummary) => {
    const request = { laneId: session.laneId, sessionId: session.id, prId: pr.id };
    if (session.id === selectedSessionId) {
      openPrInChatToolsPane(request);
      return;
    }
    onSelectSession(session.id, undefined, renderedSessionIds);
    // The Work page opens the tool for the lane it is showing. Ask after the
    // selection has rendered, or the old lane gets the PR tool.
    window.requestAnimationFrame(() => openPrInChatToolsPane(request));
  };

  const resolveSessionMenuState = (
    session: TerminalSessionSummary,
    foreignRow: CrossMachineLaneRow | undefined,
  ) => {
    // A card on an unreachable machine is shown as last reported and every
    // action on it would fail, so it is inert and says which machine is gone.
    // A foreign card reads the entry its machine's delete wrote (`machineId:laneId`).
    const laneDeleteProgress = deleteProgressByLaneId[
      foreignRow ? foreignLaneKey(foreignRow.machineId, session.laneId) : session.laneId
    ] ?? null;
    // Work of an ADE Cloud computer that is only asleep opens normally and
    // reads its saved copy; only an action in it wakes the computer.
    const cloudResting = foreignRow != null && !foreignRow.online && foreignRow.cloudResting === true;
    const savedCopyReadable = session.cloudSavedCopy === true && foreignRow != null && !foreignRow.online;
    // Inside its redial window the machine is reconnecting, not offline (as on Lanes).
    const machineBlocked = foreignRow && !savedCopyReadable && !cloudResting
      ? machineBlockedReason({
        machineName: foreignRow.machineName,
        online: foreignRow.online,
        routable: foreignRow.binding != null,
        reconnecting: reconnectingMachineIds.includes(foreignRow.machineId),
        updating: updatingMachines.get(machineIdOfSlot(foreignRow.machineId)) ?? null,
      })
      : null;
    const disabledReason = machineBlocked
      ?? (laneDeleteProgress ? `${getLaneDeleteStatusLabel(laneDeleteProgress)} lane` : null);
    // A DAEX Cloud computer that is not awake has its own full menu: the
    // account takes the changes. A lane being deleted takes none.
    const cloudAtRest = !disabledReason
      && cloudMachineKeyAtRest(foreignRow?.binding ?? resolveSessionRuntimePin(session)) != null;
    const readOnlyReason = cloudAtRest
      ? null
      : resolveSessionMenuReadOnlyReason({ disabledReason, reconnectingMachineName, foreignRow });
    return { disabledReason, cloudAtRest, readOnlyReason };
  };

  const renderCardCore = (session: TerminalSessionSummary, options?: RenderCardOptions) => {
    const isFirst = !sessionItemAnchorEmitted;
    if (isFirst) sessionItemAnchorEmitted = true;
    const foreignRow = options?.foreignRow ?? flatLists.rows.get(session.id);
    const showLaneIdentity = options?.showLaneIdentity ?? !isByLane;
    const sessionLane = foreignRow?.lane ?? laneById.get(session.laneId) ?? null;
    // A PR belongs to the lane, and the lane belongs to a machine — so the PR
    // is read from that machine and filed under its composite key. A foreign
    // card is no longer excluded: it was only ever blank because the lookup
    // could not reach past the tab's own binding.
    const sessionLanePrs = sessionLane
      ? (foreignRow
          ? lanePrsForMachine(prsByLaneId, foreignRow.machineId, session.laneId)
          : boundMachineLanePrs(prsByLaneId, session.laneId))
      : [];
    const sessionPr = sessionLane ? selectPrimaryLanePr(sessionLane, sessionLanePrs) : null;
    const laneNote = laneMarkOf(foreignRow, session.laneId);
    const { disabledReason, cloudAtRest, readOnlyReason } = resolveSessionMenuState(session, foreignRow);
    const card = (
      <SessionCard
        key={session.id}
        session={session}
        lane={sessionLane}
        liveChildrenCount={foreignRow ? 0 : liveChildrenByParentId.get(session.id) ?? 0}
        subagentBusy={busySubagentParentIds.has(session.id)}
        parentSessionTitle={parentTitleFor(session.orchestrationParentSessionId, foreignRow?.machineId ?? null)}
        isSelected={selectedSessionId === session.id}
        isMultiSelected={selectedSessionIds?.has(session.id) ?? false}
        onSelect={(id, event) => {
          // Both foreign branches open the row IN PLACE and carry the owning
          // binding as a per-session runtime pin; neither rebinds the project
          // tab. They differ only in who resolves the pin: a chat's is derived
          // from its lane by the chat pane itself, while a CLI/shell session's
          // has to be handed to the PTY surface, so it goes through the page's
          // foreign-runtime handler (which also owns the not-open-binding
          // fallback).
          // A shift-range spans what is on screen. `renderedSessionIds` holds
          // only the tab's own machine and a foreign lane knows only its own
          // rows, so a range across lanes from another machine used to collapse
          // to the clicked row. The rendered rows are the one order that has
          // both (collapsed groups unmount their cards, so it is exactly what
          // the user sees). Board cards keep the board's column-reading order.
          const rangeIds = event?.shiftKey && !options?.boardCard && !boardReplacesList ? onScreenSessionIds() : null;
          if (!foreignRow) {
            return onSelectSession(id, event, rangeIds ?? options?.visibleSessionIds ?? renderedSessionIds);
          }
          // Reading never wakes: a resting cloud row opens its saved copy, and
          // only an action in it (a send, a terminal) wakes the computer. A
          // saved CLI or shell copy opens read-only in place like a saved
          // chat; the PTY handler would try to attach to it.
          if (isChatToolType(session.toolType) || isSavedTerminalSession(session)) {
            return onSelectSession(id, event, rangeIds ?? options?.visibleSessionIds ?? renderedSessionIds, foreignRow.binding);
          }
          if (foreignRow.binding && onSelectForeignRuntimeSession) {
            return onSelectForeignRuntimeSession(
              session,
              foreignRow.binding,
              event,
              rangeIds ?? options?.visibleSessionIds ?? renderedSessionIds,
            );
          }
          return undefined;
        }}
        selectOnPress={selectOnPress}
        onContextMenu={(e) => {
          e.preventDefault();
          const openIn = resolveOpenInTarget({
            worktreePath: sessionLane?.worktreePath,
            binding: foreignRow?.binding ?? projectBinding,
          });
          onContextMenu(
            session,
            e,
            foreignRow?.binding,
            foreignRow?.machineName,
            // Asleep, the lane's own actions are in every row's menu.
            options?.laneActions ?? (cloudAtRest && foreignRow ? foreignSingletonLaneActions(foreignRow) : null),
            // Every row offers "Open in", singleton or grouped: one menu shape.
            openIn ?? null,
            sessionLane?.laneType,
            boardUnion.waitingReasons.get(session.id) ?? null,
            readOnlyReason,
            foreignRow?.machineId ?? null,
          );
        }}
        compact={options?.compact}
        showLaneIdentity={showLaneIdentity}
        lanePr={options?.lanePr}
        lanePrs={options?.lanePrs}
        onOpenLanePrs={options?.onOpenLanePrs}
        onOpenLanePrInChat={foreignRow ? undefined : (pr) => openLanePrInSession(session, pr)}
        lanePrForeign={Boolean(foreignRow)}
        gridBadge={foreignRow ? null : gridBadgeFor(session.id)}
        focusMark={focusMarks?.get(session.id) ?? null}
        // The row's machine, the tab's own copy included: its snooze, delta
        // and dev-server stop go there. Null only when the machine is unknown.
        runtimePin={foreignRow?.binding ?? resolveSessionRuntimePin(session)}
        machineMarker={options?.machineMarker ?? (showLaneIdentity ? markersByLaneId.get(foreignRow ? foreignLaneKey(foreignRow.machineId, session.laneId) : session.laneId) : null) ?? null}
        // A card that names its lane also says the lane lives on a cloud.
        laneCloud={options?.laneCloud ?? (showLaneIdentity ? laneCloudProvider(sessionLane) : null)}
        // A card that names its lane carries the lane's quiet mark too.
        laneNote={showLaneIdentity ? laneNote?.label ?? null : null}
        laneNoteTitle={showLaneIdentity ? laneNote?.title ?? null : null}
        suppressStatusLabel={options?.suppressStatusLabel}
        subagentMark={options?.subagentMark ?? null}
        getNestedSubagents={() => buildNestedSubagentBriefItems(
          (options?.markNesting ?? unfilteredNesting).subagentsByParentId.get(session.id),
        )}
        onQuickSettle={
          !foreignRow || foreignRow.binding
            ? () => {
                void settleSessions([session]);
              }
            : undefined
        }
        deltaEnabled={!foreignRow}
        githubStack={isChatToolType(session.toolType) ? sessionPr?.stack ?? null : null}
        disabledReason={disabledReason}
        readOnly={!foreignRow && reconnectingMachineName != null}
        disabledBusy={!foreignRow}
        onWorkGroupDrop={isByLane ? handleDropOnSessionCard : undefined}
      />
    );
    if (!isFirst) return card;
    return (
      <div key={`tour-${session.id}`} data-tour="work.sessionItem">
        {card}
      </div>
    );
  };

  // The card is memoized on its props; a mark rebuilt every render with the
  // same counts must keep its identity or every parent row re-renders. Keep
  // one bounded Map across renders instead of allocating a new Map and running
  // a dep-less useEffect on every render.
  const subagentMarkCacheRef = useRef(new Map<string, NestedSubagentMark>());
  const stableSubagentMark = (parentId: string, mark: NestedSubagentMark | null): NestedSubagentMark | null => {
    if (!mark) return null;
    const cache = subagentMarkCacheRef.current;
    const previous = cache.get(parentId);
    if (
      previous
      && previous.count === mark.count
      && previous.status === mark.status
      && previous.statusCount === mark.statusCount
    ) {
      return previous;
    }
    if (cache.size > 512) cache.clear();
    cache.set(parentId, mark);
    return mark;
  };

  const totalSessionCountForVirtualization =
    allSessionsUnfiltered.length + foreignRows.reduce((sum, row) => sum + row.sessions.length, 0);
  const virtualizeSessionList = !boardReplacesList && totalSessionCountForVirtualization > SESSION_LIST_VIRTUALIZE_THRESHOLD;
  // First ~24 cards in the active list start mounted so above-the-fold paint is immediate.
  let remainingInitialMountBudget = 24;
  let firstChunkClaimed = false;

  const renderCards = (list: TerminalSessionSummary[], options?: RenderCardOptions) => {
    const nesting = options?.nesting ?? workNesting;
    const markNesting = options?.markNesting ?? unfilteredNesting;
    const cardOptions = options?.foreignRow
      ? {
          ...options,
          nesting,
          visibleSessionIds: collectVisibleIdsFrom(list, nesting),
        }
      : options;
    // Filed subagents leave the list: the parent row carries one mark for
    // them, and its chat's actions pane lists them.
    const visibleItems = list.filter((session) => !nesting.excludedTopLevelIds.has(session.id));
    if (visibleItems.length === 0) return null;

    const renderSingleCard = (session: TerminalSessionSummary) => {
      const subagents = markNesting.subagentsByParentId.get(session.id);
      if (!subagents?.length && !session.settledSubagentCount) return renderCardCore(session, cardOptions);
      return renderCardCore(session, {
        ...cardOptions,
        subagentMark: stableSubagentMark(
          session.id,
          nestedSubagentMark(subagents ?? EMPTY_SESSIONS, foreignFilingNowMs, session.settledSubagentCount),
        ),
      });
    };

    if (!virtualizeSessionList || options?.boardCard) {
      return visibleItems.map(renderSingleCard);
    }

    const chunks: React.ReactNode[] = [];
    for (let offset = 0; offset < visibleItems.length; offset += SESSION_LIST_VIRTUAL_CHUNK_SIZE) {
      const chunkIndex = offset / SESSION_LIST_VIRTUAL_CHUNK_SIZE;
      const slice = visibleItems.slice(offset, offset + SESSION_LIST_VIRTUAL_CHUNK_SIZE);
      const ids = slice.map((session) => session.id);
      const containsFirst = !firstChunkClaimed;
      if (containsFirst) firstChunkClaimed = true;
      const defaultMounted = remainingInitialMountBudget > 0;
      if (defaultMounted) remainingInitialMountBudget -= slice.length;
      const forceMounted =
        containsFirst
        || slice.some((session) => session.id === selectedSessionId || Boolean(selectedSessionIds?.has(session.id)));
      chunks.push(
        <VirtualizedSessionChunk
          key={`lane-chunk:${chunkIndex}`}
          sessionIds={ids}
          forceMounted={forceMounted}
          defaultMounted={defaultMounted}
          render={() => slice.map(renderSingleCard)}
        />,
      );
    }
    return chunks;
  };

  /**
   * A board tile's body.
   *
   * Deliberately `renderCardCore` with the SINGLETON options — the same shape a
   * lane with exactly one session renders in the list. That form is the one
   * that carries the lane identity, the lane's PR badge and the lane menu on
   * the card itself, which is exactly what a board card needs: there is no lane
   * divider above it to inherit any of that from.
   *
   * Consequence worth stating: left click, right click (the shared
   * `SessionContextMenu`, lane section included), the hover card, the provider
   * glyph, the CTO/lineage chip and the cross-fading note line are not
   * reimplemented here. There is no second code path to keep in sync.
   */
  const foreignSingletonLaneActions = (
    row: CrossMachineLaneRow,
  ): SessionContextMenuLaneActions | null => {
    const binding = row.binding;
    if (!binding) return null;
    return {
      laneId: row.lane.id,
      laneName: row.lane.name,
      lane: row.lane,
      binding,
      machineId: row.machineId,
      onToggleWorkPin: toggleWorkLanePinned,
      workPinnedLaneIds,
      workPinLaneId: `${row.machineId}:${row.lane.id}`,
      open: ({ x, y }) => triggerForeignLaneContextMenu(
        row.lane,
        binding,
        row.machineName,
        row.machineId,
        { preventDefault: () => {}, clientX: x, clientY: y },
      ),
    };
  };

  /**
   * Sessions whose board move has been delivered but not yet answered.
   *
   * The card pulses while its id is here, which is the only honest thing the
   * board can say between "the user moved it" and "the agent reacted": the
   * status write lands instantly, the message does not. Cleared by the first
   * activity newer than the move, so a chat that was already mid-turn stops
   * pulsing on its own next frame rather than pulsing until it happens to idle.
   */
  const [boardMovePulses, setBoardMovePulses] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  useEffect(() => {
    if (boardMovePulses.size === 0) return;
    let changed = false;
    const next = new Map(boardMovePulses);
    for (const [sessionId, movedAt] of boardMovePulses) {
      const foreignSession = foreignRows
        .flatMap((row) => row.sessions)
        .find((candidate) => candidate.id === sessionId);
      const session = allSessionsUnfiltered.find((candidate) => candidate.id === sessionId)
        ?? foreignSession;
      const activity = session?.lastActivityAt ?? null;
      if (!session || (activity && activity > movedAt)) {
        next.delete(sessionId);
        changed = true;
      }
    }
    if (changed) setBoardMovePulses(next);
  }, [allSessionsUnfiltered, boardMovePulses, foreignRows]);

  /**
   * Apply a board drop.
   *
   * One call, one action: `session.moveOnBoard` owns the lifecycle write AND
   * the message the agent reacts to, so the renderer cannot land one without
   * the other (and cannot invent a third variant of "what Done means"). The
   * Waiting column is refused upstream — it is derived and cannot be asserted.
   *
   * The undo is the snooze toast's shape exactly: 5 seconds, one action, and it
   * reverses BOTH halves — the host refuses the undo once the message has gone
   * out rather than reversing the write alone.
   */
  const handleBoardMove = useCallback(
    (session: TerminalSessionSummary, column: WorkBoardColumn) => {
      // The board's column keys ARE the action's targets, so there is nothing
      // to translate; Waiting is refused by the guard because it is derived.
      if (!isWorkBoardMoveTarget(column)) return;
      const foreignRow = boardUnion.sessionRow.get(session.id);
      // The row's machine, the tab's own copy included. Null only when the
      // machine is unknown; the move then says so.
      const binding = foreignRow?.binding ?? resolveSessionRuntimePin(session);
      // One narration for a move, shared with the row menu's Change status.
      moveSessionOnBoard({
        session,
        to: column,
        binding,
        onMoved: () => {
          if (foreignRow) requestCrossMachineLanesForMachine(foreignRow.machineId);
          setBoardMovePulses((previous) => {
            const next = new Map(previous);
            next.set(session.id, new Date().toISOString());
            return next;
          });
        },
        onUndoSettled: () => {
          if (foreignRow) requestCrossMachineLanesForMachine(foreignRow.machineId);
          setBoardMovePulses((previous) => {
            const next = new Map(previous);
            next.delete(session.id);
            return next;
          });
        },
      });
    },
    [boardUnion.sessionRow, resolveSessionRuntimePin],
  );

  const renderHandoffCards = (jobs: HandoffLaunchJob[]) => (
    <HandoffCardsList jobs={jobs} laneById={laneById} showLaneIdentity={!isByLane} />
  );

  // Hollow ring — the settled tier's dot language (visually "less than" every
  // filled status dot).
  const settledSectionIcon = (
    <span
      className="h-2 w-2 shrink-0 rounded-full border bg-transparent"
      style={{ borderColor: "rgba(255,255,255,0.35)" }}
    />
  );
  // A moon, not another dot: snoozed and settled are both quiet tiers, so the
  // difference must be readable from shape alone, never from colour.
  const snoozedSectionIcon = (
    <Moon size={10} weight="fill" className="shrink-0 text-muted-fg/45" aria-hidden />
  );

  /** Shared collapsible tail used for a lane folder's or workstream group's quiet rows. */
  const renderQuietTail = (
    openMarker: string,
    icon: React.ReactNode,
    label: string,
    count: number,
    renderBody: () => React.ReactNode,
    options?: { forceOpen?: boolean },
  ) => {
    if (count === 0) return null;
    // Quiet tails start collapsed without needing to persist one entry per group.
    // Presence of the open marker (or an active search/status filter) opens it.
    const collapsed = isQuietTailCollapsed(openMarker, Boolean(options?.forceOpen));
    return (
      // The in-lane / in-group tail is the quiet shelf's idiom one step down:
      // same uppercase grey label with no rule, smaller, so "quiet" reads the
      // same everywhere while staying subordinate inside its group.
      <div className="mt-1">
        <button
          type="button"
          onClick={() => toggleQuietTailCollapsed(openMarker)}
          className={cn(
            "flex w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-[9px] transition-colors hover:bg-fg/[0.03] hover:text-muted-fg/70",
            QUIET_LABEL_CLASS,
          )}
          aria-expanded={!collapsed}
        >
          {collapsed ? (
            <CaretRight size={9} weight="bold" className="shrink-0 text-muted-fg/40" />
          ) : (
            <CaretDown size={9} weight="bold" className="shrink-0 text-muted-fg/40" />
          )}
          {icon}
          <span className="truncate">
            {count} {label}
          </span>
        </button>
        {!collapsed ? <div className={cn(ROW_STACK_CLASS, "mt-1")}>{renderBody()}</div> : null}
      </div>
    );
  };

  const renderLaneQuietTail = (
    openMarker: string,
    icon: React.ReactNode,
    label: string,
    list: TerminalSessionSummary[],
    options?: RenderCardOptions,
  ) => renderQuietTail(openMarker, icon, label, list.length, () => renderCards(list, options));

  /**
   * Lane folder body: active rows first, then quiet collapsible snoozed and
   * settled tails so hidden work stays openable in-stream without occupying the
   * folder's prime rows.
   *
   * `flat` drops the tails entirely — see below; it is set only for lanes that
   * already live inside a quiet shelf.
   */
  const renderLaneSessionLists = (
    laneKey: string,
    list: TerminalSessionSummary[],
    options?: { quiet?: boolean; flat?: boolean; cardOptions?: RenderCardOptions },
  ) => {
    const cardOptions = options?.cardOptions;
    // An expanded quiet lane holds nothing but quiet rows, so render them
    // compact — the full card's preview line and meta row are all about work in
    // flight, which by definition there isn't any of here.
    if (options?.flat) {
      // Inside the Snoozed/Settled shelf, and therefore flat. The shelf header
      // already asserts the state of everything beneath it, so re-grouping the
      // same rows under a per-lane SETTLED/SNOOZED label repeats the one fact
      // the user already has — and a disclosure level that reveals a LABEL
      // rather than content is a level that should not exist. It cost three
      // expands (shelf → lane → subsection) to reach a row whose state was
      // stated at the first one. Expanding the lane now shows its sessions.
      //
      // A lane that mixes both quiet kinds renders flat here too: it was filed
      // by its dominant kind (`laneShelfByLaneId`) and each card still carries
      // its own status, so the minority rows are labelled, not mislabelled.
      return <>{renderCards(list, { compact: true, ...cardOptions })}</>;
    }
    const excluded = workNesting.excludedTopLevelIds;
    const active = list.filter((session) => !quietIdSet.has(session.id) && !excluded.has(session.id));
    const snoozed = list.filter((session) => snoozedIdSet.has(session.id) && !excluded.has(session.id));
    const settled = list.filter((session) => settledIdSet.has(session.id) && !excluded.has(session.id));
    // A lane that stayed upstairs is genuinely mixed — quiet rows AND live ones
    // — which is exactly where the subsection carries information, so its tails
    // are untouched.
    const tailOptions = options?.quiet || cardOptions
      ? { ...(options?.quiet ? { compact: true } : {}), ...cardOptions }
      : undefined;
    return (
      <>
        {renderCards(active, cardOptions)}
        {renderLaneQuietTail(`snoozed-open:${laneKey}`, snoozedSectionIcon, "snoozed", snoozed, tailOptions)}
        {renderLaneQuietTail(`settled-open:${laneKey}`, settledSectionIcon, "settled", settled, tailOptions)}
      </>
    );
  };

  // An explicit quiet expansion belongs only to the current quiet spell. Once
  // real work returns, discard it so the next all-quiet transition defaults
  // back to the thin collapsed row.
  useEffect(() => {
    for (const marker of workCollapsedSectionIds) {
      if (!marker.startsWith("lane-open:")) continue;
      const laneId = marker.slice("lane-open:".length);
      const hasLaneEvidence =
        (unfilteredSessionsByLane.get(laneId)?.length ?? 0) > 0
        || (unfilteredHandoffCountByLaneId.get(laneId) ?? 0) > 0;
      if (hasLaneEvidence && !isLaneQuiet(laneId)) {
        toggleWorkSectionCollapsed(marker, { preserveDeeplink: true });
        continue;
      }
      const foreignRow = foreignRowByCompositeId.get(laneId);
      if (foreignRow) {
        const foreignNesting = unfilteredForeignNestingByCompositeId.get(laneId);
        const foreignExcluded = foreignNesting?.excludedTopLevelIds;
        const activeForeign = partitionQuietSessions(
          foreignRow.sessions,
          filingBucketsForForeignSessions(foreignRow.sessions),
        ).active.filter((session) => !foreignExcluded?.has(session.id) && !unfilteredOwnedOutsideLaneIds.has(session.id));
        const hasForeignExcludedNeedsYou = Boolean(
          foreignExcluded?.size
          && foreignRow.sessions.some(
            (session) => foreignExcluded.has(session.id)
              && !unfilteredOwnedOutsideLaneIds.has(session.id)
              && !isHiddenFromWork(session)
              && sessionNeedsYou(canonicalInputFromSummary(session)),
          ),
        );
        if (
          hasForeignExcludedNeedsYou
          || foreignRowHasLiveWork(
            foreignRow,
            activeForeign,
            reconnectingMachineIds.includes(foreignRow.machineId),
          )
        ) {
          toggleWorkSectionCollapsed(marker, { preserveDeeplink: true });
        }
      }
    }
  }, [
    filingBucketsForForeignSessions,
    foreignRowByCompositeId,
    isLaneQuiet,
    reconnectingMachineIds,
    toggleWorkSectionCollapsed,
    unfilteredForeignNestingByCompositeId,
    unfilteredOwnedOutsideLaneIds,
    unfilteredSessionsByLane,
    unfilteredHandoffCountByLaneId,
    workCollapsedSectionIds,
  ]);

  /**
   * The quiet region at the foot of the column.
   *
   * ONE heavier rule fences the whole zone off, and the shelves inside it carry
   * none of their own. That is the separation that was missing: a lane divider
   * and a Snoozed/Settled row used to be the same shape — hairline, chevron,
   * coloured label — in a list that has both, so neither could be read at a
   * glance. Now the rule says "below here is quiet" once, and everything inside
   * is grey uppercase with no rule at all.
   */
  const renderQuietZone = (present: boolean, children: React.ReactNode) => (present ? (
    <div className={QUIET_ZONE_STACK_CLASS} data-testid="work-quiet-zone">
      <div aria-hidden data-testid="work-quiet-zone-separator" className="h-px bg-fg/[0.13]" />
      {children}
    </div>
  ) : null);

  // Snoozed sits directly ABOVE Settled: hidden-for-now ranks above done.
  // Lazy helpers so collapsed shelves and non-active view modes do not run
  // `renderCards` or consume the top-of-list virtualization mount budget.
  const renderSnoozedStatusSection = () => {
    if (isByLane || flatLists.snoozed.length === 0) return null;
    const collapsed = isShelfCollapsed("status:snoozed");
    return (
      <StickyGroupHeader
        sectionId="status:snoozed"
        icon={snoozedSectionIcon}
        label="Snoozed"
        variant="quiet-shelf"
        tone="snoozed"
        heading
        count={flatLists.snoozed.length}
        // Collapsed unless explicitly opened — see `quietShelfOpenMarker`.
        collapsed={collapsed}
        onToggleCollapsed={() => toggleShelfCollapsed("status:snoozed")}
      >
        {collapsed ? null : renderCards(flatLists.snoozed)}
      </StickyGroupHeader>
    );
  };

  const renderLoadMoreButton = () => {
    if (!hasMoreSettled || !onLoadMoreSettled) return null;
    return (
      <button
        type="button"
        disabled={loadingMoreSettled}
        onClick={() => onLoadMoreSettled()}
        data-testid="load-more-settled-sessions"
        className="mx-1 mt-1 flex w-[calc(100%-0.5rem)] items-center justify-center rounded-md px-2 py-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-default disabled:opacity-60"
      >
        {loadingMoreSettled ? "Loading older…" : "Show older sessions"}
      </button>
    );
  };

  const renderSettledStatusSection = () => {
    if (isByLane || flatLists.settled.length === 0) return null;
    const collapsed = isShelfCollapsed("status:settled");
    return (
      <StickyGroupHeader
        sectionId="status:settled"
        icon={settledSectionIcon}
        label="Settled"
        variant="quiet-shelf"
        tone="settled"
        count={flatLists.settled.length}
        collapsed={collapsed}
        onToggleCollapsed={() => toggleShelfCollapsed("status:settled")}
      >
        {collapsed ? null : renderCards(flatLists.settled)}
      </StickyGroupHeader>
    );
  };

  // Pinned chats lead the flat views, from every machine, in their status order.
  // Active Leads live on the top Leads shelf instead of these flat sections.
  // A section's Settle acts only on the unpinned, non-Lead rows it shows.
  const quietlyAwaitingUnpinned = quietlyAwaitingSessions.filter(
    (session) => !session.pinned && !activeLeadIdSet.has(session.id),
  );
  const endedUnpinned = endedFiltered.filter(
    (session) => !session.pinned && !activeLeadIdSet.has(session.id),
  );

  const renderPinnedStatusSection = () => {
    if (isByLane || flatLists.pinned.length === 0) return null;
    const collapsed = isRegularSectionCollapsed("status:pinned");
    return (
      <StickyGroupHeader
        sectionId="status:pinned"
        icon={<PushPin size={11} weight="fill" className="shrink-0 text-muted-fg/60" />}
        label="Pinned"
        count={flatLists.pinned.length}
        collapsed={collapsed}
        onToggleCollapsed={() => toggleRegularSectionCollapsed("status:pinned")}
      >
        {collapsed ? null : renderCards(flatLists.pinned)}
      </StickyGroupHeader>
    );
  };

  const renderGroupedByStatusList = () => {
    const runningCollapsed = isRegularSectionCollapsed("status:running");
    const awaitingCollapsed = isRegularSectionCollapsed("status:awaiting");
    const endedCollapsed = isRegularSectionCollapsed("status:ended");
    return (
    // Single rhythm, container-owned (see StickyGroupHeader): with the borders
    // gone, whitespace IS the grouping, so the gap between groups is the large
    // one and active and quiet groups get the SAME air.
    <div className={cn(GROUP_STACK_CLASS, SESSION_LIST_BLEED_CLASS, "px-1 pb-2")}>
      {renderPinnedStatusSection()}
      <StickyGroupHeader
        sectionId="status:running"
        icon={<span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--color-success)" }} />}
        label="Running"
        count={flatLists.running.length + filteredHandoffJobs.length}
        collapsed={runningCollapsed}
        onToggleCollapsed={() => toggleRegularSectionCollapsed("status:running")}
      >
        {runningCollapsed ? null : (
          <>
            {renderHandoffCards(filteredHandoffJobs)}
            {renderCards(flatLists.running)}
          </>
        )}
      </StickyGroupHeader>
      <StickyGroupHeader
        sectionId="status:awaiting"
        icon={<span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--color-warning)" }} />}
        label="Your move"
        count={flatLists.awaiting.length}
        collapsed={awaitingCollapsed}
        onToggleCollapsed={() => toggleRegularSectionCollapsed("status:awaiting")}
        headerAction={quietlyAwaitingUnpinned.length > 0 ? (
          <button
            type="button"
            className="rounded px-1 py-0.5 text-[9px] font-medium text-muted-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg"
            onClick={(event) => {
              event.stopPropagation();
              void settleSessions(quietlyAwaitingUnpinned);
            }}
          >
            {flatLists.rows.size ? "Settle local" : "Settle all"}
          </button>
        ) : null}
      >
        {awaitingCollapsed ? null : renderCards(flatLists.awaiting)}
      </StickyGroupHeader>
      <StickyGroupHeader
        sectionId="status:ended"
        icon={<span className="h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--color-error)" }} />}
        label="Ended"
        count={flatLists.ended.length}
        collapsed={endedCollapsed}
        onToggleCollapsed={() => toggleRegularSectionCollapsed("status:ended")}
        headerAction={endedUnpinned.length > 0 ? (
          <button
            type="button"
            className="rounded px-1 py-0.5 text-[9px] font-medium text-muted-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg"
            onClick={(event) => {
              event.stopPropagation();
              void settleSessions(endedUnpinned);
            }}
          >
            {flatLists.rows.size ? "Settle local" : "Settle all"}
          </button>
        ) : null}
      >
        {endedCollapsed ? null : renderCards(flatLists.ended)}
      </StickyGroupHeader>
      {renderQuietZone(flatLists.snoozed.length + flatLists.settled.length > 0, (
        <>
          {renderSnoozedStatusSection()}
          {renderSettledStatusSection()}
        </>
      ))}
    </div>
    );
  };

  // "No sessions" must not claim an empty machine when another machine is busy.
  const hasForeignSessions = visibleForeignRows.length > 0;


  // Sent to the lane's own machine, which refuses once the folder is gone.
  const stopLaneDelete = (laneId: string, laneName: string, pin: OpenProjectBinding | null) => {
    const showRefusal = (message: string) => showToast({
      title: `Could not stop deleting ${laneName}`,
      message,
      tone: "error",
    });
    void withChatPin(pin, (chatPin) => window.ade.lanes.cancelDelete({ laneId }, chatPin))
      .then((result) => {
        if (!result.cancelled) showRefusal(result.reason ?? "The delete is past the point where it can stop.");
      })
      .catch((error: unknown) => showRefusal(extractError(error)));
  };

  const buildLaneGroupDragProps = (
    laneId: string | null,
    sessions: readonly TerminalSessionSummary[],
    laneDropKey: string,
    laneName: string,
    currentGroupId?: string | null,
  ): React.HTMLAttributes<HTMLDivElement> | null => {
    const base = laneId ? laneDragProps(laneId) : null;
    const sessionIds = sessions.map((s) => s.id);
    if (sessionIds.length === 0) return base;
    return {
      ...base,
      draggable: true,
      onDragStart: (event) => {
        base?.onDragStart?.(event);
        const payload: WorkGroupLaneDragPayload = {
          sessionIds,
          currentGroupId: currentGroupId ?? null,
        };
        event.dataTransfer.setData(WORK_GROUP_LANE_DND_MIME, JSON.stringify(payload));
        startWorkGroupDrag({
          sessionIds,
          currentGroupId: currentGroupId ?? null,
        });
        if (!base) {
          event.dataTransfer.effectAllowed = "move";
        }
      },
      onDragEnd: (event) => {
        base?.onDragEnd?.(event);
        clearWorkGroupDrag();
        setDragOverLaneKey(null);
      },
      onDragOver: (event) => {
        base?.onDragOver?.(event);
        if (event.defaultPrevented) {
          if (dragOverLaneKey === laneDropKey) setDragOverLaneKey(null);
          return;
        }
        if (!hasWorkGroupDragMime(event.dataTransfer)) return;
        const kind = resolveWorkGroupDropKind(
          getActiveWorkGroupDrag(),
          sessionIds,
          currentGroupId ?? null,
        );
        if (!kind) {
          if (dragOverLaneKey === laneDropKey) setDragOverLaneKey(null);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        if (dragOverLaneKey !== laneDropKey) setDragOverLaneKey(laneDropKey);
      },
      onDragLeave: (event) => {
        base?.onDragLeave?.(event);
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          if (dragOverLaneKey === laneDropKey) setDragOverLaneKey(null);
        }
      },
      onDrop: (event) => {
        if (laneId && laneDrop?.laneId === laneId) {
          setDragOverLaneKey(null);
          clearWorkGroupDrag();
          base?.onDrop?.(event);
          return;
        }
        if (!hasWorkGroupDragMime(event.dataTransfer)) return;
        const payload = readWorkGroupDropPayload(event.dataTransfer) ?? getActiveWorkGroupDrag();
        setDragOverLaneKey(null);
        setDragOverGroupId(null);
        clearWorkGroupDrag();
        if (!payload) return;
        const kind = resolveWorkGroupDropKind(payload, sessionIds, currentGroupId ?? null);
        if (kind !== "create") return;
        event.preventDefault();
        event.stopPropagation();
        openNewWorkGroupFromDrop(sessionIds, payload.sessionIds, laneName);
      },
    };
  };

  const renderLaneGroup = (lane: LaneSummary, excludeSessionIds?: ReadonlySet<string>) => {
    const rawList = sessionsGroupedByLane?.get(lane.id) ?? [];
    const list = excludeSessionIds?.size
      ? rawList.filter((session) => !excludeSessionIds.has(session.id))
      : rawList;
    const laneHandoffJobs = handoffJobsByLaneId.get(lane.id) ?? [];
    const lanePinned = workPinnedLaneIdSet.has(lane.id);
    const visibleActive = list.filter(
      (session) => !workNesting.excludedTopLevelIds.has(session.id) && !quietIdSet.has(session.id),
    );
    // A pinned lane keeps the full header even when everything in it has
    // settled; only its position is exempt from the sink.
    const laneQuiet = isLaneQuiet(lane.id, visibleActive) && !lanePinned;
    const deleteProgress = deleteProgressByLaneId[lane.id] ?? null;
    // A lane being torn down keeps its divider: the busy overlay lives on the
    // header, and "Deleting lane" is the one thing worth reading at that moment.
    const headerless = headerlessLaneIds.has(lane.id) && !deleteProgress;
    // A quiet lane starts collapsed, and — like the quiet tails — records
    // only the *explicit expand*, so it re-quiets on its own once the user
    // moves on instead of leaving a stale "expanded" entry behind forever.
    const collapsed = isLaneSectionCollapsed(lane.id, laneQuiet);
    const total = countUnexcluded(list, workNesting.excludedTopLevelIds) + laneHandoffJobs.length;
    if (total === 0) return null;
    const laneAccent = lane.color ?? null;
    const laneHeaderTint = laneSurfaceTint(laneAccent, "pastel");
    const laneIcon = (
      <span
        className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
        style={{ color: laneHeaderTint.text ?? (laneAccent ? toneText(laneAccent) : "var(--color-muted-fg)") }}
      >
        <LaneEmojiGlyph
          emoji={lane.emoji}
          icon={lane.icon}
          fallback={<LaneIcon size={12} weight="regular" />}
        />
      </span>
    );
    const lanePrs = boundMachineLanePrs(prsByLaneId, lane.id);
    const primaryPr = selectPrimaryLanePr(lane, lanePrs);
    // The divider's pill opens in the lane's open session when there is one,
    // else its most recent; a lane with no sessions has no pane to open in.
    const prSession = list.find(
      (session) => !workNesting.excludedTopLevelIds.has(session.id) && session.id === selectedSessionId,
    ) ?? list.find((session) => !workNesting.excludedTopLevelIds.has(session.id)) ?? list[0] ?? null;
    const prBadge = primaryPr ? (
      <LanePrBadge
        pr={primaryPr}
        prs={lanePrs}
        onOpen={(target) => openLanePr(target, { foreign: false, navigate })}
        onOpenPill={prSession ? (target) => openLanePrInSession(prSession, target) : undefined}
        onOpenList={() => navigate(`/prs${buildPrsRouteSearch({
          activeTab: "normal",
          selectedPrId: null,
          selectedLaneId: lane.id,
        })}`)}
      />
    ) : null;
    // The lane's machine, for the hover cards of its rows. No row or header
    // draws it: the machine is named only in the hover card and the composer.
    const machineMarker = markersByLaneId.get(lane.id) ?? null;
    // A lane already filed into a quiet shelf renders its rows flat: the shelf
    // states the tier once, for everything under it.
    // The Working shelf is not quiet: its lanes keep their live cards and tails.
    const inQuietShelf = isQuietLaneShelf(laneShelfFor(lane.id)) && !sharedBranchInboxKeepIds.has(lane.id);
    return (
      <StickyGroupHeader
        key={lane.id}
        sectionId={lane.id}
        icon={laneIcon}
        label={laneDisplayName(lane)}
        namingLaneId={lane.id}
        subLabel={branchNameFromRef(lane.branchRef)}
        variant="lane"
        count={total}
        collapsed={collapsed}
        headerless={headerless}
        accentColor={laneAccent}
        prBadge={prBadge}
        machineMarker={laneCloudProvider(lane)
          ? <LaneCloudMarker provider={laneCloudProvider(lane)!} />
          : null}
        busyLabel={deleteProgress ? getLaneDeleteStatusLabel(deleteProgress) : null}
        // A lane of the tab's copy: the stop goes to that copy.
        onStopBusy={deleteProgress?.cancellable ? () => stopLaneDelete(lane.id, lane.name, tabCopyPin) : null}
        pinned={lanePinned}
        dragProps={buildLaneGroupDragProps(
          lane.id,
          list.filter((session) =>
            !workNesting.excludedTopLevelIds.has(session.id)
            && !unfilteredQuietBuckets.settled.has(session.id)
            && !unfilteredQuietBuckets.snoozed.has(session.id),
          ),
          `local:${lane.id}`,
          laneDisplayName(lane),
        )}
        dropIndicatorEdge={laneDrop?.laneId === lane.id ? laneDrop.edge : null}
        groupDropActive={dragOverLaneKey === `local:${lane.id}`}
        layoutDependency={laneOrderSignature}
        laneStatus={laneFocusByLaneId.get(lane.id)?.status ?? null}
        laneFailed={laneFocusByLaneId.get(lane.id)?.failed ?? false}
        // A tab on an ADE Cloud lane's own computer: its lane may be due for deletion.
        laneNote={laneNoteOf(null, lane.id)}
        quietCounts={laneQuiet && collapsed
          ? {
              snoozed: list.filter((session) =>
                unfilteredQuietBuckets.snoozed.has(session.id)
                && !workNesting.excludedTopLevelIds.has(session.id)
              ).length,
              settled: list.filter((session) =>
                unfilteredQuietBuckets.settled.has(session.id)
                && !workNesting.excludedTopLevelIds.has(session.id)
              ).length,
            }
          : null}
        onToggleCollapsed={() => {
          if (deleteProgress) return;
          toggleLaneSectionCollapsed(lane.id, laneQuiet);
        }}
        onContextMenu={deleteProgress ? undefined : (e) => triggerLaneContextMenu(lane.id, e)}
      >
        {collapsed && !headerless ? null : (
          <>
            {renderHandoffCards(laneHandoffJobs)}
            {headerless
              // A singleton skips the snoozed/settled tails entirely: wrapping one
              // row in a "1 settled" disclosure under no header is more chrome than
              // the row it hides, and the shelf this group files into already says
              // which tier it is in.
              //
              // The lone card inherits everything the divider would have carried:
              // the lane identity, the machine marker, the PR badge, and — via the
              // session context menu — the lane menu, which would otherwise have no
              // right-click target.
              ? renderCards(list, {
                  showLaneIdentity: true,
                  lanePr: primaryPr,
                  lanePrs,
                  onOpenLanePrs: () => navigate(`/prs${buildPrsRouteSearch({
                    activeTab: "normal",
                    selectedPrId: null,
                    selectedLaneId: lane.id,
                  })}`),
                  machineMarker,
                  laneCloud: laneCloudProvider(lane),
                  laneActions: {
                    laneId: lane.id,
                    laneName: lane.name,
                    lane,
                    onToggleWorkPin: toggleWorkLanePinned,
                    workPinnedLaneIds,
                    workPinLaneId: lane.id,
                    // Anchored at the session menu's own position, so the lane menu
                    // opens where the user right-clicked rather than jumping.
                    open: ({ x, y }) => triggerLaneContextMenu(lane.id, {
                      preventDefault: () => {},
                      clientX: x,
                      clientY: y,
                    }),
                  },
                })
              : renderLaneSessionLists(lane.id, list, {
                  quiet: laneQuiet,
                  flat: inQuietShelf,
                  cardOptions: machineMarker ? { machineMarker } : undefined,
                })}
          </>
        )}
      </StickyGroupHeader>
    );
  };

  const isForeignLaneQuiet = useCallback((
    entry: ForeignLaneEntry,
    visibleActiveFallback?: readonly TerminalSessionSummary[],
  ): boolean => {
    const { row, compositeLaneId, fullQuiet, fullNesting } = entry;
    if (workPinnedLaneIdSet.has(compositeLaneId)) return false;
    const rowUpdating = updatingMachines.has(machineIdOfSlot(row.machineId));
    const fullRow = foreignRowByCompositeId.get(compositeLaneId) ?? row;
    const fullExcluded = fullNesting.excludedTopLevelIds;
    const activeTopLevelForeign = fullQuiet.active.filter(
      (session) => !fullExcluded.has(session.id) && !unfilteredOwnedOutsideLaneIds.has(session.id),
    );
    const hasExcludedNeedsYou = fullRow.sessions.some(
      (session) => fullExcluded.has(session.id)
        && !unfilteredOwnedOutsideLaneIds.has(session.id)
        && !isHiddenFromWork(session)
        && sessionNeedsYou(canonicalInputFromSummary(session)),
    );
    // When a Cloud/foreign lane has no unfiltered own active rows (e.g. its
    // running chats are tucked under a Lead) and a filter hides the parent
    // Lead so live children untuck into `visibleActiveFallback`, evaluate
    // liveness against those untucked rows even if the lane also has its own
    // snoozed/settled rows, so it stays open over matching running hits.
    const livenessActiveRows = activeTopLevelForeign.length > 0
      ? activeTopLevelForeign
      : (visibleActiveFallback ?? activeTopLevelForeign);
    return !hasExcludedNeedsYou
      && !foreignRowHasLiveWork(row, livenessActiveRows, reconnectingMachineIds.includes(row.machineId) || rowUpdating);
  }, [
    foreignRowByCompositeId,
    reconnectingMachineIds,
    unfilteredOwnedOutsideLaneIds,
    updatingMachines,
    workPinnedLaneIdSet,
  ]);

  /**
   * The cross-machine counterpart of `renderLaneGroup`. One function, called
   * from the main list AND from both shelves, so a foreign lane is filed by the
   * same rule and rendered in the same shape wherever it ends up — the two
   * render paths used to be separate, which is why a foreign lane could never
   * shelve at all.
   */
  const renderForeignLaneGroup = (entry: ForeignLaneEntry, excludeSessionIds?: ReadonlySet<string>) => {
    const { row, compositeLaneId, quiet, nesting, fullNesting, shelf } = entry;
    // One resolver, one answer. With lanes from several computers on screen,
    // every header not on this computer names its computer, so two Primaries
    // read as two computers.
    const headerMarker = markersByLaneId.get(compositeLaneId) ?? null;
    // Keyed the same way the delete was started (`machineId:laneId`), never by the
    // bare lane id, which can name a lane on this machine.
    const deleteProgress = deleteProgressByLaneId[compositeLaneId] ?? null;
    // A one-chat foreign lane collapses into its card exactly like a local one.
    // This used to be unreachable for foreign lanes at all, which is why half
    // the sidebar drew dividers the other half didn't — and why which half
    // flipped when you switched the tab's machine. A lane being torn down keeps
    // its divider, as `renderLaneGroup` does, because the busy label lives on it.
    const headerless = headerlessLaneIds.has(compositeLaneId) && !deleteProgress;
    // An offline machine's group folds shut like a quiet one: retained and
    // inspectable, not presented as live work. Note this is NOT the shelving
    // test (see `foreignLaneShelving`) — an offline machine's last-reported
    // running row collapses the group but keeps the lane in the inbox.
    const rowUpdating = updatingMachines.has(machineIdOfSlot(row.machineId));
    const lanePinned = workPinnedLaneIdSet.has(compositeLaneId);
    const foreignExcluded = nesting.excludedTopLevelIds;
    const visibleForeignSessions = row.sessions.filter(
      (session) => !foreignExcluded.has(session.id) && !excludeSessionIds?.has(session.id),
    );
    if (visibleForeignSessions.length === 0) return null;
    const quietTop = {
      active: quiet.active.filter(
        (session) => !foreignExcluded.has(session.id) && !excludeSessionIds?.has(session.id),
      ),
      snoozed: quiet.snoozed.filter(
        (session) => !foreignExcluded.has(session.id) && !excludeSessionIds?.has(session.id),
      ),
      settled: quiet.settled.filter(
        (session) => !foreignExcluded.has(session.id) && !excludeSessionIds?.has(session.id),
      ),
    };
    const laneQuiet = isForeignLaneQuiet(entry, quietTop.active);
    const collapsed = isLaneSectionCollapsed(compositeLaneId, laneQuiet);
    // A shelved lane shows nothing but its header, so the header has to keep
    // carrying everything that identifies the lane — the machine marker below,
    // and the PR badge here. The lookup is keyed by the row's OWN machine: a
    // bare lane id would answer out of whichever machine happened to claim it,
    // and cross-machine handoff makes that a real collision, not a theoretical
    // one.
    const lanePrs = lanePrsForMachine(prsByLaneId, row.machineId, row.lane.id);
    const primaryPr = selectPrimaryLanePr(
      row.lane,
      lanePrs,
    );
    // Every card of the group names the lane's machine in its hover card.
    const cardOptions: RenderCardOptions = {
      foreignRow: row,
      machineMarker: headerMarker,
      nesting,
      markNesting: fullNesting,
    };
    // The lane menu would otherwise have no right-click target once the divider
    // is gone. Same rescue `renderLaneGroup` performs for a local singleton,
    // routed through the foreign menu so its actions stay binding-aware.
    const singletonLaneActions = foreignSingletonLaneActions(row);
    return (
      <StickyGroupHeader
        key={compositeLaneId}
        sectionId={compositeLaneId}
        icon={
          <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted-fg/55">
            <LaneIcon size={12} weight="regular" />
          </span>
        }
        label={laneDisplayName(row.lane)}
        subLabel={branchNameFromRef(row.lane.branchRef)}
        variant="lane"
        count={visibleForeignSessions.length}
        collapsed={collapsed}
        headerless={headerless}
        pinned={lanePinned}
        busyLabel={deleteProgress ? getLaneDeleteStatusLabel(deleteProgress) : null}
        // That machine's delete has no progress feed here, so Stop is always
        // offered and the machine says whether it still can.
        onStopBusy={deleteProgress && row.binding
          ? () => stopLaneDelete(row.lane.id, row.lane.name, row.binding)
          : null}
        accentColor={row.lane.color ?? null}
        prBadge={primaryPr ? (
          <LanePrBadge
            pr={primaryPr}
            prs={lanePrs}
            pin={row.binding ?? undefined}
            onOpen={(target) => openLanePr(target, { foreign: true, navigate })}
          />
        ) : null}
        laneStatus={entry.focusStatus}
        laneFailed={entry.focusFailed}
        quietCounts={laneQuiet && collapsed
          ? {
              snoozed: quietTop.snoozed.length,
              settled: quietTop.settled.length,
            }
          : null}
        // A sleeping cloud computer's lane looks like any other: a send wakes it.
        // A deleted one's too, with its one quiet mark.
        dimmed={!rowShowsConnected(row) || reconnectingMachineIds.includes(row.machineId) || rowUpdating}
        dragProps={row.binding ? buildLaneGroupDragProps(null, quietTop.active, compositeLaneId, laneDisplayName(row.lane)) : null}
        groupDropActive={dragOverLaneKey === compositeLaneId}
        laneNote={laneNoteOf(row, row.lane.id)}
        onToggleCollapsed={() => toggleLaneSectionCollapsed(compositeLaneId, laneQuiet)}
        onContextMenu={row.binding
          ? (event) => triggerForeignLaneContextMenu(
            row.lane,
            row.binding!,
            row.machineName,
            row.machineId,
            event,
          )
          : undefined}
      >
        {collapsed && !headerless ? null : headerless
          // A singleton skips the snoozed/settled tails entirely, and ignores
          // shelf flattening — both are ways of labelling a GROUP, and there is
          // no group here, just one card that carries its own status. Identical
          // to `renderLaneGroup`'s headerless branch, deliberately.
          ? renderCards(visibleForeignSessions, {
              foreignRow: row,
              showLaneIdentity: true,
              lanePr: primaryPr,
              lanePrs,
              machineMarker: headerMarker,
              nesting,
              markNesting: fullNesting,
              ...(singletonLaneActions ? { laneActions: singletonLaneActions } : {}),
            })
          : isQuietLaneShelf(shelf)
          // Inside a quiet shelf, and therefore flat — the same rule as
          // `renderLaneSessionLists`'s `flat` branch: the shelf header already
          // states the tier for everything under it, so a further per-lane
          // SNOOZED/SETTLED disclosure would reveal a label rather than content.
          ? renderCards(visibleForeignSessions, { compact: true, ...cardOptions })
          : (
            <>
              {renderCards(quietTop.active, cardOptions)}
              {renderLaneQuietTail(
                `snoozed-open:${compositeLaneId}`,
                snoozedSectionIcon,
                "snoozed",
                quietTop.snoozed,
                { compact: laneQuiet, ...cardOptions },
              )}
              {renderLaneQuietTail(
                `settled-open:${compositeLaneId}`,
                settledSectionIcon,
                "settled",
                quietTop.settled,
                { compact: laneQuiet, ...cardOptions },
              )}
            </>
          )}
      </StickyGroupHeader>
    );
  };

  /**
   * Fully-quiet lanes leave the inbox for a shelf at the bottom, in this order:
   * inbox → Snoozed → Settled. A lane is demoted only when EVERY row agrees on
   * one tier (`laneShelfFor`); anything mixed keeps its place upstairs.
   *
   * Cross-machine lanes split the same three ways (`foreignLaneShelving`) and
   * join the same three destinations: the shelf is about how quiet the work is,
   * never about which machine it happens to be sitting on.
   */
  const {
    snoozedShelfLanes,
    settledShelfLanes,
    mainLanes,
    workingShelfLanes,
    mainForeignRows,
    snoozedShelfForeignRows,
    settledShelfForeignRows,
    workingShelfForeignRows,
  } = useMemo(() => {
    const snoozedL: LaneSummary[] = [];
    const settledL: LaneSummary[] = [];
    const mainL: LaneSummary[] = [];
    const workingL: LaneSummary[] = [];
    for (const lane of orderedLanes) {
      const shelf = laneShelfFor(lane.id);
      const keepInInbox = sharedBranchInboxKeepIds.has(lane.id);
      if (shelf === null || keepInInbox) mainL.push(lane);
      else if (shelf === "working") workingL.push(lane);
      else if (shelf === "snoozed") snoozedL.push(lane);
      else if (shelf === "settled") settledL.push(lane);
    }
    const mainF: ForeignLaneEntry[] = [];
    const snoozedF: ForeignLaneEntry[] = [];
    const settledF: ForeignLaneEntry[] = [];
    const workingF: ForeignLaneEntry[] = [];
    for (const entry of foreignLaneShelving) {
      const keepInInbox = sharedBranchInboxKeepIds.has(entry.compositeLaneId);
      if (entry.shelf === null || keepInInbox) {
        mainF.push(keepInInbox ? { ...entry, shelf: null } : entry);
      } else if (entry.shelf === "working") {
        workingF.push(entry);
      } else if (entry.shelf === "snoozed") {
        snoozedF.push(entry);
      } else if (entry.shelf === "settled") {
        settledF.push(entry);
      }
    }
    return {
      snoozedShelfLanes: snoozedL,
      settledShelfLanes: settledL,
      mainLanes: mainL,
      workingShelfLanes: workingL,
      mainForeignRows: mainF,
      snoozedShelfForeignRows: snoozedF,
      settledShelfForeignRows: settledF,
      workingShelfForeignRows: workingF,
    };
  }, [foreignLaneShelving, laneShelfFor, orderedLanes, sharedBranchInboxKeepIds]);
  // A shelf counts threads, not lanes: the visible top-level rows (nested
  // subagents and attached shells ride on their parent's card) plus pending
  // handoffs. Filtered-out rows are not visible, so they do not count.
  const shelfThreadCount = useCallback((
    laneList: LaneSummary[],
    foreignEntries: ForeignLaneEntry[],
    excludeSessionIds?: ReadonlySet<string>,
  ) => {
    let count = 0;
    for (const lane of laneList) {
      const raw = sessionsGroupedByLane?.get(lane.id) ?? [];
      const list = excludeSessionIds && excludeSessionIds.size > 0
        ? raw.filter((s) => !excludeSessionIds.has(s.id))
        : raw;
      count += countUnexcluded(list, workNesting.excludedTopLevelIds)
        + (handoffJobsByLaneId.get(lane.id)?.length ?? 0);
    }
    for (const entry of foreignEntries) {
      const list = excludeSessionIds && excludeSessionIds.size > 0
        ? entry.row.sessions.filter((s) => !excludeSessionIds.has(s.id))
        : entry.row.sessions;
      count += countUnexcluded(list, entry.nesting.excludedTopLevelIds);
    }
    return count;
  }, [handoffJobsByLaneId, sessionsGroupedByLane, workNesting.excludedTopLevelIds]);
  // Only the user opens or closes the Working shelf (or an active filter
  // transiently expands matching shelves). The open lane folds into it
  // like any other busy lane: the chat stays open in the main pane, and its
  // card shows again when the user unfolds the shelf.
  const workingShelfCollapsed = isShelfCollapsed("lane-shelf:working");

  /**
   * Is this shelved row actually showing cards? A shelved lane is quiet by
   * construction, so its collapse state is the explicit-expand marker (or
   * transient active-filter auto-expand). A headerless singleton is
   * "open", but it is one flat card with no header above it — a row, not a
   * group — so it keeps the row rhythm.
   */
  const isShelfRowExpanded = (rowId: string, headerless = false) => (
    !headerless && !isLaneSectionCollapsed(rowId, true)
  );
  /** Wraps a shelf child so the gap around it can depend on its own state. */
  const shelfRow = (rowId: string, expanded: boolean, node: React.ReactNode) => (
    <div
      key={rowId}
      data-shelf-row={rowId}
      data-shelf-row-expanded={expanded ? "true" : undefined}
      className={expanded ? SHELF_EXPANDED_ROW_CLASS : undefined}
    >
      {node}
    </div>
  );

  const buildLaneItems = useCallback((
    localLanes: LaneSummary[],
    foreignEntries: ForeignLaneEntry[],
  ): ClusterableLaneItem[] => [
    // `StickyGroupHeader` returns null when its count is zero, but the JSX
    // element itself is still truthy until React evaluates that component.
    // Filter at the source so an empty/deleted lane or one whose only sessions
    // are tucked under a Lead cannot render a ghost header or qualify a
    // sibling for a dashed cluster.
    ...localLanes
      .filter((lane) => (
        countUnexcluded(sessionsGroupedByLane?.get(lane.id) ?? EMPTY_SESSIONS, workNesting.excludedTopLevelIds)
        + (handoffJobsByLaneId.get(lane.id)?.length ?? 0) > 0
      ))
      .map((lane): ClusterableLaneItem => ({ id: lane.id, kind: "local", lane })),
    ...foreignEntries
      .filter((entry) => countUnexcluded(entry.row.sessions, entry.nesting.excludedTopLevelIds) > 0)
      .map((entry): ClusterableLaneItem => ({
        id: entry.compositeLaneId,
        kind: "foreign",
        entry,
      })),
  ], [handoffJobsByLaneId, sessionsGroupedByLane, workNesting.excludedTopLevelIds]);

  const stackPlacementForLaneItem = useCallback((item: ClusterableLaneItem) => {
    const lane = item.kind === "local" ? item.lane : item.entry.row.lane;
    const lanePrs = item.kind === "local"
      ? boundMachineLanePrs(prsByLaneId, lane.id)
      : lanePrsForMachine(prsByLaneId, item.entry.row.machineId, lane.id);
    const stack = selectPrimaryLanePr(lane, lanePrs)?.stack ?? null;
    return stack && stack.size > 1 ? { key: stack.id, position: stack.position } : null;
  }, [prsByLaneId]);

  // A GitHub stack is pulled together top layer first, except in Manual, where
  // the user's own order wins and only stack lanes they placed together share
  // a rail. Shared by both rendering and `renderedSessionIds` so Shift-click
  // range selection follows exact DOM order across local and foreign lanes.
  const orderClusterItems = useCallback((items: ClusterableLaneItem[]) => {
    const stacked = applyStackAdjacency(items, stackPlacementForLaneItem);
    const stackKeyById = new Map(stacked.map((entry) => [entry.item.id, entry.stackKey]));
    const ordered = workLaneSortMode === "manual" ? items : stacked.map((entry) => entry.item);
    return applySharedBranchAdjacency(ordered, clusterKeyForLaneItem).map((entry) => ({
      item: entry.item,
      clusterKey: entry.clusterKey,
      stackKey: stackKeyById.get(entry.item.id) ?? null,
    }));
  }, [stackPlacementForLaneItem, workLaneSortMode]);

  const renderClusterItems = (
    items: ReturnType<typeof orderClusterItems>,
    excludeSessionIds?: ReadonlySet<string>,
  ) =>
    items.map(({ item, clusterKey, stackKey }) => {
      switch (item.kind) {
        case "local":
          return {
            id: item.id,
            clusterKey,
            stackKey,
            node: renderLaneGroup(item.lane, excludeSessionIds),
          };
        case "foreign":
          return {
            id: item.id,
            clusterKey,
            stackKey,
            node: renderForeignLaneGroup(item.entry, excludeSessionIds),
          };
        default: {
          const _exhaustive: never = item;
          return _exhaustive;
        }
      }
    });

  // A returned lane leads the active tier. Pins, the primary lane, and quiet
  // rows stay put, exactly as they do for the local-only order in
  // `orderedLanes`; foreign entries use the same rule keyed by their composite
  // id. Not in Manual: there the user's own order is the point, and a float
  // would undo every drag of a returned lane (the same exemption
  // `orderedLanes` makes).
  const mainLaneItems = useMemo(
    () => (workLaneSortMode === "manual"
      ? buildLaneItems(mainLanes, mainForeignRows)
      : floatReturnedLanes(
        buildLaneItems(mainLanes, mainForeignRows),
        laneReturnState.returnedAtMs,
        (item) => (item.kind === "local"
          ? item.lane.laneType !== "primary"
            && !workPinnedLaneIdSet.has(item.lane.id)
            && !isLaneQuiet(item.lane.id)
          : item.entry.row.lane.laneType !== "primary"
            && !workPinnedLaneIdSet.has(item.id)),
      )),
    [buildLaneItems, isLaneQuiet, laneReturnState.returnedAtMs, mainForeignRows, mainLanes, workLaneSortMode, workPinnedLaneIdSet],
  );

  const clusteredShelfItems = (
    items: ReturnType<typeof orderClusterItems>,
    excludeSessionIds?: ReadonlySet<string>,
  ) => renderClusterItems(items, excludeSessionIds).map((item) => ({
    ...item,
    node: shelfRow(
      item.id,
      isShelfRowExpanded(item.id, headerlessLaneIds.has(item.id)),
      item.node,
    ),
  }));

  // Collect all distinct workstream groups across local & cross-machine sessions
  // for the filter dropdown, group headers, and context menus.
  const allWorkGroups = useMemo<SessionWorkGroup[]>(
    () => collectWorkGroups(clockSessions),
    [clockSessions],
  );

  const allSessionBindingsById = useMemo(() => {
    const map = new Map<string, OpenProjectBinding | null>();
    for (const session of allSessionsUnfiltered) {
      map.set(session.id, resolveSessionRuntimePin(session));
    }
    for (const [sessionId, row] of foreignRowBySessionId) {
      map.set(sessionId, row.binding ?? null);
    }
    return map;
  }, [allSessionsUnfiltered, foreignRowBySessionId, resolveSessionRuntimePin]);

  const allKnownBindings = useMemo<Array<OpenProjectBinding | null>>(() => {
    const list: Array<OpenProjectBinding | null> = [projectBinding ?? null];
    for (const row of foreignRows) {
      if (row.binding) list.push(row.binding);
    }
    return list;
  }, [foreignRows, projectBinding]);

  const bindingsOwningWorkGroup = useCallback(
    (target: SessionWorkGroup | string): Array<OpenProjectBinding | null> => {
      const matches = (candidate: SessionWorkGroup | null | undefined): boolean => {
        if (!candidate) return false;
        return typeof target === "string"
          ? candidate.id === target
          : sameWorkGroup(candidate, target);
      };
      const owners: Array<OpenProjectBinding | null> = [];
      let hasLocal = false;
      for (const session of allSessionsUnfiltered) {
        if (!matches(session.workGroup)) continue;
        const pin = resolveSessionRuntimePin(session);
        if (pin) owners.push(pin);
        else hasLocal = true;
      }
      if (hasLocal) owners.unshift(projectBinding ?? null);
      for (const row of foreignRows) {
        if (!row.binding) continue;
        if (row.sessions.some((session) => matches(session.workGroup))) {
          owners.push(row.binding);
        }
      }
      return owners.length > 0 ? owners : allKnownBindings;
    },
    [allKnownBindings, allSessionsUnfiltered, foreignRows, projectBinding, resolveSessionRuntimePin],
  );

  type WorkGroupMember = {
    session: TerminalSessionSummary;
    laneKey: string;
    laneName: string;
    laneAccent: string | null;
    lanePinned: boolean;
    startedAtMs: number | null;
    lastActivityMs: number | null;
    foreignRow?: CrossMachineLaneRow;
    lanePr: PrSummary | null;
    lanePrs: PrSummary[];
    machineMarker: CrossMachineLaneMarker | null;
    nesting: WorkNesting<TerminalSessionSummary>;
    markNesting: WorkNesting<TerminalSessionSummary>;
    isRunning: boolean;
    isFailed: boolean;
    isNeedsYou: boolean;
    isDone: boolean;
  };

  type WorkGroupLaneCluster = {
    laneKey: string;
    laneName: string;
    laneAccent: string | null;
    lanePinned: boolean;
    createdMs: number | null;
    latestMs: number | null;
    items: WorkGroupMember[];
  };

  type WorkGroupBucket = {
    canonicalKey: string;
    group: SessionWorkGroup;
    /** All raw `workGroup.id` values merged into this bucket (handles legacy cross-machine splits). */
    groupIds: string[];
    laneClusters: WorkGroupLaneCluster[];
    members: WorkGroupMember[];
    snoozedMembers: WorkGroupMember[];
    settledMembers: WorkGroupMember[];
    hasPinnedLane: boolean;
    createdMs: number | null;
    latestMs: number | null;
    allFoldedBusy: boolean;
    workingCount: number;
    needsYouCount: number;
    failedCount: number;
    doneCount: number;
  };

  const emptyWorkGroupBucketsRef = useRef<{
    list: WorkGroupBucket[];
    activeList: WorkGroupBucket[];
    workingList: WorkGroupBucket[];
    snoozedList: WorkGroupBucket[];
    settledList: WorkGroupBucket[];
    groupedSessionIds: ReadonlySet<string>;
    workingSessionIds: ReadonlySet<string>;
  }>({
    list: [],
    activeList: [],
    workingList: [],
    snoozedList: [],
    settledList: [],
    groupedSessionIds: EMPTY_STRING_SET,
    workingSessionIds: EMPTY_STRING_SET,
  });

  // Unfiltered per-group metadata across local + foreign rosters so search/chip
  // filters never teleport a group across shelves (Active/Working vs dominant
  // Snoozed/Settled) or reorder groups by filtered timestamps/pins.
  const unfilteredWorkGroupMeta = useMemo<ReadonlyMap<string, UnfilteredWorkGroupMeta>>(() => {
    if (allWorkGroups.length === 0) return EMPTY_WORK_GROUP_META_MAP;
    const map = new Map<string, UnfilteredWorkGroupMeta>();
    const seen = new Set<string>();
    const record = (
      session: TerminalSessionSummary,
      laneKey: string,
      tier: "active" | "snoozed" | "settled",
      lanePinned: boolean,
      excluded: ReadonlySet<string>,
    ) => {
      if (!session.workGroup || excluded.has(session.id) || seen.has(session.id)) return;
      if (unfilteredActiveLeadIdSet.has(session.id)) return;
      seen.add(session.id);
      const key = workGroupKey(session.workGroup);
      let meta = map.get(key);
      if (!meta) {
        meta = {
          hasLive: false,
          snoozedCount: 0,
          settledCount: 0,
          createdMs: null,
          latestMs: null,
          hasPinnedLiveLane: false,
          hasPinnedAnyLane: false,
          liveLaneTimes: new Map(),
        };
        map.set(key, meta);
      }
      const startedAtMs = parseFiniteMs(session.startedAt);
      const lastActivityMs = parseFiniteMs(session.lastActivityAt) ?? startedAtMs;
      meta.createdMs = maxFiniteMs(meta.createdMs, startedAtMs);
      meta.latestMs = maxFiniteMs(meta.latestMs, lastActivityMs);
      if (lanePinned) meta.hasPinnedAnyLane = true;
      if (tier === "snoozed") {
        meta.snoozedCount += 1;
      } else if (tier === "settled") {
        meta.settledCount += 1;
      } else {
        meta.hasLive = true;
        if (lanePinned) meta.hasPinnedLiveLane = true;
        const lane = meta.liveLaneTimes.get(laneKey);
        meta.liveLaneTimes.set(laneKey, {
          createdMs: maxFiniteMs(lane?.createdMs ?? null, startedAtMs),
          latestMs: maxFiniteMs(lane?.latestMs ?? null, lastActivityMs),
        });
      }
    };

    for (const session of allSessionsUnfiltered) {
      if (!session.workGroup) continue;
      const tier = quietTierOf(session.id);
      record(
        session,
        `local:${session.laneId}`,
        tier,
        workPinnedLaneIdSet.has(session.laneId),
        unfilteredNesting.excludedTopLevelIds,
      );
    }
    for (const row of foreignRows) {
      const compositeLaneId = `${row.machineId}:${row.lane.id}`;
      const excluded = unfilteredForeignNestingByCompositeId.get(compositeLaneId)?.excludedTopLevelIds ?? EMPTY_STRING_SET;
      const lanePinned = workPinnedLaneIdSet.has(compositeLaneId);
      const buckets = filingBucketsForForeignSessions(row.sessions);
      for (const session of row.sessions) {
        if (!session.workGroup) continue;
        const bucket = buckets.get(session.id) ?? null;
        const tier: "active" | "snoozed" | "settled" = bucket === "snoozed"
          ? "snoozed"
          : filesAsSettled(bucket, session)
            ? "settled"
            : "active";
        record(session, compositeLaneId, tier, lanePinned, excluded);
      }
    }
    return map;
  }, [
    allSessionsUnfiltered,
    allWorkGroups.length,
    filingBucketsForForeignSessions,
    foreignRows,
    quietTierOf,
    unfilteredActiveLeadIdSet,
    unfilteredForeignNestingByCompositeId,
    unfilteredNesting.excludedTopLevelIds,
    workPinnedLaneIdSet,
  ]);

  // Workstream Groups returning from the Working shelf float to the top of
  // active groups (newest return first, pins staying above), matching normal
  // lanes (`laneReturnState`). Tracked against unfiltered live groups so search
  // or settling a whole group directly from Working never mints a return stamp.
  // `normalizeWorkGroupName` strips control chars and collapses whitespace, so
  // the `\n`-delimited stability signature is collision-free.
  const foldedWorkGroupSignature = useMemo(() => {
    const keys: string[] = [];
    for (const [key, folds] of unfilteredWorkGroupFocus.foldsByGroupKey) {
      if (folds) keys.push(key);
    }
    return keys.sort().join("\n");
  }, [unfilteredWorkGroupFocus.foldsByGroupKey]);
  const foldedWorkGroupKeys = useMemo(
    () => new Set(foldedWorkGroupSignature ? foldedWorkGroupSignature.split("\n") : []),
    [foldedWorkGroupSignature],
  );
  const presentLiveWorkGroupSignature = useMemo(() => {
    const keys: string[] = [];
    for (const [key, meta] of unfilteredWorkGroupMeta) {
      if (meta.hasLive) keys.push(key);
    }
    return keys.sort().join("\n");
  }, [unfilteredWorkGroupMeta]);
  const presentLiveWorkGroupKeys = useMemo(
    () => (presentLiveWorkGroupSignature ? presentLiveWorkGroupSignature.split("\n") : EMPTY_LANE_IDS),
    [presentLiveWorkGroupSignature],
  );
  const workGroupReturnState = useWorkLaneReturnState(
    foldBusyLanesActive,
    foldedWorkGroupKeys,
    presentLiveWorkGroupKeys,
  );

  const workGroupBuckets = useMemo(() => {
    if (allWorkGroups.length === 0) return emptyWorkGroupBucketsRef.current;

    const groupsByKey = new Map<string, {
      canonicalKey: string;
      group: SessionWorkGroup;
      groupIdSet: Set<string>;
      members: WorkGroupMember[];
      snoozedMembers: WorkGroupMember[];
      settledMembers: WorkGroupMember[];
      createdMs: number | null;
      latestMs: number | null;
    }>();
    const groupedSessionIds = new Set<string>();

    const classifyHeaderStatus = (
      session: TerminalSessionSummary,
      bucket: SessionFilingBucket,
      effectiveBucket: SessionFilingBucket | undefined,
    ): { isRunning: boolean; isFailed: boolean; isNeedsYou: boolean; isDone: boolean } => {
      const phase = sessionCanonicalUiState(canonicalInputFromSummary(session)).phase;
      const isNeedsYou = phase === "needs_you" || sessionNeedsYou(session);
      const isFailed = phase === "failed";
      const isRunning =
        !isNeedsYou
        && !isFailed
        && phase !== "stale"
        && isWorkAgentSession(session)
        && (phase === "starting" || phase === "running" || bucket === "running" || Boolean(session.activePrWatch));
      let isDone = false;
      if (
        !isRunning
        && !isNeedsYou
        && !isFailed
        && isWorkAgentSession(session)
        && !unfilteredWorkGroupFocus.waitingSessionIds.has(session.id)
      ) {
        const row = workRowFocus({
          session,
          filingBucket: effectiveBucket,
          seen: true,
          nowMs: stallNowMs,
        });
        isDone = Boolean(
          row
          && row.status === "done"
          && !row.failed
          && !row.missedWake
          && !(row.resting && busySubagentParentIds.has(session.id)),
        );
      }
      return { isRunning, isFailed, isNeedsYou, isDone };
    };

    const addMember = (member: WorkGroupMember, tier: "active" | "snoozed" | "settled") => {
      const g = member.session.workGroup;
      if (!g) return;
      if (activeLeadIdSet.has(member.session.id)) return;
      if (member.nesting.excludedTopLevelIds.has(member.session.id)) return;
      if (groupedSessionIds.has(member.session.id)) return;
      groupedSessionIds.add(member.session.id);
      const key = workGroupKey(g);
      let bucket = groupsByKey.get(key);
      if (!bucket) {
        bucket = {
          canonicalKey: key,
          group: allWorkGroups.find((candidate) => workGroupKey(candidate) === key)
            ?? allWorkGroups.find((candidate) => sameWorkGroup(candidate, g))
            ?? g,
          groupIdSet: new Set<string>(),
          members: [],
          snoozedMembers: [],
          settledMembers: [],
          createdMs: null,
          latestMs: null,
        };
        groupsByKey.set(key, bucket);
      }
      bucket.groupIdSet.add(g.id);
      if (tier === "snoozed") bucket.snoozedMembers.push(member);
      else if (tier === "settled") bucket.settledMembers.push(member);
      else bucket.members.push(member);
      bucket.createdMs = maxFiniteMs(bucket.createdMs, member.startedAtMs);
      bucket.latestMs = maxFiniteMs(bucket.latestMs, member.lastActivityMs);
    };

    // A quiet chat goes in the group's quiet tail and shows no live status.
    const localFiling = (session: TerminalSessionSummary) => {
      const tier = quietTierOf(session.id);
      const status = tier === "active"
        ? classifyHeaderStatus(session, sessionStatusBucket(session), localEffectiveFilingBuckets.get(session.id))
        : { isRunning: false, isFailed: false, isNeedsYou: false, isDone: false };
      return { tier, status };
    };

    const collectLocalLanes = (lanesToScan: LaneSummary[]) => {
      for (const lane of lanesToScan) {
        const list = sessionsGroupedByLane?.get(lane.id) ?? [];
        const lanePrs = boundMachineLanePrs(prsByLaneId, lane.id);
        const primaryPr = selectPrimaryLanePr(lane, lanePrs);
        const machineMarker = markersByLaneId.get(lane.id) ?? null;
        const lanePinned = workPinnedLaneIdSet.has(lane.id);
        for (const session of list) {
          if (!session.workGroup) continue;
          const { tier, status } = localFiling(session);
          const startedAtMs = parseFiniteMs(session.startedAt);
          const lastActivityMs = parseFiniteMs(session.lastActivityAt) ?? startedAtMs;
          addMember({
            session,
            laneKey: `local:${lane.id}`,
            laneName: laneDisplayName(lane),
            laneAccent: lane.color ?? null,
            lanePinned,
            startedAtMs,
            lastActivityMs,
            lanePr: primaryPr,
            lanePrs,
            machineMarker,
            nesting: workNesting,
            markNesting: unfilteredNesting,
            ...status,
          }, tier);
        }
      }
    };

    const collectForeignRows = (rowsToScan: ForeignLaneEntry[]) => {
      for (const entry of rowsToScan) {
        const lane = entry.row.lane;
        const lanePrs = lanePrsForMachine(prsByLaneId, entry.row.machineId, lane.id);
        const primaryPr = selectPrimaryLanePr(lane, lanePrs);
        const machineMarker = markersByLaneId.get(entry.compositeLaneId) ?? null;
        const lanePinned = workPinnedLaneIdSet.has(entry.compositeLaneId);
        const foreignBuckets = entry.quiet.active.some((session) => Boolean(session.workGroup))
          ? filingBucketsForForeignSessions((foreignRowByCompositeId.get(entry.compositeLaneId) ?? entry.row).sessions)
          : null;
        const pushTier = (list: readonly TerminalSessionSummary[], tier: "active" | "snoozed" | "settled") => {
          for (const session of list) {
            if (!session.workGroup) continue;
            const status = tier === "active"
              ? classifyHeaderStatus(session, sessionStatusBucket(session), foreignBuckets?.get(session.id))
              : { isRunning: false, isFailed: false, isNeedsYou: false, isDone: false };
            const startedAtMs = parseFiniteMs(session.startedAt);
            const lastActivityMs = parseFiniteMs(session.lastActivityAt) ?? startedAtMs;
            addMember({
              session,
              laneKey: entry.compositeLaneId,
              laneName: laneDisplayName(lane),
              laneAccent: lane.color ?? null,
              lanePinned,
              startedAtMs,
              lastActivityMs,
              foreignRow: entry.row,
              lanePr: primaryPr,
              lanePrs,
              machineMarker,
              nesting: entry.nesting,
              markNesting: entry.fullNesting,
              ...status,
            }, tier);
          }
        };
        // Read `entry.quiet` directly (derived from `fullRow.sessions` with
        // `filesAsSettled`) so pinned+settled foreign chats and search-hidden
        // settled parents stay consistent with lane shelving.
        pushTier(entry.quiet.active, "active");
        pushTier(entry.quiet.snoozed, "snoozed");
        pushTier(entry.quiet.settled, "settled");
      }
    };

    // Collect all four lane tiers together — plus launching, orphan, and
    // archived local lanes — so a Workstream Group is NEVER fragmented across
    // Active, Working, Snoozed, Settled, or missing-lane sections. Partially
    // quiet groups keep their settled/snoozed chats inside an in-group quiet
    // tail; fully quiet groups move intact to the dominant quiet shelf.
    const collectMissingLaneGroups = (groups: readonly LaneGroup[]) => {
      for (const [laneId, list] of groups) {
        const fallbackLaneName = (list[0] ? sessionLaneDisplayName(list[0]).trim() : "") || laneId;
        const lanePinned = workPinnedLaneIdSet.has(laneId);
        for (const session of list) {
          if (!session.workGroup) continue;
          const { tier, status } = localFiling(session);
          const startedAtMs = parseFiniteMs(session.startedAt);
          const lastActivityMs = parseFiniteMs(session.lastActivityAt) ?? startedAtMs;
          addMember({
            session,
            // The key it keeps once the lane list has it.
            laneKey: `local:${laneId}`,
            laneName: sessionLaneDisplayName(session).trim() || fallbackLaneName,
            laneAccent: null,
            lanePinned,
            startedAtMs,
            lastActivityMs,
            lanePr: null,
            lanePrs: [],
            machineMarker: null,
            nesting: workNesting,
            markNesting: unfilteredNesting,
            ...status,
          }, tier);
        }
      }
    };
    collectLocalLanes(mainLanes);
    collectLocalLanes(workingShelfLanes);
    collectLocalLanes(snoozedShelfLanes);
    collectLocalLanes(settledShelfLanes);
    collectMissingLaneGroups(launchingLaneGroups);
    collectMissingLaneGroups(orphanLaneGroups);
    collectMissingLaneGroups(archivedLaneGroups);
    collectForeignRows(mainForeignRows);
    collectForeignRows(workingShelfForeignRows);
    collectForeignRows(snoozedShelfForeignRows);
    collectForeignRows(settledShelfForeignRows);

    if (groupsByKey.size === 0) return emptyWorkGroupBucketsRef.current;

    const sortMembers = (list: WorkGroupMember[]): WorkGroupMember[] =>
      list.sort((a, b) => compareWorkGroupMemberOrder(
        { id: a.session.id, pinned: a.session.pinned, startedAtMs: a.startedAtMs },
        { id: b.session.id, pinned: b.session.pinned, startedAtMs: b.startedAtMs },
      ));

    const allSorted: WorkGroupBucket[] = [...groupsByKey.values()]
      .map((entry) => {
        // Cluster and sort members deterministically BEFORE rendering so row
        // and cluster order never depends on whether a lane happens to be in
        // `mainLanes` vs `workingShelfLanes`, and matches `renderedSessionIds`.
        const laneClusters: WorkGroupLaneCluster[] = [];
        const byLaneKey = new Map<string, WorkGroupLaneCluster>();
        for (const member of entry.members) {
          let cluster = byLaneKey.get(member.laneKey);
          if (!cluster) {
            cluster = {
              laneKey: member.laneKey,
              laneName: member.laneName,
              laneAccent: member.laneAccent,
              lanePinned: member.lanePinned,
              createdMs: null,
              latestMs: null,
              items: [],
            };
            byLaneKey.set(member.laneKey, cluster);
            laneClusters.push(cluster);
          }
          cluster.lanePinned = cluster.lanePinned || member.lanePinned;
          cluster.createdMs = maxFiniteMs(cluster.createdMs, member.startedAtMs);
          cluster.latestMs = maxFiniteMs(cluster.latestMs, member.lastActivityMs);
          cluster.items.push(member);
        }
        const meta = unfilteredWorkGroupMeta.get(entry.canonicalKey);
        for (const cluster of laneClusters) {
          sortMembers(cluster.items);
          // The full roster's times, so a search that hides a lane's newest chat
          // does not move the lane.
          const times = meta?.liveLaneTimes.get(cluster.laneKey);
          if (times) {
            cluster.createdMs = times.createdMs;
            cluster.latestMs = times.latestMs;
          }
        }
        laneClusters.sort((a, b) => compareWorkGroupLaneClusterOrder(a, b, workLaneSortMode));

        const members = laneClusters.flatMap((cluster) => cluster.items);
        const snoozedMembers = sortMembers(entry.snoozedMembers);
        const settledMembers = sortMembers(entry.settledMembers);

        let workingCount = 0;
        let needsYouCount = 0;
        let failedCount = 0;
        let doneCount = 0;
        for (const m of members) {
          if (m.isNeedsYou) needsYouCount += 1;
          else if (m.isFailed) failedCount += 1;
          else if (m.isRunning) workingCount += 1;
          else if (m.isDone) doneCount += 1;
        }
        const hasPinnedLane = meta
          ? (meta.hasLive ? meta.hasPinnedLiveLane : meta.hasPinnedAnyLane)
          : (members.length > 0
              ? laneClusters.some((cluster) => cluster.lanePinned)
              : snoozedMembers.some((m) => m.lanePinned) || settledMembers.some((m) => m.lanePinned));
        const createdMs = meta ? meta.createdMs : entry.createdMs;
        const latestMs = meta ? meta.latestMs : entry.latestMs;
        return {
          canonicalKey: entry.canonicalKey,
          group: entry.group,
          groupIds: [...entry.groupIdSet],
          laneClusters,
          members,
          snoozedMembers,
          settledMembers,
          hasPinnedLane,
          createdMs,
          latestMs,
          allFoldedBusy: unfilteredWorkGroupFocus.foldsByGroupKey.get(entry.canonicalKey) === true,
          workingCount,
          needsYouCount,
          failedCount,
          doneCount,
        };
      })
      .sort((a, b) => compareWorkGroupOrder(
        {
          canonicalKey: a.canonicalKey,
          name: a.group.name,
          hasPinnedLane: a.hasPinnedLane,
          createdMs: a.createdMs,
          latestMs: a.latestMs,
        },
        {
          canonicalKey: b.canonicalKey,
          name: b.group.name,
          hasPinnedLane: b.hasPinnedLane,
          createdMs: b.createdMs,
          latestMs: b.latestMs,
        },
        workLaneSortMode,
      ));
    const activeListRaw: WorkGroupBucket[] = [];
    const workingList: WorkGroupBucket[] = [];
    const snoozedList: WorkGroupBucket[] = [];
    const settledList: WorkGroupBucket[] = [];
    const workingSessionIds = new Set<string>();
    for (const bucket of allSorted) {
      const meta = unfilteredWorkGroupMeta.get(bucket.canonicalKey);
      if (bucket.members.length > 0) {
        if (foldBusyLanesActive && bucket.allFoldedBusy) {
          workingList.push(bucket);
          for (const member of bucket.members) workingSessionIds.add(member.session.id);
        } else {
          activeListRaw.push(bucket);
        }
      } else if (bucket.snoozedMembers.length + bucket.settledMembers.length > 0) {
        // When a filter (such as Status = Settled or Snoozed, or a search)
        // matches only quiet members of a group that also has filtered-out live
        // chats, file the match under Settled/Snoozed — never under Working.
        const settledDominates =
          bucket.settledMembers.length > 0 && bucket.snoozedMembers.length === 0
            ? true
            : bucket.snoozedMembers.length > 0 && bucket.settledMembers.length === 0
              ? false
              : meta
                ? meta.settledCount > meta.snoozedCount
                : bucket.settledMembers.length > bucket.snoozedMembers.length;
        if (settledDominates) settledList.push(bucket);
        else snoozedList.push(bucket);
      }
    }
    const activeList = workGroupReturnState.returnedAtMs.size > 0
      ? floatReturnedLanes(
          activeListRaw.map((bucket) => ({ id: bucket.canonicalKey, bucket })),
          workGroupReturnState.returnedAtMs,
          (entry) => !entry.bucket.hasPinnedLane,
        ).map((entry) => entry.bucket)
      : activeListRaw;
    return { list: allSorted, activeList, workingList, snoozedList, settledList, groupedSessionIds, workingSessionIds };
  }, [
    allWorkGroups,
    archivedLaneGroups,
    busySubagentParentIds,
    filingBucketsForForeignSessions,
    foldBusyLanesActive,
    foreignRowByCompositeId,
    launchingLaneGroups,
    localEffectiveFilingBuckets,
    mainForeignRows,
    mainLanes,
    markersByLaneId,
    orphanLaneGroups,
    prsByLaneId,
    quietTierOf,
    sessionsGroupedByLane,
    settledShelfForeignRows,
    settledShelfLanes,
    snoozedShelfForeignRows,
    snoozedShelfLanes,
    stallNowMs,
    unfilteredNesting,
    unfilteredWorkGroupFocus.foldsByGroupKey,
    unfilteredWorkGroupFocus.waitingSessionIds,
    unfilteredWorkGroupMeta,
    workGroupReturnState.returnedAtMs,
    workLaneSortMode,
    workNesting,
    workPinnedLaneIdSet,
    workingShelfForeignRows,
    workingShelfLanes,
    activeLeadIdSet,
  ]);

  const excludedFromLaneLists = useMemo(() => {
    if (activeLeadIdSet.size === 0) return workGroupBuckets.groupedSessionIds;
    if (workGroupBuckets.groupedSessionIds.size === 0) return activeLeadIdSet;
    return new Set([...workGroupBuckets.groupedSessionIds, ...activeLeadIdSet]);
  }, [activeLeadIdSet, workGroupBuckets.groupedSessionIds]);

  // Ungrouped lanes exclude lanes whose visible top-level active sessions are
  // already shown inside the Leads shelf or a Workstream Group above.
  const filterUngroupedLaneItems = useCallback(
    (items: ReturnType<typeof buildLaneItems>) => {
      if (excludedFromLaneLists.size === 0) return items;
      return items.filter((item) => {
        if (item.kind === "local") {
          const list = sessionsGroupedByLane?.get(item.lane.id) ?? [];
          const handoffs = handoffJobsByLaneId.get(item.lane.id) ?? [];
          if (handoffs.length > 0) return true;
          return list.some(
            (s) => !workNesting.excludedTopLevelIds.has(s.id) && !excludedFromLaneLists.has(s.id),
          );
        }
        return item.entry.row.sessions.some(
          (s) => !item.entry.nesting.excludedTopLevelIds.has(s.id) && !excludedFromLaneLists.has(s.id),
        );
      });
    },
    [excludedFromLaneLists, handoffJobsByLaneId, sessionsGroupedByLane, workNesting.excludedTopLevelIds],
  );

  const ungroupedMainLaneItems = useMemo(
    () => filterUngroupedLaneItems(mainLaneItems),
    [filterUngroupedLaneItems, mainLaneItems],
  );

  const ungroupedWorkingLaneItems = useMemo(
    () => filterUngroupedLaneItems(buildLaneItems(workingShelfLanes, workingShelfForeignRows)),
    [buildLaneItems, filterUngroupedLaneItems, workingShelfForeignRows, workingShelfLanes],
  );

  const ungroupedSnoozedLaneItems = useMemo(
    () => filterUngroupedLaneItems(buildLaneItems(snoozedShelfLanes, snoozedShelfForeignRows)),
    [buildLaneItems, filterUngroupedLaneItems, snoozedShelfForeignRows, snoozedShelfLanes],
  );

  const ungroupedSettledLaneItems = useMemo(
    () => filterUngroupedLaneItems(buildLaneItems(settledShelfLanes, settledShelfForeignRows)),
    [buildLaneItems, filterUngroupedLaneItems, settledShelfForeignRows, settledShelfLanes],
  );

  // Memoize the four clustered/ordered lane lists once and reuse them in both
  // `renderedSessionIds` and `renderByLaneList` (4 passes instead of 8).
  const orderedMainClusterItems = useMemo(
    () => orderClusterItems(ungroupedMainLaneItems),
    [orderClusterItems, ungroupedMainLaneItems],
  );
  const orderedWorkingClusterItems = useMemo(
    () => orderClusterItems(ungroupedWorkingLaneItems),
    [orderClusterItems, ungroupedWorkingLaneItems],
  );
  const orderedSnoozedClusterItems = useMemo(
    () => orderClusterItems(ungroupedSnoozedLaneItems),
    [orderClusterItems, ungroupedSnoozedLaneItems],
  );
  const orderedSettledClusterItems = useMemo(
    () => orderClusterItems(ungroupedSettledLaneItems),
    [orderClusterItems, ungroupedSettledLaneItems],
  );

  // Discard explicit quiet-shelf expansion markers for Workstream Groups once
  // they wake back up with active work, mirroring `lane-open:` above.
  useEffect(() => {
    const activeGroupKeys = new Set<string>();
    for (const bucket of workGroupBuckets.activeList) activeGroupKeys.add(bucket.canonicalKey);
    for (const bucket of workGroupBuckets.workingList) activeGroupKeys.add(bucket.canonicalKey);
    for (const marker of workCollapsedSectionIds) {
      if (!marker.startsWith("work-group-open:")) continue;
      const key = marker.slice("work-group-open:".length);
      if (activeGroupKeys.has(key)) {
        toggleWorkSectionCollapsed(marker, { preserveDeeplink: true });
      }
    }
  }, [toggleWorkSectionCollapsed, workCollapsedSectionIds, workGroupBuckets.activeList, workGroupBuckets.workingList]);

  const focusQueueCount = useWorkFocusQueueReport({
    active: foldBusyLanesActive,
    localSessions: allSessions,
    localBuckets: focusQueueBuckets,
    localWorkingCount: runningFiltered.length,
    foreignRows: visibleForeignRows,
    foldedForeignLaneIds,
    filingBucketsFor: filingBucketsForForeignSessions,
    foreignNesting: unfilteredForeignNestingByCompositeId,
    seenAtBySessionId: workSeenAtBySessionId,
    busySubagentParentIds,
    excludedSessionIds: unfilteredWorkGroupFocus.foldedSessionIds,
    excludedFromUngroupedLaneIds: unfilteredOwnedOutsideLaneIds,
    unfoldedGroupSessionIds: unfilteredUnfoldedGroupOwnedIds,
    activeLeadSessionIds: unfilteredActiveLeadOwnedIds,
    nowMs: stallNowMs,
    onChange: onFocusQueueChange,
  });

  const renderedSessionIds = useMemo(() => {
    // Board first when it replaces the list wholesale: the ids downstream
    // consumers get (range selection, `onSelectSession`'s visible set) are then
    // the board's, since the list is not on screen at all.
    if (boardReplacesList && boardSessionIds) return boardSessionIds;
    if (isByLane) {
      const ids: string[] = [];
      const seen = new Set<string>();
      const pushIds = (list: readonly string[]) => {
        for (const id of list) {
          if (seen.has(id)) continue;
          seen.add(id);
          ids.push(id);
        }
      };
      const walkWorkGroups = (buckets: readonly WorkGroupBucket[]) => {
        for (const bucket of buckets) {
          if (isWorkGroupCollapsed(bucket.canonicalKey, bucket.group.id)) continue;
          for (const member of bucket.members) {
            pushIds(collectVisibleIdsFrom([member.session], member.nesting));
          }
          if (!isQuietTailCollapsed(`snoozed-open:work-group:${bucket.canonicalKey}`, bucket.members.length === 0)) {
            for (const member of bucket.snoozedMembers) {
              pushIds(collectVisibleIdsFrom([member.session], member.nesting));
            }
          }
          if (!isQuietTailCollapsed(`settled-open:work-group:${bucket.canonicalKey}`, bucket.members.length === 0)) {
            for (const member of bucket.settledMembers) {
              pushIds(collectVisibleIdsFrom([member.session], member.nesting));
            }
          }
        }
      };
      const walkQuietWorkGroups = (buckets: readonly WorkGroupBucket[]) => {
        for (const bucket of buckets) {
          if (!isQuietWorkGroupExpanded(bucket.canonicalKey)) continue;
          for (const member of [...bucket.snoozedMembers, ...bucket.settledMembers]) {
            pushIds(collectVisibleIdsFrom([member.session], member.nesting));
          }
        }
      };
      const laneVisibleIds = (laneId: string, list: TerminalSessionSummary[]): string[] => {
        const active = list.filter((session) => !quietIdSet.has(session.id));
        const out = collectVisibleIds(active);
        if (!isQuietTailCollapsed(`snoozed-open:${laneId}`)) {
          out.push(...collectVisibleIds(list.filter((session) => snoozedIdSet.has(session.id))));
        }
        if (!isQuietTailCollapsed(`settled-open:${laneId}`)) {
          out.push(...collectVisibleIds(list.filter((session) => settledIdSet.has(session.id))));
        }
        return out;
      };
      const walkLaneItem = (item: ClusterableLaneItem, shelf: WorkLaneShelf | null) => {
        if (item.kind === "local") {
          const lane = item.lane;
          const raw = sessionsGroupedByLane?.get(lane.id) ?? [];
          const list = excludedFromLaneLists.size > 0
            ? raw.filter((session) => !excludedFromLaneLists.has(session.id))
            : raw;
          if (list.length === 0) return;
          const deleteProgress = deleteProgressByLaneId[lane.id] ?? null;
          if (headerlessLaneIds.has(lane.id) && !deleteProgress) {
            pushIds(collectVisibleIds(list));
            return;
          }
          const visibleActive = list.filter(
            (session) => !workNesting.excludedTopLevelIds.has(session.id) && !quietIdSet.has(session.id),
          );
          const laneQuiet = isLaneQuiet(lane.id, visibleActive) && !workPinnedLaneIdSet.has(lane.id);
          if (isLaneSectionCollapsed(lane.id, laneQuiet)) return;
          if (isQuietLaneShelf(shelf)) {
            pushIds(collectVisibleIds(list));
            return;
          }
          pushIds(laneVisibleIds(lane.id, list));
          return;
        }
        const entry = item.entry;
        const { row, compositeLaneId, quiet, nesting } = entry;
        const foreignExcluded = nesting.excludedTopLevelIds;
        const visibleForeignSessions = row.sessions.filter(
          (session) => !foreignExcluded.has(session.id) && !excludedFromLaneLists.has(session.id),
        );
        if (visibleForeignSessions.length === 0) return;
        const deleteProgress = deleteProgressByLaneId[compositeLaneId] ?? null;
        if (headerlessLaneIds.has(compositeLaneId) && !deleteProgress) {
          pushIds(visibleForeignSessions.map((session) => session.id));
          return;
        }
        const active = quiet.active.filter(
          (session) => !foreignExcluded.has(session.id) && !excludedFromLaneLists.has(session.id),
        );
        const laneQuiet = isForeignLaneQuiet(entry, active);
        if (isLaneSectionCollapsed(compositeLaneId, laneQuiet)) return;
        if (isQuietLaneShelf(shelf)) {
          pushIds(visibleForeignSessions.map((session) => session.id));
          return;
        }
        pushIds(active.map((session) => session.id));
        if (!isQuietTailCollapsed(`snoozed-open:${compositeLaneId}`)) {
          const snoozed = quiet.snoozed.filter(
            (session) => !foreignExcluded.has(session.id) && !excludedFromLaneLists.has(session.id),
          );
          pushIds(snoozed.map((session) => session.id));
        }
        if (!isQuietTailCollapsed(`settled-open:${compositeLaneId}`)) {
          const settled = quiet.settled.filter(
            (session) => !foreignExcluded.has(session.id) && !excludedFromLaneLists.has(session.id),
          );
          pushIds(settled.map((session) => session.id));
        }
      };
      const walkMissingGroups = (groups: readonly LaneGroup[]) => {
        for (const [laneId, list] of groups) {
          if (isLaneSectionCollapsed(laneId, false)) continue;
          const ungrouped = excludedFromLaneLists.size > 0
            ? list.filter((session) => !excludedFromLaneLists.has(session.id))
            : list;
          if (ungrouped.length === 0) continue;
          pushIds(laneVisibleIds(laneId, ungrouped));
        }
      };
      // Walked in exact DOM render order — Leads shelf, active Workstream Groups,
      // launching lanes, ungrouped inbox lanes (local + foreign, clustered),
      // orphan/archived lanes, then the Working, Snoozed and Settled shelves —
      // so Shift-click range selection spans what is on screen.
      if (activeLeadShelfItems.length > 0) {
        pushIds(activeLeadShelfItems.map((item) => item.session.id));
      }
      walkWorkGroups(workGroupBuckets.activeList);
      walkMissingGroups(launchingLaneGroups);
      for (const clustered of orderedMainClusterItems) {
        walkLaneItem(clustered.item, null);
      }
      walkMissingGroups(orphanLaneGroups);
      walkMissingGroups(archivedLaneGroups);
      for (const shelf of ["working", "snoozed", "settled"] as const) {
        if (isShelfCollapsed(`lane-shelf:${shelf}`)) continue;
        if (shelf === "working") {
          walkWorkGroups(workGroupBuckets.workingList);
          for (const clustered of orderedWorkingClusterItems) {
            walkLaneItem(clustered.item, "working");
          }
        } else if (shelf === "snoozed") {
          walkQuietWorkGroups(workGroupBuckets.snoozedList);
          for (const clustered of orderedSnoozedClusterItems) {
            walkLaneItem(clustered.item, "snoozed");
          }
        } else if (shelf === "settled") {
          walkQuietWorkGroups(workGroupBuckets.settledList);
          for (const clustered of orderedSettledClusterItems) {
            walkLaneItem(clustered.item, "settled");
          }
        }
      }
      return ids;
    }
    const activeLeadIds = activeLeadShelfItems.map((item) => item.session.id);
    const pinnedIds = isRegularSectionCollapsed("status:pinned") ? [] : collectVisibleIds(flatLists.pinned);
    if (isByTime) {
      const ids: string[] = [...activeLeadIds, ...pinnedIds];
      if (!isRegularSectionCollapsed("time:today")) ids.push(...collectVisibleIds(timeBuckets.today));
      if (!isRegularSectionCollapsed("time:yesterday")) ids.push(...collectVisibleIds(timeBuckets.yesterday));
      if (!isRegularSectionCollapsed("time:older")) ids.push(...collectVisibleIds(timeBuckets.older));
      if (!isShelfCollapsed("status:snoozed")) ids.push(...collectVisibleIds(flatLists.snoozed));
      if (!isShelfCollapsed("status:settled")) ids.push(...collectVisibleIds(flatLists.settled));
      return ids;
    }
    const ids: string[] = [...activeLeadIds, ...pinnedIds];
    if (!isRegularSectionCollapsed("status:running")) ids.push(...collectVisibleIds(flatLists.running));
    if (!isRegularSectionCollapsed("status:awaiting")) ids.push(...collectVisibleIds(flatLists.awaiting));
    if (!isRegularSectionCollapsed("status:ended")) ids.push(...collectVisibleIds(flatLists.ended));
    if (!isShelfCollapsed("status:snoozed")) ids.push(...collectVisibleIds(flatLists.snoozed));
    if (!isShelfCollapsed("status:settled")) ids.push(...collectVisibleIds(flatLists.settled));
    return ids;
  }, [
    archivedLaneGroups,
    boardReplacesList,
    boardSessionIds,
    collectVisibleIds,
    collectVisibleIdsFrom,
    deleteProgressByLaneId,
    flatLists.awaiting,
    flatLists.ended,
    flatLists.pinned,
    flatLists.running,
    flatLists.settled,
    flatLists.snoozed,
    headerlessLaneIds,
    isByLane,
    isByTime,
    isForeignLaneQuiet,
    isLaneQuiet,
    isLaneSectionCollapsed,
    isQuietTailCollapsed,
    isQuietWorkGroupExpanded,
    isRegularSectionCollapsed,
    isShelfCollapsed,
    isWorkGroupCollapsed,
    launchingLaneGroups,
    orderedMainClusterItems,
    orderedSettledClusterItems,
    orderedSnoozedClusterItems,
    orderedWorkingClusterItems,
    orphanLaneGroups,
    quietIdSet,
    sessionsGroupedByLane,
    settledIdSet,
    snoozedIdSet,
    timeBuckets.older,
    timeBuckets.today,
    timeBuckets.yesterday,
    workGroupBuckets.activeList,
    workGroupBuckets.settledList,
    workGroupBuckets.snoozedList,
    workGroupBuckets.workingList,
    workNesting.excludedTopLevelIds,
    workPinnedLaneIdSet,
    activeLeadShelfItems,
    excludedFromLaneLists,
  ]);

  const assignWorkGroupTargets = useCallback(
    (sessionIds: readonly string[], targetGroup: SessionWorkGroup | null) => {
      const routable: Array<{ sessionId: string; binding: OpenProjectBinding | null }> = [];
      let blockedCount = 0;
      for (const sessionId of sessionIds) {
        const foreignRow = foreignRowBySessionId.get(sessionId);
        if (foreignRow && !foreignRow.binding) {
          blockedCount += 1;
          continue;
        }
        routable.push({
          sessionId,
          binding: foreignRow ? foreignRow.binding ?? null : (allSessionBindingsById.get(sessionId) ?? null),
        });
      }
      if (blockedCount > 0) {
        showToast({
          title: "Could not move chat",
          message: "That computer is currently unreachable.",
          tone: "error",
        });
      }
      if (routable.length === 0) return;
      void onAssignWorkGroupSessions(routable, targetGroup);
    },
    [allSessionBindingsById, foreignRowBySessionId, onAssignWorkGroupSessions],
  );

  const sessionLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessionsUnfiltered) {
      map.set(session.id, primarySessionLabel(session));
    }
    for (const row of foreignRows) {
      for (const session of row.sessions) {
        map.set(session.id, primarySessionLabel(session));
      }
    }
    return map;
  }, [allSessionsUnfiltered, foreignRows]);

  const openNewWorkGroupFromDrop = useCallback(
    (targetSessionIds: readonly string[], draggedSessionIds: readonly string[], suggestedName: string) => {
      const combinedIds = Array.from(new Set([...targetSessionIds, ...draggedSessionIds]));
      if (combinedIds.length < 2) return;
      const memberLabels = combinedIds.map((id) => sessionLabelById.get(id) ?? id);
      setPendingNewGroupDraft({
        sessionIds: combinedIds,
        memberLabels,
        suggestedName: suggestedName.trim(),
      });
    },
    [sessionLabelById],
  );

  const handleDropOnSessionCard = useCallback(
    (targetSession: TerminalSessionSummary, event: React.DragEvent) => {
      if (!hasWorkGroupDragMime(event.dataTransfer)) return;
      const payload = readWorkGroupDropPayload(event.dataTransfer) ?? getActiveWorkGroupDrag();
      setDragOverGroupId(null);
      setDragOverLaneKey(null);
      clearWorkGroupDrag();
      if (!payload || payload.sessionIds.length === 0) return;
      const targetGroupKey = targetSession.workGroup ? workGroupKey(targetSession.workGroup) : null;
      const kind = resolveWorkGroupDropKind(payload, [targetSession.id], targetGroupKey);
      if (!kind) return;
      if (kind === "add" && targetSession.workGroup) {
        const canonicalTargetGroup = allWorkGroups.find((g) => sameWorkGroup(g, targetSession.workGroup)) ?? targetSession.workGroup;
        assignWorkGroupTargets(payload.sessionIds, canonicalTargetGroup);
        return;
      }
      const targetLane = foreignRowBySessionId.get(targetSession.id)?.lane ?? laneById.get(targetSession.laneId) ?? null;
      const suggestedName = primarySessionLabel(targetSession) || (targetLane ? laneDisplayName(targetLane) : "");
      openNewWorkGroupFromDrop([targetSession.id], payload.sessionIds, suggestedName);
    },
    [allWorkGroups, assignWorkGroupTargets, foreignRowBySessionId, laneById, openNewWorkGroupFromDrop],
  );

  const handleDropOnWorkGroup = (event: React.DragEvent, targetGroup: SessionWorkGroup | null) => {
    if (!hasWorkGroupDragMime(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const payload = readWorkGroupDropPayload(event.dataTransfer) ?? getActiveWorkGroupDrag();
    setDragOverGroupId(null);
    setDragOverLaneKey(null);
    clearWorkGroupDrag();

    if (!payload || payload.sessionIds.length === 0) return;
    const targetGroupKey = targetGroup ? workGroupKey(targetGroup) : null;
    if ((payload.currentGroupId ?? null) === targetGroupKey) return;
    assignWorkGroupTargets(payload.sessionIds, targetGroup);
  };

  const renderGroupMemberCard = (member: WorkGroupMember, showLaneIdentity: boolean, compact?: boolean) => {
    const subs = member.markNesting.subagentsByParentId.get(member.session.id);
    const localLaneId = !member.foreignRow ? member.session.laneId : null;
    return renderCardCore(member.session, {
      foreignRow: member.foreignRow,
      showLaneIdentity,
      compact,
      lanePr: member.lanePr,
      lanePrs: member.lanePrs,
      onOpenLanePrs: localLaneId
        ? () => navigate(`/prs${buildPrsRouteSearch({
            activeTab: "normal",
            selectedPrId: null,
            selectedLaneId: localLaneId,
          })}`)
        : undefined,
      machineMarker: member.machineMarker,
      nesting: member.nesting,
      markNesting: member.markNesting,
      subagentMark: subs?.length || member.session.settledSubagentCount
        ? stableSubagentMark(
            member.session.id,
            nestedSubagentMark(subs ?? EMPTY_SESSIONS, foreignFilingNowMs, member.session.settledSubagentCount),
          )
        : null,
    });
  };

  const workGroupDropZoneProps = (
    canonicalKey: string,
    groupIds: readonly string[],
    group: SessionWorkGroup,
  ) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!hasWorkGroupDragMime(event.dataTransfer)) return;
      const activeDrag = getActiveWorkGroupDrag();
      if (activeDrag?.currentGroupId && (activeDrag.currentGroupId === canonicalKey || groupIds.includes(activeDrag.currentGroupId))) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (dragOverGroupId !== canonicalKey) setDragOverGroupId(canonicalKey);
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        if (dragOverGroupId === canonicalKey) setDragOverGroupId(null);
      }
    },
    onDrop: (event: React.DragEvent) => handleDropOnWorkGroup(event, group),
  });

  // A single lane or quiet tail can span many history pages. Keep the lane
  // header (and its whole-lane drag payload) intact and window the cards.
  const renderGroupMembers = (members: readonly WorkGroupMember[], quiet: boolean) => {
    const renderMember = (member: WorkGroupMember) => renderGroupMemberCard(member, quiet, quiet);
    if (!virtualizeSessionList || members.length <= SESSION_LIST_VIRTUAL_CHUNK_SIZE) {
      return members.map(renderMember);
    }
    const chunks: React.ReactNode[] = [];
    for (let start = 0; start < members.length; start += SESSION_LIST_VIRTUAL_CHUNK_SIZE) {
      const chunkIndex = start / SESSION_LIST_VIRTUAL_CHUNK_SIZE;
      const slice = members.slice(start, start + SESSION_LIST_VIRTUAL_CHUNK_SIZE);
      const ids = slice.map((member) => member.session.id);
      const defaultMounted = remainingInitialMountBudget > 0;
      if (defaultMounted) remainingInitialMountBudget -= ids.length;
      const containsFirst = !quiet && !firstChunkClaimed;
      if (containsFirst) firstChunkClaimed = true;
      chunks.push(
        <VirtualizedSessionChunk
          key={`group-members:${chunkIndex}`}
          sessionIds={ids}
          estimatedRowHeightPx={quiet ? 32 : undefined}
          forceMounted={containsFirst || ids.some((id) => id === selectedSessionId || Boolean(selectedSessionIds?.has(id)))}
          defaultMounted={defaultMounted}
          render={() => slice.map(renderMember)}
        />,
      );
    }
    return chunks;
  };

  const renderWorkGroups = (
    groups: readonly WorkGroupBucket[],
    testId = "work-stream-groups",
  ) => {
    if (groups.length === 0) return null;
    return (
      <div className="flex flex-col gap-3" data-testid={testId}>
        {groups.map(({ canonicalKey, group, groupIds, laneClusters, members, snoozedMembers, settledMembers, allFoldedBusy, workingCount, needsYouCount, failedCount, doneCount }) => {
          const collapsed = isWorkGroupCollapsed(canonicalKey, group.id);
          const groupAccent = resolveWorkGroupAccentColor(group.color);
          const isDragOver = dragOverGroupId === canonicalKey;
          const forceOpenQuietTails = members.length === 0;
          const headerCount = members.length > 0
            ? members.length
            : snoozedMembers.length + settledMembers.length;

          return (
            <div
              key={canonicalKey}
              data-testid={`work-group-${group.id}`}
              className={cn("flex flex-col gap-1 rounded-lg transition-colors", isDragOver && WORK_GROUP_DRAG_OVER_CLASS)}
              {...workGroupDropZoneProps(canonicalKey, groupIds, group)}
            >
              <button
                type="button"
                className="group/gh flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] font-semibold text-fg/90 transition-colors hover:bg-fg/[0.04]"
                aria-expanded={!collapsed}
                onClick={() => toggleWorkGroupCollapsed(canonicalKey, group.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setGroupContextMenu({
                    group,
                    x: event.clientX,
                    y: event.clientY,
                    activeCount: members.length,
                    settledCount: settledMembers.length,
                  });
                }}
              >
                {collapsed ? (
                  <CaretRight size={10} weight="bold" className="shrink-0 text-muted-fg/55" />
                ) : (
                  <CaretDown size={10} weight="bold" className="shrink-0 text-muted-fg/55" />
                )}
                <WorkGroupGlyph icon={group.icon} color={group.color} size={13} />
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                {isDragOver ? WORK_GROUP_MOVE_HERE_BADGE : collapsed ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-2 font-mono text-[10px] font-medium tabular-nums"
                    data-testid={`work-group-collapsed-status-${group.id}`}
                  >
                    {failedCount > 0 ? (
                      <span
                        className="inline-flex items-center gap-0.5 text-[var(--color-error)]"
                        title={`${failedCount} failed`}
                      >
                        <X size={9} weight="bold" aria-hidden />
                        {failedCount}
                      </span>
                    ) : null}
                    {needsYouCount > 0 ? (
                      <span
                        className="inline-flex items-center gap-1 text-[var(--color-warning)]"
                        title={`${needsYouCount} ${needsYouCount === 1 ? "needs" : "need"} you`}
                      >
                        <Circle size={6.5} weight="fill" aria-hidden />
                        {needsYouCount}
                      </span>
                    ) : null}
                    {workingCount > 0 ? (
                      <span
                        className="inline-flex items-center gap-0.5 text-[var(--color-info)]"
                        title={`${workingCount} working`}
                      >
                        <CircleDashed size={11} weight="bold" aria-hidden />
                        {workingCount}
                      </span>
                    ) : null}
                    {doneCount > 0 && (allFoldedBusy || workingCount > 0) ? (
                      <span className="inline-flex items-center text-muted-fg/75">
                        {doneCount} done
                      </span>
                    ) : null}
                  </span>
                ) : null}
                <span className="shrink-0 font-mono text-[10px] font-medium tabular-nums text-muted-fg/60">
                  {headerCount}
                </span>
              </button>

              {!collapsed ? (
                <div
                  data-indented=""
                  className="ml-2.5 flex flex-col gap-1 border-l pl-2"
                  style={{
                    borderColor: groupAccent
                      ? `color-mix(in srgb, ${groupAccent} 32%, transparent)`
                      : "color-mix(in srgb, var(--color-fg) 10%, transparent)",
                  }}
                >
                  {(() => {
                    const renderCluster = (cluster: (typeof laneClusters)[number]) => {
                      if (cluster.items.length === 1) {
                        return renderGroupMemberCard(cluster.items[0]!, true);
                      }
                      const railColor = resolveLaneAccentColor({ color: cluster.laneAccent }) ?? "var(--color-accent)";
                      const clusterDraggable = cluster.items.every(
                        (member) => !member.foreignRow || member.foreignRow.binding != null,
                      );
                      return (
                        <div
                          key={cluster.laneKey}
                          className="my-0.5 flex flex-col gap-0.5 rounded-lg bg-fg/[0.028] px-1 py-1 ring-1 ring-fg/[0.06]"
                          data-testid={`work-group-lane-rail-${cluster.laneKey}`}
                        >
                          <div
                            draggable={clusterDraggable}
                            onDragStart={clusterDraggable ? (event) => {
                              const sessionIds = cluster.items.map((m) => m.session.id);
                              const payload: WorkGroupLaneDragPayload = {
                                sessionIds,
                                currentGroupId: canonicalKey,
                              };
                              event.dataTransfer.setData(WORK_GROUP_LANE_DND_MIME, JSON.stringify(payload));
                              startWorkGroupDrag({ sessionIds, currentGroupId: canonicalKey });
                              event.dataTransfer.effectAllowed = "move";
                            } : undefined}
                            onDragEnd={clusterDraggable ? () => clearWorkGroupDrag() : undefined}
                            className={cn(
                              "flex items-center gap-1.5 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-fg/75",
                              clusterDraggable && "cursor-grab active:cursor-grabbing",
                            )}
                            title={clusterDraggable
                              ? `Drag to move all ${cluster.items.length} chats in ${cluster.laneName} to another group`
                              : cluster.laneName}
                          >
                            <LaneIcon size={11} weight="regular" style={{ color: railColor }} />
                            <span className="min-w-0 flex-1 truncate">{cluster.laneName}</span>
                          </div>
                          {renderGroupMembers(cluster.items, false)}
                        </div>
                      );
                    };

                    if (!virtualizeSessionList) {
                      return laneClusters.map(renderCluster);
                    }

                    // Apply the same chunked mounting as `renderCards` so large
                    // grouped rosters do not mount every off-screen SessionCard.
                    const chunks: React.ReactNode[] = [];
                    let pendingClusters: Array<(typeof laneClusters)[number]> = [];
                    let pendingIds: string[] = [];
                    let chunkIndex = 0;
                    const flushChunk = () => {
                      if (pendingClusters.length === 0) return;
                      const index = chunkIndex;
                      chunkIndex += 1;
                      const sliceClusters = pendingClusters;
                      const ids = pendingIds;
                      pendingClusters = [];
                      pendingIds = [];
                      const containsFirst = !firstChunkClaimed;
                      if (containsFirst) firstChunkClaimed = true;
                      const defaultMounted = remainingInitialMountBudget > 0;
                      if (defaultMounted) remainingInitialMountBudget -= ids.length;
                      const forceMounted =
                        containsFirst
                        || ids.some((id) => id === selectedSessionId || Boolean(selectedSessionIds?.has(id)));
                      chunks.push(
                        <VirtualizedSessionChunk
                          key={`group-chunk:${canonicalKey}:${index}`}
                          sessionIds={ids}
                          forceMounted={forceMounted}
                          defaultMounted={defaultMounted}
                          render={() => sliceClusters.map(renderCluster)}
                        />,
                      );
                    };
                    for (const cluster of laneClusters) {
                      if (cluster.items.length > SESSION_LIST_VIRTUAL_CHUNK_SIZE) {
                        flushChunk();
                        chunks.push(renderCluster(cluster));
                        continue;
                      }
                      const clusterIds = cluster.items.map((m) => m.session.id);
                      if (
                        pendingIds.length > 0
                        && pendingIds.length + clusterIds.length > SESSION_LIST_VIRTUAL_CHUNK_SIZE
                      ) {
                        flushChunk();
                      }
                      pendingClusters.push(cluster);
                      pendingIds.push(...clusterIds);
                      if (pendingIds.length >= SESSION_LIST_VIRTUAL_CHUNK_SIZE) {
                        flushChunk();
                      }
                    }
                    flushChunk();
                    return chunks;
                  })()}
                  {renderQuietTail(
                    `snoozed-open:work-group:${canonicalKey}`,
                    snoozedSectionIcon,
                    "snoozed",
                    snoozedMembers.length,
                    () => renderGroupMembers(snoozedMembers, true),
                    { forceOpen: forceOpenQuietTails },
                  )}
                  {renderQuietTail(
                    `settled-open:work-group:${canonicalKey}`,
                    settledSectionIcon,
                    "settled",
                    settledMembers.length,
                    () => renderGroupMembers(settledMembers, true),
                    { forceOpen: forceOpenQuietTails },
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  /**
   * Fully quiet Workstream Groups inside the Snoozed or Settled shelves.
   * Collapsed by default to one muted header row matching quiet lanes; expanding
   * shows compact flat rows directly (no redundant inner Settled/Snoozed tail).
   */
  const renderQuietWorkGroups = (
    groups: readonly WorkGroupBucket[],
    testId: string,
  ) => {
    if (groups.length === 0) return null;
    return (
      <div className={SHELF_BODY_STACK_CLASS} data-testid={testId}>
        {groups.map(({ canonicalKey, group, groupIds, snoozedMembers, settledMembers }) => {
          const expanded = isQuietWorkGroupExpanded(canonicalKey);
          const allQuiet = [...snoozedMembers, ...settledMembers];
          const isDragOver = dragOverGroupId === canonicalKey;
          return shelfRow(
            `work-group:${canonicalKey}`,
            expanded,
            <div
              data-testid={`work-group-quiet-${group.id}`}
              className={cn("flex flex-col gap-1 rounded-lg transition-colors", isDragOver && WORK_GROUP_DRAG_OVER_CLASS)}
              {...workGroupDropZoneProps(canonicalKey, groupIds, group)}
            >
              <button
                type="button"
                className="group/gh flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-fg/65 transition-colors hover:bg-fg/[0.03] hover:text-fg/85"
                aria-expanded={expanded}
                onClick={() => toggleQuietWorkGroupExpanded(canonicalKey)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setGroupContextMenu({
                    group,
                    x: event.clientX,
                    y: event.clientY,
                    activeCount: 0,
                    settledCount: settledMembers.length,
                  });
                }}
              >
                {expanded ? (
                  <CaretDown size={9} weight="bold" className="shrink-0 text-muted-fg/45" />
                ) : (
                  <CaretRight size={9} weight="bold" className="shrink-0 text-muted-fg/45" />
                )}
                <WorkGroupGlyph icon={group.icon} color={group.color} size={12} className="opacity-70" />
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                {isDragOver ? WORK_GROUP_MOVE_HERE_BADGE : null}
                <span className="shrink-0 font-mono text-[10px] font-medium tabular-nums text-muted-fg/45">
                  {allQuiet.length}
                </span>
              </button>
              {expanded ? (
                <div
                  data-indented=""
                  className={cn(ROW_STACK_CLASS, "ml-2.5 border-l border-fg/[0.08] pl-2")}
                >
                  {renderGroupMembers(allQuiet, true)}
                </div>
              ) : null}
            </div>,
          );
        })}
      </div>
    );
  };

  const effectiveSnoozedShelfCount = useMemo(() => {
    let count = shelfThreadCount(snoozedShelfLanes, snoozedShelfForeignRows, excludedFromLaneLists);
    for (const bucket of workGroupBuckets.snoozedList) {
      count += bucket.snoozedMembers.length + bucket.settledMembers.length;
    }
    return count;
  }, [
    excludedFromLaneLists,
    shelfThreadCount,
    snoozedShelfForeignRows,
    snoozedShelfLanes,
    workGroupBuckets.snoozedList,
  ]);

  const effectiveSettledShelfCount = useMemo(() => {
    let count = shelfThreadCount(settledShelfLanes, settledShelfForeignRows, excludedFromLaneLists);
    for (const bucket of workGroupBuckets.settledList) {
      count += bucket.snoozedMembers.length + bucket.settledMembers.length;
    }
    return count;
  }, [
    excludedFromLaneLists,
    settledShelfForeignRows,
    settledShelfLanes,
    shelfThreadCount,
    workGroupBuckets.settledList,
  ]);

  const effectiveWorkingShelfCount = useMemo(() => {
    let count = shelfThreadCount(workingShelfLanes, workingShelfForeignRows, excludedFromLaneLists);
    for (const bucket of workGroupBuckets.workingList) {
      count += bucket.members.length > 0
        ? bucket.members.length
        : bucket.snoozedMembers.length + bucket.settledMembers.length;
    }
    return count;
  }, [
    excludedFromLaneLists,
    shelfThreadCount,
    workGroupBuckets.workingList,
    workingShelfForeignRows,
    workingShelfLanes,
  ]);

  const effectiveWorkingShelfDoneCount = useMemo(() => {
    // The done suffix is only drawn while the Working shelf is collapsed.
    if (!workingShelfCollapsed) return 0;
    let count = 0;
    for (const bucket of workGroupBuckets.workingList) {
      count += bucket.doneCount;
    }
    for (const lane of workingShelfLanes) {
      const raw = sessionsGroupedByLane?.get(lane.id) ?? EMPTY_SESSIONS;
      const visible = excludedFromLaneLists.size > 0
        ? raw.filter((session) => !excludedFromLaneLists.has(session.id))
        : raw;
      if (visible.length === 0) continue;
      const fullRoster = unfilteredSessionsByLane.get(lane.id) ?? EMPTY_SESSIONS;
      const ownRoster = unfilteredOwnedOutsideLaneIds.size > 0
        ? filterRosterStable(fullRoster, (session) => !unfilteredOwnedOutsideLaneIds.has(session.id))
        : fullRoster;
      const laneWaiting = lanePrWaitingReason(boundMachineLanePrs(prsByLaneId, lane.id)) !== null;
      const nestedSessionIds = unfilteredNesting.excludedTopLevelIds;
      const laneRows = laneFocusRowsCached({
        sessions: ownRoster,
        filingBuckets: localEffectiveFilingBuckets,
        laneWaiting,
        seenAtBySessionId: workSeenAtBySessionId,
        nestedSessionIds,
        busySubagentParentIds,
        nowMs: stallNowMs,
      });
      count += countDoneAgentSessions({
        visibleSessions: visible,
        rosterSessions: ownRoster,
        filingBuckets: localEffectiveFilingBuckets,
        laneWaiting,
        seenAtBySessionId: workSeenAtBySessionId,
        nestedSessionIds,
        busySubagentParentIds,
        nowMs: stallNowMs,
        laneRows,
      });
    }
    for (const entry of workingShelfForeignRows) {
      const visible = excludedFromLaneLists.size > 0
        ? entry.row.sessions.filter((session) => !excludedFromLaneLists.has(session.id))
        : entry.row.sessions;
      if (visible.length === 0) continue;
      const fullRow = foreignRowByCompositeId.get(entry.compositeLaneId) ?? entry.row;
      const ownRoster = unfilteredOwnedOutsideLaneIds.size > 0
        ? filterRosterStable(fullRow.sessions, (session) => !unfilteredOwnedOutsideLaneIds.has(session.id))
        : fullRow.sessions;
      const filingBuckets = filingBucketsForForeignSessions(fullRow.sessions);
      const nestedSessionIds = entry.fullNesting.excludedTopLevelIds;
      const laneRows = laneFocusRowsCached({
        sessions: ownRoster,
        filingBuckets,
        laneWaiting: false,
        seenAtBySessionId: workSeenAtBySessionId,
        nestedSessionIds,
        busySubagentParentIds,
        nowMs: stallNowMs,
      });
      count += countDoneAgentSessions({
        visibleSessions: visible,
        rosterSessions: ownRoster,
        filingBuckets,
        laneWaiting: false,
        seenAtBySessionId: workSeenAtBySessionId,
        nestedSessionIds,
        busySubagentParentIds,
        nowMs: stallNowMs,
        laneRows,
      });
    }
    return count;
  }, [
    busySubagentParentIds,
    excludedFromLaneLists,
    filingBucketsForForeignSessions,
    foreignRowByCompositeId,
    localEffectiveFilingBuckets,
    prsByLaneId,
    sessionsGroupedByLane,
    stallNowMs,
    unfilteredNesting.excludedTopLevelIds,
    unfilteredOwnedOutsideLaneIds,
    unfilteredSessionsByLane,
    workGroupBuckets.workingList,
    workSeenAtBySessionId,
    workingShelfCollapsed,
    workingShelfForeignRows,
    workingShelfLanes,
  ]);

  const renderByLaneList = () => (
    // `pb-2` matches the status/time stacks: the quiet zone closes this column,
    // so any extra bottom padding reads as dead space under the last shelf row
    // rather than as the deliberate breathing room above the footer rule.
    <div className={cn(GROUP_STACK_CLASS, SESSION_LIST_BLEED_CLASS, "px-1 pb-2")}>
      {renderWorkGroups(workGroupBuckets.activeList)}
      {/* Lanes a new-lane launch is still setting up. The brain has reserved
          the lane but the lane list does not have it yet, so the group is
          named from the launch; it is a lane in the making, not an orphan.
          Sits where a brand-new lane lands once real (newest first). */}
      {launchingLaneGroups.map(([laneId, list]) => {
        const ungrouped = list.filter((session) => !excludedFromLaneLists.has(session.id));
        const visibleCount = countUnexcluded(ungrouped, workNesting.excludedTopLevelIds);
        if (visibleCount === 0) return null;
        const collapsed = isLaneSectionCollapsed(laneId, false);
        return (
          <StickyGroupHeader
            key={laneId}
            sectionId={laneId}
            icon={<LaneIcon size={12} weight="regular" className="h-3.5 w-3.5 shrink-0 text-muted-fg/55" />}
            label={(ungrouped[0] ? sessionLaneDisplayName(ungrouped[0]).trim() : "") || laneId}
            variant="lane"
            count={visibleCount}
            collapsed={collapsed}
            onToggleCollapsed={() => toggleLaneSectionCollapsed(laneId, false)}
          >
            {collapsed ? null : renderLaneSessionLists(laneId, ungrouped)}
          </StickyGroupHeader>
        );
      })}
      <div
        className={cn(
          GROUP_STACK_CLASS,
          "rounded-lg transition-colors",
          dragOverGroupId === UNGROUPED_WORK_GROUP_KEY && "bg-fg/[0.04] ring-1 ring-dashed ring-fg/20",
        )}
        onDragOver={(event) => {
          const activeDrag = getActiveWorkGroupDrag();
          if (!activeDrag?.currentGroupId) return;
          if (!hasWorkGroupDragMime(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          if (dragOverGroupId !== UNGROUPED_WORK_GROUP_KEY) setDragOverGroupId(UNGROUPED_WORK_GROUP_KEY);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            if (dragOverGroupId === UNGROUPED_WORK_GROUP_KEY) setDragOverGroupId(null);
          }
        }}
        onDrop={(event) => handleDropOnWorkGroup(event, null)}
      >
        <WorkUngroupDropHint highlighted={dragOverGroupId === UNGROUPED_WORK_GROUP_KEY} />
        {renderSharedBranchClusters(
          renderClusterItems(orderedMainClusterItems, excludedFromLaneLists),
          GROUP_STACK_CLASS,
        )}
      </div>
      {orphanLaneGroups.map(([laneId, list]) => {
        const ungrouped = list.filter((session) => !excludedFromLaneLists.has(session.id));
        const visibleCount = countUnexcluded(ungrouped, workNesting.excludedTopLevelIds);
        const laneHandoffJobs = handoffJobsByLaneId.get(laneId) ?? [];
        if (visibleCount + laneHandoffJobs.length === 0) return null;
        const collapsed = isLaneSectionCollapsed(laneId, false);
        const laneSample = ungrouped[0] ?? list[0];
        const trimmedLaneName = laneSample ? sessionLaneDisplayName(laneSample).trim() : "";
        const label = trimmedLaneName.length > 0 ? trimmedLaneName : laneHandoffJobs[0]?.laneName ?? laneId;
        const canRefreshRecords = Boolean(onRefreshOrphanSessions);
        return (
          <StickyGroupHeader
            key={laneId}
            sectionId={`orphan:${laneId}`}
            icon={<WarningCircle size={12} weight="regular" className="h-3.5 w-3.5 shrink-0 text-muted-fg/55" />}
            label={`Orphaned sessions: ${label}`}
            count={visibleCount + laneHandoffJobs.length}
            collapsed={collapsed}
            heading
            headerAction={(
              <SmartTooltip
                forceEnabled
                content={{
                  label: "Refresh lane and session records",
                  description: "Reconcile this group with its owning runtime. Nothing is deleted.",
                }}
              >
                <button
                  type="button"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
                  aria-label={`Refresh lane and session records for ${label}`}
                  disabled={!canRefreshRecords}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRefreshOrphanSessions?.();
                  }}
                >
                  <ArrowClockwise size={12} aria-hidden />
                </button>
              </SmartTooltip>
            )}
            onToggleCollapsed={() => toggleLaneSectionCollapsed(laneId, false)}
          >
            {collapsed ? null : (
              <>
                <div
                  className="mx-1.5 mb-1.5 border-l border-fg/[0.08] px-2 py-1 text-[10px] leading-relaxed text-muted-fg/65"
                  data-testid="orphan-session-explanation"
                >
                  The lane record is missing from the latest runtime snapshot. Refresh to reconcile this group with its
                  owning machine. {BRAND.NAME} will not delete sessions, Git branches, worktrees, commits, or pull requests.
                </div>
                {renderHandoffCards(laneHandoffJobs)}
                {renderLaneSessionLists(laneId, ungrouped)}
              </>
            )}
          </StickyGroupHeader>
        );
      })}
      {/* Archiving a lane archives its sessions, so this block only holds a
          chat restored on its own from the Archive while its lane stays
          archived (or one a peer on an older ADE left behind). */}
      {archivedLaneGroups.map(([laneId, list]) => {
        const ungrouped = list.filter((session) => !excludedFromLaneLists.has(session.id));
        const visibleCount = countUnexcluded(ungrouped, workNesting.excludedTopLevelIds);
        const laneHandoffJobs = handoffJobsByLaneId.get(laneId) ?? [];
        if (visibleCount + laneHandoffJobs.length === 0) return null;
        const collapsed = isLaneSectionCollapsed(laneId, false);
        const laneSample = ungrouped[0] ?? list[0];
        const trimmedLaneName = laneSample ? sessionLaneDisplayName(laneSample).trim() : "";
        const label = trimmedLaneName.length > 0 ? trimmedLaneName : laneHandoffJobs[0]?.laneName ?? laneId;
        return (
          <StickyGroupHeader
            key={laneId}
            sectionId={`archived:${laneId}`}
            icon={<Archive size={12} weight="regular" className="h-3.5 w-3.5 shrink-0 text-muted-fg/55" />}
            label={`Archived lane: ${label}`}
            count={visibleCount + laneHandoffJobs.length}
            collapsed={collapsed}
            heading
            onToggleCollapsed={() => toggleLaneSectionCollapsed(laneId, false)}
          >
            {collapsed ? null : (
              <>
                <div
                  className="mx-1.5 mb-1.5 border-l border-fg/[0.08] px-2 py-1 text-[10px] leading-relaxed text-muted-fg/65"
                  data-testid="archived-lane-explanation"
                >
                  This lane is archived, but these chats are not. Restore the lane under Settings › Deleted &amp;
                  Archived, or archive the chats.
                </div>
                {renderHandoffCards(laneHandoffJobs)}
                {renderLaneSessionLists(laneId, ungrouped)}
              </>
            )}
          </StickyGroupHeader>
        );
      })}
      {handoffOnlyMissingLaneGroups.map(([laneId, jobs]) => {
        const collapsed = isLaneSectionCollapsed(laneId, false);
        const label = jobs[0]?.laneName ?? laneId;
        return (
          <StickyGroupHeader
            key={laneId}
            sectionId={laneId}
            icon={<LaneIcon size={12} weight="regular" className="h-3.5 w-3.5 shrink-0 text-muted-fg/55" />}
            label={label}
            variant="lane"
            count={jobs.length}
            collapsed={collapsed}
            onToggleCollapsed={() => toggleLaneSectionCollapsed(laneId, false)}
          >
            {collapsed ? null : renderHandoffCards(jobs)}
          </StickyGroupHeader>
        );
      })}
      {/* The shelves close the column inside the quiet zone's single heavier
          rule: Working first (live, so it keeps its colour), then
          hidden-for-now above done. A demoted lane keeps its group — a quiet
          header, or none at all for a singleton — so it is filed, not
          flattened; only its BODY goes flat, because the shelf above it has
          already said what tier every row in it is in. */}
      {renderQuietZone(
        effectiveWorkingShelfCount + effectiveSnoozedShelfCount + effectiveSettledShelfCount > 0,
        (() => {
          const snoozedShelfCollapsed = isShelfCollapsed("lane-shelf:snoozed");
          const settledShelfCollapsed = isShelfCollapsed("lane-shelf:settled");
          return (
            <>
              <StickyGroupHeader
                sectionId="lane-shelf:working"
                icon={<CircleDashed size={12} weight="bold" aria-hidden className="shrink-0 text-[var(--color-info)]" />}
                label="Working"
                tone="working"
                heading
                count={effectiveWorkingShelfCount}
                countSuffix={effectiveWorkingShelfDoneCount > 0 ? ` · ${effectiveWorkingShelfDoneCount} done` : ""}
                // Collapsed unless explicitly opened (or transiently expanded
                // during an active filter): the point is to stop
                // looking at busy lanes until they need you.
                collapsed={workingShelfCollapsed}
                onToggleCollapsed={() => toggleShelfCollapsed("lane-shelf:working")}
              >
                {workingShelfCollapsed ? null : (
                  <div className={GROUP_STACK_CLASS} data-testid="shelf-body-working">
                    {renderWorkGroups(workGroupBuckets.workingList, "work-stream-groups-working")}
                    {renderSharedBranchClusters(
                      renderClusterItems(orderedWorkingClusterItems, excludedFromLaneLists),
                      GROUP_STACK_CLASS,
                    )}
                  </div>
                )}
              </StickyGroupHeader>
              <StickyGroupHeader
                sectionId="lane-shelf:snoozed"
                icon={snoozedSectionIcon}
                label="Snoozed"
                variant="quiet-shelf"
                tone="snoozed"
                heading
                count={effectiveSnoozedShelfCount}
                // Collapsed unless explicitly opened — see `quietShelfOpenMarker`.
                collapsed={snoozedShelfCollapsed}
                onToggleCollapsed={() => toggleShelfCollapsed("lane-shelf:snoozed")}
              >
                {/* Row rhythm, not group rhythm — see `SHELF_BODY_STACK_CLASS`;
                    a collapsed shelved lane is a one-line row and only an
                    expanded one earns the group gap. Same-branch lanes still
                    sit together; otherwise local still reads before foreign. */}
                {snoozedShelfCollapsed ? null : (
                  <div className={SHELF_BODY_STACK_CLASS} data-testid="shelf-body-snoozed">
                    {renderQuietWorkGroups(workGroupBuckets.snoozedList, "work-stream-groups-snoozed")}
                    {renderSharedBranchClusters(
                      clusteredShelfItems(orderedSnoozedClusterItems, excludedFromLaneLists),
                      SHELF_BODY_STACK_CLASS,
                    )}
                  </div>
                )}
              </StickyGroupHeader>
              <StickyGroupHeader
                sectionId="lane-shelf:settled"
                icon={settledSectionIcon}
                label="Settled"
                variant="quiet-shelf"
                tone="settled"
                heading
                count={effectiveSettledShelfCount}
                collapsed={settledShelfCollapsed}
                onToggleCollapsed={() => toggleShelfCollapsed("lane-shelf:settled")}
              >
                {settledShelfCollapsed ? null : (
                  <div className={SHELF_BODY_STACK_CLASS} data-testid="shelf-body-settled">
                    {renderQuietWorkGroups(workGroupBuckets.settledList, "work-stream-groups-settled")}
                    {renderSharedBranchClusters(
                      clusteredShelfItems(orderedSettledClusterItems, excludedFromLaneLists),
                      SHELF_BODY_STACK_CLASS,
                    )}
                  </div>
                )}
              </StickyGroupHeader>
            </>
          );
        })(),
      )}
    </div>
  );

  const renderByTimeList = () => {
    const todayCollapsed = isRegularSectionCollapsed("time:today");
    const yesterdayCollapsed = isRegularSectionCollapsed("time:yesterday");
    const olderCollapsed = isRegularSectionCollapsed("time:older");
    return (
      <div className={cn(GROUP_STACK_CLASS, SESSION_LIST_BLEED_CLASS, "px-1 pb-2")}>
        {renderPinnedStatusSection()}
        <StickyGroupHeader
          sectionId="time:today"
          icon={null}
          label="Today"
          count={timeBuckets.today.length + handoffTimeBuckets.today.length}
          collapsed={todayCollapsed}
          onToggleCollapsed={() => toggleRegularSectionCollapsed("time:today")}
        >
          {todayCollapsed ? null : (
            <>
              {renderHandoffCards(handoffTimeBuckets.today)}
              {renderCards(timeBuckets.today)}
            </>
          )}
        </StickyGroupHeader>
        <StickyGroupHeader
          sectionId="time:yesterday"
          icon={null}
          label="Yesterday"
          count={timeBuckets.yesterday.length + handoffTimeBuckets.yesterday.length}
          collapsed={yesterdayCollapsed}
          onToggleCollapsed={() => toggleRegularSectionCollapsed("time:yesterday")}
        >
          {yesterdayCollapsed ? null : (
            <>
              {renderHandoffCards(handoffTimeBuckets.yesterday)}
              {renderCards(timeBuckets.yesterday)}
            </>
          )}
        </StickyGroupHeader>
        <StickyGroupHeader
          sectionId="time:older"
          icon={null}
          label="Older"
          count={timeBuckets.older.length + handoffTimeBuckets.older.length}
          collapsed={olderCollapsed}
          onToggleCollapsed={() => toggleRegularSectionCollapsed("time:older")}
        >
          {olderCollapsed ? null : (
            <>
              {renderHandoffCards(handoffTimeBuckets.older)}
              {renderCards(timeBuckets.older)}
            </>
          )}
        </StickyGroupHeader>
        {renderQuietZone(flatLists.snoozed.length + flatLists.settled.length > 0, (
          <>
            {renderSnoozedStatusSection()}
            {renderSettledStatusSection()}
          </>
        ))}
      </div>
    );
  };

  const boardCardContextFor = useCallback(
    (session: TerminalSessionSummary) => {
      const foreignRow = boardUnion.sessionRow.get(session.id);
      const lane = foreignRow?.lane ?? laneById.get(session.laneId) ?? null;
      const lanePrs = lane
        ? (foreignRow
            ? lanePrsForMachine(prsByLaneId, foreignRow.machineId, lane.id)
            : boundMachineLanePrs(prsByLaneId, lane.id))
        : NO_LANE_PRS;
      const primaryPr = lane ? selectPrimaryLanePr(lane, lanePrs) : null;
      const subs = workNesting.subagentsByParentId.get(session.id);
      const nestedSubagents = buildNestedSubagentBriefItems(subs);
      const bucket = sessionStatusBucket(session);
      return {
        lane,
        primaryPr,
        machineName: foreignRow?.machineName ?? null,
        hasActiveWork:
          bucket === "running"
          || busySubagentParentIds.has(session.id)
          || Boolean(session.activePrWatch),
        nestedSubagents,
      };
    },
    [
      boardUnion.sessionRow,
      busySubagentParentIds,
      laneById,
      prsByLaneId,
      workNesting.subagentsByParentId,
    ],
  );

  const handleBoardAssignWorkGroup = useCallback(
    (session: TerminalSessionSummary, targetGroup: SessionWorkGroup | null) => {
      assignWorkGroupTargets([session.id], targetGroup);
    },
    [assignWorkGroupTargets],
  );

  const handleBoardSelectSession = useCallback(
    (session: TerminalSessionSummary, event: React.MouseEvent | React.KeyboardEvent) => {
      const foreignRow = boardUnion.sessionRow.get(session.id);
      const visibleIds = boardSessionIds ?? renderedSessionIds;
      const mouseEvent = "button" in event ? event : undefined;
      if (!foreignRow) {
        onSelectSession(session.id, mouseEvent, visibleIds);
        return;
      }
      if (isChatToolType(session.toolType) || isSavedTerminalSession(session)) {
        onSelectSession(session.id, mouseEvent, visibleIds, foreignRow.binding);
        return;
      }
      if (foreignRow.binding && onSelectForeignRuntimeSession) {
        onSelectForeignRuntimeSession(session, foreignRow.binding, mouseEvent, visibleIds);
      }
    },
    [
      boardSessionIds,
      boardUnion.sessionRow,
      onSelectForeignRuntimeSession,
      onSelectSession,
      renderedSessionIds,
    ],
  );

  const handleBoardContextMenuSession = useCallback(
    (session: TerminalSessionSummary, event: React.MouseEvent) => {
      event.preventDefault();
      const foreignRow = boardUnion.sessionRow.get(session.id);
      const lane = foreignRow?.lane ?? laneById.get(session.laneId) ?? null;
      const openIn = resolveOpenInTarget({
        worktreePath: lane?.worktreePath,
        binding: foreignRow?.binding ?? projectBinding,
      });
      onContextMenu(
        session,
        event,
        foreignRow?.binding,
        foreignRow?.machineName,
        foreignRow && cloudMachineKeyAtRest(foreignRow.binding) ? foreignSingletonLaneActions(foreignRow) : null,
        openIn ?? null,
        lane?.laneType,
        boardUnion.waitingReasons.get(session.id) ?? null,
        null,
        foreignRow?.machineId ?? null,
      );
    },
    [boardUnion.sessionRow, boardUnion.waitingReasons, laneById, onContextMenu, projectBinding],
  );

  const boardElement = isBoard && boardUnion.buckets ? (
    <WorkKanbanBoard
      buckets={boardUnion.buckets}
      waitingReasons={boardUnion.waitingReasons}
      onMoveSession={handleBoardMove}
      pulsingSessionIds={boardMovePulses}
      selectedSessionId={selectedSessionId}
      selectedSessionIds={selectedSessionIds}
      workGroups={allWorkGroups}
      cardContextFor={boardCardContextFor}
      onSelectSession={handleBoardSelectSession}
      onContextMenuSession={handleBoardContextMenuSession}
      onAssignWorkGroup={handleBoardAssignWorkGroup}
      onEditWorkGroup={(group) => setEditingWorkGroup(group)}
      onSettleSessions={(sessions) => {
        void settleSessions(sessions);
      }}
    />
  ) : null;

  return (
    <SessionListProjectContext.Provider value={sessionListProjectContext}>
    <div
      className="relative flex h-full flex-col overflow-hidden"
      style={{ background: "var(--work-session-sidebar-bg, var(--work-sidebar-bg))" }}
    >
      {/* Compact toolbar */}
      <div className="ade-session-list-toolbar shrink-0 border-b border-fg/[0.06]">
        {/* Three borderless controls and no rule beneath them. The strip used to
            spend four boundaries — input, funnel, outlined button, divider —
            before the first chat, which left hover nothing to say. */}
        <div
          className="ade-session-list-toolbar-row flex h-8 min-w-0 items-center gap-1 overflow-hidden px-2"
          data-testid="work-session-list-header"
        >
          <SmartTooltip
            content={{
              label: "Search",
              description: "Open the command palette to search chats, lanes, files, and commands.",
              shortcut: commandPaletteShortcut ?? undefined,
            }}
            wrapperClassName="ade-session-list-toolbar-search min-w-0 flex-1"
            wrapperStyle={{ display: "flex" }}
          >
            <button
              type="button"
              className={cn(SIDEBAR_BARE_BUTTON_CLASS, "h-6 min-w-0 flex-1 px-1 text-[10px]")}
              onClick={openCommandPalette}
              aria-label="Search chats and commands"
              data-testid="work-sidebar-search"
              data-onboarding-anchor="search"
            >
              <MagnifyingGlass size={12} aria-hidden />
              <span className="ade-session-list-toolbar-search-label min-w-0 flex-1 truncate text-left">Search</span>
              <span className="flex-1" aria-hidden />
              {commandPaletteShortcut && !focusPagerShown ? (
                <kbd className="shrink-0 rounded-sm bg-fg/[0.05] px-1 py-px text-[9px] font-medium text-muted-fg/60">
                  {commandPaletteShortcut}
                </kbd>
              ) : null}
            </button>
          </SmartTooltip>
          {/* Focus, then List ↔ board, then the funnel. Focus folds busy
              lanes; its right half (shown only while Focus is on) swaps the
              work area for the Focus grid, so the bar itself says the grid
              belongs to Focus. Board has its own Working column, so Focus has
              nothing to fold there and dims. */}
          {setWorkFoldBusyLanes ? (
            <WorkFocusPill
              on={foldBusyLanesActive}
              grid={workFocusGrid}
              disabled={isBoard}
              focusCount={focusQueueCount}
              onToggle={() => setWorkFoldBusyLanes(!foldBusyLanesActive)}
              onToggleGrid={setWorkFocusGrid ? () => setWorkFocusGrid(!workFocusGrid) : undefined}
            />
          ) : null}
          {focusPager && focusPagerShown ? <WorkFocusToolbarPager model={focusPager} /> : null}
          {/* The Focus grid has no board, so its pager takes this slot. Leave
              the grid with the pill's grid half. */}
          {boardAvailable && setWorkViewMode && !(workFocusGrid && foldBusyLanesActive) ? (
            <div
              className="ade-work-segmented shrink-0"
              role="group"
              aria-label="Session view"
              data-testid="work-view-mode-toggle"
            >
              {([
                { mode: "list" as const, label: "List", Icon: ListBullets, description: "One scrolling list." },
                { mode: "board" as const, label: "Board", Icon: Kanban, description: "Columns by status." },
              ]).map(({ mode, label, Icon, description }) => (
                <SmartTooltip key={mode} content={{ label, description }}>
                  <button
                    type="button"
                    className="ade-work-segmented-item"
                    data-active={workViewMode === mode ? "true" : undefined}
                    aria-pressed={workViewMode === mode}
                    aria-label={`${label} view`}
                    data-testid={`work-view-mode-${mode}`}
                    onClick={() => {
                      if (mode === "board" && workFocusGrid) setWorkFocusGrid?.(false);
                      setWorkViewMode(mode);
                    }}
                  >
                    <Icon size={12} weight={workViewMode === mode ? "fill" : "regular"} aria-hidden />
                  </button>
                </SmartTooltip>
              ))}
            </div>
          ) : null}
          <SmartTooltip
            content={{
              label: "Filters",
              description: activeFilterCount > 0
                ? `${activeFilterCount} filter${activeFilterCount === 1 ? "" : "s"} on. Some chats are hidden.`
                : "Group, sort and filter the list.",
            }}
          >
            <button
              type="button"
              className={cn(
                SIDEBAR_BARE_BUTTON_CLASS,
                "ade-session-list-toolbar-filter relative h-6 shrink-0 justify-center",
                activeFilterCount > 0 ? "gap-1 px-1.5" : "w-6",
                WORK_FILTER_FOCUS_CLASS,
                (filterOpen || activeFilterCount > 0) && "bg-fg/[0.04] text-fg",
              )}
              onClick={() => setFilterOpen(!filterOpen)}
              aria-expanded={filterOpen}
              aria-label={activeFilterCount > 0 ? `Filters, ${activeFilterCount} on` : "Filters"}
              data-tour="work.laneFilter"
            >
              <Funnel size={13} weight={filterOpen || activeFilterCount > 0 ? "fill" : "regular"} />
              {activeFilterCount > 0 ? (
                <span
                  data-testid="work-lane-filter-active-indicator"
                  className="text-[10px] font-semibold tabular-nums text-[var(--color-accent)]"
                >
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
          </SmartTooltip>
          <SmartTooltip content={{ label: "New chat", description: "Start a new AI chat session." }}>
            <button
              type="button"
              className={cn(
                SIDEBAR_BARE_BUTTON_CLASS,
                "ade-session-list-toolbar-new-chat h-6 w-6 shrink-0 justify-center",
              )}
              onClick={() => {
                // When History holds the sidebar, bring Work back first.
                showHeldPage?.();
                // The board and the Focus grid own the main area, so a draft
                // opened in place has nowhere to draw. Leave them first.
                // As ⌘⇧N does: the new prompt box takes the keyboard as soon as
                // it mounts, however the button was pressed.
                openDraftAndFocusWorkInput(() => {
                  if (isBoard) setWorkViewMode?.("list");
                  if (workFocusGrid) setWorkFocusGrid?.(false);
                  onShowDraftKind("chat");
                });
              }}
              aria-label="Start a new chat"
              data-tour="work.newSession"
              data-onboarding-anchor="new-chat"
            >
              <NotePencil size={13} weight="regular" />
            </button>
          </SmartTooltip>
        </div>

        {filterOpen ? (
          <WorkFilterPanel
            organization={sessionListOrganization}
            onOrganizationChange={setSessionListOrganization}
            sortMode={setWorkLaneSortMode && isByLane ? workLaneSortMode : undefined}
            sortModes={WORK_LANE_SORT_MODES}
            sortLabels={WORK_LANE_SORT_LABELS}
            onSortModeChange={setWorkLaneSortMode}
            filters={workSessionFilters}
            onFiltersChange={setWorkSessionFilters}
            machines={machineFilterOptions}
            workGroups={allWorkGroups}
            lanes={orderedLanes}
            laneId={filterLaneId}
            onLaneIdChange={setFilterLaneId}
            onClearAll={() => {
              setWorkSessionFilters?.(EMPTY_WORK_SESSION_FILTERS);
              setFilterLaneId("all");
            }}
          />
        ) : null}

        {selectedCount > 0 ? (
          <div
            className="mx-2 mt-1.5 mb-1.5 flex min-h-8 flex-wrap items-center gap-0.5 border-t border-fg/[0.06] px-1 py-0.5"
            data-testid="work-session-selection-toolbar"
          >
            <span className="min-w-0 flex-1 truncate px-1 text-[10px] font-medium tabular-nums text-muted-fg/70">
              {selectedCount} selected
            </span>
            {selectedRunningCount > 0 ? (
              <SmartTooltip content={{ label: "Stop runtimes", description: "Terminate selected running CLI and shell processes." }}>
                <button
                  type="button"
                  className={BULK_ACTION_BUTTON_CLASS}
                  onClick={onBulkClose}
                >
                  <Square size={10} />
                  Stop {selectedRunningCount}
                </button>
              </SmartTooltip>
            ) : null}
            {selectedSettleCount > 0 ? (
              <SmartTooltip content={{ label: "Settle selected", description: "Move selected sessions into the quiet Settled tier." }}>
                <button
                  type="button"
                  className={BULK_ACTION_BUTTON_CLASS}
                  onClick={() => {
                    void settleSessions(selectedSettleableSessions);
                  }}
                >
                  Settle {selectedSettleCount}
                </button>
              </SmartTooltip>
            ) : null}
            {selectedDeletableCount > 0 ? (
              <SmartTooltip content={{ label: "Delete selected", description: "Permanently delete selected sessions." }}>
                <button
                  type="button"
                  className={BULK_DESTRUCTIVE_BUTTON_CLASS}
                  onClick={onBulkDelete}
                >
                  <Trash size={10} />
                  Delete {selectedDeletableCount}
                </button>
              </SmartTooltip>
            ) : null}
            {selectedRunningCount > 0 ? (
              <SmartTooltip content={{ label: "Stop & delete selected", description: "Stop running runtimes, then permanently delete every selected session." }}>
                <button
                  type="button"
                  className={BULK_DESTRUCTIVE_BUTTON_CLASS}
                  onClick={onBulkStopAndDelete}
                >
                  <Trash size={10} />
                  Stop &amp; delete {selectedCount}
                </button>
              </SmartTooltip>
            ) : null}
            <button
              type="button"
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-fg/50 transition-colors hover:bg-fg/[0.04] hover:text-fg"
              onClick={onClearSelection}
              aria-label="Clear selected sessions"
              title="Clear selection"
            >
              <X size={10} />
            </button>
          </div>
        ) : null}
      </div>

      {/* No rule under the strip: the toolbar's own bottom padding separates it
          from the list, and one fewer boundary before the first chat. */}

      {machineReadFailures.map((failure) => (
        <MachineReadFailureNotice
          key={failure.machineId}
          failure={failure}
          onDismiss={() => setDismissedMachineReadFailureIds((prev) => new Set(prev).add(failure.machineId))}
        />
      ))}

      {/* The tab's machine dropped: its rows are what it last sent. Said once
          above the list, not on every row. */}
      {machineWaitTitle && hasAnySessions ? (
        <Banner
          layout="inline"
          style={{ margin: "6px 8px 0" }}
          model={{
            id: "work-machine-reconnecting",
            tone: "info",
            ...(tabUpdatingTitle ? { busy: true } : {}),
            title: machineWaitTitle,
            detail: tabUpdatingTitle
              ? "These are the chats it last sent. They update again as soon as the update finishes."
              : "These are the chats it last sent.",
            dismiss: false,
          }}
        />
      ) : null}
      {tabFix && hasAnySessions ? (
        <Banner
          layout="inline"
          style={{ margin: "6px 8px 0" }}
          model={{
            id: "work-machine-needs-fix",
            tone: "warning",
            title: tabFix.title,
            detail: tabFix.detail,
            actions: [{ label: tabFix.actionLabel, variant: "primary", onClick: tabFix.open }],
            dismiss: false,
          }}
        />
      ) : null}

      {/* Session list */}
      <div
        ref={listScrollRef}
        className={cn(
          "min-h-0 flex-1 px-0.5 pt-2",
          // The board scrolls per column, so the outer box must not scroll at
          // all — otherwise the columns grow to their content and the whole
          // board scrolls as one, which is the thing four columns exist to avoid.
          boardReplacesList ? "overflow-hidden" : "overflow-y-auto overflow-x-hidden",
        )}
        data-tour="work.crossLaneSwitch"
        data-onboarding-anchor="session-list"
        onScroll={(event) => {
          if (!hasMoreSettled || loadingMoreSettled || boardReplacesList) return;
          const list = event.currentTarget;
          if (list.scrollTop > 0 && list.scrollHeight - list.scrollTop - list.clientHeight < 160) {
            onLoadMoreSettled?.();
          }
        }}
      >
        {boardReplacesList ? (
          firstLoadFailure?.kind === "error" ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="mx-2 mb-1.5 flex shrink-0 items-start gap-2 rounded-md border border-amber-500/20 bg-amber-500/[0.06] px-2.5 py-2 text-[11px] text-fg/80">
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg/90">Couldn't load this machine's chats</div>
                  <div className="mt-0.5 text-[10px] leading-snug text-muted-fg/75">{firstLoadFailure.detail}</div>
                </div>
                {onRetryFirstLoad ? (
                  <button
                    type="button"
                    className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-fg/80 transition-colors hover:bg-fg/[0.08] hover:text-fg"
                    onClick={onRetryFirstLoad}
                  >
                    Try again
                  </button>
                ) : null}
              </div>
              <div className="min-h-0 flex-1">{boardElement}</div>
            </div>
          ) : (
            boardElement
          )
        ) : !hasAnySessions && !hasForeignSessions && chipFiltersActive && firstLoadFailure?.kind !== "error" ? (
          // Chip filters persist across restarts, so an empty list has to say
          // WHY it is empty — otherwise a filter left on last week reads as
          // "all my work is gone". Another machine's matching rows still count:
          // a Machine filter often hides every local row on purpose.
          <div className="flex flex-col items-center justify-center h-full px-3 py-10 text-center">
            <Funnel size={16} weight="regular" className="mb-2 text-muted-fg/25" />
            <div className="text-[11px] font-medium text-fg/70">No sessions match</div>
            <div className="mt-1 max-w-[190px] text-[10px] leading-relaxed text-muted-fg/45">
              {activeWorkSessionFilterLabels(
                workSessionFilters,
                (machineId) => machineFilterOptions.find((machine) => machine.id === machineId)?.name ?? UNAVAILABLE_MACHINE_NAME,
                (groupId) => allWorkGroups.find((group) => group.id === groupId || workGroupCanonicalKey(group) === groupId)?.name ?? groupId,
              ).join(" · ")}
            </div>
            <button
              type="button"
              className="mt-2.5 rounded-md px-2 py-1 text-[10px] font-medium text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg"
              onClick={() => setWorkSessionFilters?.(EMPTY_WORK_SESSION_FILTERS)}
            >
              Clear filters
            </button>
          </div>
        ) : !hasAnySessions && !hasForeignSessions ? (
          <div className="flex flex-col items-center justify-center h-full px-3 py-10 text-center">
            <Terminal size={16} weight="regular" className="text-muted-fg/45 mb-2" />
            <div className="text-[12px] font-medium text-fg/70">
              {machineWaitTitle
                ? machineWaitTitle
                : tabFix
                ? tabFix.title
                : !tabCopyPin
                ? "No computer connected"
                : firstLoadFailure?.kind === "error"
                ? "Couldn't load chats"
                : firstLoadRetrying ? "Waiting for this machine to answer"
                // The first read has not answered yet (a tab on another machine
                // over a slow link): "No chats yet" is only for an answer.
                : loading ? "Loading chats…" : "No chats yet"}
            </div>
            <div className="mt-1 text-[11px] text-muted-fg/60">
              {tabUpdatingTitle
                ? "Your chats show again as soon as the update finishes."
                : reconnectingBannerName
                ? "Your chats show again as soon as it answers"
                : tabFix
                ? tabFix.detail
                : !tabCopyPin
                ? "Connect a computer to see this project's chats"
                : firstLoadFailure?.kind === "error"
                ? firstLoadFailure.detail
                : firstLoadRetrying ? "Your chats will show up as soon as it does"
                : loading ? "Reading this project's chats from its machine" : "Start one from the prompt box"}
            </div>
            {firstLoadFailure?.kind === "error" && onRetryFirstLoad ? (
              <button
                type="button"
                className="mt-2.5 rounded-md px-2 py-1 text-[10px] font-medium text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg"
                onClick={onRetryFirstLoad}
              >
                Try again
              </button>
            ) : !tabCopyPin && !reconnectingMachineName ? (
              <button
                type="button"
                className="mt-2.5 rounded-md px-2 py-1 text-[10px] font-medium text-muted-fg/70 transition-colors hover:bg-fg/[0.06] hover:text-fg"
                onClick={tabFix ? tabFix.open : () => openConnectionsPanel("machines")}
              >
                {tabFix ? tabFix.actionLabel : "Connect a computer"}
              </button>
            ) : null}
          </div>
        ) : (
          <SessionListViewportProvider scrollContainerRef={listScrollRef} enabled={virtualizeSessionList}>
            {firstLoadFailure?.kind === "error" ? (
              <div className="mx-2 mb-1.5 flex items-start gap-2 rounded-md border border-amber-500/20 bg-amber-500/[0.06] px-2.5 py-2 text-[11px] text-fg/80">
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-fg/90">Couldn't load this machine's chats</div>
                  <div className="mt-0.5 text-[10px] leading-snug text-muted-fg/75">{firstLoadFailure.detail}</div>
                </div>
                {onRetryFirstLoad ? (
                  <button
                    type="button"
                    className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium text-fg/80 transition-colors hover:bg-fg/[0.08] hover:text-fg"
                    onClick={onRetryFirstLoad}
                  >
                    Try again
                  </button>
                ) : null}
              </div>
            ) : null}
            <WorkLeadsShelf
              items={activeLeadShelfItems}
              selectedSessionId={selectedSessionId}
              selectedSessionIds={selectedSessionIds}
              onNewLead={onNewLead ? () => {
                showHeldPage?.();
                openDraftAndFocusWorkInput(() => {
                  if (isBoard) setWorkViewMode?.("list");
                  if (workFocusGrid) setWorkFocusGrid?.(false);
                  onNewLead();
                });
              } : undefined}
              onSelectLead={(item, event) => {
                showHeldPage?.();
                const rangeIds = event?.shiftKey && !boardReplacesList ? onScreenSessionIds() : null;
                onSelectSession(item.session.id, event, rangeIds ?? renderedSessionIds, item.binding ?? undefined);
              }}
              onContextMenuLead={(item, event) => {
                event.preventDefault();
                const foreignRow = item.machineId ? foreignRowBySessionId.get(item.session.id) : undefined;
                const lane = foreignRow?.lane
                  ?? (item.machineId ? null : laneById.get(item.session.laneId) ?? null);
                const openIn = resolveOpenInTarget({
                  worktreePath: lane?.worktreePath,
                  binding: foreignRow?.binding ?? item.binding ?? projectBinding,
                });
                const { cloudAtRest, readOnlyReason } = resolveSessionMenuState(item.session, foreignRow);
                onContextMenu(
                  item.session,
                  event,
                  foreignRow?.binding ?? item.binding ?? undefined,
                  foreignRow?.machineName ?? item.machineName ?? undefined,
                  cloudAtRest && foreignRow ? foreignSingletonLaneActions(foreignRow) : null,
                  openIn ?? null,
                  lane?.laneType ?? null,
                  boardUnion.waitingReasons.get(item.session.id) ?? workBoardWaitingReasons.get(item.session.id) ?? null,
                  readOnlyReason,
                  foreignRow?.machineId ?? item.machineId ?? null,
                );
              }}
            />
            {isByTime
              ? renderByTimeList()
              : isByLane
                ? renderByLaneList()
                : renderGroupedByStatusList()}
          </SessionListViewportProvider>
        )}
        {!boardReplacesList ? renderLoadMoreButton() : null}
        {/* Lanes other accounts share with this one (and pending join asks).
            Their own group, keyed by grant, never mixed with this project's lanes. */}
        {!boardReplacesList && guestShelfCount > 0 ? (
          <div className={cn(SESSION_LIST_BLEED_CLASS, "px-1 pb-2")}>
            <StickyGroupHeader
              sectionId="lane-shelf:shared-with-me"
              icon={<UsersThree size={12} weight="bold" aria-hidden className="shrink-0" />}
              label="Shared with me"
              variant="quiet-shelf"
              heading
              count={guestShelfCount}
              // Guest shares are not filtered by search/chip/lane filters, so they stay on persisted collapse state.
              collapsed={isQuietShelfCollapsed(workCollapsedSectionIds, "lane-shelf:shared-with-me")}
              onToggleCollapsed={() => toggleWorkSectionCollapsed(quietShelfOpenMarker("lane-shelf:shared-with-me"))}
            >
              <LaneShareGuestShelfRows shares={guestShares} onSelect={onSelectGuestSession} />
            </StickyGroupHeader>
          </div>
        ) : null}
      </div>

      {settleUndo ? (
        <div
          className="ade-chat-drawer-glass absolute bottom-12 left-2 right-2 z-30 flex items-center gap-2 px-2.5 py-2 text-[10px] text-fg/85 shadow-lg"
          role="status"
        >
          <span className="min-w-0 flex-1 truncate">Settled {settleUndo.count}</span>
          <button
            type="button"
            className="shrink-0 font-semibold text-[var(--color-accent)] hover:underline"
            onClick={() => void undoSettle()}
          >
            Undo
          </button>
        </div>
      ) : null}
      {laneContextMenuPortal}
      <WorkGroupHeaderContextMenu
        menu={groupContextMenu}
        onClose={() => setGroupContextMenu(null)}
        onEdit={(group) => setEditingWorkGroup(group)}
        onSettleGroup={(group) => {
          const entry = workGroupBuckets.list.find((g) => sameWorkGroup(g.group, group));
          if (!entry?.members.length) return;
          void settleSessions(entry.members.map((m) => m.session));
        }}
        onUnsettleGroup={(group) => {
          const entry = workGroupBuckets.list.find((g) => sameWorkGroup(g.group, group));
          if (!entry?.settledMembers.length) return;
          void unsettleSessions(entry.settledMembers.map((m) => m.session));
        }}
        onDissolve={(group) => {
          const allMatchingIds = new Set<string>([group.id]);
          const members: Array<{ sessionId: string; binding: OpenProjectBinding | null; currentGroup: SessionWorkGroup | null }> = [];
          let unreachableCount = 0;
          for (const session of clockSessions) {
            if (!session.workGroup || !sameWorkGroup(session.workGroup, group)) continue;
            allMatchingIds.add(session.workGroup.id);
            const foreignRow = foreignRowBySessionId.get(session.id);
            if (foreignRow && !foreignRow.binding) {
              unreachableCount += 1;
              continue;
            }
            members.push({
              sessionId: session.id,
              binding: foreignRow ? foreignRow.binding ?? null : (allSessionBindingsById.get(session.id) ?? null),
              currentGroup: session.workGroup,
            });
          }
          if (unreachableCount > 0) {
            showToast({
              title: members.length === 0 ? "Could not ungroup workstream group" : "Some chats could not be ungrouped",
              message: members.length === 0
                ? "That computer is currently unreachable."
                : "Chats on an unreachable computer were left in the group.",
              tone: members.length === 0 ? "error" : "info",
            });
            if (members.length === 0) return;
          }
          const targets = bindingsOwningWorkGroup(group);
          void onDissolveWorkGroupSessions({
            groupIds: [...allMatchingIds],
            members,
            ownerBindings: targets,
          });
        }}
      />
      <WorkGroupEditDialog
        open={Boolean(editingWorkGroup)}
        mode="edit"
        initialGroup={editingWorkGroup}
        onClose={() => setEditingWorkGroup(null)}
        onSubmit={(updated) => {
          const previous = editingWorkGroup;
          const matchTarget = previous ?? updated;
          const allMatchingIds = new Set<string>([updated.id]);
          const members: Array<{ sessionId: string; binding: OpenProjectBinding | null; currentGroup: SessionWorkGroup | null }> = [];
          let unreachableCount = 0;
          for (const session of clockSessions) {
            if (!session.workGroup || !sameWorkGroup(session.workGroup, matchTarget)) continue;
            allMatchingIds.add(session.workGroup.id);
            const foreignRow = foreignRowBySessionId.get(session.id);
            if (foreignRow && !foreignRow.binding) {
              unreachableCount += 1;
              continue;
            }
            members.push({
              sessionId: session.id,
              binding: foreignRow ? foreignRow.binding ?? null : (allSessionBindingsById.get(session.id) ?? null),
              currentGroup: session.workGroup,
            });
          }
          if (unreachableCount > 0) {
            showToast({
              title: members.length === 0 ? "Could not update workstream group" : "Some chats could not be updated",
              message: members.length === 0
                ? "That computer is currently unreachable."
                : "Chats on an unreachable computer were skipped.",
              tone: members.length === 0 ? "error" : "info",
            });
            if (members.length === 0) return;
          }
          const targets = bindingsOwningWorkGroup(matchTarget);
          void onUpdateWorkGroupSessions({
            groupIds: [...allMatchingIds],
            updated,
            members,
            ownerBindings: targets,
            selfHealSplitIds: allMatchingIds.size > 1 && members.length > 0,
          });
        }}
      />
      <WorkGroupEditDialog
        open={Boolean(pendingNewGroupDraft)}
        mode="create"
        initialGroup={null}
        suggestedName={pendingNewGroupDraft?.suggestedName ?? null}
        memberLabels={pendingNewGroupDraft?.memberLabels}
        onClose={() => setPendingNewGroupDraft(null)}
        onSubmit={(created) => {
          const draft = pendingNewGroupDraft;
          if (!draft) return;
          assignWorkGroupTargets(draft.sessionIds, created);
        }}
      />
      {!boardReplacesList && boardElement && boardHost ? createPortal(boardElement, boardHost) : null}
    </div>
    </SessionListProjectContext.Provider>
  );
});

/**
 * A machine whose chats did not load. On a slow link the likely cause is the
 * link, not the machine, so the detail says that instead.
 */
function MachineReadFailureNotice({ failure, onDismiss }: {
  failure: { machineId: string; machineName: string; targetId: string | null; folderName: string | null; error: string };
  onDismiss: () => void;
}) {
  const slowLink = useSlowLinkActive(failure.targetId);
  // This computer's folders have no link to be slow: its own service did not answer.
  const detail = failure.targetId == null
    ? `${BRAND.NAME} on this computer didn't send the chats${failure.folderName ? ` in ${failure.folderName}` : ""}. It tries again on its own.`
    : slowLink
      ? `The connection to that machine is slow or dropping. ${BRAND.NAME} tries again on its own.`
      : `That machine is connected but didn't send its chats. ${BRAND.NAME} tries again on its own.`;
  return (
    <div className="mx-2 mt-1.5" data-testid="work-machine-read-failure">
      <Banner
        layout="inline"
        model={{
          id: `work-machine-read-failure:${failure.machineId}`,
          tone: "warning",
          icon: <Desktop size={13} weight="bold" />,
          title: `Couldn't load chats from ${failure.machineName}`,
          detail,
          // crossMachineLanes already logged this failure to Sentry with its count.
          report: {
            surface: "work_machine_read",
            code: "machine_session_read_failed",
            technicalDetail: failure.error,
          },
          dismiss: { onDismiss },
        }}
      />
    </div>
  );
}

/**
 * True once the open of the tab on another machine has waited as long as main
 * waits before it checks a silent link (`REMOTE_PENDING_SILENCE_CHECK_MS`): a
 * machine that went silent without closing its link reads connected until two
 * pings go unanswered (about 22 s), so the list says "reconnecting" from then
 * on instead of showing nothing. One timer while it waits.
 */
function useTabOpenWaitingLong(bindingKey: string | null): boolean {
  const [waitingLongKey, setWaitingLongKey] = useState<string | null>(null);
  useEffect(() => {
    if (!bindingKey) return;
    // The pending flag flips twice on every warm switch. Only a visible
    // change to the reconnecting line should render the session list.
    let timer: number | undefined;
    let waiting = false;
    const check = () => {
      const pending = rootAppStoreApi.getState().remoteOpenPendingKey === bindingKey;
      if (pending === waiting) return;
      waiting = pending;
      if (pending) {
        timer = window.setTimeout(() => {
          timer = undefined;
          setWaitingLongKey(bindingKey);
        }, REMOTE_PENDING_SILENCE_CHECK_MS);
      } else if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      } else {
        setWaitingLongKey(null);
      }
    };
    check();
    const unsubscribe = rootAppStoreApi.subscribe(check);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      setWaitingLongKey(null);
    };
  }, [bindingKey]);
  return bindingKey != null && waitingLongKey === bindingKey;
}

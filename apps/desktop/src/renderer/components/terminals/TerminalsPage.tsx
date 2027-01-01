import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { LeadCustomizePopover } from "../leads/LeadCustomizePopover";
import { DeleteLeadDialog } from "../leads/DeleteLeadDialog";
import { setLeadDraftMode, useLeadDraftMode } from "../leads/leadDraft";
import { useLeadActions } from "../leads/useLeadActions";
import { botPath } from "../bots/BotsPage";
import { getChatLaunchEntry } from "../../state/chatLaunchStore";
import { isChatLaunchPending } from "../../../shared/chatLaunch";
import { cancelChatLaunch } from "../chat/launch/chatLaunchActions";
import { clearAgentChatSessionViewCacheForSessions } from "../chat/AgentChatPane";
import { releaseRetainedChatSession } from "../chat/chatSessionRetention";
import { LaneShareGuestView } from "../laneShare/guest/LaneShareGuestView";
import { useLaneShareGuestShelfShares } from "../laneShare/guest/LaneShareGuestShelf";
import { clearLaneShareWorkSelection, selectLaneShareInWork, useLaneShareGuestStore } from "../laneShare/guest/laneShareGuestStore";
import { Trash } from "@phosphor-icons/react";
import { keepEmptySet, useLatestCallback } from "../../lib/stableIdentity";
import { parkedSurfaceProps, useParkedSurfaceFocus } from "../../lib/parkedSurface";
import { useAutoDismiss } from "../../lib/useAutoDismiss";
import type { PaneSplit } from "../ui/PaneTilingLayout";
import { useWorkSessions } from "./useWorkSessions";
import { useChatLaunchCliDriver } from "./useChatLaunchCliDriver";
import { CloudCliSetupPane, CloudCliSetupRows, useCloudCliSetup } from "./CloudCliSetup";
import { isActiveBindingPin } from "../../lib/chatMachineRouting";
import { isWebClientMode } from "../../lib/webClientMode";
import { noteLeftWorkSurface } from "../../webclient/adapter/infra/bootPriority";
import { resolveLaneMenuForRow, SessionListPane } from "./SessionListPane";
import { WorkGroupEditDialog } from "./WorkGroupUi";
import { collectWorkGroups, type SessionWorkGroup } from "../../../shared/workGroups";
import type { PressUndo } from "../../lib/pressActivation";
import { SessionSurface, WorkViewArea } from "./WorkViewArea";
import { WorkGridView } from "./WorkGridView";
import { WorkFocusGridEmpty, WorkFocusRoster } from "./WorkFocusGrid";
import { useWorkFocusGrid } from "./useWorkFocusGrid";
import { WorkShortcutSheet } from "../work/WorkShortcutSheet";
import { useWorkShortcuts } from "../work/workShortcuts";
import { Banner } from "../ui/notice/Banner";
import { ProjectSidebarSlot, useHasProjectSidebar, useShowHeldPage } from "../app/projectSidebar/ProjectSidebarSlot";
import { PROJECT_SIDEBAR_DEFAULT_WIDTH, setProjectSidebarDrawerOpen, useProjectSidebarHidden } from "../app/projectSidebar/projectSidebarPrefs";
import type { WorkSidebarContextTarget } from "./workToolContextInsertion";
import { WorkToolsFrame, useWorkToolsPane } from "./WorkToolsPane";
import { FilesPanelBesideChatContext } from "../chat/chatWorkspacePaths";
import {
  SessionContextMenu,
  type SessionContextMenuExtras,
  type SessionContextMenuState,
} from "./SessionContextMenu";
import { moveSessionOnBoard } from "./sessionBoardMoveUi";
import { SessionBulkContextMenu, type BulkLaneIntent } from "./SessionBulkContextMenu";
import { READABLE_TOAST_DURATION_MS, showToast, type ToastCardAction } from "../app/toast/toastStore";
import type { ContextMenuState } from "../ui/ContextMenu";
import { SessionInfoPopover, type InfoPopoverState } from "./SessionInfoPopover";
import type {
  AgentChatSession,
  OpenProjectBinding,
  PtyResumeSessionResult,
  AgentChatLocalFileRef,
  TerminalResumeLaunchConfig,
  TerminalSessionSummary,
} from "../../../shared/types";
import { parentChatRowId } from "../../../shared/runtimeClientNames";
import { diagnosticKeyMark, useWorkSidebarClickDiagnostics } from "./workSidebarClickDiagnostics";
import { remoteConnectionMarkNow, remoteTargetPhaseNow } from "../../state/projectMachines";
import { cloudMachineWakesInFlightNow } from "../../lib/cloudMachineWake";
import { isCloudConnectionTarget } from "../../state/cloudSavedChats";
import { awakeSessionPin, cloudComputerGone, cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { savedTerminalAddress } from "../../state/cloudSavedTerminals";
import { isTrackedAgentCliToolType } from "../../../shared/types/sessions";
import { buildDeeplink } from "../../../shared/deeplinks";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { parseGithubRemoteUrl } from "../../../shared/githubRemote";
import { buildWebClientUrl } from "../../../shared/webClientUrl";
import { linkOwnershipFor } from "../../lib/linkOwnership";
import type { AgentChatSessionCreatedOptions } from "../chat/AgentChatPane";
import {
  canBulkDeleteSession,
  canBulkStopSession,
  formatToolTypeLabel,
  isChatToolType,
  isPtyContextInsertableToolType,
  primarySessionLabel,
} from "../../lib/sessions";
import { formatMachineActionError } from "../../lib/machineErrorText";
import {
  addSessionBesideTarget,
  findGridSetForSession,
  makeGridLayoutId,
  makeGridSetId,
  MAX_WORK_GRID_TILES,
  removeSessionFromGrids,
} from "../../lib/workGrid";
import { openChatHandoff, type ChatHandoffIntent } from "../../lib/chatHandoffIntent";
import { buildWorkSessionTilingTree } from "./workSessionTiling";
import {
  getSessionMetadataGenerating,
  setSessionMetadataGenerating,
} from "../../state/sessionMetadataGeneratingStore";
import type { DropEdge } from "../ui/paneTreeOps";
import { confirmDialog } from "../ui/dialog/confirm";
import { sortLanesForTabs } from "../lanes/laneUtils";
import { invalidateSessionListCache } from "../../lib/sessionListCache";
import {
  selectActiveProjectRoot,
  selectActiveProjectStateKey,
  rootAppStoreApi,
  useAppStore,
  useAppStoreApi,
  useRootAppStore,
  type WorkDraftKind,
} from "../../state/appStore";
import {
  LANE_LIST_LIFECYCLE_REFRESH_DEBOUNCE_MS,
  useDebouncedLaneLifecycleRefresh,
} from "../../hooks/useLaneListInvalidation";
import type { LaneLifecycleEvent } from "../../../shared/types";

/** Lane events that change which lanes the Work list groups sessions under. */
const WORK_LANE_LIST_EVENTS: ReadonlySet<LaneLifecycleEvent["type"]> = new Set([
  "lane-created",
  "lane-deleted",
  "lane-renamed",
  "lane-archived",
  "lane-unarchived",
  "lane-restored",
]);

function keepWorkLaneListEvent(current: LaneLifecycleEvent | null, next: LaneLifecycleEvent): LaneLifecycleEvent {
  return current && WORK_LANE_LIST_EVENTS.has(current.type) && !WORK_LANE_LIST_EVENTS.has(next.type) ? current : next;
}
import { navigateToAppTarget, openExternalUrl } from "../../lib/openExternal";
import { openLaneInLanesTabPath, openLaneOnMachinePath } from "../../lib/laneNavigation";
import {
  buildHandoffLaunchJobsScopeKey,
  type HandoffLaunchJob,
} from "../../lib/handoffLaunchJobs";
import { getLaneDeleteStatusLabel } from "../../lib/laneDeleteProgress";
import { clearSessionWokeMarker, deleteAtRest, deleteChatOrThrow, renameSession, type AtRestDelete } from "./sessionLifecycleActions";
import { useWorkLaneDeleteProgress } from "./useWorkLaneDeleteProgress";
import { buildForeignSessionLanes, foreignLaneKey } from "../../state/laneMachineRouting";
import { buildPtyContinuationLaunchFields } from "./cliLaunch";
import {
  cancelCrossMachineOptimisticChatSession,
  requestCrossMachineLanesForMachine,
  seedCrossMachineOptimisticChatSession,
  useRetainedCrossMachineSlices,
} from "../../state/crossMachineLanes";
import { useLifecycleDecoratedSlices } from "../../state/sessionLifecycleOptimism";
import { writeClientLayout } from "../ui/clientLayoutStore";
import { requireChatPin, withChatPin } from "../chat/chatMachinePin";
import { PENDING_SELECTION_TTL_MS, takePendingWorkSessionSelection } from "../../lib/workSessionRequests";
import { BRAND } from "../../../shared/brand";
import { borrowedLead } from "../cloudLane/borrowedLead";
import { borrowedRunnersWarningForChats, readBorrowersOnce } from "../cloudLane/cloudRunnerDeleteNotice";
import { markFoundHere } from "../../onboarding/foundFeatures";
import { noteTipMoment } from "../../onboarding/tipMoments";

const LazyNewBotSheet = React.lazy(() =>
  import("../bots/NewBotSheet").then((m) => ({ default: m.NewBotSheet })),
);

const BULK_SESSION_DELETE_CONCURRENCY = 4;

/** A tracked agent CLI (Claude Code, Codex, …): it deletes like a chat, into Recently deleted. */
function isTrackedAgentCliSession(session: TerminalSessionSummary): boolean {
  return Boolean(session.tracked && isTrackedAgentCliToolType(session.toolType ?? null));
}

/**
 * Deletes an agent CLI on the machine that owns it through the chat delete,
 * which stops it and keeps it in Recently deleted. A machine on an older ADE
 * only has the terminal delete, which removes it outright.
 */
async function deleteAgentCliSession(sessionId: string, pin: OpenProjectBinding | null): Promise<{ recoverable: boolean }> {
  // With no machine known, nothing is deleted: the call never goes to the tab's machine.
  const chatPin = requireChatPin(pin);
  try {
    const result = await window.ade.agentChat.delete({ sessionId }, chatPin);
    return { recoverable: result?.recoverable === true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/is not an agent chat session/i.test(message)) throw error;
    await window.ade.sessions.delete({ sessionId }, chatPin);
    return { recoverable: false };
  }
}
const EMPTY_HANDOFF_LAUNCH_JOBS: HandoffLaunchJob[] = [];

type SessionMutationOptions<T> = {
  actionName: string;
  errorLabel: string;
  refreshLabel: string;
  onSuccess?: (result: T) => void;
};

function buildDraftContextTargetId(laneId: string, draftKind: WorkDraftKind): string {
  return `work:draft:${laneId}:${draftKind}`;
}

async function allSettledWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: PromiseSettledResult<void>[] = new Array(items.length);
  let nextIndex = 0;

  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        await task(items[index] as T);
        results[index] = { status: "fulfilled", value: undefined };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }));

  return results;
}


/** Copy from a menu that has already closed, so a refused write still says so. */
function copyToClipboard(text: string, what: string): void {
  void navigator.clipboard.writeText(text).catch(() => {
    showToast({ title: `Could not copy ${what}`, tone: "error" });
  });
}

/**
 * A chat whose lane is still being set up (or failed setting up) is a launch,
 * not a chat on any machine yet: a chat delete answers "deleted" and the
 * launch keeps its row. Cancelling the launch is the delete.
 */
function hasPendingChatLaunch(sessionId: string): boolean {
  const launch = getChatLaunchEntry(sessionId)?.snapshot;
  return Boolean(launch && launch.kind === "chat" && isChatLaunchPending(launch));
}

export function TerminalsPage({ active = true, scoutOpen = false, scout }: {
  active?: boolean;
  scoutOpen?: boolean;
  scout?: React.ReactNode;
}) {
  const work = useWorkSessions({ active, scoutOpen });
  const projectStateKey = useAppStore(selectActiveProjectStateKey);
  const showHeldPage = useShowHeldPage();
  const setup = useCloudCliSetup(work.projectCliLaunchIds, projectStateKey, work.activeItemId);
  const setupOpen = Boolean(setup.card || setup.connecting);
  const leaveSetup = setup.leave;
  const workPageActive = active && !scoutOpen;
  const workContentActive = workPageActive && !setupOpen;
  // Notify the web boot gate when leaving Work content (inactive, Scout open,
  // or unmount), regardless of whether Work renders list, board, or focus-grid
  // mode (board and focus-grid omit WorkViewArea). `noteLeftWorkSurface()`
  // checks `!opensOnChat()`, so Work->Work, Work->?sessionId=, Work->/open?type=
  // chat|session, and project-tab switches onto Work never open the gate early.
  useEffect(() => {
    if (!workContentActive && isWebClientMode()) {
      noteLeftWorkSurface();
    }
    return () => {
      if (isWebClientMode()) noteLeftWorkSurface();
    };
  }, [workContentActive]);
  const regularViewRef = useRef<HTMLDivElement>(null);
  const scoutViewRef = useRef<HTMLDivElement>(null);
  useParkedSurfaceFocus(regularViewRef, scoutOpen || setupOpen);
  useParkedSurfaceFocus(scoutViewRef, !scoutOpen, Boolean(scout));
  // New-lane CLI launches this window started: open their PTY once the brain
  // reports the lane ready. Lives here, beside the roster that owns
  // `launchPtySession`, so it outlives the draft pane that sent the launch.
  useChatLaunchCliDriver(
    work.launchPtySession,
    work.openExistingImportedSession,
    work.projectCliLaunchIds,
    setup.card?.launchId ?? setup.handoffId,
  );
  const { machineRouter, resolveSessionRuntimePin } = work;
  const projectStore = useAppStoreApi();
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const refreshWork = work.refresh;
  const selectedLaneId = useAppStore((s) => s.selectedLaneId);
  const refreshLanes = useAppStore((s) => s.refreshLanes);
  // A lane made anywhere else (the CLI, another window, an agent) joins the
  // list as it is made; until now only the Lanes page heard it, and its
  // sessions read "Orphaned sessions" here until a refresh. Only the events
  // that add, remove or rename a lane, and a list read without git status.
  const refreshLanesForWork = useCallback((event: LaneLifecycleEvent) => {
    if (!WORK_LANE_LIST_EVENTS.has(event.type)) return;
    void refreshLanes({ includeStatus: false }).catch(() => undefined);
  }, [refreshLanes]);
  useDebouncedLaneLifecycleRefresh({
    active: active && Boolean(projectRoot),
    pin: projectBinding,
    debounceMs: LANE_LIST_LIFECYCLE_REFRESH_DEBOUNCE_MS,
    onRefresh: refreshLanesForWork,
    // A lane-set change waiting for the debounce is not lost to a later
    // event the list does not need.
    selectPendingEvent: keepWorkLaneListEvent,
  });
  const sortedLanes = useMemo(() => sortLanesForTabs(work.lanes), [work.lanes]);
  const handoffLaunchJobsScopeKey = useMemo(
    () => buildHandoffLaunchJobsScopeKey({ projectBinding, projectRoot }),
    [projectBinding, projectRoot],
  );
  const handoffLaunchJobs = useRootAppStore((s) => (
    s.handoffLaunchJobsByScope[handoffLaunchJobsScopeKey] ?? EMPTY_HANDOFF_LAUNCH_JOBS
  ));

  const [contextMenu, setContextMenu] = useState<SessionContextMenuState>(null);
  const [creatingWorkGroupTarget, setCreatingWorkGroupTarget] = useState<{
    session: TerminalSessionSummary;
    binding?: OpenProjectBinding | null;
  } | null>(null);
  // Only a chat draft can start a Lead; a CLI draft opened over one hides it.
  const draftIsLead = useLeadDraftMode(projectStateKey) && work.draftKind === "chat";
  const navigate = useNavigate();
  const [bulkMenu, setBulkMenu] = useState<ContextMenuState>(null);
  const [infoPopover, setInfoPopover] = useState<InfoPopoverState>(null);
  const [sessionActionError, setSessionActionError] = useAutoDismiss<string | null>(null, 6000);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  const hasProjectSidebar = useHasProjectSidebar();
  const projectSidebarHidden = useProjectSidebarHidden();
  const focusGridMode = !scoutOpen && work.workViewMode !== "board" && work.workFoldBusyLanes && work.workFocusGrid;
  const focus = useWorkFocusGrid({
    enabled: focusGridMode,
    // With the sessions sidebar on screen, the sidebar is the grid's roster.
    sidebarIsRoster: hasProjectSidebar && !projectSidebarHidden,
    projectStateKey,
    rememberSessionPin: machineRouter.rememberSessionPin,
  });
  const { focusSession } = focus;
  // Opening a chat where the Focus grid shows (called once the board is left,
  // so it is the grid that will show): its tile is focused, and a chat with no
  // tile (it is working or finished, so it is not on the user's desk, or the
  // grid is full) opens in the normal view instead of staying hidden. That
  // turns the grid off, as a row click always has. `waitForLists`: the chat
  // may not be loaded yet (a select request, often taken on Work's first
  // mount), so "no tile" is only believed for a chat Work's lists have and the
  // sidebar has reported on; until then nothing is written and the answer is
  // false (not decided). A row click is a listed chat and decides at once.
  const revealInFocusGrid = useLatestCallback((sessionId: string, waitForLists: boolean): boolean => {
    if (!work.workFoldBusyLanes || !work.workFocusGrid) return true;
    if (focusSession(sessionId)) return true;
    if (waitForLists) {
      const tile = focus.tileState(sessionId);
      if (tile === "coming" || tile === "unknown") return false;
      const listed = work.sessionsById.has(sessionId)
        || crossMachineSlices.some((machine) => machine.sessions.some((session) => session.id === sessionId));
      if (!listed) return false;
    }
    work.setWorkFocusGrid(false);
    return true;
  });
  // A select request's reveal not decided yet: tried again after each render
  // (the lists and the grid's report land over the next commits, a chat on
  // another machine later still). One rule: it acts only while the request
  // is still the person's latest word. Any press, key or wheel in this window
  // after it (a tile, the pager or roster, a row, the grid toggle, typing)
  // drops it, and so does the select request's own 30 s. So it never turns a
  // page or takes the keyboard from something the person chose since.
  const pendingGridRevealRef = useRef<{ sessionId: string; until: number; stop: () => void } | null>(null);
  const dropPendingGridReveal = useCallback(() => {
    const pending = pendingGridRevealRef.current;
    pendingGridRevealRef.current = null;
    pending?.stop();
  }, []);
  const queueGridReveal = useCallback((sessionId: string) => {
    dropPendingGridReveal();
    const yieldToPerson = () => dropPendingGridReveal();
    const events = ["pointerdown", "keydown", "wheel"] as const;
    for (const type of events) window.addEventListener(type, yieldToPerson, { capture: true, passive: true });
    pendingGridRevealRef.current = {
      sessionId,
      until: Date.now() + PENDING_SELECTION_TTL_MS,
      stop: () => {
        for (const type of events) window.removeEventListener(type, yieldToPerson, { capture: true });
      },
    };
  }, [dropPendingGridReveal]);
  useEffect(() => dropPendingGridReveal, [dropPendingGridReveal]);
  useEffect(() => {
    const pending = pendingGridRevealRef.current;
    if (!pending) return;
    if (Date.now() > pending.until || revealInFocusGrid(pending.sessionId, true)) dropPendingGridReveal();
  });
  const [boardHost, setBoardHost] = useState<HTMLDivElement | null>(null);

  const refreshWorkSessionsAfterLaneDelete = useCallback(
    () => refreshWork({ showLoading: false, force: true }),
    [refreshWork],
  );
  const runSessionMutation = useCallback(
    <T,>(sessionId: string, promise: Promise<T>, options: SessionMutationOptions<T>): void => {
      setSessionActionError(null);
      void promise
        .then((result) => {
          invalidateSessionListCache();
          refreshWork({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
            console.error(`[TerminalsPage] refresh after ${options.refreshLabel} failed`, { sessionId, refreshErr });
          });
          options.onSuccess?.(result);
        })
        .catch((err: unknown) => {
          console.error(`[TerminalsPage] ${options.actionName} failed`, { sessionId, err });
          setSessionActionError(formatMachineActionError(err, options.errorLabel));
        });
    },
    [refreshWork, setSessionActionError],
  );
  useWorkLaneDeleteProgress({
    active,
    projectRoot,
    lanes: work.lanes,
    refreshSessions: refreshWorkSessionsAfterLaneDelete,
  });

  const selectableSessions = useMemo(
    // The active binding's own roster, in sidebar order. Range selection and the
    // keyboard cursor walk THIS list; foreign rows are appended to the lookup
    // below instead, because their order is owned by their machine's group.
    () => [
      ...work.runningFiltered,
      ...work.awaitingInputFiltered,
      ...work.endedFiltered,
      ...work.settledFiltered.filter((session) => session.pinned),
      ...work.snoozedFiltered,
      ...work.settledFiltered.filter((session) => !session.pinned),
    ],
    [work.awaitingInputFiltered, work.endedFiltered, work.runningFiltered, work.settledFiltered, work.snoozedFiltered],
  );

  // Rows the sidebar renders from another machine's slice. Bulk actions used to
  // resolve selections against the active roster alone, so selecting a foreign
  // row and pressing the header's Delete found nothing to delete and returned
  // silently — the reported "mass delete does nothing". Every bulk RPC now
  // carries the owning machine's pin (see `resolveSessionRuntimePin`), so the
  // contract that kept them out no longer applies.
  // Painted like the rows the sidebar shows, so a bulk action right after a
  // settle or snooze sees the row as the user does.
  const crossMachineSlices = useLifecycleDecoratedSlices(useRetainedCrossMachineSlices());
  const selectableSessionsById = useMemo(() => {
    const byId = new Map<string, TerminalSessionSummary>();
    for (const session of selectableSessions) byId.set(session.id, session);
    for (const machine of crossMachineSlices) {
      for (const session of machine.sessions) {
        if (!byId.has(session.id)) byId.set(session.id, session);
      }
    }
    return byId;
  }, [crossMachineSlices, selectableSessions]);
  // The union slice of each other-machine checkout, by its binding key: a
  // computer's second checkout is its own slice (`checkoutSlotId`).
  const unionSlotIdByBindingKey = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const machine of crossMachineSlices) {
      const key = machine.binding?.key;
      if (key && !byKey.has(key)) byKey.set(key, machine.machineId);
    }
    return byKey;
  }, [crossMachineSlices]);
  const unionSlotIdOf = useCallback(
    (pin: OpenProjectBinding | null | undefined): string =>
      (pin ? unionSlotIdByBindingKey.get(pin.key) : undefined) ?? machineIdForBinding(pin),
    [unionSlotIdByBindingKey],
  );

  useEffect(() => {
    const visibleIds = new Set(selectableSessionsById.keys());
    setSelectedSessionIds((prev) => {
      const next = new Set([...prev].filter((id) => visibleIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [selectableSessionsById]);

  // TEMPORARY stuck-sidebar diagnostic (`workSidebarClickDiagnostics.ts`): what the Work page knows about a clicked row, read at check time.
  const sidebarPaneRef = useRef<HTMLDivElement | null>(null);
  const sidebarClickDiagnostics = useWorkSidebarClickDiagnostics(active, sidebarPaneRef, (id, binding) => {
    const root = rootAppStoreApi.getState();
    const rawMachines = Object.values(root.crossMachineLanesByMachineId ?? {});
    const session = selectableSessionsById.get(id) ?? null;
    const pin = binding ?? (session ? resolveSessionRuntimePin(session) : null);
    const targetId = pin?.kind === "remote" ? pin.targetId : null;
    const inOpenSessions = work.visibleSessions.some((entry) => entry.id === id);
    return {
      activeItemId: work.activeItemId,
      opened: work.activeItemId === id && inOpenSessions,
      activeInOpenSessions: work.visibleSessions.some((entry) => entry.id === work.activeItemId),
      firstOpenId: work.visibleSessions[0]?.id ?? null,
      inSessionsById: work.sessionsById.has(id),
      inOpenItemIds: work.openItemIds.includes(id),
      inOpenSessions,
      inSidebarLookup: session != null,
      inRawUnion: rawMachines.some((machine) => machine.sessions.some((entry) => entry.id === id)),
      inRetained: crossMachineSlices.some((machine) => machine.sessions.some((entry) => entry.id === id)),
      isForeignRow: binding != null || !selectableSessions.some((entry) => entry.id === id),
      unionScopeMark: diagnosticKeyMark(root.crossMachineLaneScopeKey),
      projectStateMark: diagnosticKeyMark(projectStateKey),
      intendedCount: root.crossMachineLaneIntendedMachineIds?.length ?? null,
      rawCount: rawMachines.length,
      retainedCount: crossMachineSlices.length,
      openCount: work.openItemIds.length,
      viewMode: work.workViewMode,
      focusGrid: focusGridMode,
      machine: targetId
        ? {
            targetId,
            phase: remoteTargetPhaseNow(targetId),
            connected: remoteConnectionMarkNow(targetId) !== "",
            cloud: isCloudConnectionTarget(targetId),
          }
        : { local: true },
      cloudWakesInFlight: cloudMachineWakesInFlightNow(),
    };
  });

  const handleSelectSession = useCallback(
    (
      id: string,
      event?: React.MouseEvent,
      visibleSessionIds?: string[],
      binding?: OpenProjectBinding | null,
    ): void | PressUndo => {
      const useRange = event?.shiftKey === true;
      const useToggle = event?.metaKey === true || event?.ctrlKey === true;
      const orderedIds = visibleSessionIds?.length ? visibleSessionIds : selectableSessions.map((session) => session.id);

      if (useRange) {
        // The anchor can leave the screen (its lane folded into Working, its
        // section collapsed). Fall back to the open row, then to the clicked
        // row, so a shift-click always selects instead of opening.
        const anchorId = [selectionAnchorId, work.selectedSessionId, id]
          .find((candidate) => candidate != null && orderedIds.includes(candidate)) ?? id;
        const anchorIndex = orderedIds.indexOf(anchorId);
        const nextIndex = orderedIds.indexOf(id);
        if (anchorIndex >= 0 && nextIndex >= 0) {
          const [start, end] = anchorIndex <= nextIndex ? [anchorIndex, nextIndex] : [nextIndex, anchorIndex];
          const rangeIds = orderedIds.slice(start, end + 1);
          setSelectedSessionIds(new Set(rangeIds));
          setSelectionAnchorId(anchorId);
          work.setSelectedSessionId(id);
          return;
        }
      }

      if (useToggle || useRange) {
        setSelectedSessionIds((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
        setSelectionAnchorId(id);
        work.setSelectedSessionId(id);
        return;
      }

      // A row opens on the press, before anyone knows whether the press is a
      // click or the start of a drag of that row (onto the open chat, to make
      // a grid or a mention). Keep what the press replaces, to give it back.
      const before = event?.type === "pointerdown"
        ? { selectedIds: selectedSessionIds, anchorId: selectionAnchorId, restoreWork: work.selectionRestorer(id) }
        : null;
      setSelectedSessionIds(keepEmptySet);
      setSelectionAnchorId(id);
      pendingSessionFocusRef.current = null;
      work.setSelectedSessionId(id);
      work.openSessionTab(id);
      /* The board is an OVERVIEW, and opening a chat is diving out of it.
         In board mode the board holds the main area and the chat is not
         mounted, so selecting without leaving would look like a dead click on
         a card that highlights and does nothing.

         Only on a plain open: the range and toggle branches above return
         early, because multi-select is a thing you do while staying on the
         board. The toggle in the toolbar is the way back. */
      if (work.workViewMode === "board") work.setWorkViewMode("list");
      revealInFocusGrid(id, false);
      // Opening the row IS the acknowledgement — the "woke" marker only exists
      // to explain an unexpected return, so it goes as soon as it is seen.
      // Foreign rows are in the lookup too, so only a row that actually has a
      // marker calls its machine. Clearing for every foreign row reached into
      // sessions that machine no longer has ("Session '…' was not found").
      const opened = selectableSessionsById.get(id);
      const acknowledge = () => {
        if (opened?.wokeAt) clearSessionWokeMarker(id, binding);
      };
      if (!before) {
        acknowledge();
        return;
      }
      // The release of the press acknowledges. A press that becomes a drag has
      // no release (the browser cancels the pointer), and its undo takes the
      // listener away: a dragged row was not opened, so its marker stays.
      window.addEventListener("pointerup", acknowledge, { capture: true, once: true });
      return () => {
        window.removeEventListener("pointerup", acknowledge, true);
        setSelectedSessionIds(before.selectedIds);
        setSelectionAnchorId(before.anchorId);
        before.restoreWork();
      };
    },
    [revealInFocusGrid, selectableSessions, selectableSessionsById, selectedSessionIds, selectionAnchorId, work],
  );

  const handleSelectForeignRuntimeSession = useCallback(
    (
      session: TerminalSessionSummary,
      binding: OpenProjectBinding,
      event: React.MouseEvent | undefined,
      visibleSessionIds: string[],
    ) => {
      // Session clicks never rebind the tab. The row already carries a complete
      // OpenProjectBinding, so every runtime call can pin there even after the
      // dropdown released that checkout from the strip. Switching here used to
      // drag Lanes/PRs/Files onto a click that was only meant to focus the chat.
      machineRouter.rememberSessionPin(session, binding);
      return handleSelectSession(session.id, event, visibleSessionIds, binding);
    },
    [handleSelectSession, machineRouter],
  );

  /**
   * Opens the selected chat's Handoff surface from the session context menu.
   * The intent is queued before the selection so `AgentChatPane` can pick it up
   * whether it was already showing this chat or mounts a render later; selecting
   * the row also dives out of the board, which is where a handoff has room to
   * render.
   */
  const handleOpenChatHandoff = useCallback(
    (
      session: TerminalSessionSummary,
      intent: ChatHandoffIntent,
      binding?: OpenProjectBinding | null,
      options?: { machine?: string | null },
    ) => {
      // The menu carries the row's complete binding. Re-remember it before the
      // selection so a cross-machine slice reload between menu-open and select
      // cannot drop the entry and fall back to the tab's bound machine.
      if (binding) machineRouter.rememberSessionPin(session, binding);
      openChatHandoff(session.id, intent, options);
      // Pass the row's binding through: selecting a foreign-machine chat must
      // clear its woke marker on that machine, exactly like a plain row click.
      handleSelectSession(session.id, undefined, undefined, binding);
    },
    [handleSelectSession, machineRouter],
  );

  /**
   * Open the tab's one session context menu at a point. `handleContextMenu`
   * calls it for a real right-click; the chat actions pane's shell rows call it
   * through `ade:work:open-session-menu`, so both get the identical menu,
   * handlers and dialogs.
   */
  const openSessionContextMenuAt = useLatestCallback(
    (
      session: TerminalSessionSummary,
      point: { x: number; y: number },
      extras: SessionContextMenuExtras = {},
    ) => {
      let menuExtras = extras;
      // The row's machine, the tab's own copy included: a row of that copy
      // carries no binding, and the menu's snooze, settle and rule reads go
      // straight to the pin it is given.
      const binding = extras.binding ?? resolveSessionRuntimePin(session);
      // Header and shell requests have no list row. Resolve only in the
      // owning checkout: two machines can report the same lane id. Explicit
      // null from the list means it already found no actionable lane.
      if (extras.laneActions === undefined && binding) {
        const local = isActiveBindingPin(binding, projectBinding);
        const foreign = local ? undefined : crossMachineSlices.find((slice) => isActiveBindingPin(binding, slice.binding));
        const lane = (local ? work.lanes : foreign?.lanes)?.find((item) => item.id === session.laneId);
        menuExtras = {
          ...extras,
          machineId: foreign?.machineId ?? extras.machineId,
          machineName: foreign?.machineName ?? extras.machineName,
          ...resolveLaneMenuForRow(lane, foreign, {
            onToggleWorkPin: work.toggleWorkLanePinned,
            workPinnedLaneIds: work.workPinnedLaneIds,
          }),
        };
        const key = local ? session.laneId : foreignLaneKey(unionSlotIdOf(binding), session.laneId);
        const deleting = projectStore.getState().laneDeleteProgressByLaneId[key];
        if (deleting) menuExtras.readOnlyReason = `${getLaneDeleteStatusLabel(deleting)} lane`;
        else if (foreign && !foreign.online && !cloudMachineKeyAtRest(binding)) {
          menuExtras.readOnlyReason = `${foreign.machineName} is unavailable`;
        }
      }
      setBulkMenu(null);
      setContextMenu({ ...menuExtras, session, binding, x: point.x, y: point.y });
    },
  );

  const handleContextMenu = useLatestCallback(
    (
      session: TerminalSessionSummary,
      e: React.MouseEvent,
      extras: SessionContextMenuExtras = {},
    ) => {
      // Right-clicking a row inside a multi-selection acts on the selection, the
      // way Finder does; a row outside it — or a read-only row whose computer
      // cannot accept live bulk actions — opens its own single-row menu.
      if (!extras.readOnlyReason && selectedSessionIds.size > 1 && selectedSessionIds.has(session.id)) {
        setContextMenu(null);
        setBulkMenu({ x: e.clientX, y: e.clientY });
        return;
      }
      openSessionContextMenuAt(session, { x: e.clientX, y: e.clientY }, extras);
    },
  );
  const handleOpenChatSession = useLatestCallback(
    (session: AgentChatSession, options?: AgentChatSessionCreatedOptions) => {
      // Invalidate all cache entries so other views (e.g. Lanes tab) pick up
      // the new session on their next refresh.
      invalidateSessionListCache();
      const runtimePin = options?.runtimePin ?? null;
      const belongsToActiveBinding = !runtimePin || runtimePin.key === projectBinding?.key;
      // A draft launched on another machine is already owned by the
      // cross-machine union. Inserting it into the active binding's optimistic
      // list invents a UUID-named local lane until that placeholder expires.
      if (belongsToActiveBinding) {
        work.upsertOptimisticChatSession(session);
      } else if (runtimePin) {
        seedCrossMachineOptimisticChatSession(session, runtimePin, options?.laneName);
      }
      if (options?.activate !== false) {
        if (belongsToActiveBinding) {
          work.selectLane(session.laneId);
        }
        work.focusSession(session.id);
        work.openSessionTab(session.id);
      }
      void work.refresh({ showLoading: false, force: true }).catch((err: unknown) => {
        console.error("[TerminalsPage] refresh after opening chat session failed", {
          sessionId: session.id,
          laneId: session.laneId,
          err,
        });
      });
    },
  );

  // Focus a session, reading its lane and pin from the CURRENT session list.
  // Callers (spawn cards, subagents pane) often don't know the target's lane;
  // resolving it here lands cross-lane jumps on the right lane instead of
  // focusing an off-lane session.
  const applySessionFocus = useLatestCallback((sessionId: string, laneHint: string | null) => {
    const session = work.sessionsById.get(sessionId) ?? null;
    const laneId = laneHint ?? session?.laneId ?? null;
    const runtimePin = resolveSessionRuntimePin(session ?? { id: sessionId, sessionId, laneId });
    // Only the tab's own copy has its lanes in the tab's lane list.
    if (laneId && (!runtimePin || runtimePin.key === projectBinding?.key)) work.selectLane(laneId);
    work.focusSession(sessionId);
    work.openSessionTab(sessionId);
    work.setSelectedSessionId(sessionId);
  });

  // Read the latest `sessionsById` after an async refresh/hydration finishes so
  // the `.then()` continuation never evaluates a stale closure map.
  const hasLoadedSession = useLatestCallback((sessionId: string) => work.sessionsById.has(sessionId));

  // A jump to a chat the list had not loaded yet. The refresh resolves before
  // React renders the new list, so focusing right after it still reads the
  // old one; this waits for the next list instead, then focuses (and selects
  // the lane) once — or drops the jump if that list still lacks the chat.
  const pendingSessionFocusRef = useRef<{ sessionId: string; laneHint: string | null; refreshed: boolean } | null>(null);
  useEffect(() => {
    const pending = pendingSessionFocusRef.current;
    if (!pending?.refreshed) return;
    pendingSessionFocusRef.current = null;
    if (work.sessionsById.has(pending.sessionId)) applySessionFocus(pending.sessionId, pending.laneHint);
  }, [applySessionFocus, work.sessionsById]);

  const surfaceScopeKey = projectBinding?.key?.trim() || projectRoot?.trim() || null;

  // Jump-to-session bridge for spawned-chat deep links: `onOpenSession`
  // dispatches `ade:work:select-session`; this is the
  // listener that actually focuses the target chat in the Work tab. Without it
  // the buttons are dead (the event had no subscriber).
  useEffect(() => {
    const matchesSurface = (detail?: { projectScopeKey?: string | null } | null): boolean => {
      const requestedScope = detail?.projectScopeKey?.trim() || null;
      if (requestedScope) {
        return surfaceScopeKey ? requestedScope === surfaceScopeKey : workPageActive;
      }
      return workPageActive;
    };
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{
        sessionId?: string;
        laneId?: string;
        projectScopeKey?: string | null;
        /**
         * Set only by callers that can target a session on ANOTHER machine —
         * currently the command palette, whose thread search spans the same
         * cross-machine union the Work sidebar shows. Without it a foreign
         * session id would be focused against the locally-bound project and
         * silently resolve to nothing (or, worse, a same-id local session).
         */
        binding?: OpenProjectBinding | null;
      }>).detail;
      // Ignore events aimed at another warm-mounted ProjectSurface BEFORE
      // calling preventDefault(), so parked tabs never swallow or steal
      // the active project's session focus.
      if (!matchesSurface(detail)) return;
      const requestedId = detail?.sessionId?.trim() || null;
      // A child started from another computer names its parent by that
      // computer's address: open the parent's own row, on the parent's machine,
      // not on the machine of the child that asked.
      const sessionId = parentChatRowId(requestedId);
      if (!sessionId) return;
      leaveSetup();
      // Heard: `focusWorkSession` keeps no copy for a later mount.
      event.preventDefault();
      const binding = sessionId !== requestedId
        ? resolveSessionRuntimePin({ id: sessionId, sessionId, laneId: null })
        : detail.binding ?? null;
      // Session focus never rebinds the tab — same rule as a sidebar click.
      // The binding (command palette, foreign thread) is a pin for Work tools,
      // not a request to drag Lanes/PRs/Files onto that machine.
      if (binding) {
        machineRouter.rememberSessionPin(
          { id: sessionId, sessionId, laneId: detail.laneId ?? null },
          binding,
        );
      }
      const laneHint = detail.laneId ?? null;
      const loaded = work.sessionsById.has(sessionId);
      const isForeignTarget = Boolean(binding && binding.key !== projectBinding?.key);
      // Start on-demand hydration BEFORE focusing so `hydratingSessionIds`
      // protects this session from the open-tab pruner in the same render batch.
      const hydrationPromise = !loaded
        ? work.ensureSessionLoaded(sessionId, binding, laneHint)
        : null;
      // Opening a chat dives out of the board and into its grid tile (or out
      // of the grid), as a row click does: otherwise it is selected and not shown.
      if (work.workViewMode === "board") work.setWorkViewMode("list");
      if (revealInFocusGrid(sessionId, true)) dropPendingGridReveal();
      else queueGridReveal(sessionId);
      if (loaded) pendingSessionFocusRef.current = null;
      applySessionFocus(sessionId, laneHint);
      // A chat created a moment ago or an older settled chat outside the
      // bounded list page (e.g. opened from Lanes or "Open parent thread") is
      // not in `sessionsById` yet. Hydrate it by id (and refresh local lists
      // for local launches), then focus again once the row lands.
      if (!loaded) {
        const pending = { sessionId, laneHint, refreshed: false };
        pendingSessionFocusRef.current = pending;
        void Promise.all([
          hydrationPromise,
          ...(isForeignTarget
            ? []
            : [
                refreshLanes().catch(() => undefined),
                work.refresh({ force: true }).catch(() => undefined),
              ]),
        ]).then(([hydrated]) => {
          if (pendingSessionFocusRef.current !== pending) return;
          const resolvedLaneHint = hydrated?.laneId ?? laneHint;
          if (hydrated && binding) {
            machineRouter.rememberSessionPin(
              { id: sessionId, sessionId, laneId: resolvedLaneHint },
              binding,
            );
          }
          if (hydrated || hasLoadedSession(sessionId)) {
            pendingSessionFocusRef.current = null;
            applySessionFocus(sessionId, resolvedLaneHint);
            return;
          }
          pending.laneHint = resolvedLaneHint;
          pending.refreshed = true;
        });
      }
    };
    window.addEventListener("ade:work:select-session", handler as EventListener);
    // A request sent before this tab first mounted (a window on Settings
    // opening a chat): taken once, on the first run, only if aimed at this project.
    const pendingSelection = takePendingWorkSessionSelection(matchesSurface);
    if (pendingSelection) handler(new CustomEvent("ade:work:select-session", { detail: pendingSelection }));
    return () => window.removeEventListener("ade:work:select-session", handler as EventListener);
  }, [applySessionFocus, dropPendingGridReveal, hasLoadedSession, leaveSetup, machineRouter, projectBinding?.key, queueGridReveal, refreshLanes, resolveSessionRuntimePin, revealInFocusGrid, surfaceScopeKey, work, workPageActive]);

  // A pane that cannot mount the menu itself (the chat actions pane's shell
  // rows) asks for it here, so there is still exactly one menu host. Only the
  // active Work surface listens so parked warm surfaces never stack portaled
  // context menus on top of the active project.
  useEffect(() => {
    if (!workContentActive) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{
        session?: TerminalSessionSummary;
        x?: number;
        y?: number;
        binding?: OpenProjectBinding | null;
      }>).detail;
      if (!detail?.session) return;
      const x = typeof detail.x === "number" && Number.isFinite(detail.x) ? detail.x : 0;
      const y = typeof detail.y === "number" && Number.isFinite(detail.y) ? detail.y : 0;
      openSessionContextMenuAt(detail.session, { x, y }, { binding: detail.binding ?? null });
    };
    window.addEventListener("ade:work:open-session-menu", handler as EventListener);
    return () => window.removeEventListener("ade:work:open-session-menu", handler as EventListener);
  }, [openSessionContextMenuAt, workContentActive]);

  const handleGoToLane = useCallback(
    (
      session: TerminalSessionSummary,
      binding?: OpenProjectBinding | null,
    ) => {
      // A session on another machine opens its lane in this tab's Lanes list,
      // which lists every machine's lanes. The project tab never changes
      // machine to show one lane.
      if (binding) {
        work.navigate(openLaneOnMachinePath(session.laneId, unionSlotIdOf(binding), session.id));
        return;
      }
      work.selectLane(session.laneId);
      work.focusSession(session.id);
      work.navigate(openLaneInLanesTabPath(session.laneId, session.id));
    },
    [unionSlotIdOf, work],
  );

  const handleGoToLaneById = useLatestCallback(
    (laneId: string) => {
      work.selectLane(laneId);
      work.navigate(openLaneInLanesTabPath(laneId));
    },
  );

  // After a delete: Undo reopens the chat on the machine it was deleted from
  // (the same pin), and the link opens Settings › Recently deleted there. A
  // chat that never reached its agent is not kept, so it gets neither.
  // `takeBack`: its sleeping computer has not deleted it yet, so Undo takes the
  // delete back at the account and Recently deleted does not list it.
  const showDeletedChatToast = useLatestCallback(
    (
      session: TerminalSessionSummary,
      label: string,
      pin: OpenProjectBinding | null,
      recoverable: boolean,
      takeBack?: AtRestDelete["takeBack"],
      /** Delete Lead says it in its own row: only its Undo is wanted. */
      quiet?: boolean,
    ): ToastCardAction | null => {
      const toastId = `chat-deleted:${session.id}`;
      const noun = isTrackedAgentCliSession(session) ? "CLI session" : "Chat";
      if (!recoverable) {
        if (!quiet) showToast({ id: toastId, tone: "info", title: `${noun} deleted`, message: label });
        return null;
      }
      const failed = (error: unknown) => {
        showToast({
          id: toastId,
          tone: "error",
          title: `Couldn't reopen that ${noun === "Chat" ? "chat" : "CLI session"}`,
          message: formatMachineActionError(error, "Reopen"),
          actions: [{ label: "Recently deleted", onClick: openRecentlyDeleted }],
        });
      };
      const undoAtRest = (restore: AtRestDelete["takeBack"]) => {
        void restore()
          .then((restored) => {
            // Its computer woke and deleted it: it comes back from there.
            if (!restored) return undo();
            showToast({ id: toastId, tone: "success", title: `${noun} restored`, message: label });
          })
          .catch(failed);
      };
      const undo = () => {
        const id = savedTerminalAddress(session.id)?.sessionId ?? session.id;
        void withChatPin(pin, async (chatPin) => window.ade.agentChat.reopenDeleted({ id }, await awakeSessionPin(chatPin, session.id)))
          .then(async (result) => {
            invalidateSessionListCache();
            // The select handler loads the seconds-old chat, then opens it.
            window.dispatchEvent(new CustomEvent("ade:work:select-session", {
              detail: { sessionId: result.chatSessionId, laneId: result.laneId, ...(pin ? { binding: pin } : {}) },
            }));
            // A CLI that could not resume its conversation started fresh, and says why.
            showToast({ id: toastId, tone: "success", title: `${noun} reopened`, message: result.notice ? `${label}. ${result.notice}` : label });
          })
          .catch(failed);
      };
      const openRecentlyDeleted = () => navigateToAppTarget({
        kind: "settings",
        entryId: "storage.recentlyDeleted",
        ...(pin ? { machineId: machineIdForBinding(pin) } : {}),
      });
      const undoAction: ToastCardAction = { label: "Undo", onClick: takeBack ? () => undoAtRest(takeBack) : undo };
      if (quiet) return undoAction;
      showToast({
        id: toastId,
        tone: "info",
        title: `${noun} deleted`,
        message: label,
        // Long enough to notice the mistake and press Undo.
        durationMs: READABLE_TOAST_DURATION_MS,
        actions: [
          undoAction,
          ...(takeBack ? [] : [{ label: "Recently deleted", onClick: openRecentlyDeleted }]),
        ],
      });
      return undoAction;
    },
  );

  const finalizeDeletedChatUi = useCallback(
    async (
      session: TerminalSessionSummary,
      pin: OpenProjectBinding | null,
      recoverable: boolean,
      takeBack?: () => Promise<boolean>,
      quiet?: boolean,
    ): Promise<ToastCardAction | null> => {
      const label = (session.goal ?? session.title).trim() || "this chat";
      invalidateSessionListCache();
      if (pin) {
        cancelCrossMachineOptimisticChatSession(pin, session.id);
      }
      clearAgentChatSessionViewCacheForSessions([session.id]);
      releaseRetainedChatSession(session.id);
      work.removeSessionFromList(session.id);
      work.closeTab(session.id);
      setContextMenu((current) => (current?.session.id === session.id ? null : current));
      setInfoPopover((current) => (current?.session.id === session.id ? null : current));
      const undo = showDeletedChatToast(session, label, pin ?? null, recoverable, takeBack, quiet);
      if (recoverable) noteTipMoment("deleted-chat");
      const refreshed = work.refresh({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
        console.error("[TerminalsPage] refresh after delete failed", { sessionId: session.id, refreshErr });
      });
      // Delete Lead's row waits for this to say the Lead is gone.
      if (!quiet) await refreshed;
      return undo;
    },
    [showDeletedChatToast, work],
  );

  const finalizeReconciledLeadDelete = useCallback(
    (session: TerminalSessionSummary, runtimePin: OpenProjectBinding | null) =>
      finalizeDeletedChatUi(session, runtimePin ?? resolveSessionRuntimePin(session), true, undefined, true),
    [finalizeDeletedChatUi, resolveSessionRuntimePin],
  );

  /** Deletes a chat the person already agreed to delete. Throws when it could not: the caller says so. */
  const executeDeleteChatConfirmed = useCallback(
    async (
      session: TerminalSessionSummary,
      runtimePin?: OpenProjectBinding | null,
      options: {
        keepSubagents?: boolean;
        allowAtRest?: boolean;
        beforeRetry?: () => Promise<void | "proceed" | "already_deleted">;
        /** No notice of its own: the caller shows the Undo it resolves with. */
        quiet?: boolean;
      } = {},
    ): Promise<ToastCardAction | null> => {
      const label = (session.goal ?? session.title).trim() || "this chat";
      // A caller supplies a binding only when the row was rendered under a
      // foreign machine group. Ownership is not a property of where the row was
      // drawn: the info popover has no binding to pass, and a stale row can sit
      // in the active roster while its session lives elsewhere. Delete now
      // resolves the owning machine the same way resume/continue/stop already
      // do, instead of defaulting to whichever machine the tab is bound to.
      const pin = runtimePin ?? resolveSessionRuntimePin(session);

      setSessionActionError(null);
      setDeletingSessionId(session.id);
      const closeMenus = () => {
        setContextMenu((current) => (current?.session.id === session.id ? null : current));
        setInfoPopover((current) => (current?.session.id === session.id ? null : current));
      };
      try {
        if (hasPendingChatLaunch(session.id)) {
          await cancelChatLaunch(session.id, { restorePrompt: false });
          work.closeTab(session.id);
          closeMenus();
          return showDeletedChatToast(session, label, null, false, undefined, options.quiet);
        }
        const result = await deleteChatOrThrow(session.id, pin, {
          permanent: cloudComputerGone(pin),
          keepSubagents: options.keepSubagents,
          allowAtRest: options.allowAtRest,
          beforeRetry: options.beforeRetry,
        });
        // An older machine returns nothing: keep its Undo.
        const recoverable = result?.recoverable !== false;
        return await finalizeDeletedChatUi(session, pin ?? null, recoverable, result?.takeBack, options.quiet);
      } catch (err: unknown) {
        console.error("[TerminalsPage] delete chat failed", { sessionId: session.id, err });
        throw err;
      } finally {
        setDeletingSessionId((current) => (current === session.id ? null : current));
      }
    },
    [finalizeDeletedChatUi, resolveSessionRuntimePin, setSessionActionError, showDeletedChatToast, work],
  );

  const handleDeleteChat = useCallback(
    async (
      session: TerminalSessionSummary,
      runtimePin?: OpenProjectBinding | null,
    ) => {
      const label = (session.goal ?? session.title).trim() || "this chat";
      const pin = runtimePin ?? resolveSessionRuntimePin(session);
      // What the question says is what is agreed to: read once, for both.
      const permanent = cloudComputerGone(pin);
      if (!(await readBorrowersOnce(pin))) return;
      const runnerWarning = borrowedRunnersWarningForChats([session.id], "chat", [session]);
      const confirmed = await confirmDialog({
        title: "Delete chat?",
        // The chat's own title on one truncated line; the hint stays one line too.
        message: borrowedLead(runnerWarning, (
          <>
            <span className="line-clamp-2 break-words font-medium text-fg/80" title={label}>{label}</span>
            <span className="block break-words">
              {permanent ? "Its computer was deleted, so this can't be undone." : "A chat with messages can come back from Recently deleted."}
            </span>
            <span className="block break-words">Its subagents are deleted too.</span>
          </>
        )),
        icon: <Trash size={16} weight="duotone" />,
        confirmLabel: "Delete chat",
        // Wide enough that a typical long chat title shows in full.
        size: "md",
        destructive: true,
      });
      if (!confirmed) return;

      void executeDeleteChatConfirmed(session, runtimePin).catch((err: unknown) => {
        setSessionActionError(formatMachineActionError(err, "Delete"));
      });
    },
    [executeDeleteChatConfirmed, resolveSessionRuntimePin, setSessionActionError],
  );

  const liveLeadLocalStateRef = useRef({ lanes: sortedLanes, sessions: work.listSessions });
  liveLeadLocalStateRef.current = { lanes: sortedLanes, sessions: work.listSessions };

  const leadActions = useLeadActions({
    listSessions: work.listSessions,
    lanes: sortedLanes,
    projectBinding: projectBinding ?? null,
    resolvePin: resolveSessionRuntimePin,
    onDeletePlainChat: (session, pin) => void handleDeleteChat(session, pin),
  });

  // The window opens on this page, which another project may have parked by now: bring it back first.
  const reviewLeadDelete = useLatestCallback((session: TerminalSessionSummary, pin: OpenProjectBinding | null) => {
    leadActions.reviewDelete(session, pin);
    const front = rootAppStoreApi.getState();
    const back = !projectBinding || front.projectBinding?.key === projectBinding.key ? null
      : projectBinding.kind === "remote" ? front.switchRemoteProject(projectBinding.targetId, projectBinding.projectId)
        : front.switchProjectToPath(projectBinding.rootPath);
    void Promise.resolve(back)
      .then(() => navigateToAppTarget({ kind: "route", route: "/work" }))
      .catch((error: unknown) => console.warn("[TerminalsPage] bringing the Lead's project back failed", error));
  });

  const handleDeleteSession = useCallback(
    async (
      session: TerminalSessionSummary,
      runtimePin?: OpenProjectBinding | null,
    ) => {
      const label = (session.goal ?? session.title).trim() || "this session";
      const agentCli = isTrackedAgentCliSession(session);
      const pin = runtimePin ?? resolveSessionRuntimePin(session);
      const recoverable = agentCli && !cloudComputerGone(pin);
      if (!(await readBorrowersOnce(pin))) return;
      const runnerWarning = borrowedRunnersWarningForChats([session.id], "session", [session]);
      const confirmed = await confirmDialog({
        title: `Delete "${label}"?`,
        message: borrowedLead(
          runnerWarning,
          recoverable
            ? `A CLI session can come back from Recently deleted, resuming its conversation when ${BRAND.NAME} knows it. Its subagents are deleted too.`
            : `This permanently removes the saved terminal session from ${BRAND.NAME}.`,
        ),
        confirmLabel: "Delete",
        destructive: true,
      });
      if (!confirmed) return;

      setSessionActionError(null);
      setDeletingSessionId(session.id);
      // Same ownership resolution as `handleDeleteChat` — see the note there.
      const deletion = withChatPin(pin, async (chatPin): Promise<{ recoverable: boolean; takeBack?: AtRestDelete["takeBack"] } | void> => {
        const atRest = await deleteAtRest(session.id, chatPin, !recoverable);
        if (atRest) return atRest;
        return agentCli
          ? deleteAgentCliSession(session.id, chatPin)
          : window.ade.sessions.delete({ sessionId: session.id }, chatPin);
      });
      void deletion
        .then(async (result) => {
          invalidateSessionListCache();
          if (pin && pin.key !== projectBinding?.key) {
            cancelCrossMachineOptimisticChatSession(pin, session.id);
          }
          work.removeSessionFromList(session.id);
          work.closeTab(session.id);
          setContextMenu((current) => (current?.session.id === session.id ? null : current));
          setInfoPopover((current) => (current?.session.id === session.id ? null : current));
          if (agentCli) showDeletedChatToast(session, label, pin ?? null, result?.recoverable === true, result?.takeBack);
          await work.refresh({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
            console.error("[TerminalsPage] refresh after session delete failed", { sessionId: session.id, refreshErr });
          });
        })
        .catch((err: unknown) => {
          console.error("[TerminalsPage] delete session failed", { sessionId: session.id, err });
          setSessionActionError(formatMachineActionError(err, "Delete"));
        })
        .finally(() => {
          setDeletingSessionId((current) => (current === session.id ? null : current));
        });
    },
    [projectBinding?.key, resolveSessionRuntimePin, setSessionActionError, showDeletedChatToast, work],
  );

  const handleStopAndDeleteSession = useCallback(
    (
      session: TerminalSessionSummary,
      runtimePin?: OpenProjectBinding | null,
    ) => {
      void (async () => {
        const label = (session.goal ?? session.title).trim() || "this session";
        const agentCli = isTrackedAgentCliSession(session);
        if (!(await readBorrowersOnce(runtimePin ?? resolveSessionRuntimePin(session)))) return;
        const runnerWarning = borrowedRunnersWarningForChats([session.id], "session", [session]);
        const confirmed = await confirmDialog({
          title: "Stop and delete session",
          message: borrowedLead(
            runnerWarning,
            agentCli
              ? `Stop "${label}" and delete it?\n\nIt can come back from Recently deleted, resuming its conversation when ${BRAND.NAME} knows it. Its subagents are deleted too.`
              : `Stop the runtime for "${label}" and permanently delete it?\n\nThis terminates the running process and removes the saved session from ${BRAND.NAME}.`,
          ),
          confirmLabel: "Stop & delete",
          destructive: true,
        });
        if (!confirmed) return;

        setSessionActionError(null);
        setDeletingSessionId(session.id);
        // The session-delete service stops a running runtime before removing the
        // record, so a single call covers both steps for CLI and shell sessions.
        try {
          const pin = runtimePin ?? resolveSessionRuntimePin(session);
          const cliResult = agentCli ? await deleteAgentCliSession(session.id, pin ?? null) : null;
          if (!agentCli) {
            await (window.ade.sessions.delete({ sessionId: session.id }, requireChatPin(pin)));
          }
          invalidateSessionListCache();
          if (pin && pin.key !== projectBinding?.key) {
            cancelCrossMachineOptimisticChatSession(pin, session.id);
          }
          work.removeSessionFromList(session.id);
          work.closeTab(session.id);
          setContextMenu((current) => (current?.session.id === session.id ? null : current));
          setInfoPopover((current) => (current?.session.id === session.id ? null : current));
          if (cliResult) showDeletedChatToast(session, label, pin ?? null, cliResult.recoverable);
          await work.refresh({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
            console.error("[TerminalsPage] refresh after stop-and-delete failed", { sessionId: session.id, refreshErr });
          });
        } catch (err: unknown) {
          console.error("[TerminalsPage] stop-and-delete session failed", { sessionId: session.id, err });
          setSessionActionError(formatMachineActionError(err, "Stop and delete"));
        } finally {
          setDeletingSessionId((current) => (current === session.id ? null : current));
        }
      })();
    },
    [projectBinding?.key, resolveSessionRuntimePin, setSessionActionError, showDeletedChatToast, work],
  );

  const selectedSessions = useMemo(
    () => [...selectedSessionIds]
      .map((id) => selectableSessionsById.get(id))
      .filter((session): session is TerminalSessionSummary => session != null),
    [selectableSessionsById, selectedSessionIds],
  );
  // The bulk menu lists and grids the selection in sidebar order, not click
  // order: this tab's roster first, then each other machine's rows.
  const selectedSessionsInSidebarOrder = useMemo(
    () => [...selectableSessionsById.values()].filter((session) => selectedSessionIds.has(session.id)),
    [selectableSessionsById, selectedSessionIds],
  );
  // A bulk menu whose selection fell below two rows (a refresh dropped one) is
  // closed, not parked to reappear at stale coordinates.
  useEffect(() => {
    if (selectedSessionsInSidebarOrder.length < 2) setBulkMenu(null);
  }, [selectedSessionsInSidebarOrder.length]);

  // One selected row's delete, routed to the machine that owns it. Bulk delete
  // used to call the unpinned RPC for every row, so a selection spanning
  // machines sent every id to whichever machine the tab happened to be bound
  // to — the same misrouting the single-row path had.
  const deleteSelectedSession = useCallback(
    async (session: TerminalSessionSummary, permanent: boolean) => {
      const pin = resolveSessionRuntimePin(session);
      if (hasPendingChatLaunch(session.id)) {
        await cancelChatLaunch(session.id, { restorePrompt: false });
        return;
      }
      if (pin && await deleteAtRest(session.id, pin, permanent)) {
        clearAgentChatSessionViewCacheForSessions([session.id]);
        releaseRetainedChatSession(session.id);
        return;
      }
      if (isChatToolType(session.toolType)) {
        await (window.ade.agentChat.delete({ sessionId: session.id }, requireChatPin(pin)));
        if (pin) cancelCrossMachineOptimisticChatSession(pin, session.id);
        clearAgentChatSessionViewCacheForSessions([session.id]);
        releaseRetainedChatSession(session.id);
        return;
      }
      if (isTrackedAgentCliSession(session)) {
        // Kept in Recently deleted, like a chat in the same selection.
        await deleteAgentCliSession(session.id, pin ?? null);
        if (pin) cancelCrossMachineOptimisticChatSession(pin, session.id);
        return;
      }
      await (window.ade.sessions.delete({ sessionId: session.id }, requireChatPin(pin)));
      if (pin) cancelCrossMachineOptimisticChatSession(pin, session.id);
    },
    [resolveSessionRuntimePin],
  );

  const handleBulkCloseSelected = useCallback(async () => {
    const running = selectedSessions.filter(canBulkStopSession);
    if (!running.length) return;
    const confirmed = await confirmDialog({
      title: `Stop ${running.length} running runtime${running.length === 1 ? "" : "s"}?`,
      message: `This terminates the underlying CLI or shell process for each selected running session. Saved transcripts stay in ${BRAND.NAME}.`,
      confirmLabel: "Stop",
      destructive: true,
    });
    if (!confirmed) return;

    setSessionActionError(null);
    void Promise.allSettled(
      running.map((session) => {
        if (session.ptyId) {
          return work.stopRuntime(session.ptyId, session.id);
        }
        return Promise.resolve();
      }),
    )
      .then((results) => {
        const failed = results.filter((result) => result.status === "rejected").length;
        if (failed > 0) {
          setSessionActionError(`Stop failed for ${failed} selected runtime${failed === 1 ? "" : "s"}.`);
        }
        setSelectedSessionIds(keepEmptySet);
        setSelectionAnchorId(null);
        invalidateSessionListCache();
        return work.refresh({ showLoading: false, force: true });
      })
      .catch((err: unknown) => {
        setSessionActionError(formatMachineActionError(err, "Stop"));
      });
  }, [selectedSessions, setSessionActionError, work]);

  const handleBulkDeleteSelected = useCallback(async () => {
    const deletable = selectedSessions.filter(canBulkDeleteSession);
    if (!deletable.length) {
      // Never a silent no-op: the header button is only offered when something
      // is selected, so reaching here means the selection and the deletable set
      // disagree, and the user is owed a reason rather than a dead button.
      setSessionActionError("Nothing to delete: stop the selected running sessions first, or use Stop & delete.");
      return;
    }
    const lostIds = new Set(deletable.filter((session) => cloudComputerGone(resolveSessionRuntimePin(session))).map((session) => session.id));
    const lost = lostIds.size;
    if (!(await readBorrowersOnce(...deletable.map(resolveSessionRuntimePin)))) return;
    const runnerWarning = borrowedRunnersWarningForChats(
      deletable.map((session) => session.id),
      deletable.length === 1 ? "session" : "sessions",
      deletable,
    );
    const confirmed = await confirmDialog({
      title: `Delete ${deletable.length} selected session${deletable.length === 1 ? "" : "s"}?`,
      message: borrowedLead(
        runnerWarning,
        lost
          ? `${lost === deletable.length ? "This can't be undone" : `${lost} of them can't come back`}: ${lost === 1 ? "its" : "their"} computer was deleted. Any subagents are deleted too.`
          : "Chats and CLI sessions can come back from Recently deleted; shells are removed for good. Any subagents are deleted too.",
      ),
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;

    setSessionActionError(null);
    setDeletingSessionId("bulk");
    void allSettledWithConcurrency(
      deletable,
      BULK_SESSION_DELETE_CONCURRENCY,
      // Every row is routed to the machine that owns it, and each is settled
      // independently: one row that cannot be deleted must not take the rest of
      // the batch down with it.
      (session) => deleteSelectedSession(session, lostIds.has(session.id)),
    )
      .then(async (results) => {
        const failed = results.filter((result) => result.status === "rejected").length;
        const succeededIds = deletable
          .filter((_, index) => results[index]?.status === "fulfilled")
          .map((session) => session.id);
        for (const sessionId of succeededIds) {
          work.removeSessionFromList(sessionId);
          work.closeTab(sessionId);
        }
        setSelectedSessionIds(keepEmptySet);
        setSelectionAnchorId(null);
        setContextMenu(null);
        setInfoPopover(null);
        invalidateSessionListCache();
        await work.refresh({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
          console.error("[TerminalsPage] refresh after bulk delete failed", { refreshErr });
        });
        if (failed > 0) {
          const firstFailure = results.find((result) => result.status === "rejected");
          console.error("[TerminalsPage] bulk delete had failures", { failed, firstFailure });
          setSessionActionError(
            `${deletable.length - failed} of ${deletable.length} deleted. ${
              formatMachineActionError(
                firstFailure?.status === "rejected" ? firstFailure.reason : null,
                "Delete",
              )
            }`,
          );
        }
      })
      .catch((err: unknown) => {
        setSessionActionError(formatMachineActionError(err, "Delete"));
      })
      .finally(() => {
        setDeletingSessionId((current) => (current === "bulk" ? null : current));
      });
  }, [deleteSelectedSession, resolveSessionRuntimePin, selectedSessions, setSessionActionError, work]);

  const handleRefreshOrphanSessions = useCallback(() => {
    setSessionActionError(null);
    setDeletingSessionId("orphan-refresh");
    invalidateSessionListCache();
    void work.refresh({ showLoading: false, force: true })
      .catch((error: unknown) => {
        setSessionActionError(formatMachineActionError(error, "Refresh"));
      })
      .finally(() => {
        setDeletingSessionId((current) => (current === "orphan-refresh" ? null : current));
      });
  }, [setSessionActionError, work]);

  const handleBulkStopAndDeleteSelected = useCallback(() => {
    void (async () => {
      // Operates on the entire selection: chats delete directly, while running
      // CLI/shell sessions are stopped and then deleted by the session-delete
      // service. This is what makes a mixed selection deletable in one action.
      const targets = selectedSessions;
      if (!targets.length) return;
      const runningCount = targets.filter(canBulkStopSession).length;
      if (!(await readBorrowersOnce(...targets.map(resolveSessionRuntimePin)))) return;
      const runnerWarning = borrowedRunnersWarningForChats(
        targets.map((session) => session.id),
        targets.length === 1 ? "session" : "sessions",
        targets,
      );
      const confirmed = await confirmDialog({
        title: "Stop and delete sessions",
        message: borrowedLead(
          runnerWarning,
          `Stop ${runningCount} running runtime${runningCount === 1 ? "" : "s"} and permanently delete ${targets.length} selected session${targets.length === 1 ? "" : "s"}?\n\nThis terminates running CLI and shell processes, then removes every selected session from ${BRAND.NAME}. Any subagents are deleted too.`,
        ),
        confirmLabel: "Stop & delete",
        destructive: true,
      });
      if (!confirmed) return;

      setSessionActionError(null);
      setDeletingSessionId("bulk");
      try {
        const results = await allSettledWithConcurrency(
          targets,
          BULK_SESSION_DELETE_CONCURRENCY,
          (session) => deleteSelectedSession(session, true),
        );
        const failed = results.filter((result) => result.status === "rejected").length;
        const succeededIds = targets
          .filter((_, index) => results[index]?.status === "fulfilled")
          .map((session) => session.id);
        for (const sessionId of succeededIds) {
          work.removeSessionFromList(sessionId);
          work.closeTab(sessionId);
        }
        setSelectedSessionIds(keepEmptySet);
        setSelectionAnchorId(null);
        setContextMenu(null);
        setInfoPopover(null);
        invalidateSessionListCache();
        await work.refresh({ showLoading: false, force: true }).catch((refreshErr: unknown) => {
          console.error("[TerminalsPage] refresh after bulk stop-and-delete failed", { refreshErr });
        });
        if (failed > 0) {
          const firstFailure = results.find((result) => result.status === "rejected");
          console.error("[TerminalsPage] bulk stop-and-delete had failures", { failed, firstFailure });
          setSessionActionError(
            `${targets.length - failed} of ${targets.length} deleted. ${
              formatMachineActionError(
                firstFailure?.status === "rejected" ? firstFailure.reason : null,
                "Stop and delete",
              )
            }`,
          );
        }
      } catch (err: unknown) {
        setSessionActionError(formatMachineActionError(err, "Stop and delete"));
      } finally {
        setDeletingSessionId((current) => (current === "bulk" ? null : current));
      }
    })();
  }, [deleteSelectedSession, resolveSessionRuntimePin, selectedSessions, setSessionActionError, work]);

  const finalizeCliResumeResult = useCallback(
    async (
      session: TerminalSessionSummary,
      pin: OpenProjectBinding | null,
      result: PtyResumeSessionResult,
    ) => {
      invalidateSessionListCache();
      // Patch the local sessions list with the freshly-resumed snapshot so the
      // Work view flips to TerminalView immediately. A pinned session belongs
      // to the cross-machine union, so its own sync round owns that snapshot and
      // lane selection instead of inventing a local lane here.
      const onTabCopy = !pin || pin.key === projectBinding?.key;
      if (result.session && onTabCopy) work.upsertSessionSnapshot(result.session);
      if (pin) {
        machineRouter.rememberSessionPin(
          { sessionId: result.sessionId, ptyId: result.session?.ptyId ?? session.ptyId },
          pin,
        );
      }
      try {
        await work.refresh({ showLoading: false, force: true });
      } catch {
        // Best-effort after reattach; the PTY events will also refresh state.
      }
      if (onTabCopy) work.selectLane(session.laneId);
      work.focusSession(result.sessionId);
      work.setActiveItemId(result.sessionId);
    },
    [machineRouter, projectBinding?.key, work],
  );

  const runCliResumeRequest = useCallback(
    async (
      session: TerminalSessionSummary,
      errorLabel: "Send" | "Resume",
      request: (pin: OpenProjectBinding | null) => Promise<PtyResumeSessionResult>,
    ) => {
      setSessionActionError(null);
      const pin = resolveSessionRuntimePin(session);
      try {
        const result = await request(pin);
        await finalizeCliResumeResult(session, pin, result);
      } catch (err) {
        setSessionActionError(formatMachineActionError(err, errorLabel));
        throw err;
      }
    },
    [finalizeCliResumeResult, resolveSessionRuntimePin, setSessionActionError],
  );

  const handleContinueCliSession = useLatestCallback(
    async (session: TerminalSessionSummary, text: string, launch: TerminalResumeLaunchConfig | null, attachments: AgentChatLocalFileRef[]) => {
      const args = {
        sessionId: session.id,
        text,
        expandMentions: true,
        ...(attachments.length ? { attachments } : {}),
        cols: 100,
        rows: 30,
        ...buildPtyContinuationLaunchFields(launch),
      };
      await runCliResumeRequest(session, "Send", (pin) => (
        window.ade.pty.sendToSession(args, requireChatPin(pin))
      ));
    },
  );

  const handleResumeCliSession = useLatestCallback(
    async (session: TerminalSessionSummary) => {
      const args = { sessionId: session.id, cols: 100, rows: 30 };
      await runCliResumeRequest(session, "Resume", (pin) => (
        window.ade.pty.resumeSession(args, requireChatPin(pin))
      ));
    },
  );

  const activeWorkSession = useMemo(
    () => (work.activeItemId ? work.sessionsById.get(work.activeItemId) ?? null : null),
    [work.activeItemId, work.sessionsById],
  );
  const activeWorkSessionRuntimePin = useMemo(
    () => (activeWorkSession ? resolveSessionRuntimePin(activeWorkSession) : null),
    [activeWorkSession, resolveSessionRuntimePin],
  );
  useEffect(() => {
    if (!activeWorkSession) return;
    // Stick the effective machine on focus, including the bound path (null pin).
    // After the dropdown moves, pinForSession returns this sticky pin so Git
    // and shells keep talking to the session's machine instead of the new tab.
    machineRouter.rememberSessionPin(activeWorkSession, activeWorkSessionRuntimePin);
  }, [activeWorkSession, activeWorkSessionRuntimePin, machineRouter]);

  const activeLaneId = useMemo(() => {
    if (activeWorkSession?.laneId) return activeWorkSession.laneId;
    if (work.draftLaneId && sortedLanes.some((lane) => lane.id === work.draftLaneId)) return work.draftLaneId;
    if (selectedLaneId && sortedLanes.some((lane) => lane.id === selectedLaneId)) return selectedLaneId;
    return sortedLanes.find((lane) => lane.laneType === "primary")?.id ?? sortedLanes[0]?.id ?? null;
  }, [activeWorkSession?.laneId, selectedLaneId, sortedLanes, work.draftLaneId]);
  // A chat on another machine is keyed by its machine, as its lane's delete was (see SessionListPane).
  const activeLaneDeleteKey = activeLaneId && activeWorkSessionRuntimePin
    && activeWorkSessionRuntimePin.key !== projectBinding?.key
    ? foreignLaneKey(unionSlotIdOf(activeWorkSessionRuntimePin), activeLaneId)
    : activeLaneId;
  const activeLaneDeleteProgress = useAppStore((state) => (
    activeLaneDeleteKey ? state.laneDeleteProgressByLaneId[activeLaneDeleteKey] ?? null : null
  ));

  const draftContextTargetId = useMemo(() => (
    !activeWorkSession && activeLaneId
      ? buildDraftContextTargetId(activeLaneId, work.draftKind)
      : null
  ), [activeLaneId, activeWorkSession, work.draftKind]);

  const contextTarget = useMemo<WorkSidebarContextTarget | null>(() => {
    if (!activeWorkSession) {
      return draftContextTargetId && activeLaneId
        ? {
            kind: "draft",
            draftTargetId: draftContextTargetId,
            laneId: activeLaneId,
            draftKind: work.draftKind,
          }
        : null;
    }
    if (activeWorkSession.laneId !== activeLaneId) return null;
    if (isChatToolType(activeWorkSession.toolType)) {
      // Insertion is a DOM event consumed by the chat pane on screen. A Studio
      // chat rendered here can receive context even while the tab dropdown
      // sits on another machine — the pane is already machine-addressed.
      return { kind: "chat", sessionId: activeWorkSession.id };
    }
    if (
      activeWorkSession.status === "running"
      && activeWorkSession.ptyId
      && isPtyContextInsertableToolType(activeWorkSession.toolType)
    ) {
      return {
        kind: "pty",
        sessionId: activeWorkSession.id,
        ptyId: activeWorkSession.ptyId,
        toolType: activeWorkSession.toolType,
      };
    }
    return null;
  }, [activeLaneId, activeWorkSession, draftContextTargetId, work.draftKind]);

  /**
   * Why context insertion is closed, for the one path that still needs words:
   * the error a tool throws if it tries anyway. NOT a banner — the pane no
   * longer explains a missing capability above controls it is still showing;
   * the panels drop those controls instead (`canInsertContext`).
   */
  let contextDisabledReason: string | null;
  if (!activeWorkSession && contextTarget) {
    // Draft context target is available -- no session needed.
    contextDisabledReason = null;
  } else if (!activeWorkSession) {
    contextDisabledReason = "Select a lane before inserting tool context.";
  } else if (activeWorkSession.laneId !== activeLaneId) {
    contextDisabledReason = "Open a Work session in the active lane to insert tool context.";
  } else if (!contextTarget && activeWorkSession.ptyId && activeWorkSession.status !== "running") {
    contextDisabledReason = `Continue this ${formatToolTypeLabel(activeWorkSession.toolType)} session before inserting tool context.`;
  } else if (!contextTarget) {
    // `formatToolTypeLabel` already ends in "session"/"chat" ("OpenCode CLI
    // session"), so a second "session" here read as "…CLI session session".
    contextDisabledReason = `This ${formatToolTypeLabel(activeWorkSession.toolType)} cannot receive inserted context.`;
  } else {
    contextDisabledReason = null;
  }

  // The tools pane publishes its tool to the lane's machine, also for a draft
  // with no session yet: the session's machine, else the lane's.
  const workToolsLanePin = useMemo(
    () => activeWorkSessionRuntimePin ?? (activeLaneId ? resolveSessionRuntimePin({ laneId: activeLaneId }) : null),
    [activeLaneId, activeWorkSessionRuntimePin, resolveSessionRuntimePin],
  );
  /** Leave the grid and open this chat in the normal view, where Tools live. */
  const openFocusChatInWork = useLatestCallback((sessionId: string) => {
    setSelectedSessionIds(keepEmptySet);
    setSelectionAnchorId(sessionId);
    pendingSessionFocusRef.current = null;
    work.setSelectedSessionId(sessionId);
    work.openSessionTab(sessionId);
    work.setWorkFocusGrid(false);
  });
  const workTools = useWorkToolsPane({
    active: workContentActive,
    activeSession: activeWorkSession,
    laneId: activeLaneId,
    runtimePin: activeWorkSessionRuntimePin,
    lanePin: workToolsLanePin,
    contextTarget,
    view: work,
    scopeKey: surfaceScopeKey,
    paneShown: work.workViewMode !== "board",
    focusGrid: focusGridMode ? { activeId: focus.activeId, openChat: openFocusChatInWork } : null,
  });
  const {
    workSidebarVisible,
    toggleWorkSidebar,
    terminalPaneOpen,
    toggleTerminalPane,
    openTerminalPane,
  } = workTools;

  // --- Cursor-style work grid: membership mutations ---
  // A session card dropped onto an existing grid tile. PaneTilingLayout already
  // spliced the dragged session into the tree at the hovered edge; here we only
  // update the grid set's membership and focus the dropped session.
  const handleAddSessionToGrid = useLatestCallback((draggedId: string, targetId: string, _edge: DropEdge) => {
    if (draggedId === targetId) return;
    work.setGridSets((prev) => addSessionBesideTarget(prev, {
      sessionId: draggedId,
      targetSessionId: targetId,
      projectKey: projectStateKey,
    }).gridSets);
    markFoundHere("grid-view");
    work.openSessionTab(draggedId);
    work.setActiveItemId(draggedId);
  });

  // A session card dropped onto a single (non-grid) session — create a new grid
  // from the pair, seeding the split tree to honor the drop edge.
  const handleCreateGridFromSingle = useLatestCallback((draggedId: string, targetId: string, edge: DropEdge) => {
    if (draggedId === targetId) return;
    const placeAfter = edge === "right" || edge === "bottom";
    const { gridSets: next, gridSetId } = addSessionBesideTarget(work.gridSets, {
      sessionId: draggedId,
      targetSessionId: targetId,
      projectKey: projectStateKey,
      placeAfterTarget: placeAfter,
    });
    const set = next.find((entry) => entry.id === gridSetId);
    if (set) {
      const preset = edge === "left" || edge === "right" ? "columns" : "rows";
      const tree: PaneSplit = buildWorkSessionTilingTree(set.sessionIds, preset);
      writeClientLayout("tiling", set.layoutId, tree, projectBinding);
    }
    work.setGridSets(next);
    markFoundHere("grid-view");
    work.openSessionTab(draggedId);
    work.setActiveItemId(draggedId);
  });

  // Remove a session from any grid it belongs to (right-click / drag-out) and
  // open it as a single session.
  const handleRemoveSessionFromGrid = useLatestCallback((sessionId: string) => {
    work.setGridSets((prev) => removeSessionFromGrids(prev, sessionId));
    work.openSessionTab(sessionId);
    work.setActiveItemId(sessionId);
  });

  const gridSessionIds = useMemo(
    () => work.gridSets.flatMap((set) => set.sessionIds),
    [work.gridSets],
  );

  // Bulk menu → grid: the selection becomes one new grid set, pulled out of any
  // set its members already sat in.
  const handleOpenSessionsInGrid = useCallback((sessionIds: string[]) => {
    const ids = sessionIds.filter((id) => work.sessionsById.has(id)).slice(0, MAX_WORK_GRID_TILES);
    if (ids.length < 2) return;
    const detached = ids.reduce((sets, id) => removeSessionFromGrids(sets, id), work.gridSets);
    const id = makeGridSetId();
    const layoutId = makeGridLayoutId(projectStateKey, id);
    writeClientLayout("tiling", layoutId, buildWorkSessionTilingTree(ids), projectBinding);
    work.setGridSets([...detached, { id, layoutId, sessionIds: ids }]);
    markFoundHere("grid-view");
    work.openSessionTab(ids[0]!);
    work.setActiveItemId(ids[0]!);
  }, [projectBinding, projectStateKey, work]);

  const handleRemoveSessionsFromGrid = useCallback((sessionIds: string[]) => {
    work.setGridSets((prev) => sessionIds.reduce((sets, id) => removeSessionFromGrids(sets, id), prev));
  }, [work]);

  const gridableSessionIds = useMemo(() => new Set(work.sessionsById.keys()), [work.sessionsById]);
  // The chat that started the menu's chat, named by its report items.
  const contextMenuParentId = parentChatRowId(contextMenu?.session.orchestrationParentSessionId);
  const contextMenuParent = contextMenuParentId ? work.sessionsById.get(contextMenuParentId) ?? null : null;
  const contextMenuParentTitle = contextMenuParent ? primarySessionLabel(contextMenuParent) : null;
  const localSessionIds = useMemo(() => new Set(work.sessions.map((session) => session.id)), [work.sessions]);

  // A selected row on another machine, as the Lanes tab will see it. Resolved
  // lazily on user action rather than subscribing TerminalsPage to every
  // cross-machine session tick.
  const foreignLaneForSession = useCallback((session: TerminalSessionSummary) => {
    const liveMachines = rootAppStoreApi.getState().crossMachineLanesByMachineId ?? {};
    const foreignSessionLanes = buildForeignSessionLanes(liveMachines, machineIdForBinding(projectBinding));
    const pin = resolveSessionRuntimePin(session);
    const own = pin ? foreignSessionLanes.get(unionSlotIdOf(pin))?.get(session.id) : undefined;
    if (own) return own;
    for (const bySessionId of foreignSessionLanes.values()) {
      const lane = bySessionId.get(session.id);
      if (lane) return lane;
    }
    return null;
  }, [projectBinding, resolveSessionRuntimePin, unionSlotIdOf]);

  // Bulk menu → Lanes tab, through the same `action=batch` deep link the Work
  // lane menu's "Manage N Open Lanes" already uses. `open` only selects them.
  // `laneIds` are Lanes-tab row keys and may name lanes on other machines. The
  // Lanes tab resolves those itself; only a lane on the tab's machine may go
  // into the shared store selection, which every other tab reads as local.
  const handleBulkLanes = useCallback((laneIds: string[], intent: BulkLaneIntent) => {
    if (!laneIds.length) return;
    const params = new URLSearchParams({
      action: intent === "open" ? "select" : "batch",
      laneId: laneIds[0]!,
      laneIds: laneIds.join(","),
    });
    if (intent === "archive" || intent === "delete") params.set("manageTab", intent);
    const firstLocalLaneId = laneIds.find((id) => work.lanes.some((lane) => lane.id === id));
    if (firstLocalLaneId) work.selectLane(firstLocalLaneId);
    work.navigate(`/lanes?${params.toString()}`);
  }, [work]);

  // Keep grid membership in sync with live sessions: drop members that no longer
  // exist (closed/deleted) and dissolve any set that falls below two tiles.
  const setGridSets = work.setGridSets;
  useEffect(() => {
    if (work.loading || !work.canPruneSessionIndex()) return;
    const liveIds = new Set(work.sessionsById.keys());
    setGridSets((prev) => {
      let changed = false;
      const next = prev
        .map((set) => {
          const filtered = set.sessionIds.filter((id) => liveIds.has(id));
          if (filtered.length !== set.sessionIds.length) changed = true;
          return { ...set, sessionIds: filtered };
        })
        .filter((set) => set.sessionIds.length >= 2);
      if (next.length !== prev.length) changed = true;
      return changed ? next : prev;
    });
  }, [work.canPruneSessionIndex, work.loading, work.sessionsById, setGridSets]);
  const handleStopRunningSession = useLatestCallback((session: TerminalSessionSummary) => {
    if (!session.ptyId) return;
    work.stopRuntime(session.ptyId, session.id).catch((err: unknown) => {
      console.error("[TerminalsPage] Failed to stop CLI session from header", {
        sessionId: session.id,
        ptyId: session.ptyId,
        err,
      });
    });
  });
  // Explicit draft requests inside WorkViewArea (early typing, StartModeSwitch,
  // Switch-to-CLI click) supersede any in-flight hydration focus on web while
  // keeping automatic CLI fallback and desktop behavior untouched.
  const workViewShowDraftKind = useLatestCallback((...args: Parameters<typeof work.showDraftKind>) => {
    if (isWebClientMode() && !args[1]?.automatic) {
      pendingSessionFocusRef.current = null;
      dropPendingGridReveal();
    }
    return work.showDraftKind(...args);
  });
  // The handlers passed here are `useLatestCallback`s. Most of them read
  // `work`, which changes identity whenever any session state moves; as
  // `useCallback`s they broke this memo and re-rendered the whole Work view,
  // chat pane included, a few times a second at idle.
  const workViewArea = useMemo(
    () => (
      <WorkViewArea
        pageActive={workContentActive}
        lanes={sortedLanes}
        sessions={work.visibleSessions}
        allSessionsById={work.sessionsById}
        visibleSessions={work.visibleSessions}
        activeItemId={work.activeItemId}
        draftKind={work.draftKind}
        draftIsLead={draftIsLead}
        draftLaneId={work.draftLaneId}
        draftMachineId={work.draftMachineId}
        draftContextTargetId={draftContextTargetId}
        onSelectItem={work.setActiveItemId}
        onCloseItem={work.closeTab}
        onOpenChatSession={handleOpenChatSession}
        onLaunchPtySession={work.launchPtySession}
        onImportedSession={work.adoptImportedSession}
        onOpenExistingImportedSession={work.openExistingImportedSession}
        onDraftLaneChange={work.setDraftLaneId}
        onDraftMachineChange={work.setDraftMachineId}
        onShowDraftKind={workViewShowDraftKind}
        closingPtyIds={work.closingPtyIds}
        onContextMenu={handleContextMenu}
        onContinueCliSession={handleContinueCliSession}
        onResumeCliSession={handleResumeCliSession}
        resolveSessionRuntimePin={resolveSessionRuntimePin}
        workSidebarOpen={work.workSidebarOpen}
        onToggleWorkSidebar={toggleWorkSidebar}
        terminalPaneOpen={terminalPaneOpen}
        onToggleTerminalPane={toggleTerminalPane}
        onOpenTerminalPane={openTerminalPane}
        onStopRunningSession={handleStopRunningSession}
        onGoToLane={handleGoToLaneById}
        gridSets={work.gridSets}
        onAddSessionToGrid={handleAddSessionToGrid}
        onCreateGridFromSingle={handleCreateGridFromSingle}
        onRemoveSessionFromGrid={handleRemoveSessionFromGrid}
      />
    ),
    [
      sortedLanes,
      workContentActive,
      work.gridSets,
      handleAddSessionToGrid,
      handleCreateGridFromSingle,
      handleRemoveSessionFromGrid,
      resolveSessionRuntimePin,
      work.sessionsById,
      work.visibleSessions,
      work.activeItemId,
      work.draftKind,
      draftIsLead,
      work.draftLaneId,
      work.draftMachineId,
      draftContextTargetId,
      work.setDraftLaneId,
      work.setDraftMachineId,
      workViewShowDraftKind,
      work.setActiveItemId,
      work.closeTab,
      work.launchPtySession,
      work.adoptImportedSession,
      work.openExistingImportedSession,
      work.closingPtyIds,
      work.workSidebarOpen,
      terminalPaneOpen,
      toggleWorkSidebar,
      toggleTerminalPane,
      openTerminalPane,
      handleOpenChatSession,
      handleContinueCliSession,
      handleResumeCliSession,
      handleContextMenu,
      handleStopRunningSession,
      handleGoToLaneById,
    ],
  );

  const workViewWithSidebar = useMemo(
    () => (
      <WorkToolsFrame
        tools={workTools}
        lanes={sortedLanes}
        contextDisabledReason={contextDisabledReason}
        showOwner={Boolean(activeWorkSession && findGridSetForSession(work.gridSets, activeWorkSession.id))}
        overlay={activeLaneDeleteProgress ? (
          <div
            className="absolute inset-0 z-30 flex items-center justify-center bg-bg/75 backdrop-blur-[2px]"
            aria-live="polite"
            aria-busy="true"
          >
            <div className="flex items-center gap-2 rounded-lg border border-fg/10 bg-card/95 px-3 py-2 text-[12px] font-medium text-muted-fg shadow-xl">
              <span className="h-3.5 w-3.5 animate-spin rounded-full border border-muted-fg/35 border-t-accent" />
              {getLaneDeleteStatusLabel(activeLaneDeleteProgress)} lane
            </div>
          </div>
        ) : null}
      >
        {workViewArea}
      </WorkToolsFrame>
    ),
    [
      work.gridSets,
      workTools,
      activeWorkSession,
      contextDisabledReason,
      sortedLanes,
      workViewArea,
      activeLaneDeleteProgress,
    ],
  );

  /*
    The board needs the full width, so it always draws in the main area. While
    the project sidebar is on screen the sidebar keeps the list and the pane
    portals its board into `boardHost`. With the sidebar hidden (or absent),
    the pane itself takes the main area and becomes the board, toolbar and all,
    so the List/Board toggle is still one click away.
  */
  const boardMode = !scoutOpen && work.workViewMode === "board";
  const boardBesideList = boardMode && hasProjectSidebar && !projectSidebarHidden;

  const renderFocusSurface = useLatestCallback((session: TerminalSessionSummary) => (
    <div
      key={session.id}
      className="contents"
      onFocusCapture={() => focus.setFocusedId(session.id)}
      onPointerDownCapture={() => focus.setFocusedId(session.id)}
    >
      <SessionSurface
        session={session}
        lanes={sortedLanes}
        isActive={session.id === focus.activeId}
        shouldAutofocus={session.id === focus.focusedId}
        runtimePin={focus.bindingById.get(session.id) ?? resolveSessionRuntimePin(session)}
        pageActive={active}
        terminalVisible
        onStopRunningSession={handleStopRunningSession}
        onContextMenu={handleContextMenu}
        onOpenChatSession={handleOpenChatSession}
        onContinueCliSession={handleContinueCliSession}
        onResumeCliSession={handleResumeCliSession}
        onToggleTerminalPane={toggleTerminalPane}
        onOpenTerminalPane={openTerminalPane}
        terminalPaneOpen={terminalPaneOpen}
        onOpenFullView={() => openFocusChatInWork(session.id)}
      />
    </div>
  ));
  const focusGrid = focusGridMode ? (
    <div className="flex h-full min-h-0 w-full flex-col" data-testid="work-focus-grid">
      <div {...focus.pageProps}>
        {focus.members.length === 0 ? (
          <WorkFocusGridEmpty
            workingCount={focus.workingCount}
            playing={active}
          />
        ) : focus.gridSet.sessionIds.length === 1 ? (
          renderFocusSurface(focus.members[0]!)
        ) : (
          <WorkGridView
            gridSet={focus.gridSet}
            focusSlots={focus.slots}
            sessions={focus.members}
            lanes={sortedLanes}
            activeItemId={focus.activeId}
            renderSession={renderFocusSurface}
            onFocusSession={focus.setFocusedId}
            columns={focus.columns}
            // Membership follows what waits for the user, not drags.
            onAddSessionToGrid={() => {}}
            onRemoveFromGrid={() => {}}
            className="ade-work-grid-tiling h-full min-h-0"
          />
        )}
      </div>
      {focus.rosterProps ? (
        <WorkFocusRoster
          {...focus.rosterProps}
          onChatContextMenu={(session, event) => handleContextMenu(session, event, { binding: focus.bindingById.get(session.id) ?? null })}
        />
      ) : null}
    </div>
  ) : null;

  // Stable handles for the session list: these callbacks are rebuilt whenever
  // the sessions, selection or filters change (several times a second while
  // agents run), and each new identity re-rendered every lane header and card.
  // Picking a session of this project closes a shared lane in the view area.
  const listSelectSession = useLatestCallback((...args: Parameters<typeof handleSelectSession>) => {
    setup.leave();
    clearLaneShareWorkSelection();
    return sidebarClickDiagnostics.afterRowSelect(args[0], args[1], args[3] ?? null, handleSelectSession(...args));
  });
  // A new draft draws in the normal view, so starting one leaves the grid.
  const listShowDraftKind = useLatestCallback((...args: Parameters<typeof work.showDraftKind>) => {
    setup.leave();
    setLeadDraftMode(projectStateKey, false);
    clearLaneShareWorkSelection();
    if (isWebClientMode() && !args[1]?.automatic) {
      pendingSessionFocusRef.current = null;
      dropPendingGridReveal();
      if (work.workViewMode === "board") work.setWorkViewMode("list");
    }
    if (work.workFocusGrid) work.setWorkFocusGrid(false);
    return work.showDraftKind(...args);
  });
  const listNewLead = useLatestCallback(() => {
    setup.leave();
    clearLaneShareWorkSelection();
    if (isWebClientMode()) {
      pendingSessionFocusRef.current = null;
      dropPendingGridReveal();
      if (work.workViewMode === "board") work.setWorkViewMode("list");
    }
    if (work.workFocusGrid) work.setWorkFocusGrid(false);
    setLeadDraftMode(projectStateKey, true);
    work.showDraftKind("chat");
  });
  const listSelectForeignRuntimeSession = useLatestCallback((...args: Parameters<typeof handleSelectForeignRuntimeSession>) => {
    setup.leave();
    clearLaneShareWorkSelection();
    return sidebarClickDiagnostics.afterRowSelect(args[0].id, args[2], args[1], handleSelectForeignRuntimeSession(...args));
  });
  const listSelectGuestSession = useLatestCallback((grantId: string, sessionId: string | null) => {
    setup.leave();
    selectLaneShareInWork(grantId, sessionId);
    if (!scoutOpen) return;
    if (work.workViewMode === "board") work.setWorkViewMode("list");
    if (work.workFocusGrid) work.setWorkFocusGrid(false);
    work.navigate("/work");
  });
  const listClearSelection = useLatestCallback(() => {
    setSelectedSessionIds(keepEmptySet);
    setSelectionAnchorId(null);
  });
  const listBulkClose = useLatestCallback(handleBulkCloseSelected);
  const listBulkDelete = useLatestCallback(handleBulkDeleteSelected);
  const listBulkStopAndDelete = useLatestCallback(handleBulkStopAndDeleteSelected);
  const listRefreshOrphanSessions = useLatestCallback(handleRefreshOrphanSessions);
  const listSetWorkFocusGrid = useLatestCallback((enabled: boolean) => {
    setup.leave();
    if (enabled) markFoundHere("grid-view");
    work.setWorkFocusGrid(enabled);
  });
  const listSetWorkViewMode = useLatestCallback((mode: Parameters<typeof work.setWorkViewMode>[0]) => {
    if (mode === "board") setup.leave();
    work.setWorkViewMode(mode);
  });

  // In the Focus grid the sidebar's one filled row is the focused tile, not
  // the chat that was last open in the normal view (it may be on another page).
  const listSelectedSessionId = scoutOpen || setupOpen ? null : focus.selectedSessionId ?? work.selectedSessionId;
  const selectSetup = useLatestCallback((id: string) => {
    showHeldPage?.();
    setProjectSidebarDrawerOpen(false);
    clearLaneShareWorkSelection();
    pendingSessionFocusRef.current = null;
    dropPendingGridReveal();
    listClearSelection();
    if (work.workViewMode === "board") work.setWorkViewMode("list");
    if (work.workFocusGrid) work.setWorkFocusGrid(false);
    if (scoutOpen) work.navigate("/work");
    setup.select(id);
  });

  /**
   * The Work page's shortcuts: ⌘↑/⌘↓ move the chat selection, ⌘I goes to the
   * prompt box, ⌘⇧A opens the chat's actions, ⌘⇧N starts a chat, ⌘T toggles
   * the tools pane, Esc backs out of it. See `workShortcuts.ts` for the rules
   * (a text field keeps its own keys; these are chords, so they are never
   * typing).
   */
  const keybindings = useAppStore((s) => s.keybindings);
  const workShortcuts = useWorkShortcuts({
    active,
    keybindings,
    selectedSessionId: listSelectedSessionId,
    onNewChat: () => listShowDraftKind("chat"),
    onToggleTools: () => work.setWorkSidebarOpen(!work.workSidebarOpen),
    toolsAvailable: workContentActive,
    onCloseTools: () => work.setWorkSidebarOpen(false),
    toolsOpen: () => workSidebarVisible,
  });

  /**
   * The session roster. It lives in the project sidebar in list mode, stays
   * there beside the board in board mode, and fills the main area only when
   * the board has no sidebar to sit next to.
   *
   * One element, not two call sites: the toolbar it owns — search, the
   * List/Board toggle, filters, new chat — must be the same control in every
   * mode, and the pane's cross-machine subscription must not run twice.
   */
  const allContextMenuWorkGroups = useMemo<SessionWorkGroup[]>(() => {
    if (!contextMenu) return [];
    const combined: TerminalSessionSummary[] = [...work.sessions];
    const slices = rootAppStoreApi.getState().crossMachineLanesByMachineId;
    for (const slice of Object.values(slices ?? {})) {
      if (slice.sessions?.length) combined.push(...slice.sessions);
    }
    return collectWorkGroups(combined);
  }, [contextMenu, work.sessions]);

  // A lane shared with this account, opened from the "Shared with me" group.
  // It takes the view area until a session of this project is picked.
  const guestSelection = useLaneShareGuestStore((state) => state.workSelection);
  // Only a share of this tab's repository: another project's tab never shows it.
  const guestShelfShares = useLaneShareGuestShelfShares();
  const guestSelectionEntry = guestSelection
    ? guestShelfShares.find((entry) => entry.grantId === guestSelection.grantId) ?? null
    : null;

  const sessionListPane = useMemo(
    () => (
      <div ref={sidebarPaneRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-tour="work.sessionsPane">
          {/* Active-binding inventory only: this pane reads and filters foreign
              rows from its own cross-machine union subscription. */}
          <SessionListPane
            cliSetupRows={setup.rows.length ? (
              <CloudCliSetupRows rows={setup.rows} currentId={setup.card?.launchId} onSelect={selectSetup} />
            ) : null}
            lanes={sortedLanes}
            runningFiltered={work.runningFiltered}
            awaitingInputFiltered={work.awaitingInputFiltered}
            endedFiltered={work.endedFiltered}
            settledFiltered={work.settledFiltered}
            hasMoreSettled={work.hasMoreSettled}
            loadingMoreSettled={work.loadingMoreSettled}
            onLoadMoreSettled={work.loadMoreSettled}
            snoozedFiltered={work.snoozedFiltered}
            effectiveFilingBuckets={work.effectiveFilingBuckets}
            allSessionsUnfiltered={work.listSessions}
            withSendStarts={work.withSendStarts}
            loading={work.loading}
            filterLaneId={work.filterLaneId}
            setFilterLaneId={work.setFilterLaneId}
            q={work.q}
            setQ={work.setQ}
            selectedSessionId={listSelectedSessionId}
            selectedSessionIds={selectedSessionIds}
            gridSets={work.gridSets}
            activeItemId={setupOpen ? null : work.activeItemId}
            draftKind={work.draftKind}
            showingDraft={!scoutOpen && !setupOpen && work.activeItemId == null}
            onShowDraftKind={listShowDraftKind}
            onNewLead={listNewLead}
            onSelectSession={listSelectSession}
            // Wait for a click when opening a row would leave the current view.
            // A press that becomes a drag should leave it in place.
            selectOnPress={!scoutOpen && work.workViewMode !== "board" && !focusGridMode}
            onSelectForeignRuntimeSession={listSelectForeignRuntimeSession}
            onSelectGuestSession={listSelectGuestSession}
            onClearSelection={listClearSelection}
            onBulkClose={listBulkClose}
            onBulkDelete={listBulkDelete}
            onBulkStopAndDelete={listBulkStopAndDelete}
            onRefreshOrphanSessions={listRefreshOrphanSessions}
            resolveSessionRuntimePin={resolveSessionRuntimePin}
            onContextMenu={handleContextMenu}
            sessionListOrganization={work.sessionListOrganization}
            setSessionListOrganization={work.setSessionListOrganization}
            workViewMode={scoutOpen ? "list" : work.workViewMode}
            setWorkViewMode={listSetWorkViewMode}
            workBoardBuckets={work.workBoardBuckets}
            workBoardWaitingReasons={work.workBoardWaitingReasons}
            boardHost={boardBesideList ? boardHost : undefined}
            workCollapsedLaneIds={work.workCollapsedLaneIds}
            toggleWorkLaneCollapsed={work.toggleWorkLaneCollapsed}
            workCollapsedSectionIds={work.workCollapsedSectionIds}
            toggleWorkSectionCollapsed={work.toggleWorkSectionCollapsed}
            sessionsGroupedByLane={work.sessionsGroupedByLane}
            workSessionFilters={work.workSessionFilters}
            setWorkSessionFilters={work.setWorkSessionFilters}
            workPinnedLaneIds={work.workPinnedLaneIds}
            toggleWorkLanePinned={work.toggleWorkLanePinned}
            workLaneSortMode={work.workLaneSortMode}
            setWorkLaneSortMode={work.setWorkLaneSortMode}
            workFoldBusyLanes={work.workFoldBusyLanes}
            setWorkFoldBusyLanes={work.setWorkFoldBusyLanes}
            workFocusGrid={!scoutOpen && work.workFocusGrid}
            setWorkFocusGrid={listSetWorkFocusGrid}
            onFocusQueueChange={focus.setQueueItems}
            focusMarks={focus.marks}
            focusPager={focus.pager}
            workSeenAtBySessionId={work.workSeenAtBySessionId}
            workLaneOrder={work.workLaneOrder}
            reorderWorkLanes={work.reorderWorkLanes}
            handoffJobs={handoffLaunchJobs}
            // Held in the sidebar under History too, so other machines' rows stay live there.
            crossMachineSyncActive={work.listShown}
            firstLoadRetrying={work.firstLoadRetrying}
            firstLoadFailure={work.firstLoadFailure}
            onRetryFirstLoad={work.retryFirstLoad}
            onAssignWorkGroupSessions={work.assignWorkGroupSessions}
            onDissolveWorkGroupSessions={work.dissolveWorkGroupSessions}
            onUpdateWorkGroupSessions={work.updateWorkGroupSessions}
          />
      </div>
    ),
    [
      setup.rows,
      setup.card,
      setupOpen,
      selectSetup,
      listShowDraftKind,
      listNewLead,
      work,
      resolveSessionRuntimePin,
      focusGridMode,
      sortedLanes,
      listSelectSession,
      listSelectForeignRuntimeSession,
      listSelectGuestSession,
      listClearSelection,
      selectedSessionIds,
      scoutOpen,
      listSelectedSessionId,
      listBulkClose,
      listBulkDelete,
      listBulkStopAndDelete,
      listRefreshOrphanSessions,
      listSetWorkFocusGrid,
      listSetWorkViewMode,
      handleContextMenu,
      handoffLaunchJobs,
      boardBesideList,
      boardHost,
      focus.marks,
      focus.pager,
      focus.setQueueItems,
    ],
  );

  // Stable automation anchor for the whole view area. `ade-work-surface` keeps
  // the chat header on the same rail height as the tools pane header.
  const viewArea = (
    <div className="ade-work-surface relative min-h-0 min-w-0 flex-1 overflow-hidden" data-tour="work.viewArea">
      <div ref={regularViewRef} className="h-full min-h-0" {...parkedSurfaceProps(scoutOpen || setupOpen)}>
        {guestSelectionEntry && guestSelection ? (
          <LaneShareGuestView
            entry={guestSelectionEntry}
            sessionId={guestSelection.sessionId}
            onSelectSession={(sessionId) => selectLaneShareInWork(guestSelectionEntry.grantId, sessionId)}
            onClose={clearLaneShareWorkSelection}
          />
        ) : workViewWithSidebar}
      </div>
      {workPageActive && setup.card ? (
        <CloudCliSetupPane key={setup.card.launchId} snapshot={setup.card} />
      ) : workPageActive && setup.connecting ? (
        <div className="p-6 text-sm text-muted-fg" role="status">Connecting to the CLI…</div>
      ) : null}
      {scout ? (
        <div ref={scoutViewRef} className="ade-project-page h-full min-h-0" {...parkedSurfaceProps(!scoutOpen)}>
          <FilesPanelBesideChatContext.Provider value={false}>{scout}</FilesPanelBesideChatContext.Provider>
        </div>
      ) : null}
    </div>
  );

  let mainArea: React.ReactNode;
  if (focusGridMode && hasProjectSidebar) {
    mainArea = (
      <div className="ade-work-surface flex min-h-0 min-w-0 flex-1 overflow-hidden" data-tour="work.viewArea">
        {focusGrid}
      </div>
    );
  } else if (boardBesideList) {
    /* Board mode never renders the chat beside the board. That also keeps
       `workSidebarWidthPct`, the user's LIST-mode tools width, untouched on
       the round trip. Clicking a card selects the session and flips back to
       list (see `handleSelectSession`). */
    mainArea = (
      <div
        ref={setBoardHost}
        className="flex min-h-0 flex-1 flex-col overflow-hidden px-1 pt-2"
        data-testid="work-board-surface"
      />
    );
  } else if (boardMode) {
    mainArea = (
      <div className="min-h-0 flex-1 overflow-hidden" data-testid="work-board-surface">
        {sessionListPane}
      </div>
    );
  } else if (hasProjectSidebar) {
    mainArea = <div className="flex min-h-0 flex-1 overflow-hidden">{viewArea}</div>;
  } else {
    // No project sidebar above this page (tests, standalone hosts): keep the
    // list in a plain column of the sidebar's default width.
    mainArea = (
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className="flex min-h-0 shrink-0 flex-col border-r border-fg/[0.06]"
          style={{ width: PROJECT_SIDEBAR_DEFAULT_WIDTH }}
          data-testid="work-sessions-column"
        >
          {sessionListPane}
        </div>
        {viewArea}
      </div>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-col" style={{ background: "var(--color-bg)" }}>
      {sessionActionError ? (
        <Banner
          model={{ id: "session-action-error", tone: "error", title: sessionActionError }}
          layout="inline"
          style={{ margin: "0 16px" }}
        />
      ) : null}
      {mainArea}
      {hasProjectSidebar && (!boardMode || boardBesideList) ? (
        <ProjectSidebarSlot active={active}>{sessionListPane}</ProjectSidebarSlot>
      ) : null}

      <WorkShortcutSheet open={workShortcuts.keysOpen} onOpenChange={workShortcuts.setKeysOpen} />

      <WorkGroupEditDialog
        open={Boolean(creatingWorkGroupTarget)}
        mode="create"
        initialGroup={null}
        memberLabels={creatingWorkGroupTarget ? [primarySessionLabel(creatingWorkGroupTarget.session)] : undefined}
        onClose={() => setCreatingWorkGroupTarget(null)}
        onSubmit={(group) => {
          const target = creatingWorkGroupTarget;
          if (!target) return;
          void work.assignWorkGroupSessions(
            [{
              sessionId: target.session.id,
              binding: target.binding ?? null,
              currentGroup: target.session.workGroup ?? null,
            }],
            group,
          );
        }}
      />

      <SessionContextMenu
        menu={contextMenu}
        parentSessionTitle={contextMenuParentTitle}
        onSessionInfo={(session, anchor, runtimePin) => setInfoPopover({ session, anchor, runtimePin })}
        onClose={() => setContextMenu(null)}
        onStopRuntime={({ ptyId, sessionId }, runtimePin) => {
          const stop = runtimePin
            ? window.ade.pty.dispose({ ptyId, sessionId }, runtimePin)
            : work.stopRuntime(ptyId, sessionId);
          void stop.catch(() => {});
        }}
        onStopAndDelete={handleStopAndDeleteSession}
        onDeleteChat={handleDeleteChat}
        onDeleteSession={handleDeleteSession}
        onPromoteToLead={leadActions.promote}
        onCustomizeLead={leadActions.customize}
        onDemoteFromLead={leadActions.demote}
        onSaveLeadAsScout={leadActions.saveAsScout}
        onDeleteLead={leadActions.deleteLead}
        deletingSessionId={deletingSessionId}
        onGoToLane={handleGoToLane}
        onCopySessionId={(id) => copyToClipboard(id, "session ID")}
        onChangeStatus={(session, target, runtimePin) => {
          // A row on another machine is re-read after the move and after an
          // undo, as a board drag does, so the card does not sit stale.
          const refreshForeign = runtimePin && runtimePin.key !== projectBinding?.key
            ? () => requestCrossMachineLanesForMachine(unionSlotIdOf(runtimePin))
            : undefined;
          moveSessionOnBoard({
            session,
            to: target,
            binding: runtimePin ?? null,
            onMoved: refreshForeign,
            onUndoSettled: refreshForeign,
          });
        }}
        // The row's own reason first: the board's union covers rows on other
        // machines, which this page's local map does not.
        statusWaitingReason={contextMenu
          ? contextMenu.waitingReason ?? work.workBoardWaitingReasons.get(contextMenu.session.id) ?? null
          : null}
        onOpenChatHandoff={handleOpenChatHandoff}
        onCopySessionDeepLink={(session, runtimePin) => {
          const menuMachineId = contextMenu?.machineId ?? null;
          const menuReadOnly = Boolean(contextMenu?.readOnlyReason);
          void (async () => {
            // A focus-grid tile may not know a foreign chat's binding; the
            // chat's own machine still names the link and answers the remote.
            const pin = runtimePin ?? resolveSessionRuntimePin(session);
            // Never fall back to this computer's ownership for a foreign/saved
            // row whose binding is absent (asleep/offline): stamping the local
            // machine key would route the link to the wrong computer.
            const foreignWithoutPin = pin == null && (menuMachineId != null || session.cloudSavedCopy === true);
            const ownership = foreignWithoutPin ? null : await linkOwnershipFor(pin);
            const lane = work.lanes.find((candidate) => candidate.id === session.laneId) ?? null;
            const canQueryRemote = Boolean(session.laneId) && !menuReadOnly && !foreignWithoutPin && !cloudMachineKeyAtRest(pin);
            const remote = canQueryRemote
              ? await withChatPin(pin ?? null, (chatPin) => window.ade.git.getOriginRemote({ laneId: session.laneId }, chatPin)).catch(() => null)
              : null;
            const repo = parseGithubRemoteUrl(remote?.remoteUrl ?? null);
            const branch = lane?.branchRef?.replace(/^refs\/heads\//, "") || remote?.branch || null;
            const href = buildDeeplink(
              {
                kind: "session",
                sessionId: session.id,
                laneId: session.laneId || undefined,
                ...(repo
                  ? {
                      envelope: {
                        repoOwner: repo.owner,
                        repoName: repo.repo,
                        ...(branch ? { branch } : {}),
                      },
                    }
                  : {}),
                ...(ownership ? { ownership } : {}),
              },
            );
            copyToClipboard(href, "deep link");
          })();
        }}
        onOpenSessionInWeb={(session, runtimePin) => {
          const menuMachineId = contextMenu?.machineId ?? null;
          void (async () => {
            const pin = runtimePin ?? resolveSessionRuntimePin(session);
            const foreignWithoutPin = pin == null && (menuMachineId != null || session.cloudSavedCopy === true);
            const ownership = foreignWithoutPin ? null : await linkOwnershipFor(pin);
            openExternalUrl(buildWebClientUrl({
              kind: "session",
              sessionId: session.id,
              ...(session.laneId ? { laneId: session.laneId } : {}),
              ...(ownership ? { ownership } : {}),
            }));
          })();
        }}
        onTogglePinned={(session) => work.togglePinnedSession(session.id)}
        workGroups={allContextMenuWorkGroups}
        onAssignWorkGroup={(session, group, runtimePin) => {
          void work.assignWorkGroupSessions(
            [{
              sessionId: session.id,
              binding: runtimePin ?? null,
              currentGroup: session.workGroup ?? null,
            }],
            group,
          );
        }}
        onCreateWorkGroupForSession={(session, runtimePin) => {
          setCreatingWorkGroupTarget({ session, binding: runtimePin ?? null });
        }}
        pinnedSessionIds={work.pinnedSessionIds}
        gridSessionIds={gridSessionIds}
        onRemoveFromGrid={(session) => handleRemoveSessionFromGrid(session.id)}
        onSetChatTag={(session, tag, runtimePin) => {
          const update = withChatPin(runtimePin, (chatPin) => window.ade.agentChat.updateSession({ sessionId: session.id, tag }, chatPin));
          runSessionMutation(session.id, update, {
            actionName: "set session tag",
            errorLabel: "Set tag",
            refreshLabel: "tag",
          });
        }}
        onRename={(session, newTitle, runtimePin) => {
          runSessionMutation(session.id, renameSession(session, newTitle, runtimePin), {
            actionName: "rename session",
            errorLabel: "Rename",
            refreshLabel: "rename",
          });
        }}
        onRegenerateMetadata={(session, fields, runtimePin) => {
          if (getSessionMetadataGenerating(session.id)) return;
          setSessionMetadataGenerating(session.id, { fields, laneId: session.laneId });
          const regenerate = withChatPin(runtimePin, (chatPin) => window.ade.agentChat.regenerateSessionMetadata({ sessionId: session.id, fields }, chatPin));
          runSessionMutation(session.id, regenerate.finally(() => {
            setSessionMetadataGenerating(session.id, null);
          }), {
            actionName: "regenerate session metadata",
            errorLabel: "Generate metadata",
            refreshLabel: "metadata generation",
            onSuccess: (result) => {
              if (result.applied.length === 0) {
                // Generation swallows a model failure and falls back to a
                // deterministic name, so a zero-applied result is not proof of
                // a concurrent edit. Name the real cause when the service
                // reports one.
                const reason = result.generationError?.trim();
                setSessionActionError(reason
                  ? `Generate name failed: ${reason}`
                  : "Metadata was not changed because the session or lane changed while it was generating.");
              }
            },
          });
        }}
      />

      <SessionBulkContextMenu
        menu={bulkMenu}
        sessions={selectedSessionsInSidebarOrder}
        lanes={work.lanes}
        localSessionIds={localSessionIds}
        foreignLaneFor={foreignLaneForSession}
        resolvePin={resolveSessionRuntimePin}
        onClose={() => setBulkMenu(null)}
        pinnedSessionIds={work.pinnedSessionIds}
        onSetPinned={(sessionIds, pinned) => {
          const ids = new Set(sessionIds);
          void work.setSessionsPinned(selectedSessionsInSidebarOrder.filter((session) => ids.has(session.id)), pinned);
        }}
        gridSessionIds={gridSessionIds}
        gridableSessionIds={gridableSessionIds}
        onOpenInGrid={handleOpenSessionsInGrid}
        onRemoveFromGrid={handleRemoveSessionsFromGrid}
        onStopRuntimes={() => { void handleBulkCloseSelected(); }}
        onDelete={() => { void handleBulkDeleteSelected(); }}
        onStopAndDelete={handleBulkStopAndDeleteSelected}
        onCopySessionIds={(ids) => copyToClipboard(ids.join("\n"), "session IDs")}
        onLanes={handleBulkLanes}
        onClearSelection={() => {
          setSelectedSessionIds(keepEmptySet);
          setSelectionAnchorId(null);
        }}
      />

      <SessionInfoPopover
        popover={infoPopover}
        onClose={() => setInfoPopover(null)}
        onStopRuntime={({ ptyId, sessionId }) => work.stopRuntime(ptyId, sessionId).catch(() => {})}
        onStopAndDelete={handleStopAndDeleteSession}
        onDeleteChat={handleDeleteChat}
        onDeleteSession={handleDeleteSession}
        onGoToLane={handleGoToLane}
        closingPtyIds={work.closingPtyIds}
        deletingSessionId={deletingSessionId}
      />

      {leadActions.customizeTarget ? (
        <LeadCustomizePopover
          key={leadActions.customizeTarget.session.id}
          session={work.sessionsById.get(leadActions.customizeTarget.session.id) ?? leadActions.customizeTarget.session}
          anchor={leadActions.customizeTarget.anchor}
          binding={leadActions.customizeTarget.binding}
          onClose={leadActions.closeCustomize}
        />
      ) : null}

      {leadActions.deleteTarget ? (
        <DeleteLeadDialog
          // Its choices belong to one Lead: a review that follows another starts fresh.
          key={leadActions.deleteTarget.session.id}
          session={work.sessionsById.get(leadActions.deleteTarget.session.id) ?? leadActions.deleteTarget.session}
          binding={leadActions.deleteTarget.binding}
          localSessions={work.listSessions}
          localLanes={sortedLanes}
          getLocalState={() => liveLeadLocalStateRef.current}
          onClose={leadActions.closeDelete}
          onDeleteLeadChat={(session, pin, options) => executeDeleteChatConfirmed(session, pin, { ...options, quiet: true })}
          onLeadReconciledDeleted={finalizeReconciledLeadDelete}
          onReview={reviewLeadDelete}
        />
      ) : null}

      {leadActions.adoptAsScout ? (
        <Suspense fallback={null}>
          <LazyNewBotSheet
            adopt={leadActions.adoptAsScout}
            onClose={leadActions.closeAdoptAsScout}
            onMade={(botId) => {
              leadActions.closeAdoptAsScout();
              navigate(botPath(botId));
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

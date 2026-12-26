import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { useStartChatInLane } from "../../hooks/useStartChatInLane";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { requestCrossMachineLanesForMachine, useLanesForPin } from "../../state/crossMachineLanes";
import { foreignLaneKey } from "../../state/laneMachineRouting";
import { buildLaneMenuGroups, laneMenuLayoutKey } from "../lanes/laneContextMenuItems";
import { historyCommitsPath } from "../history/historyUrlHydration";
import { useLaneShareMenu } from "../laneShare/useLaneShareMenu";
import { useCloudLaneMenu } from "../cloudLane/useCloudLaneMenu";
import { DELETED_CLOUD_COMPUTER_MACHINE_ID } from "../cloudLane/cloudLanesWithoutComputer";
import { openLaneOnMachinePath } from "../../lib/laneNavigation";

/** The behavioural half of the lane menu, minus the menu itself. */
export type LaneMenuActions = {
  onManage: (laneId: string) => void;
  selectLane: (id: string) => void;
  onRemoveFromSplit: (laneId: string) => void;
  onCloseOtherSplits: (keepLaneId: string) => void;
  onSelectAll: () => void;
  onBatchManage: (laneIds: string[]) => void;
  onStartChatInLane: (laneId: string, options?: { machineId?: string | null }) => void;
  onAppearanceChanged: () => Promise<void>;
};

/**
 * Wires the lane menu's actions once, for every surface that renders lane menu
 * items: the lane divider and the "Lane ▸" submenu on every session.
 * Items come from `buildLaneMenuGroups`; this is
 * the other half of keeping those two surfaces from drifting apart.
 *
 * `onManageLane` is supplied by the host rather than resolved here because the
 * manage dialog has to outlive the menu that opened it — the host owns the
 * dialog state, this hook only routes the click.
 */
export function useLaneMenuActions(args: {
  close: () => void;
  onManageLane: (laneId: string) => void;
}): LaneMenuActions {
  const { close, onManageLane } = args;
  const navigate = useNavigate();
  const selectLane = useAppStore((s) => s.selectLane);
  const projectStateKey = useAppStore(selectActiveProjectStateKey);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const setWorkViewState = useAppStore((s) => s.setWorkViewState);
  const refreshLanes = useAppStore((s) => s.refreshLanes);

  const goToLanesAction = useCallback(
    (laneId: string | null, action: string, extras?: Record<string, string>) => {
      const init: Record<string, string> = { action, ...(extras ?? {}) };
      if (laneId) init.laneId = laneId;
      const params = new URLSearchParams(init);
      if (laneId) selectLane(laneId);
      void navigate(`/lanes?${params.toString()}`);
    },
    [navigate, selectLane],
  );

  const startChatInLane = useStartChatInLane({
    projectStateKey,
    setWorkViewState,
    selectLane,
    navigate,
    boundMachineId: machineIdForBinding(projectBinding),
  });

  return useMemo<LaneMenuActions>(() => ({
    onManage: (laneId) => {
      close();
      onManageLane(laneId);
    },
    selectLane: (laneId) => {
      if (!laneId) return;
      goToLanesAction(laneId, "split-open");
    },
    onRemoveFromSplit: (laneId) => goToLanesAction(laneId, "split-remove"),
    onCloseOtherSplits: (keepLaneId) => goToLanesAction(keepLaneId, "split-close-others"),
    onSelectAll: () => goToLanesAction(null, "select-all"),
    onBatchManage: (laneIds) => {
      if (!laneIds.length) return;
      goToLanesAction(laneIds[0], "batch", { laneIds: laneIds.join(",") });
    },
    onStartChatInLane: startChatInLane,
    onAppearanceChanged: () => refreshLanes({ includeStatus: false }),
  }), [close, goToLanesAction, onManageLane, refreshLanes, startChatInLane]);
}

/** The session submenu and foreign divider both act on exactly one checkout. */
export function useWorkLaneMenuGroups({
  lane: snapshot,
  binding,
  machineId,
  onClose,
  onManage,
  onToggleWorkPin,
  workPinnedLaneIds,
  sessionMenu = false,
  online = true,
}: {
  lane: LaneSummary;
  binding: OpenProjectBinding;
  /** The owning union slot, including any #checkout: suffix. Absent on the tab's own rows. */
  machineId?: string | null;
  onClose: () => void;
  onManage: (lane: LaneSummary) => void;
  onToggleWorkPin?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
  sessionMenu?: boolean;
  online?: boolean;
}) {
  const navigate = useNavigate();
  const lanes = useLanesForPin(binding);
  const lanesById = useMemo(() => {
    const map = new Map(lanes?.map((item) => [item.id, item]));
    // Keep the clicked row available during a refill. Prefer newer appearance data.
    if (!map.has(snapshot.id)) map.set(snapshot.id, snapshot);
    return map;
  }, [lanes, snapshot]);
  const lane = lanesById.get(snapshot.id)!;
  const laneId = lane.id;
  const laneName = laneDisplayName(lane);
  const actions = useLaneMenuActions({ close: onClose, onManageLane: () => onManage(lane) });
  const cloud = useCloudLaneMenu({ laneId, laneName, pin: binding, onClose });
  const unavailable = !online || Boolean(lane.archivedAt) || lane.worktreeAvailable === false;
  const share = useLaneShareMenu({
    laneId, laneName, laneType: lane.laneType, pin: binding, disabled: unavailable || Boolean(cloud?.rest),
  });
  const openIn = resolveOpenInTarget({ worktreePath: lane.worktreePath, binding });
  const groups = buildLaneMenuGroups({
    laneId,
    lane,
    lanesById,
    visibleLaneIds: [laneId],
    isRemoteProject: binding.kind === "remote",
    onClose,
    ...actions,
    onAppearanceChanged: machineId
      ? () => requestCrossMachineLanesForMachine(machineId)
      : actions.onAppearanceChanged,
    onStartChatInLane: (id) => actions.onStartChatInLane(id, { machineId }),
    onOpenHistory: (id) => navigate(historyCommitsPath(id, machineId ?? null)),
    onToggleWorkPin,
    workPinnedLaneIds,
    workPinLaneId: machineId ? foreignLaneKey(machineId, laneId) : laneId,
    ...(openIn ? { openIn: { ...openIn, pin: binding } } : {}),
    runtimePin: binding,
    omitTabActions: true,
    sessionMenu,
    unavailable,
    share,
    // Resting session menus already have a Wake above this submenu.
    cloud: sessionMenu && cloud ? { ...cloud, wake: null } : cloud,
    onOpenInLanes: () => void navigate(openLaneOnMachinePath(
      laneId,
      cloud?.rest === "gone" ? DELETED_CLOUD_COMPUTER_MACHINE_ID : machineId ?? machineIdForBinding(binding),
    )),
  });
  return { groups, laneName, rest: cloud?.rest, remeasureKey: laneMenuLayoutKey(groups) };
}

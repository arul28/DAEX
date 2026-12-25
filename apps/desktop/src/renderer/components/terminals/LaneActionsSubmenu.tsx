import { useMemo, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { GitBranch } from "@phosphor-icons/react";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { useAppStore } from "../../state/appStore";
import { LaneMenuGlyph, buildLaneMenuGroups } from "../lanes/laneContextMenuItems";
import { LaneMenuGroups } from "../lanes/LaneContextMenu";
import { COLORS } from "../lanes/laneDesignTokens";
import { MenuSubmenu } from "../ui/MenuSubmenu";
import { useLaneMenuActions } from "./useWorkLaneContextMenu";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { historyCommitsPath } from "../history/historyUrlHydration";
import { useLaneShareMenu } from "../laneShare/useLaneShareMenu";
import { useCloudLaneMenu } from "../cloudLane/useCloudLaneMenu";
import { DELETED_CLOUD_COMPUTER_MACHINE_ID } from "../cloudLane/cloudLanesWithoutComputer";
import { zoomCompensatedLength } from "../../lib/webZoom";
import { openLaneOnMachinePath } from "../../lib/laneNavigation";

/** Use the lane divider's item definitions and action wiring on every session. */
export function LaneActionsSubmenu({
  lane,
  binding,
  machineId = null,
  onClose,
  onManageLane,
  triggerClassName,
  onToggleWorkPin,
  workPinnedLaneIds,
  workPinLaneId,
  leadingRows = null,
}: {
  lane: LaneSummary;
  binding: OpenProjectBinding;
  machineId?: string | null;
  /** Closes the parent session menu. */
  onClose: () => void;
  /** Hands the lane off to the session menu's manage-dialog host. */
  onManageLane: (
    laneId: string,
    extras?: { lane?: LaneSummary; binding?: OpenProjectBinding | null },
  ) => void;
  triggerClassName: string;
  onToggleWorkPin?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
  workPinLaneId?: string;
  /** The host's own rows, above the shared lane groups (the session menu's Go to lane). */
  leadingRows?: ReactNode;
}) {
  const navigate = useNavigate();
  const lanes = useAppStore((s) => s.lanes);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const laneId = lane.id;
  const laneName = laneDisplayName(lane);
  const menuLanesById = useMemo(() => {
    const map = new Map(lanes.map((item) => [item.id, item]));
    map.set(lane.id, lane);
    return map;
  }, [lane, lanes]);
  const boundMachineId = machineIdForBinding(projectBinding);
  const isForeignLane = Boolean(machineId && machineId !== boundMachineId);
  const share = useLaneShareMenu({ laneId, laneName, laneType: lane.laneType, pin: binding });
  const actions = useLaneMenuActions({
    close: onClose,
    onManageLane: (id) => onManageLane(id, {
      lane,
      binding,
    }),
  });

  // The session menu says the computer rests, and has its Wake, above this submenu.
  const cloud = useCloudLaneMenu({ laneId, laneName, pin: binding, onClose });
  const openInLanes = () => void navigate(openLaneOnMachinePath(
    laneId,
    cloud?.rest === "gone" ? DELETED_CLOUD_COMPUTER_MACHINE_ID : machineId ?? boundMachineId,
  ));

  // Not memoized: the menu lives for one click and its cloud part follows live stores.
  const openInTarget = resolveOpenInTarget({ worktreePath: lane.worktreePath, binding });
  const groups = buildLaneMenuGroups({
    laneId,
    lane,
    lanesById: menuLanesById,
    visibleLaneIds: [laneId],
    isRemoteProject: binding.kind === "remote",
    onClose,
    ...actions,
    onStartChatInLane: (id) => actions.onStartChatInLane(id, { machineId }),
    onOpenHistory: (id) => navigate(historyCommitsPath(id, isForeignLane ? machineId : null)),
    onToggleWorkPin,
    workPinnedLaneIds,
    workPinLaneId,
    ...(openInTarget ? { openIn: { ...openInTarget, pin: binding } } : {}),
    runtimePin: binding,
    omitTabActions: isForeignLane,
    share,
    cloud: cloud ? { ...cloud, wake: null } : null,
    onOpenInLanes: openInLanes,
  });
  return (
    <MenuSubmenu
      data-testid="session-menu-lane-actions"
      role="menuitem"
      label="Lane"
      icon={<LaneMenuGlyph icon={GitBranch} />}
      hint={laneName}
      title={`Lane actions for ${laneName}`}
      className={triggerClassName}
      panelStyle={{
        border: `1px solid ${COLORS.outlineBorder}`,
        padding: "4px 0",
        maxHeight: zoomCompensatedLength("calc(100vh - 16px)"),
      }}
      panelMinWidth={220}
    >
      {leadingRows ? (
        <>
          {leadingRows}
          <div style={{ height: 1, background: COLORS.border, margin: "4px 0" }} />
        </>
      ) : null}
      <LaneMenuGroups groups={groups} onClose={onClose} />
    </MenuSubmenu>
  );
}

import type { ReactNode } from "react";
import { GitBranch } from "@phosphor-icons/react";
import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { zoomCompensatedLength } from "../../lib/webZoom";
import { LaneMenuGlyph } from "../lanes/laneContextMenuItems";
import { LaneMenuGroups } from "../lanes/LaneContextMenu";
import { COLORS } from "../lanes/laneDesignTokens";
import { MenuSubmenu } from "../ui/MenuSubmenu";
import { useWorkLaneMenuGroups } from "./useWorkLaneMenuGroups";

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
  /** The host's own rows, above the shared lane groups (the session menu's Go to lane). */
  leadingRows?: ReactNode;
}) {
  const { groups, laneName, remeasureKey } = useWorkLaneMenuGroups({
    lane,
    binding,
    machineId,
    onClose,
    onManage: (current) => onManageLane(current.id, { lane: current, binding }),
    onToggleWorkPin,
    workPinnedLaneIds,
    sessionMenu: true,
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
      remeasureKey={remeasureKey}
    >
      {leadingRows}
      <LaneMenuGroups groups={groups} onClose={onClose} />
    </MenuSubmenu>
  );
}

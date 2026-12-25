import type { LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { LaneMenuGroups } from "../lanes/LaneContextMenu";
import { PointMenu } from "../lanes/sidebar/PointMenu";
import { useWorkLaneMenuGroups } from "./useWorkLaneMenuGroups";

export function ForeignLaneContextMenu({
  machineName,
  computerGone,
  x,
  y,
  ...menu
}: {
  lane: LaneSummary;
  binding: OpenProjectBinding;
  machineName: string;
  machineId: string;
  online: boolean;
  computerGone: boolean;
  x: number;
  y: number;
  onClose: () => void;
  onManage: (lane: LaneSummary) => void;
  onToggleWorkPin?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
}) {
  const { groups, laneName, rest, remeasureKey } = useWorkLaneMenuGroups(menu);
  const status = computerGone || rest === "gone" ? " · computer deleted" : rest ? " · asleep" : menu.online ? "" : " · offline";

  return (
    <PointMenu
      point={{ x, y }}
      remeasureKey={`${menu.machineId}:${menu.lane.id}:${status}:${remeasureKey}`}
      testId="foreign-lane-context-menu"
      label={`${laneName} actions`}
      minWidth={200}
      maxHeight="calc(100vh - 20px)"
      onClose={menu.onClose}
    >
      <div className="mb-1 max-w-[280px] border-b border-fg/10 px-3 py-1.5">
        <div className="truncate text-xs font-semibold text-fg">{laneName}</div>
        <div className="truncate text-[11px] text-muted-fg">{machineName}{status}</div>
      </div>
      <LaneMenuGroups groups={groups} onClose={menu.onClose} />
    </PointMenu>
  );
}

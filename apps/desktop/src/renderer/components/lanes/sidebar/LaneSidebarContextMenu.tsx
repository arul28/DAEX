import type { LaneSummary, OpenProjectBinding } from "../../../../shared/types";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { resolveOpenInTarget } from "../../../../shared/editorTargets";
import { useAppStore } from "../../../state/appStore";
import { usePinTargetsTab } from "../../../state/crossMachineLanes";
import { LaneMenuGroups } from "../LaneContextMenu";
import { buildLaneMenuGroups, laneMenuLayoutKey, type LaneMenuArgs } from "../laneContextMenuItems";
import { PointMenu } from "./PointMenu";
import { useLaneShareMenu } from "../../laneShare/useLaneShareMenu";
import { useCloudLaneMenu } from "../../cloudLane/useCloudLaneMenu";

const noop = () => {};

/**
 * Right-click menu for a sidebar row. Same groups as every other lane menu,
 * minus the split/tab entries the Lanes tab no longer has. A row inside a
 * multi-selection opens `LaneSidebarBulkContextMenu` instead, so this menu
 * always acts on its one lane.
 */
export function LaneSidebarContextMenu({
  menu,
  lanesById,
  onClose,
  onManage,
  selectLane,
  onAppearanceChanged,
  onStartChatInLane,
  onOpenHistory,
  runtimePin,
  online = true,
}: {
  menu: { laneId: string; x: number; y: number };
  lanesById: Map<string, LaneSummary>;
  onClose: () => void;
  onManage: (laneId: string) => void;
  selectLane: (laneId: string) => void;
  onAppearanceChanged: () => void | Promise<void>;
  onStartChatInLane: (laneId: string) => void;
  onOpenHistory?: (laneId: string) => void;
  /**
   * The lane's machine, the tab's own included. `menu.laneId` and `lanesById`
   * are that machine's own ids, and every write the menu makes is pinned
   * there. For a lane on another machine, reveal is not offered: it resolves
   * the lane on the tab's machine.
   */
  runtimePin: OpenProjectBinding | null;
  online?: boolean;
}) {
  const boundIsRemote = useAppStore((s) => s.projectBinding?.kind === "remote");
  const pinTargetsTab = usePinTargetsTab(runtimePin);
  const isRemoteProject = pinTargetsTab ? boundIsRemote : true;
  const lane = lanesById.get(menu.laneId) ?? null;
  const unavailable = !runtimePin || !online;
  const openIn = runtimePin ? resolveOpenInTarget({ worktreePath: lane?.worktreePath, binding: runtimePin }) : null;
  // Sharing is asked of the lane's own machine (the pin), like every write here.
  const cloud = useCloudLaneMenu({ laneId: lane?.id ?? null, laneName: lane?.name ?? null, pin: runtimePin, onClose });
  const share = useLaneShareMenu({
    laneId: lane?.id ?? null, laneName: lane?.name ?? null, laneType: lane?.laneType ?? null,
    pin: runtimePin, disabled: unavailable || Boolean(cloud?.rest),
  });
  const args: LaneMenuArgs = {
    unavailable,
    laneId: menu.laneId,
    lane,
    lanesById,
    visibleLaneIds: [],
    isRemoteProject,
    runtimePin,
    onClose,
    onManage,
    selectLane,
    onRemoveFromSplit: noop,
    onCloseOtherSplits: noop,
    onSelectAll: noop,
    onBatchManage: noop,
    onAppearanceChanged,
    onStartChatInLane,
    ...(onOpenHistory ? { onOpenHistory } : {}),
    omitTabActions: true,
    ...(openIn ? { openIn: { ...openIn, pin: runtimePin } } : {}),
    share,
    cloud,
  };

  const groups = buildLaneMenuGroups(args);
  return (
    <PointMenu
      point={{ x: menu.x, y: menu.y }}
      label={lane ? `${laneDisplayName(lane)} actions` : "Lane actions"}
      remeasureKey={`${menu.laneId}:${laneMenuLayoutKey(groups)}`}
      testId="lane-sidebar-context-menu"
      minWidth={200}
      maxHeight="calc(100vh - 20px)"
      onClose={onClose}
    >
      <LaneMenuGroups groups={groups} onClose={onClose} />
    </PointMenu>
  );
}

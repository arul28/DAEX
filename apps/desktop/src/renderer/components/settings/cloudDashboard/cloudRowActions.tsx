import { ArrowsOutLineVertical, Cpu, Desktop, MagnifyingGlass, Stop, Trash } from "@phosphor-icons/react";
import { cloudMachineAllows, type CloudComputerAction } from "../../../../shared/cloudMac";
import { cloudLaneChangesAvailable, cloudLaneGrowDiskOffered } from "../../cloudLane/cloudLaneActions";
import { cloudLanePendingPower } from "../../cloudLane/cloudLanePendingPower";
import type { MachineAction } from "../../remoteTargets/MachineActionsMenu";
import type { DashLane } from "./cloudDashboardModel";

/** Grow disk for a lane row (`cloudLaneGrowDiskOffered`): a lane's own computer, not failed, gone, deleting or out of reach. */
export function laneGrowsDisk(lane: DashLane, changing: boolean): boolean {
  return lane.instanceId != null && !lane.noLane && cloudLaneGrowDiskOffered({
    machine: lane.machine,
    mac: lane.isMac,
    ready: lane.state !== "failed" && lane.state !== "none" && lane.unavailable == null && lane.machine?.state !== "deleting",
    changing,
  });
}

/** A lane row's actions for its ⋯ menu; the delete sits last, after a rule. */
export function laneMenuActions(lane: DashLane, args: {
  jobRunning: boolean;
  busy: boolean;
  onLookInside: () => void;
  onSize: () => void;
  onGrowDisk: () => void;
  onFree: () => void;
  onDelete: () => void;
  /** A running Mac's Stop now, as its lane header offers it. */
  onStop: () => void;
}): MachineAction[] {
  if (!lane.instanceId) return [];
  const life = cloudLaneChangesAvailable();
  // What the server refuses on this computer (`unsupported`) is not offered at all.
  const allows = (action: CloudComputerAction) => cloudMachineAllows(lane.machine, action);
  const actions: MachineAction[] = [];
  // A running Mac stops from here too; one already stopping (or starting) offers no second one.
  // A change or move in flight disables every conflicting action until it settles.
  if (lane.mac?.phase === "running" && !cloudLanePendingPower(lane.instanceId)) {
    actions.push({ key: "stop", label: "Stop now", icon: <Stop size={13} />, onSelect: args.onStop, disabled: args.busy || args.jobRunning });
  }
  // A Mac's drive is measured only when it reports one.
  if (!lane.mac || lane.usage) {
    actions.push({ key: "disk", label: lane.mac ? "What uses the drive" : "What uses the disk", icon: <MagnifyingGlass size={13} />, onSelect: args.onLookInside });
  }
  if (life && !lane.noLane) {
    if (allows("resize")) actions.push({ key: "size", label: "Change size", icon: <Cpu size={13} />, onSelect: args.onSize, disabled: args.busy || args.jobRunning });
    if (laneGrowsDisk(lane, args.jobRunning)) actions.push({ key: "grow-disk", label: "Grow disk", icon: <ArrowsOutLineVertical size={13} />, onSelect: args.onGrowDisk, disabled: args.busy || args.jobRunning });
    // A lost drive has nothing to push: its saved work is already in Lanes without a computer.
    if (lane.mac?.phase !== "drive_lost") {
      actions.push({ key: "free", label: lane.mac ? "Keep the lane, delete the Mac and its drive" : "Keep the lane, free its computer", icon: <Desktop size={13} />, onSelect: args.onFree, disabled: args.busy || args.jobRunning });
    }
  }
  if (life) {
    actions.push({ key: "delete", label: lane.noLane ? "Delete computer" : "Delete lane", icon: <Trash size={13} />, onSelect: args.onDelete, disabled: args.busy || args.jobRunning, danger: true });
  }
  return actions;
}

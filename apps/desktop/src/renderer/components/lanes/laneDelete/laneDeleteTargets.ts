import { useMemo } from "react";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import type { LaneSummary, OpenProjectBinding } from "../../../../shared/types";
import {
  adeCloudCloudComputersNow,
  adeCloudLaneComputersNow,
  adeCloudRunnersNow,
  useAdeCloudLaneComputers,
  type AdeCloudLaneComputer,
} from "../../../state/adeCloudLaneIndex";
import { rootAppStoreApi } from "../../../state/appStore";
import { cloudLaneComputerOfLane } from "../../cloudLane/cloudLaneActions";
import type { LaneDeleteTarget } from "./laneDeletePlan";

/** One lane on a list, to delete: a DAEX Cloud lane goes with its computer, any other in its folder. */
export function laneDeleteTarget({ lane, pin, key = lane.id, machineName = null }: {
  lane: LaneSummary;
  pin: OpenProjectBinding | null | undefined;
  /** Its row's key, when the list holds lanes of several computers. */
  key?: string;
  machineName?: string | null;
}, computers: readonly AdeCloudLaneComputer[]): LaneDeleteTarget {
  const cloud = cloudLaneComputerOfLane(pin, lane.id, computers);
  return {
    key,
    laneId: lane.id,
    laneName: laneDisplayName(lane),
    branchRef: lane.branchRef,
    usedBy: null,
    ...(cloud
      ? {
        place: { kind: "cloud", instanceId: cloud.instanceId, hasLane: true, pin },
        origin: computers.find((computer) => computer.instanceId === cloud.instanceId)?.projectOrigin ?? null,
      }
      : { place: { kind: "local", pin: pin ?? null }, machineName }),
  };
}

const NO_TARGETS: readonly LaneDeleteTarget[] = [];

/** The one lane of a lane menu's dialog, to delete. */
export function useLaneDeleteTargets(lane: LaneSummary | null | undefined, pin: OpenProjectBinding | null | undefined, key?: string): readonly LaneDeleteTarget[] {
  const { computers } = useAdeCloudLaneComputers();
  // The key names the same binding, and a rebuilt one would start the lane's checks again.
  const pinKey = pin?.key;
  return useMemo(
    () => (lane && lane.laneType !== "primary" ? [laneDeleteTarget({ lane, pin, key }, computers)] : NO_TARGETS),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [computers, key, lane, pinKey],
  );
}

/** A DAEX Cloud computer by its id, as the account knows it: a lane menu, the dashboard and the limit card have no more. */
export function cloudLaneDeleteTarget({ instanceId, laneName, onlyChats }: {
  instanceId: string;
  laneName: string;
  onlyChats?: readonly string[];
}): LaneDeleteTarget {
  const computer = adeCloudLaneComputersNow().find((entry) => entry.instanceId === instanceId) ?? null;
  const borrowed = adeCloudRunnersNow().some((entry) => entry.instanceId === instanceId);
  const noLane = borrowed || !computer && adeCloudCloudComputersNow().some((entry) => entry.instanceId === instanceId && !entry.hasLane);
  return {
    key: `cloud:${instanceId}`,
    laneId: computer?.laneId ?? "",
    laneName,
    branchRef: computer ? knownBranchOf(computer.laneId) : null,
    place: { kind: "cloud", instanceId, hasLane: !noLane, ...(borrowed ? { borrowed } : {}), ...(onlyChats ? { onlyChats } : {}) },
    origin: computer?.projectOrigin ?? null,
    detail: borrowed ? "A chat borrowed it. Anything saved only on it is gone." : null,
    usedBy: null,
  };
}

/** The branch of a lane that some list of this window holds. */
function knownBranchOf(laneId: string): string | null {
  const store = rootAppStoreApi.getState();
  return [store.lanes, ...Object.values(store.crossMachineLanesByMachineId).map((machine) => machine.lanes)]
    .flat()
    .find((lane) => lane.id === laneId)?.branchRef ?? null;
}

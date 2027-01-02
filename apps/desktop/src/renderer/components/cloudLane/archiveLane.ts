import type { OpenProjectBinding } from "../../../shared/types/core";
import { adeCloudLaneComputersNow } from "../../state/adeCloudLaneIndex";
import { cloudComputerGone, cloudMachineKeyAtRest } from "../../state/cloudSavedChatsSync";
import { requestCloudSavedChatsRead } from "../../state/crossMachineLanes";
import { BRAND } from "../../../shared/brand";
import { cloudLaneComputerOfLane, connectCloudLaneComputer, setCloudLaneArchived } from "./cloudLaneActions";
import { noteCloudLaneArchived } from "./cloudLanesWithoutComputer";
import { refreshCloudLanesWithoutComputer } from "./cloudLaneStores";

/**
 * Whether the lane is a DAEX Cloud lane that nothing runs for now: its
 * computer sleeps, or is gone. The account archives such a lane, with no wake.
 */
export function cloudLaneRests(laneId: string, pin: OpenProjectBinding | null | undefined): boolean {
  if (cloudComputerGone(pin)) return true;
  return cloudMachineKeyAtRest(pin) != null && cloudLaneComputerOfLane(pin, laneId, adeCloudLaneComputersNow()) != null;
}

const cantYet = (what: string) => new Error(`${BRAND.CLOUD_NAME} can't ${what} this lane yet. Try again after its next update.`);

/**
 * Archives one lane, wherever it is: on its own computer (`lanes.archive`), or
 * on the account when it is a DAEX Cloud lane at rest. DAEX Cloud saves the
 * lane's work and frees its computer by itself afterwards. Throws the plain reason.
 */
export async function archiveLane(laneId: string, pin: OpenProjectBinding): Promise<void> {
  if (!cloudLaneRests(laneId, pin)) {
    await window.ade.lanes.archive({ laneId }, pin);
    return;
  }
  const answer = await setCloudLaneArchived(laneId, true);
  if (answer === "unsupported") throw cantYet("archive");
  // Someone woke it since this window last heard: the lane is archived where it runs.
  if (answer === "awake") await window.ade.lanes.archive({ laneId }, await connectCloudLaneComputer(laneId));
  noteCloudLaneArchived(laneId);
}

/**
 * Shows an archived DAEX Cloud lane again. One with no computer gets a new one
 * with its next message. One whose computer still sleeps (its work could not
 * be saved, so it stayed) sleeps on: the account tells that computer when the
 * next message wakes it.
 */
export async function unarchiveCloudLane(laneId: string): Promise<void> {
  const answer = await setCloudLaneArchived(laneId, false);
  if (answer === "unsupported") throw cantYet("restore");
  // Someone woke it since this window last heard: the lane comes back where it runs.
  if (answer === "awake") await window.ade.lanes.unarchive({ laneId }, await connectCloudLaneComputer(laneId));
  refreshCloudLanesWithoutComputer();
  requestCloudSavedChatsRead();
}

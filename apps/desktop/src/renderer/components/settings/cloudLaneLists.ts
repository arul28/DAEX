import type { ArchiveActionResult, ArchiveItemRef, ArchivedItem } from "../../../shared/types/archive";
import type { DeletedLaneSnapshot } from "../../../shared/types";
import { ipcErrorMessage } from "../../lib/format";
import { adeCloudLaneComputersNow } from "../../state/adeCloudLaneIndex";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { requestCloudSavedChatsRead } from "../../state/crossMachineLanes";
import { unarchiveCloudLane } from "../cloudLane/archiveLane";
import { forgetCloudLaneWithoutComputer, listDeletedCloudLanes } from "../cloudLane/cloudLaneActions";
import { noteKeptLaneDeleted } from "../cloudLane/cloudLanesWithoutComputer";
import type { LaneDeleteTarget } from "../lanes/laneDelete/laneDeletePlan";

/**
 * The DAEX Cloud lanes of Settings › Deleted & Archived, in the shapes a
 * computer's own lists have (`useWithCloudCopy`). Account level: no pin, and
 * nothing wakes to list, restore or delete one.
 */

/** The project's archived cloud lanes whose computer sleeps or is gone. One that is awake lists its own. */
export async function readArchivedCloudLanes(origin: string): Promise<ArchivedItem[]> {
  const overview = await window.ade.adeCloud?.projectOverview?.({ origin });
  return (overview?.lanes ?? []).flatMap((lane) => (lane.archivedAt == null ? [] : [{
    kind: "lane" as const,
    id: lane.laneId,
    title: lane.laneName ?? "Unnamed lane",
    laneId: lane.laneId,
    laneName: lane.laneName,
    laneColor: lane.laneColor,
    archivedAt: new Date(lane.archivedAt).toISOString(),
    sizeBytes: null,
    branchRef: lane.branch,
  }]));
}

/** The project's deleted cloud lanes with work still saved, and those whose project DAEX doesn't know: no other list would show them. */
export async function readDeletedCloudLanes(origin: string): Promise<DeletedLaneSnapshot[]> {
  return (await listDeletedCloudLanes())
    .filter((lane) => lane.projectOrigin == null || sameRepositoryNow(lane.projectOrigin, origin))
    .map((lane) => ({
      id: lane.laneId,
      laneId: lane.laneId,
      laneName: lane.laneName,
      branchName: lane.branchRef,
      commit: "",
      baseCommit: null,
      uncommitted: lane.files > 0,
      kind: "deleted",
      extraTips: [],
      deletedAt: new Date(lane.deletedAt).toISOString(),
      expiresAt: new Date(lane.expiresAt).toISOString(),
    }));
}

async function onEachLane(refs: readonly ArchiveItemRef[], run: (laneId: string) => Promise<void>): Promise<ArchiveActionResult> {
  const result: ArchiveActionResult = { done: [], failed: [] };
  for (const ref of refs) {
    try {
      await run(ref.id);
      result.done.push(ref);
    } catch (error) {
      result.failed.push({ ...ref, error: ipcErrorMessage(error) || "Something went wrong." });
    }
  }
  return result;
}

export function restoreArchivedCloudLanes(refs: readonly ArchiveItemRef[]): Promise<ArchiveActionResult> {
  return onEachLane(refs, unarchiveCloudLane);
}

/** An archived cloud lane, to delete in the shared window: with its computer while it has one, else what is left of it. */
export function archivedCloudLaneTarget(item: ArchivedItem, key: string, origin: string | null): LaneDeleteTarget {
  const computer = adeCloudLaneComputersNow().find((entry) => entry.laneId === item.id);
  return {
    key,
    laneId: item.id,
    laneName: item.title,
    branchRef: item.branchRef ?? null,
    origin,
    place: computer ? { kind: "cloud", instanceId: computer.instanceId, hasLane: true } : {
      kind: "gone",
      kept: true,
      remove: async () => {
        await forgetCloudLaneWithoutComputer(item.id);
        noteKeptLaneDeleted(item.id);
        requestCloudSavedChatsRead();
        return { stays: null };
      },
    },
    usedBy: null,
  };
}

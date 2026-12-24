import React from "react";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import type { ProjectLaneHealth } from "../../../../shared/types/projectHealth";
import type { StorageItem } from "../../../../shared/types/storage";
import type { OpenProjectBinding } from "../../../../shared/types";
import { plainErrorText } from "../../../lib/plainError";
import { requirePin } from "../../../state/repositoryScope";
import { READABLE_TOAST_DURATION_MS, showToast } from "../../app/toast/toastStore";
import { confirmDialog } from "../../ui/dialog";
import { useStorageBytes } from "../storage/useStorageBytes";
import { laneBulkArchiveSkipReason } from "./laneListModel";

const ARCHIVE_TOAST_ID = "settings-lanes-archive";

export type LaneSize = { bytes: number; partial: boolean; measuredAt?: string };
export type LaneSizeOf = (lane: Pick<ProjectLaneHealth, "laneId" | "worktreePath">) => LaneSize | null;

/** Each lane's folder size from the storage snapshot, by lane id or folder. */
export function useLaneSizes(items: readonly StorageItem[]): LaneSizeOf {
  return React.useMemo(() => {
    const byId = new Map<string, LaneSize>();
    const byPath = new Map<string, LaneSize>();
    for (const item of items) {
      const size = { bytes: item.bytes, partial: Boolean(item.partial), ...(item.measuredAt ? { measuredAt: item.measuredAt } : {}) };
      if (item.laneId) byId.set(item.laneId, size);
      if (item.path) byPath.set(item.path, size);
    }
    return (lane) => byId.get(lane.laneId) ?? byPath.get(lane.worktreePath) ?? null;
  }, [items]);
}

/**
 * Archives several lanes after one confirm. Only for lanes that lose nothing
 * (`laneNotSelectableReason`); each is checked again right before it goes, and
 * the result names the ones that were skipped or failed. Every call goes to
 * the machine that owns the project (`pin`).
 */
export function useBulkLaneArchive(pin: OpenProjectBinding | null, onChanged: () => void) {
  const { bytes: storageBytes } = useStorageBytes();
  const [running, setRunning] = React.useState(false);

  /** True once it ran, false when there was nothing to do or the person said no. */
  const run = async (lanes: readonly ProjectLaneHealth[], sizeOf: LaneSizeOf): Promise<boolean> => {
    if (lanes.length === 0 || running) return false;
    const count = lanes.length;
    const bytes = lanes.reduce((sum, lane) => sum + (sizeOf(lane)?.bytes ?? 0), 0);
    const confirmed = await confirmDialog({
      title: count === 1 ? `Archive ${laneDisplayName(lanes[0]!)}?` : `Archive ${count} lanes?`,
      message: [
        count > 1 ? `${lanes.map((lane) => laneDisplayName(lane)).slice(0, 12).join(", ")}${count > 12 ? ` and ${count - 12} more` : ""}.` : null,
        bytes > 0 ? `Frees about ${storageBytes(bytes)}.` : null,
        `${count === 1 ? "Its folder is" : "Their folders are"} removed; branches, chats and history are kept. Restore ${count === 1 ? "it" : "any of them"} from Deleted & Archived.`,
      ].filter(Boolean).join(" "),
      confirmLabel: count === 1 ? "Archive lane" : `Archive ${count} lanes`,
    });
    if (!confirmed) return false;
    setRunning(true);
    const archived: string[] = [];
    const skipped: string[] = [];
    const failed: string[] = [];
    let freed = 0;
    try {
      // The merged-PR exception reads the lane's git state, so read it again
      // now: a lane can have picked up commits since the list was drawn. When
      // the fresh read fails, no lane gets the exception.
      const fresh = await (pin ? window.ade.projectHealth.getReport({ forceRefresh: true }, pin) : Promise.reject(new Error("no copy")))
        .then((report) => new Map((report.lanes ?? []).map((lane) => [lane.laneId, lane])))
        .catch(() => null);
      // One at a time, each checked again right before it goes: a lane may
      // have picked up changes or a running chat since the list was read.
      for (const lane of lanes) {
        try {
          const risk = await window.ade.lanes.getReclaimRisk({ laneId: lane.laneId }, requirePin(pin));
          const skipReason = laneBulkArchiveSkipReason(fresh?.get(lane.laneId) ?? { ...lane, pr: null }, risk);
          if (skipReason) {
            skipped.push(`${laneDisplayName(lane)}: ${skipReason}`);
            continue;
          }
          const result = await window.ade.lanes.archiveAndReclaim({ laneId: lane.laneId, confirmation: "RECLAIM" }, requirePin(pin));
          freed += result.reclaimedBytes;
          archived.push(laneDisplayName(lane));
        } catch (err) {
          failed.push(`${laneDisplayName(lane)}: ${plainErrorText(err, "the archive did not finish.")}`);
        }
      }
    } finally {
      setRunning(false);
    }
    const lines = [
      ...skipped.map((line) => `Skipped ${line}`),
      ...failed.map((line) => `Failed ${line}`),
    ];
    showToast({
      id: ARCHIVE_TOAST_ID,
      tone: archived.length === 0 ? (failed.length > 0 ? "error" : "warning") : lines.length > 0 ? "warning" : "success",
      title: archived.length === 0
        ? "No lanes were archived"
        : `Archived ${archived.length === 1 ? archived[0] : `${archived.length} lanes`}${freed > 0 ? `, freed ${storageBytes(freed)}` : ""}`,
      message: lines.length > 0 ? lines.join("\n") : "Branches and chats were kept.",
      durationMs: lines.length > 0 ? READABLE_TOAST_DURATION_MS : undefined,
    });
    onChanged();
    return true;
  };

  return { running, run };
}

export type BulkLaneArchive = ReturnType<typeof useBulkLaneArchive>;

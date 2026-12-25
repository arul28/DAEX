import { CLOUD_DISK_USAGE_NOT_MOVED, type CloudDiskUsage } from "../../../account-directory/src/cloud/contract";

/**
 * Whether a computer's files fit a size of the other kind. A resize keeps the
 * disk, so it goes by the disk (`cloudTierHoldsDisk`). A move makes a new
 * computer and copies the files, so only they must fit: a 48 GB Full computer
 * with 8 GB of files moves to a 20 GB Standard one. The server decides
 * (`moveFit.ts`); this says the same before anyone clicks.
 */

/** Room a move needs past the files. */
const MOVE_HEADROOM_GB = 4;
/** Agent history a move carries out of DAEX's own data, at most. */
const MOVED_HISTORY_GB = 1;
/** A measure older than this much awake time says little (`USAGE_FRESH_MS` in the server's `moveFit.ts`). */
const USAGE_FRESH_MS = 24 * 60 * 60_000;
const OWN_DATA_LABEL = / data \(chats and lanes\)$/;
const LEFT_LABELS: ReadonlySet<string> = new Set(Object.values(CLOUD_DISK_USAGE_NOT_MOVED));

/** GB of files a move copies, by the computer's last report: not Docker's, the agent programs or Playwright's browsers, and of DAEX's own data 1 GB at most. Null before a first report, and with one from long before `lastRanMs`, when the computer last ran: the server doesn't go by that one either. Without `lastRanMs`, its age isn't looked at. */
export function cloudMovedFilesGb(usage: Pick<CloudDiskUsage, "totalGb" | "items" | "measuredAt"> | null | undefined, lastRanMs?: number): number | null {
  if (!usage || (lastRanMs != null && lastRanMs - usage.measuredAt > USAGE_FRESH_MS)) return null;
  const left = usage.items.reduce((total, item) => {
    if (item.kind === "docker" || LEFT_LABELS.has(item.label)) return total + item.gb;
    return OWN_DATA_LABEL.test(item.label) ? total + Math.max(0, item.gb - MOVED_HISTORY_GB) : total;
  }, 0);
  return Math.max(0, usage.totalGb - left);
}

/** `neededGb`: the disk the move needs; null when the files were not measured lately. */
export type CloudMoveFit = { fits: true } | { fits: false; neededGb: number | null };

/** A new disk as big as the old one always fits, as does one of a size or computer that didn't say. */
export function cloudMoveFit(input: { diskGb: number | null | undefined; maxGb: number | null | undefined; movedGb: number | null | undefined }): CloudMoveFit {
  const { diskGb, maxGb, movedGb } = input;
  if (diskGb == null || maxGb == null || maxGb >= diskGb) return { fits: true };
  if (movedGb == null) return { fits: false, neededGb: null };
  const neededGb = movedGb + MOVE_HEADROOM_GB;
  return neededGb <= maxGb ? { fits: true } : { fits: false, neededGb };
}

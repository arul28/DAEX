import { CLOUD_DISK_USAGE_NOT_MOVED } from "./contract";
import { diskUsageOf } from "./diskUsage";
import { isMeteredStatus, offeredSizesHolding, type CloudSize } from "./plans";
import type { ComputerRow } from "./store";

/**
 * Whether what a move copies fits on a size of the other kind.
 *
 * A resize keeps the disk, so it is held to the allocated disk, which never
 * shrinks. A move to the other kind makes a new computer with its own disk and
 * copies the files, so only the files must fit: a 48 GB Full computer with
 * 8 GB of files moves to a 20 GB Medium. Three checks, each later and surer:
 *
 * 1. Before anything is made, from the computer's last disk report
 *    (`moveFitRefusal`): it wakes nothing.
 * 2. On the awake old computer, before its ADE is stopped (the move's `fit`
 *    step, `moveFitStartCommand`), against the new computer's own free space.
 *    A no undoes the move.
 * 3. The copy itself, counted on both ends (`moveCopyProblem`).
 *
 * A move to a size whose disk holds the old one's whole disk skips the first
 * two: its new disk is as big as the old one, as before.
 */

/** Room a move needs past the files: DAEX's own on the new computer, and some to work in. */
const MOVE_DISK_HEADROOM_GB = 4;
/** What stays free after the copy, once the new computer's own use is known (`moveRoomProblem`). */
const MOVE_DISK_RESERVE_GB = 2;
/** Agent history a move carries out of DAEX's own data, at most (`MOVE_AGENT_HISTORY_MAX_BYTES`). */
const MOVED_HISTORY_GB = 1;
/** A measure older than this much awake time says little: the computer measures itself at most every 6 hours, when idle. */
const USAGE_FRESH_MS = 24 * 60 * 60_000;
const GB = 1024 ** 3;

/** What a move leaves on a Full computer, for every sentence that says a move to Standard can't bring it. */
export const MOVE_LEAVES_SENTENCE = "Docker images, containers and volumes, and files outside its home folder, aren't copied.";

/** DAEX's own data as the computer names it in its report (`cloudDiskUsage.ts`): a move leaves it but for some agent history. */
const OWN_DATA_LABEL = / data \(chats and lanes\)$/;
/** The report's other parts a move leaves whole (`MOVE_LEFT_BEHIND`): the agent programs sit in DAEX's own folder. An older computer counts the browsers with its caches. */
const LEFT_LABELS: ReadonlySet<string> = new Set(Object.values(CLOUD_DISK_USAGE_NOT_MOVED));

/** The new disk of a move that lands on a smaller one than the computer has; null when the new disk is as big as the old one. */
export function moveShrinksTo(source: Pick<ComputerRow, "type" | "disk_gb">, size: Pick<CloudSize, "type" | "diskMaxGb">): number | null {
  return source.type !== size.type && source.disk_gb > size.diskMaxGb ? size.diskMaxGb : null;
}

/** "8", "12.4": GB as people read them, never rounded down. */
const gbText = (gb: number): string => String(Math.ceil(gb * 10) / 10);

/** GB of files a move copies, by the computer's last report, which measures the home disk alone; null with none, or one from long before it last ran. */
function movedGbOf(source: ComputerRow, now: number): number | null {
  const usage = diskUsageOf(source);
  if (!usage) return null;
  // Asleep, its disk doesn't change: the report is as old as the time it ran after it.
  const lastRan = isMeteredStatus(source.status) ? now : source.last_awake_at ?? now;
  if (lastRan - usage.measuredAt > USAGE_FRESH_MS) return null;
  const left = usage.items.reduce((total, item) => {
    if (item.kind === "docker" || LEFT_LABELS.has(item.label)) return total + item.gb;
    return OWN_DATA_LABEL.test(item.label) ? total + Math.max(0, item.gb - MOVED_HISTORY_GB) : total;
  }, 0);
  return Math.max(0, usage.totalGb - left);
}

/** "Pick Large (48 GB) or X-Large (60 GB)", from the sizes apps list of the kind it moves to; null when none holds it. */
function sizesThatHold(size: CloudSize, neededGb: number): string | null {
  const fits = offeredSizesHolding(size.type, neededGb).map((entry) => `${entry.label} (${entry.diskMaxGb} GB)`);
  if (fits.length === 0) return null;
  return `Pick ${fits.length > 1 ? `${fits.slice(0, -1).join(", ")} or ${fits.at(-1)}` : fits[0]}`;
}

/** What to do about files that don't fit: a size that holds them, when there is one, or less to copy. */
function wayOutOf(size: CloudSize, neededGb: number): string {
  const less = "se Clear caches on this computer, delete files you don't need, and try again.";
  const fits = sizesThatHold(size, neededGb);
  return fits ? `${fits}, or u${less}` : `No ${size.type === "vm" ? "Full" : "Standard"} size holds that. U${less}`;
}

/** The refusal of a move whose files don't fit, before it makes anything; null when they fit or its new disk is as big as the old one. */
export function moveFitRefusal(source: ComputerRow, size: CloudSize, now: number): string | null {
  const diskGb = moveShrinksTo(source, size);
  if (diskGb == null) return null;
  const leaves = size.type === "default" ? ` ${MOVE_LEAVES_SENTENCE}` : "";
  const movedGb = movedGbOf(source, now);
  if (movedGb == null) {
    const fits = sizesThatHold(size, source.disk_gb);
    return `This computer's disk is ${source.disk_gb} GB, more than a ${size.label} computer holds (${diskGb} GB), and DAEX hasn't measured lately how much of it is used. Use Clear caches on this computer, which measures it too, then try again.${fits ? ` ${fits} to move it now.` : ""}${leaves}`;
  }
  const neededGb = movedGb + MOVE_DISK_HEADROOM_GB;
  if (neededGb <= diskGb) return null;
  return `This computer has ${gbText(movedGb)} GB of files to copy, so the move needs a ${gbText(neededGb)} GB disk, and a ${size.label} computer holds ${diskGb} GB. ${wayOutOf(size, neededGb)}${leaves}`;
}

/**
 * The live check: the bytes the old computer's files take against the bytes
 * free on the new one (null when it couldn't say: then its size's disk, less
 * the headroom). The failure's sentence, or null when they fit.
 */
export function moveRoomProblem(movedBytes: number, freeBytes: number | null, size: CloudSize): string | null {
  const roomGb = Math.max(0, freeBytes == null ? size.diskMaxGb - MOVE_DISK_HEADROOM_GB : freeBytes / GB - MOVE_DISK_RESERVE_GB);
  const movedGb = movedBytes / GB;
  if (movedGb <= roomGb) return null;
  // At least this size's disk and what was short on it: its own room said no, so it is never the size to pick.
  const neededGb = Math.max(movedGb + MOVE_DISK_HEADROOM_GB, size.diskMaxGb + (movedGb - roomGb));
  return `it has ${gbText(movedGb)} GB of files to copy, so the move needs a ${gbText(neededGb)} GB disk, and a ${size.label} computer holds ${size.diskMaxGb} GB. ${wayOutOf(size, neededGb)}`;
}
